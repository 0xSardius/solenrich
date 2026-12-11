/**
 * Pillar 0 unit & integration tests:
 *  - Credit-weighted Developer API Keys (Free Sandbox 100/day, Pro 50k/mo)
 *  - Zero-impact header extraction (never intercepts x402 or MPP headers)
 *  - Atomic credit deduction, over-budget rollback, burst limits, UTC rollover
 *  - Stripe Checkout/webhook provisioning, idempotency, renewal, suspension
 *  - HTTP route integration (/keys/free, /keys/usage, /admin/keys, /billing/*)
 *  - SDK createSolEnrichClient({ apiKey }) header passthrough
 */
import { describe, test, expect } from 'bun:test';
import { Cache } from '../src/cache';
import {
  API_KEY_PLANS,
  ApiKeyManager,
  endpointCreditCost,
  extractApiKey,
  priceUsdToCredits,
} from '../src/lib/api-keys';
import { BillingService } from '../src/lib/billing';
import Stripe from 'stripe';
import { extractCaller } from '../src/lib/caller-id';
import { extractSettlementMeta } from '../src/lib/provenance';
import { paywallClosedMiddleware } from '../src/lib/payment-guard';
import { app } from '../src/lib/agent';
import { createSolEnrichClient } from '../packages/solenrich/src/client';
import { Hono } from 'hono';

describe('API Key credit math & zero-impact header parsing', () => {
  test('priceUsdToCredits and endpointCreditCost map 1 credit = $0.001', () => {
    expect(priceUsdToCredits('0.001')).toBe(1);
    expect(priceUsdToCredits('0.002')).toBe(2);
    expect(priceUsdToCredits('0.020')).toBe(20);
    expect(priceUsdToCredits('0.100')).toBe(100);
    expect(priceUsdToCredits('0.25')).toBe(250);

    expect(endpointCreditCost('stonk-pairs')).toBe(0);
    expect(endpointCreditCost('parse-transaction')).toBe(1);
    expect(endpointCreditCost('enrich-token-light')).toBe(2);
    expect(endpointCreditCost('due-diligence')).toBe(20);
    expect(endpointCreditCost('smart-money-flow')).toBe(100);
    expect(endpointCreditCost('stonk-launch-preflight')).toBe(250);
  });

  test('extractApiKey ignores x402, MPP Payment, and non-sl_ Bearer tokens', () => {
    const headers = (map: Record<string, string>) => (name: string) => map[name.toLowerCase()];

    expect(extractApiKey(headers({}))).toBeNull();
    expect(extractApiKey(headers({ authorization: 'Payment eyJjaGFsbGVuZ2UiOnt9fQ==' }))).toBeNull();
    expect(extractApiKey(headers({ authorization: 'Bearer some-metrics-secret-token' }))).toBeNull();

    const freeKey = 'sl_free_' + 'a'.repeat(32);
    const proKey = 'sl_pro_' + 'b'.repeat(32);
    expect(extractApiKey(headers({ 'x-api-key': freeKey }))).toBe(freeKey);
    expect(extractApiKey(headers({ authorization: `Bearer ${proKey}` }))).toBe(proKey);
  });

  test('extractCaller and extractSettlementMeta classify api-key rail cleanly', () => {
    const freeKey = 'sl_free_1234567890abcdef1234567890abcdef';
    expect(extractCaller(undefined, undefined, '1.2.3.4', freeKey)).toBe('key:sl_free_12345678');
    expect(extractCaller(undefined, `Bearer ${freeKey}`, '1.2.3.4')).toBe('key:sl_free_12345678');
    // Unrelated Bearer token still falls back to IP (no behavior change)
    expect(extractCaller(undefined, 'Bearer other-token', '1.2.3.4')).toBe('ip:1.2.3.4');

    expect(extractSettlementMeta(null, undefined, false, true)).toEqual({
      settlementTx: null,
      paymentRail: 'api-key',
    });
    expect(extractSettlementMeta(null, undefined, true, true)).toEqual({
      settlementTx: null,
      paymentRail: 'free',
    });
  });
});

describe('ApiKeyManager quotas, burst limits, anti-abuse, and rollover', () => {
  test('self-serve free key validates email, blocks duplicates, and caps per-IP signups', async () => {
    const cache = new Cache({ memoryOnly: true });
    const mgr = new ApiKeyManager({ cache });

    const bad = await mgr.issueFreeKey({ email: 'not-an-email', ip: '10.0.0.1' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.status).toBe(400);

    const k1 = await mgr.issueFreeKey({ email: 'Dev1@Example.com', ip: '10.0.0.1' });
    expect(k1.ok).toBe(true);
    if (!k1.ok) return;
    expect(k1.rawKey).toMatch(/^sl_free_[0-9a-f]{32}$/);
    expect(k1.record.creditsLimit).toBe(API_KEY_PLANS.free.creditsPerWindow);

    // Duplicate email rejected (case-insensitive)
    const dup = await mgr.issueFreeKey({ email: 'dev1@example.com', ip: '10.0.0.2' });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.status).toBe(409);

    // Second unique email on same IP succeeds (cap = 2)
    const k2 = await mgr.issueFreeKey({ email: 'dev2@example.com', ip: '10.0.0.1' });
    expect(k2.ok).toBe(true);

    // Third email on same IP blocked
    const k3 = await mgr.issueFreeKey({ email: 'dev3@example.com', ip: '10.0.0.1' });
    expect(k3.ok).toBe(false);
    if (!k3.ok) expect(k3.status).toBe(429);
  });

  test('free key charges credits, blocks heavy endpoints/SSE, rolls back on exhaustion, and resets next UTC day', async () => {
    let clockMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const cache = new Cache({ memoryOnly: true });
    const mgr = new ApiKeyManager({ cache, now: () => clockMs });
    const { rawKey } = await mgr.mintKey({ plan: 'free', email: 'test@example.com' });

    // Free endpoint costs 0 credits
    const freeCall = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'stonk-pairs' });
    expect(freeCall.ok).toBe(true);
    if (freeCall.ok) {
      expect(freeCall.costCredits).toBe(0);
      expect(freeCall.creditsRemaining).toBe(100);
    }

    // Heavy endpoint (>50 credits) blocked with 403
    const heavy = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'smart-money-flow' });
    expect(heavy.ok).toBe(false);
    if (!heavy.ok) {
      expect(heavy.status).toBe(403);
      expect(heavy.code).toBe('plan_upgrade_required');
    }

    // Position Guard SSE blocked on Free tier
    const sse = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'position-watch-stream', costCredits: 10, isStream: true });
    expect(sse.ok).toBe(false);
    if (!sse.ok) expect(sse.status).toBe(403);

    // 4 calls to due-diligence (4 * 20 = 80 credits) -> 20 remaining
    for (let i = 0; i < 4; i++) {
      const r = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'due-diligence' });
      expect(r.ok).toBe(true);
    }

    // Call to exit-signal (40 credits) exceeds remaining 20 -> 429 and rolls back cleanly
    const over = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'exit-signal' });
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.status).toBe(429);
      expect(over.code).toBe('insufficient_credits');
      expect(over.details?.credits_remaining).toBe(20);
    }

    // Remaining 20 credits still usable for 1 final due-diligence call!
    const last = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'due-diligence' });
    expect(last.ok).toBe(true);
    if (last.ok) expect(last.creditsRemaining).toBe(0);

    // Advance clock to next UTC day -> resets cleanly to 100
    clockMs = Date.UTC(2026, 11, 11, 0, 5, 0);
    const nextDay = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'due-diligence' });
    expect(nextDay.ok).toBe(true);
    if (nextDay.ok) expect(nextDay.creditsRemaining).toBe(80);
  });

  test('burst rate limit blocks >10 req/min on Free and resets next minute', async () => {
    let clockMs = Date.UTC(2026, 11, 10, 14, 0, 0);
    const cache = new Cache({ memoryOnly: true });
    const mgr = new ApiKeyManager({ cache, now: () => clockMs });
    const { rawKey } = await mgr.mintKey({ plan: 'free' });

    for (let i = 0; i < 10; i++) {
      const r = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'parse-transaction' });
      expect(r.ok).toBe(true);
    }
    const eleventh = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'parse-transaction' });
    expect(eleventh.ok).toBe(false);
    if (!eleventh.ok) {
      expect(eleventh.status).toBe(429);
      expect(eleventh.code).toBe('rate_limit_exceeded');
      expect(eleventh.headers?.['Retry-After']).toBeTruthy();
    }

    clockMs += 61_000;
    const afterMin = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'parse-transaction' });
    expect(afterMin.ok).toBe(true);
  });

  test('Pro key unlocks heavy endpoints and Position Guard SSE, and honors suspension', async () => {
    const cache = new Cache({ memoryOnly: true });
    const mgr = new ApiKeyManager({ cache });
    const { rawKey, record } = await mgr.mintKey({ plan: 'pro', email: 'pro@example.com' });

    const heavy = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'smart-money-flow' });
    expect(heavy.ok).toBe(true);
    if (heavy.ok) expect(heavy.creditsRemaining).toBe(49_900);

    const sse = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'position-watch-stream', costCredits: 10, isStream: true });
    expect(sse.ok).toBe(true);
    if (sse.ok) expect(sse.creditsRemaining).toBe(49_890);

    await mgr.setStatusByPrefix(record.prefix, 'suspended');
    const blocked = await mgr.authorizeAndCharge({ rawKey, endpointKey: 'parse-transaction' });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.status).toBe(403);
      expect(blocked.code).toBe('api_key_suspended');
    }
  });
});

describe('BillingService Stripe webhook provisioning, renewal, and cancellation', () => {
  test('checkout.session.completed mints idempotent Pro key, reveals it, renews on invoice.paid, suspends on delete', async () => {
    const cache = new Cache({ memoryOnly: true });
    const apiKeys = new ApiKeyManager({ cache });
    const billing = new BillingService({
      apiKeys,
      config: {
        stripeSecretKey: '',
        stripeProPriceId: '',
        stripeWebhookSecret: '',
        stripeProPaymentLink: '',
        siteUrl: 'https://www.solenrich.com',
      },
    });

    const sid = 'cs_test_a1b2c3d4e5f6g7h8';
    const r1 = await billing.processStripeEvent({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: sid,
          customer: 'cus_123',
          subscription: 'sub_456',
          customer_details: { email: 'buyer@example.com' },
        },
      } as any,
    });
    expect(r1.action).toMatch(/^minted:sl_pro_/);

    // Duplicate webhook delivery is idempotent
    const r2 = await billing.processStripeEvent({
      type: 'checkout.session.completed',
      data: {
        object: { id: sid, customer: 'cus_123', subscription: 'sub_456' },
      } as any,
    });
    expect(r2.action).toBe('duplicate_session_ignored');

    // Reveal token works
    const revealed = await billing.revealCheckoutKey(sid);
    expect(revealed.ok).toBe(true);
    if (!revealed.ok) return;
    const proKey = revealed.reveal.rawKey;
    expect(proKey).toMatch(/^sl_pro_[0-9a-f]{32}$/);

    // Spend 100 credits
    const spend = await apiKeys.authorizeAndCharge({ rawKey: proKey, endpointKey: 'smart-money-flow' });
    expect(spend.ok).toBe(true);
    if (spend.ok) expect(spend.creditsRemaining).toBe(49_900);

    // Renewal invoice resets monthly bucket cleanly
    const renew = await billing.processStripeEvent({
      type: 'invoice.paid',
      data: { object: { id: 'in_month2', subscription: 'sub_456', period_start: 1800000000 } } as any,
    });
    expect(renew.action).toMatch(/^renewed:sl_pro_/);

    const usageAfterRenew = await apiKeys.getUsage(proKey);
    expect(usageAfterRenew?.credits_used).toBe(0);
    expect(usageAfterRenew?.credits_remaining).toBe(50_000);

    // Subscription deletion suspends key
    const del = await billing.processStripeEvent({
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_456' } } as any,
    });
    expect(del.action).toMatch(/^suspended:sl_pro_/);

    const afterCancel = await apiKeys.authorizeAndCharge({ rawKey: proKey, endpointKey: 'parse-transaction' });
    expect(afterCancel.ok).toBe(false);
    if (!afterCancel.ok) expect(afterCancel.status).toBe(403);
  });

  test('handleWebhook verifies real Stripe HMAC signatures asynchronously under Bun', async () => {
    const cache = new Cache({ memoryOnly: true });
    const apiKeys = new ApiKeyManager({ cache });
    const secret = 'whsec_test_solenrich_bun_async_secret';
    const stripeClient = new Stripe('sk_test_dummy');
    const billing = new BillingService({
      apiKeys,
      stripeClient,
      config: {
        stripeSecretKey: 'sk_test_dummy',
        stripeProPriceId: 'price_test_dummy',
        stripeWebhookSecret: secret,
        stripeProPaymentLink: '',
        siteUrl: 'https://www.solenrich.com',
      },
    });

    const payload = JSON.stringify({
      id: 'evt_test_async_1',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_live_async_verify_1234',
          customer: 'cus_async_1',
          subscription: 'sub_async_1',
          customer_details: { email: 'async@example.com' },
        },
      },
    });

    const validSig = await stripeClient.webhooks.generateTestHeaderStringAsync({
      payload,
      secret,
    });

    const okRes = await billing.handleWebhook(payload, validSig);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.eventType).toBe('checkout.session.completed');
      expect(okRes.action).toMatch(/^minted:sl_pro_/);
    }

    const badRes = await billing.handleWebhook(payload, 't=1234567890,v1=deadbeef');
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.status).toBe(400);
      expect(badRes.error).not.toContain('SubtleCryptoProvider');
    }
  });
});

describe('HTTP routes, paywallClosed bypass, and SDK apiKey integration', () => {
  test('POST /keys/free -> GET /keys/usage -> GET /billing/status work end-to-end', async () => {
    const createRes = await app.fetch(
      new Request('http://localhost/keys/free', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.42' },
        body: JSON.stringify({ email: `http-test-${Date.now()}@example.com` }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as any;
    expect(created.api_key).toMatch(/^sl_free_[0-9a-f]{32}$/);

    const usageRes = await app.fetch(
      new Request('http://localhost/keys/usage', {
        headers: { 'X-API-Key': created.api_key },
      }),
    );
    expect(usageRes.status).toBe(200);
    const usage = (await usageRes.json()) as any;
    expect(usage.plan).toBe('free');
    expect(usage.credits_remaining).toBe(100);

    // Invalid API key rejected cleanly with 401 on paid entrypoint
    const badRes = await app.fetch(
      new Request('http://localhost/entrypoints/due-diligence/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sl_free_' + '0'.repeat(32) },
        body: JSON.stringify({ mint: 'So11111111111111111111111111111111111111112' }),
      }),
    );
    expect(badRes.status).toBe(401);

    const statusRes = await app.fetch(new Request('http://localhost/billing/status'));
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as any;
    expect(statusJson.free_keys_enabled).toBe(true);
    expect(statusJson.plans.pro.credits_per_window).toBe(50_000);
  });

  test('paywallClosedMiddleware blocks unpaid calls with 503 but allows bypassed API key calls', async () => {
    const sub = new Hono();
    const authed = new WeakSet<Request>();
    sub.use('/entrypoints/*', async (c, next) => {
      if (c.req.header('x-api-key') === 'valid-test') authed.add(c.req.raw);
      return next();
    });
    sub.use('/entrypoints/*', paywallClosedMiddleware(['stonk-pairs'], (req) => authed.has(req)));
    sub.post('/entrypoints/:key/invoke', (c) => c.json({ ok: true }));

    const unpaid = await sub.fetch(new Request('http://localhost/entrypoints/due-diligence/invoke', { method: 'POST' }));
    expect(unpaid.status).toBe(503);

    const withKey = await sub.fetch(
      new Request('http://localhost/entrypoints/due-diligence/invoke', {
        method: 'POST',
        headers: { 'X-API-Key': 'valid-test' },
      }),
    );
    expect(withKey.status).toBe(200);
  });

  test('SDK createSolEnrichClient({ apiKey }) attaches X-API-Key and fetches usage', async () => {
    const seenHeaders: Record<string, string>[] = [];
    const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const h: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => { h[k.toLowerCase()] = v; });
      seenHeaders.push(h);
      return new Response(JSON.stringify({ status: 'succeeded', output: { verdict: 'SAFE' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const key = 'sl_pro_' + 'f'.repeat(32);
    const sol = await createSolEnrichClient({
      baseUrl: 'https://api.solenrich.com',
      apiKey: key,
      baseFetch: fakeFetch,
    });
    const res = await sol.dueDiligence({ mint: 'So11111111111111111111111111111111111111112' });
    expect(res.output).toEqual({ verdict: 'SAFE' });
    expect(seenHeaders[0]['x-api-key']).toBe(key);
  });
});
