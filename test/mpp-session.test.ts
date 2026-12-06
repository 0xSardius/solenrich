/**
 * Milestone 4 — Solana Native MPP Session Channels tests.
 *
 * Verifies:
 *  - Redis-backed SessionStore lossless bigint persistence + per-channel async mutex
 *  - Protocol routing coexistence (x402 default vs Solana MPP session vs Stripe MPP)
 *  - Real HTTP 402 Solana session challenge generation (`WWW-Authenticate: Payment`)
 *  - Cryptographic Ed25519 voucher verification across multiple price tiers
 *    (strict per-endpoint `minVoucherDelta` enforcement sharing one open channel)
 *  - Server-side delivery reservation (`reserveDelivery`) + signed `routes.commit`
 *  - Provenance receipt `payment_rail: 'mpp-session'` classification
 */
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { generateKeyPairSigner } from '@solana/kit';
import { ActiveSession } from '@solana/mpp/client';
import type { ChannelState } from '@solana/mpp/server';
import { Challenge, Credential } from 'mppx';
import { Cache } from '../src/cache';
import {
  createRedisSessionStore,
  createSolanaMppSessionSystem,
  deserializeChannelState,
  extractSessionChannelId,
  isSolanaMppCredential,
  serializeChannelState,
  shouldRouteToSolanaSession,
  wantsSolanaSessionChallenge,
} from '../src/lib/mpp-session';
import { extractSettlementMeta } from '../src/lib/provenance';

function makeAuthHeader(obj: unknown): string {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `Payment ${b64}`;
}

function makeSampleChannel(overrides: Partial<ChannelState> = {}): ChannelState {
  return {
    authorizedSigner: '6MLKqfLtCbf6nGUiFsrYhGqaXrRmY4eddZhgjCev5VKP',
    channelId: 'ChAnNeL111111111111111111111111111111111111',
    committedDeliveries: [],
    cumulative: 0n,
    deposit: 1_000_000n,
    mode: 'push',
    nextDeliverySequence: 0n,
    openSignature: '5OpenSig111111111111111111111111111111111111111111111111111111',
    operator: 'Payer11111111111111111111111111111111111111',
    pendingDeliveries: [],
    sealed: false,
    ...overrides,
  };
}

describe('Solana MPP SessionStore (Redis-backed)', () => {
  test('round-trips bigint fields losslessly', () => {
    const ch = makeSampleChannel({
      cumulative: 9_876_543_210_123n,
      deposit: 50_000_000n,
      nextDeliverySequence: 42n,
      highestVoucherExpiresAt: 4_102_444_800n,
      pendingDeliveries: [
        { amount: 2_000n, deliveryId: 'del-1', expiresAt: 4_102_444_800n, sequence: 1n },
      ],
      committedDeliveries: [
        { amount: 1_500n, cumulative: 1_500n, deliveryId: 'del-0', voucherSignature: 'sig0' },
      ],
    });
    const parsed = deserializeChannelState(serializeChannelState(ch));
    expect(parsed.cumulative).toBe(9_876_543_210_123n);
    expect(parsed.deposit).toBe(50_000_000n);
    expect(parsed.nextDeliverySequence).toBe(42n);
    expect(parsed.highestVoucherExpiresAt).toBe(4_102_444_800n);
    expect(parsed.pendingDeliveries[0].amount).toBe(2_000n);
    expect(parsed.committedDeliveries[0].cumulative).toBe(1_500n);
  });

  test('serializes concurrent updateChannel calls per channelId without lost updates', async () => {
    const cache = new Cache(); // memory mode
    const store = createRedisSessionStore(cache);
    const id = 'ChConcurrent1111111111111111111111111111111';
    await store.updateChannel(id, () => makeSampleChannel({ channelId: id, cumulative: 0n }));

    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        store.updateChannel(id, async (current) => {
          // Small staggered delay to expose any missing lock
          await new Promise((r) => setTimeout(r, (12 - i) % 4));
          return { ...current!, cumulative: current!.cumulative + 1_000n };
        }),
      ),
    );

    const final = await store.getChannel(id);
    expect(final?.cumulative).toBe(12_000n);
  });

  test('supports listChannels filters, markSealed, and deleteChannel', async () => {
    const cache = new Cache();
    const store = createRedisSessionStore(cache);
    await store.updateChannel('ch-open', () => makeSampleChannel({ channelId: 'ch-open', sealed: false }));
    await store.updateChannel('ch-closing', () => makeSampleChannel({ channelId: 'ch-closing', sealed: false, closeRequestedAt: 1_700_000_000n }));

    expect((await store.listChannels()).length).toBe(2);
    expect((await store.listChannels({ closePending: true })).map((c) => c.channelId)).toEqual(['ch-closing']);
    expect((await store.listChannels({ sealed: true })).length).toBe(0);

    await store.markSealed('ch-closing');
    expect((await store.listChannels({ sealed: true })).map((c) => c.channelId)).toEqual(['ch-closing']);

    await store.deleteChannel('ch-open');
    expect(await store.getChannel('ch-open')).toBeUndefined();
    expect((await store.listChannels()).map((c) => c.channelId)).toEqual(['ch-closing']);
  });
});

describe('Solana MPP routing & provenance classification', () => {
  test('wantsSolanaSessionChallenge detects explicit opt-in headers and leaves default alone', () => {
    const h = (obj: Record<string, string>) => (name: string) => obj[name.toLowerCase()];
    expect(wantsSolanaSessionChallenge(h({}))).toBe(false);
    expect(wantsSolanaSessionChallenge(h({ 'x-payment-protocol': 'x402' }))).toBe(false);
    expect(wantsSolanaSessionChallenge(h({ 'x-payment-protocol': 'mpp-session' }))).toBe(true);
    expect(wantsSolanaSessionChallenge(h({ 'x-mpp-intent': 'session' }))).toBe(true);
    expect(wantsSolanaSessionChallenge(h({ 'accept-payment': 'solana/session' }))).toBe(true);
  });

  test('isSolanaMppCredential separates Solana session credentials from Stripe MPP', () => {
    const solCred = makeAuthHeader({
      challenge: { method: 'solana', intent: 'session' },
      payload: { action: 'voucher', voucher: { data: { channelId: 'Ch1' }, signature: 'sig' } },
    });
    const stripeCred = makeAuthHeader({
      challenge: { method: 'stripe', intent: 'charge' },
      payload: { token: 'pm_123' },
    });

    expect(isSolanaMppCredential(solCred)).toBe(true);
    expect(isSolanaMppCredential(stripeCred)).toBe(false);
    expect(isSolanaMppCredential('Bearer secret')).toBe(false);
    expect(isSolanaMppCredential('Payment not-valid-json')).toBe(false);
  });

  test('extractSessionChannelId reads channelId from open/voucher/close credentials', () => {
    expect(
      extractSessionChannelId(
        makeAuthHeader({ payload: { action: 'voucher', voucher: { data: { channelId: 'ChVoucher' } } } }),
      ),
    ).toBe('ChVoucher');
    expect(
      extractSessionChannelId(makeAuthHeader({ payload: { action: 'open', channelId: 'ChOpen' } })),
    ).toBe('ChOpen');
    expect(extractSessionChannelId(undefined)).toBeNull();
  });

  test('shouldRouteToSolanaSession stays false when session system is disabled', () => {
    const h = (name: string) => (name === 'x-payment-protocol' ? 'mpp-session' : undefined);
    expect(shouldRouteToSolanaSession(h, false)).toBe(false);
    expect(shouldRouteToSolanaSession(h, true)).toBe(true);
  });

  test('extractSettlementMeta tags Solana MPP credentials as mpp-session and Stripe as mpp-stripe', () => {
    const solAuth = makeAuthHeader({ challenge: { method: 'solana', intent: 'session' } });
    const stripeAuth = makeAuthHeader({ challenge: { method: 'stripe', intent: 'charge' } });
    expect(extractSettlementMeta(null, solAuth, false).paymentRail).toBe('mpp-session');
    expect(extractSettlementMeta(null, stripeAuth, false).paymentRail).toBe('mpp-stripe');
    expect(extractSettlementMeta(null, undefined, true).paymentRail).toBe('free');
  });
});

describe('Solana MPP session system (end-to-end challenge + cryptographic vouchers)', () => {
  test('issues 402 challenge, enforces per-tier minVoucherDelta, and commits deliveries', async () => {
    const cache = new Cache();
    const recipient = '85qK21d8b5Q4zW8N1fV2R4M9tK7xP3yJ6cL9mH2vA1bC';
    const sessionSys = await createSolanaMppSessionSystem({
      secretKey: 'test-mpp-secret-key-at-least-32-bytes-long',
      recipient,
      network: 'mainnet',
      capUsd: 25,
      // Point rpcUrl at an unroutable local port so blockhash prefetch fails fast without hitting network
      rpcUrl: 'http://127.0.0.1:1',
      cache,
    });

    const app = new Hono();
    app.use('/entrypoints/cheap/invoke', sessionSys.middlewareFor('cheap', '0.002'));
    app.use('/entrypoints/expensive/invoke', sessionSys.middlewareFor('expensive', '0.05'));
    app.post('/entrypoints/cheap/invoke', (c) => c.json({ ok: true, tier: 'cheap' }));
    app.post('/entrypoints/expensive/invoke', (c) => c.json({ ok: true, tier: 'expensive' }));
    app.post('/mpp/sessions/commit', (c) => sessionSys.routes.commit(c.req.raw));

    // 1. Default unpaid request (no opt-in header) passes through untouched (would hit x402 in prod)
    const passthrough = await app.request('/entrypoints/cheap/invoke', { method: 'POST' });
    expect(passthrough.status).toBe(200);

    // 2. Unpaid request WITH X-Payment-Protocol: mpp-session returns HTTP 402 Solana session challenge
    const challengeRes = await app.request('/entrypoints/cheap/invoke', {
      method: 'POST',
      headers: { 'X-Payment-Protocol': 'mpp-session' },
    });
    expect(challengeRes.status).toBe(402);
    const wwwAuth = challengeRes.headers.get('www-authenticate') ?? '';
    expect(wwwAuth).toContain('Payment');
    const parsedChallenge = Challenge.fromHeaders(challengeRes.headers);
    expect(parsedChallenge.method).toBe('solana');
    expect(parsedChallenge.intent).toBe('session');
    expect((parsedChallenge.request as any).recipient).toBe(recipient);
    expect((parsedChallenge.request as any).minVoucherDelta).toBe('2000');

    // 3. Seed an open channel in the shared Redis store for a fresh Ed25519 signer
    const clientSigner = await generateKeyPairSigner();
    const channelId = 'ChLiveTest111111111111111111111111111111111';
    await sessionSys.store.updateChannel(channelId, () =>
      makeSampleChannel({
        channelId,
        authorizedSigner: clientSigner.address,
        deposit: 1_000_000n, // $1.00 USDC
        cumulative: 0n,
      }),
    );

    // 4. Send a valid $0.002 (2_000 micro-USDC) signed voucher to the $0.002 endpoint → HTTP 200
    const activeSession = new ActiveSession(channelId, clientSigner);
    const v1 = await activeSession.signVoucher(2_000n);
    const cred1 = Credential.from({
      challenge: parsedChallenge,
      payload: { action: 'voucher', voucher: v1 },
    });
    const okRes1 = await app.request('/entrypoints/cheap/invoke', {
      method: 'POST',
      headers: { Authorization: Credential.serialize(cred1) },
    });
    expect(okRes1.status).toBe(200);
    expect(await okRes1.json()).toEqual({ ok: true, tier: 'cheap' });
    expect((await sessionSys.store.getChannel(channelId))?.cumulative).toBe(2_000n);

    // 5. Try to underpay the $0.05 (50_000 micro-USDC) endpoint with only +2_000 delta → REJECTED!
    const expChallengeRes = await app.request('/entrypoints/expensive/invoke', {
      method: 'POST',
      headers: { 'X-Payment-Protocol': 'mpp-session' },
    });
    expect(expChallengeRes.status).toBe(402);
    const expChallenge = Challenge.fromHeaders(expChallengeRes.headers);
    expect((expChallenge.request as any).minVoucherDelta).toBe('50000');

    const underpayVoucher = await activeSession.prepareVoucher(4_000n); // delta = 2_000 < 50_000!
    const underpayCred = Credential.from({
      challenge: expChallenge,
      payload: { action: 'voucher', voucher: underpayVoucher },
    });
    const rejectedRes = await app.request('/entrypoints/expensive/invoke', {
      method: 'POST',
      headers: { Authorization: Credential.serialize(underpayCred) },
    });
    // @solana/mpp throws plain Error on below-min-delta, which mppx maps to 402/500 Problem Details
    expect(rejectedRes.status).toBeGreaterThanOrEqual(400);
    // Watermark must remain unchanged at 2_000n
    expect((await sessionSys.store.getChannel(channelId))?.cumulative).toBe(2_000n);

    // 6. Pay the full +50_000 delta (cumulative = 52_000n) on the SAME channel → HTTP 200!
    const fullVoucher = await activeSession.signVoucher(52_000n);
    const fullCred = Credential.from({
      challenge: expChallenge,
      payload: { action: 'voucher', voucher: fullVoucher },
    });
    const okRes2 = await app.request('/entrypoints/expensive/invoke', {
      method: 'POST',
      headers: { Authorization: Credential.serialize(fullCred) },
    });
    expect(okRes2.status).toBe(200);
    expect((await sessionSys.store.getChannel(channelId))?.cumulative).toBe(52_000n);

    // 7. Server-side reserveDelivery + client POST /mpp/sessions/commit with signed voucher
    const directive = await sessionSys.reserveDelivery({
      sessionId: channelId,
      amountMicro: 10_000n,
      commitUrl: 'https://api.solenrich.com/mpp/sessions/commit',
    });
    expect(directive.sessionId).toBe(channelId);
    expect(directive.amount).toBe('10000');

    const commitVoucher = await activeSession.signVoucher(57_000n); // partial actual usage: 5_000 of 10_000 reserved
    const commitRes = await app.request('/mpp/sessions/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deliveryId: directive.deliveryId,
        voucher: commitVoucher,
      }),
    });
    expect(commitRes.status).toBe(200);
    const commitBody = await commitRes.json() as Record<string, any>;
    expect(commitBody.status).toBe('committed');
    expect(commitBody.amount).toBe('5000');
    expect(commitBody.cumulative).toBe('57000');
    expect((await sessionSys.store.getChannel(channelId))?.cumulative).toBe(57_000n);
  });
});
