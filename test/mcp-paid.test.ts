/**
 * Paid MCP tests: remote /mcp x402 + MPP passthrough, structured 402 challenges,
 * @x402/fetch auto-pay compatibility, batch cap, CORS headers, and local SpendGuard.
 * All in-process with fake fetchers — zero network calls, zero USDC spent.
 */
import { describe, test, expect } from 'bun:test';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { app } from '../src/lib/agent';
import { dispatchMcpHttp, MAX_MCP_BATCH } from '../src/lib/mcp-http';
import {
  SpendGuard,
  SpendCapError,
  createSpendCappedFetch,
  decodeBase58,
  decodeSolanaSecretKey,
  extractPaymentQuote,
} from '../src/lib/mcp-payer';
import type { McpFetcher } from '../src/mcp-tools';

function b64Json(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function make402Challenge(endpoint: string, amountMicro: string) {
  return {
    x402Version: 2,
    resource: {
      url: `https://api.solenrich.com/entrypoints/${endpoint}/invoke`,
      description: `SolEnrich ${endpoint}`,
      mimeType: 'application/json',
    },
    accepts: [
      {
        scheme: 'exact',
        network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        amount: amountMicro,
        asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        payTo: '66Qvhr1xnwqbCT36KfHfZF1JpoWdmCQ3uFYTN335CGXe',
        maxTimeoutSeconds: 60,
        extra: { feePayer: 'FeePayer11111111111111111111111111111111111' },
      },
      {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: amountMicro,
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0x1111111111111111111111111111111111111111',
        maxTimeoutSeconds: 60,
      },
    ],
  };
}

function makeFakePaywallFetcher(): {
  fetcher: McpFetcher;
  calls: Array<{ url: string; headers: Record<string, string>; body: any }>;
} {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const fetcher: McpFetcher = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = req.url;
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const rawBody = await req.text();
    const body = rawBody ? JSON.parse(rawBody) : null;
    calls.push({ url, headers, body });

    const key = url.split('/entrypoints/')[1]?.split('/')[0] ?? 'unknown';

    // Free endpoint
    if (key === 'stonk-pairs') {
      return new Response(JSON.stringify({ status: 'succeeded', output: { briefing: 'Free pairs list' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const priceMicro = key === 'due-diligence' ? '20000' : key === 'enrich-wallet-full' ? '5000' : '2000';
    const challenge = make402Challenge(key, priceMicro);
    const sig = headers['payment-signature'] ?? headers['x-payment'];
    const auth = headers['authorization'];

    if (!sig && !auth?.startsWith('Payment ')) {
      return new Response(JSON.stringify({ error: 'Payment Required' }), {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'payment-required': b64Json(challenge),
        },
      });
    }

    if (sig === 'BAD_SIG') {
      return new Response(JSON.stringify({ error: 'Settlement refused' }), {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'payment-required': b64Json(challenge),
          'payment-response': b64Json({ success: false, errorReason: 'insufficient_funds' }),
        },
      });
    }

    const receipt = {
      success: true,
      transaction: '5xFakeSolanaTxSig111111111111111111111111111111111111111111',
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    };
    const isJson = body?.input?.format === 'json';
    const output = isJson
      ? { verdict: 'SAFE', risk_score: 0.12 }
      : { briefing: `VERDICT: SAFE for ${key}` };

    return new Response(JSON.stringify({ status: 'succeeded', output }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'payment-response': b64Json(receipt),
      },
    });
  };
  return { fetcher, calls };
}

describe('Remote /mcp paid flow (HTTP x402 + MCP-native _meta + MPP)', () => {
  test('unpaid single tools/call returns HTTP 402 + Payment-Required header + structuredContent', async () => {
    const { fetcher } = makeFakePaywallFetcher();
    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'due_diligence', arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } },
      },
      { fetcher, baseUrl: 'https://api.solenrich.com' },
    );

    expect(out.status).toBe(402);
    expect(out.headers?.['payment-required']).toBeTruthy();

    const body = out.body as any;
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe(1);
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.x402Version).toBe(2);
    expect(body.result.structuredContent.accepts).toHaveLength(2);
    expect(body.result.structuredContent.accepts[0].amount).toBe('20000');
    expect(body.accepts).toHaveLength(2);
    expect(body.result.content[0].text).toContain('$0.0200 USDC');
  });

  test('paid single tools/call with Payment-Signature settles and returns Payment-Response header + _meta receipt', async () => {
    const { fetcher, calls } = makeFakePaywallFetcher();
    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'due_diligence', arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } },
      },
      {
        fetcher,
        baseUrl: 'https://api.solenrich.com',
        headers: { 'payment-signature': 'VALID_V2_SIG', 'user-agent': 'audace-agent/1.0' },
      },
    );

    expect(out.status).toBe(200);
    expect(out.headers?.['payment-response']).toBeTruthy();
    expect(calls[0].headers['payment-signature']).toBe('VALID_V2_SIG');
    expect(calls[0].headers['user-agent']).toBe('audace-agent/1.0');

    const body = out.body as any;
    expect(body.result.content[0].text).toBe('VERDICT: SAFE for due-diligence');
    expect(body.result._meta['x402/payment-response'].success).toBe(true);
    expect(body.result._meta['x402/payment-response'].transaction).toContain('5xFakeSolanaTxSig');
  });

  test('standard @x402/fetch client auto-pays POST /mcp on the first try', async () => {
    const { fetcher: paywallFetcher } = makeFakePaywallFetcher();

    // Wire a mock HTTP endpoint around dispatchMcpHttp, as app.post('/mcp') does.
    const mcpTransportFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const reqHeaders: Record<string, string> = {};
      for (const h of ['payment-signature', 'x-payment', 'authorization']) {
        const v = req.headers.get(h);
        if (v) reqHeaders[h] = v;
      }
      const parsed = await req.json();
      const out = await dispatchMcpHttp(parsed, {
        fetcher: paywallFetcher,
        baseUrl: 'https://api.solenrich.com',
        headers: reqHeaders,
      });
      return new Response(out.body ? JSON.stringify(out.body) : null, {
        status: out.status,
        headers: { 'content-type': 'application/json', ...(out.headers ?? {}) },
      });
    }) as typeof fetch;

    const client = new x402Client();
    let signedCount = 0;
    client.register('solana:*', {
      scheme: 'exact',
      createPaymentPayload: async (x402Version, reqs) => {
        signedCount++;
        return {
          x402Version,
          payload: { transaction: 'mock-signed-tx', amount: reqs.amount },
        } as any;
      },
    });

    const paidFetch = wrapFetchWithPayment(mcpTransportFetch, client);
    const res = await paidFetch('https://api.solenrich.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'enrich_wallet', arguments: { address: 'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg', depth: 'full' } },
      }),
    });

    expect(signedCount).toBe(1);
    expect(res.status).toBe(200);
    expect(res.headers.get('payment-response')).toBeTruthy();
    const json = (await res.json()) as any;
    expect(json.result.content[0].text).toBe('VERDICT: SAFE for enrich-wallet-full');
    expect(json.result._meta['x402/payment-response'].success).toBe(true);
  });

  test('MCP-native _meta["x402/payment"] and _meta["solenrich/format"]="json" work without HTTP payment headers', async () => {
    const { fetcher, calls } = makeFakePaywallFetcher();
    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'due_diligence',
          arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
          _meta: {
            'x402/payment': { x402Version: 2, payload: { transaction: 'meta-tx' } },
            'solenrich/format': 'json',
          },
        },
      },
      { fetcher, baseUrl: 'https://api.solenrich.com', paymentMode: 'jsonrpc' },
    );

    expect(out.status).toBe(200);
    expect(calls[0].headers['payment-signature']).toBeTruthy();
    expect(calls[0].body.input.format).toBe('json');
    const body = out.body as any;
    expect(JSON.parse(body.result.content[0].text)).toEqual({ verdict: 'SAFE', risk_score: 0.12 });
  });

  test('paymentMode="jsonrpc" returns HTTP 200 with isError + structuredContent on unpaid call', async () => {
    const { fetcher } = makeFakePaywallFetcher();
    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'due_diligence', arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } },
      },
      { fetcher, paymentMode: 'jsonrpc' },
    );

    expect(out.status).toBe(200);
    const body = out.body as any;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.accepts[0].amount).toBe('20000');
  });

  test('MPP Authorization: Payment header forwards and settles', async () => {
    const { fetcher, calls } = makeFakePaywallFetcher();
    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'due_diligence', arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } },
      },
      { fetcher, headers: { authorization: 'Payment mpp-token-abc' } },
    );
    expect(out.status).toBe(200);
    expect(calls[0].headers['authorization']).toBe('Payment mpp-token-abc');
  });

  test('forwards Ed25519 provenance headers and MPP Payment-Receipt in HTTP headers and result._meta', async () => {
    const provReceipt = {
      v: 1,
      issuer: 'https://api.solenrich.com',
      kid: 'solenrich-ed25519-2026-01',
      endpoint: 'due-diligence',
      captured_at: '2026-12-08T20:00:00.000Z',
      degraded: false,
      payload_sha256: 'deadbeef',
      settlement_tx: null,
      payment_rail: 'mpp-session',
    };
    const provReceiptB64Url = Buffer.from(JSON.stringify(provReceipt), 'utf8').toString('base64url');
    const provSigB64Url = Buffer.from('fake-64-byte-ed25519-signature-placeholder-for-unit-test-12345678').toString('base64url');
    const mppReceipt = { method: 'solana', status: 'success', reference: 'channel-abc' };
    const mppReceiptB64Url = Buffer.from(JSON.stringify(mppReceipt), 'utf8').toString('base64url');

    const fetcher: McpFetcher = async () =>
      new Response(JSON.stringify({ status: 'succeeded', output: { briefing: 'VERDICT: SAFE' } }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'payment-receipt': mppReceiptB64Url,
          'x-solenrich-receipt': provReceiptB64Url,
          'x-solenrich-signature': provSigB64Url,
        },
      });

    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/call',
        params: { name: 'due_diligence', arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } },
      },
      { fetcher, headers: { authorization: 'Payment mpp-session-token' } },
    );

    expect(out.status).toBe(200);
    expect(out.headers?.['payment-receipt']).toBe(mppReceiptB64Url);
    expect(out.headers?.['x-solenrich-receipt']).toBe(provReceiptB64Url);
    expect(out.headers?.['x-solenrich-signature']).toBe(provSigB64Url);

    const body = out.body as any;
    expect(body.result._meta['mpp/payment-receipt']).toEqual(mppReceipt);
    expect(body.result._meta['solenrich/provenance'].receipt).toEqual(provReceipt);
    expect(body.result._meta['solenrich/provenance'].receipt_b64url).toBe(provReceiptB64Url);
    expect(body.result._meta['solenrich/provenance'].signature_b64url).toBe(provSigB64Url);
    expect(body.result._meta['solenrich/provenance'].verify_url).toBe(
      `https://www.solenrich.com/verify#receipt=${encodeURIComponent(provReceiptB64Url)}&sig=${encodeURIComponent(provSigB64Url)}`,
    );
  });

  test('refused settlement propagates payment-response errorReason on HTTP 402', async () => {
    const { fetcher } = makeFakePaywallFetcher();
    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'due_diligence', arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } },
      },
      { fetcher, headers: { 'payment-signature': 'BAD_SIG' } },
    );

    expect(out.status).toBe(402);
    expect(out.headers?.['payment-response']).toBeTruthy();
    expect((out.body as any).result.content[0].text).toContain('insufficient_funds');
  });

  test('invalid tool arguments fail with -32602 BEFORE hitting the paywall', async () => {
    const { fetcher, calls } = makeFakePaywallFetcher();
    const out = await dispatchMcpHttp(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'due_diligence', arguments: {} },
      },
      { fetcher },
    );
    expect(out.status).toBe(200);
    expect((out.body as any).error.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  test('batch size cap rejects > MAX_MCP_BATCH and batch unpaid calls return HTTP 200 per-item challenges', async () => {
    const { fetcher } = makeFakePaywallFetcher();
    const oversized = Array.from({ length: MAX_MCP_BATCH + 1 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i,
      method: 'ping',
    }));
    const rejected = await dispatchMcpHttp(oversized, { fetcher });
    expect(rejected.status).toBe(200);
    expect((rejected.body as any).error.code).toBe(-32600);

    const mixed = await dispatchMcpHttp(
      [
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'due_diligence', arguments: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } } },
      ],
      { fetcher },
    );
    expect(mixed.status).toBe(200);
    const arr = mixed.body as any[];
    expect(arr[0].result).toEqual({});
    expect(arr[1].result.isError).toBe(true);
    expect(arr[1].result.structuredContent.accepts[0].amount).toBe('20000');
  });

  test('OPTIONS /mcp CORS allows x402 payment headers and exposes receipt headers', async () => {
    const res = await app.fetch(new Request('http://localhost/mcp', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://example.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, payment-signature, x-payment',
      },
    }));
    const allow = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    const expose = (res.headers.get('access-control-expose-headers') ?? '').toLowerCase();
    expect(allow).toContain('payment-signature');
    expect(allow).toContain('x-payment');
    expect(allow).toContain('authorization');
    expect(expose).toContain('payment-required');
    expect(expose).toContain('payment-response');
  });
});

describe('Local MCP payer: key decoding, SpendGuard, and spend-capped fetch', () => {
  test('decodeBase58 and decodeSolanaSecretKey parse base58 and 64-byte JSON arrays', () => {
    // 1111 in base58 = four zero bytes; 32 '1's = System Program (32 zero bytes)
    expect([...decodeBase58('1111')]).toEqual([0, 0, 0, 0]);
    expect(decodeBase58('11111111111111111111111111111111').length).toBe(32);
    // Known Solana base58 pubkey (BONK mint) decodes to 32 bytes
    expect(decodeBase58('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263').length).toBe(32);
    const raw64 = Array.from({ length: 64 }, (_, i) => i);
    expect([...decodeSolanaSecretKey(JSON.stringify(raw64))]).toEqual(raw64);
    expect(() => decodeSolanaSecretKey('[1,2,3]')).toThrow();
    expect(() => decodeBase58('0OIl')).toThrow();
  });

  test('SpendGuard enforces per-call cap, rolling hourly cap, window expiry, and dry-run', () => {
    let nowMs = 1_000_000;
    const guard = new SpendGuard({
      maxPerCallUsd: 0.05,
      maxPerHourUsd: 0.10,
      now: () => nowMs,
    });

    // Over per-call cap ($0.08 > $0.05)
    const tooBig = guard.check(80_000n, 'trenches-scan');
    expect(tooBig.allowed).toBe(false);
    expect(tooBig.reason).toContain('per-call cap');

    // Two $0.05 calls fit in $0.10/hr
    expect(guard.check(50_000n, 'smart-money-trenches').allowed).toBe(true);
    guard.record(50_000n, 'smart-money-trenches');
    expect(guard.check(50_000n, 'smart-money-trenches').allowed).toBe(true);
    guard.record(50_000n, 'smart-money-trenches');

    // Third $0.01 call exceeds $0.10/hr
    const overHour = guard.check(10_000n, 'copy-trade-signals');
    expect(overHour.allowed).toBe(false);
    expect(overHour.reason).toContain('hourly cap');

    // Advance past 1 hour → budget resets
    nowMs += 60 * 60 * 1000 + 1;
    expect(guard.check(50_000n, 'smart-money-trenches').allowed).toBe(true);

    // Dry-run never allows signing
    const dryGuard = new SpendGuard({ dryRun: true });
    const dryRes = dryGuard.check(1_000n, 'parse-transaction');
    expect(dryRes.allowed).toBe(false);
    expect(dryRes.reason).toContain('[dry-run]');
  });

  test('extractPaymentQuote prefers matching network prefix and handles v2 header', async () => {
    const challenge = make402Challenge('due-diligence', '20000');
    const res = new Response('{}', {
      status: 402,
      headers: { 'payment-required': b64Json(challenge) },
    });
    const sol = await extractPaymentQuote(res, ['solana', 'eip155:8453']);
    expect(sol?.network).toContain('solana:');
    expect(sol?.microUsdc).toBe(20_000n);
    expect(sol?.usd).toBe(0.02);

    const base = await extractPaymentQuote(res, ['eip155:8453']);
    expect(base?.network).toBe('eip155:8453');
  });

  test('createSpendCappedFetch replays initial 402 without extra round-trip, records spend, and blocks over-cap before signing', async () => {
    const { fetcher: baseFetch, calls } = makeFakePaywallFetcher();
    let signCalls = 0;
    const client = new x402Client();
    client.register('solana:*', {
      scheme: 'exact',
      createPaymentPayload: async (v, reqs) => {
        signCalls++;
        return { x402Version: v, payload: { transaction: 'signed', amount: reqs.amount } } as any;
      },
    });

    const spendEvents: Array<{ endpoint: string; usd: number }> = [];
    const guard = new SpendGuard({ maxPerCallUsd: 0.02, maxPerHourUsd: 0.03 });
    const capped = createSpendCappedFetch(baseFetch, client, guard, {
      onSpend: (e) => spendEvents.push({ endpoint: e.endpoint, usd: e.usd }),
    });

    // 1. Free endpoint: 1 call, 0 signs, $0 spent
    const freeRes = await capped('https://api.solenrich.com/entrypoints/stonk-pairs/invoke', {
      method: 'POST',
      body: JSON.stringify({ input: {} }),
    });
    expect(freeRes.status).toBe(200);
    expect(signCalls).toBe(0);
    expect(calls).toHaveLength(1);

    // 2. Paid $0.02 endpoint: only 2 network calls (402 + signed retry), 1 sign, recorded
    const paidRes = await capped('https://api.solenrich.com/entrypoints/due-diligence/invoke', {
      method: 'POST',
      body: JSON.stringify({ input: { mint: 'BONK' } }),
    });
    expect(paidRes.status).toBe(200);
    expect(signCalls).toBe(1);
    expect(calls).toHaveLength(3); // 1 free + 2 for paid (no duplicate 402!)
    expect(spendEvents).toEqual([{ endpoint: 'due-diligence', usd: 0.02 }]);
    expect(guard.summary().spentLastHourUsd).toBe(0.02);

    // 3. Second $0.02 call would reach $0.04 > $0.03 hourly cap → rejected BEFORE signing
    await expect(
      capped('https://api.solenrich.com/entrypoints/due-diligence/invoke', {
        method: 'POST',
        body: JSON.stringify({ input: { mint: 'BONK' } }),
      }),
    ).rejects.toBeInstanceOf(SpendCapError);
    expect(signCalls).toBe(1); // still 1 — never signed!
  });

  test('createSpendCappedFetch fails closed when 402 has no readable price', async () => {
    let signCalls = 0;
    const client = new x402Client();
    client.register('solana:*', {
      scheme: 'exact',
      createPaymentPayload: async () => {
        signCalls++;
        return {} as any;
      },
    });
    const bad402Fetch: McpFetcher = async () => new Response('Payment Required', { status: 402 });
    const capped = createSpendCappedFetch(bad402Fetch, client, new SpendGuard());

    await expect(
      capped('https://api.solenrich.com/entrypoints/due-diligence/invoke', { method: 'POST' }),
    ).rejects.toBeInstanceOf(SpendCapError);
    expect(signCalls).toBe(0);
  });
});
