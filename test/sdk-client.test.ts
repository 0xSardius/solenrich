/**
 * Milestone 2 + 3: Unified `solenrich` SDK unit tests.
 * Verifies 53-endpoint coverage, default-on TTL dedup cache, { fresh: true } bypass,
 * transient fresh-blockhash retry, SpendGuard caps, and Ed25519 provenance verification.
 */
import { describe, test, expect } from 'bun:test';
import { x402Client } from '@x402/core/client';
import { PRICING, FREE_ENDPOINTS } from '../src/config';
import { ProvenanceSigner, generateEd25519SeedBase64Url } from '../src/lib/provenance';
import {
  createSolEnrichClient,
  ENDPOINT_CACHE_TTL_SEC,
  SpendCapError,
  type FetchLike,
} from '../packages/solenrich/src/index';

function b64Json(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function makeChallenge(endpoint: string, amountMicro: string) {
  return {
    x402Version: 2,
    resource: {
      url: `https://api.solenrich.com/entrypoints/${endpoint}/invoke`,
      description: endpoint,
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
      },
    ],
  };
}

describe('solenrich SDK', () => {
  test('ENDPOINT_CACHE_TTL_SEC covers every paid and free endpoint in src/config.ts', () => {
    const expected = [...Object.keys(PRICING), ...FREE_ENDPOINTS].sort();
    const actual = Object.keys(ENDPOINT_CACHE_TTL_SEC).sort();
    expect(actual).toEqual(expected);
    // Stateful cursor / preflight endpoints must never cache by default
    expect(ENDPOINT_CACHE_TTL_SEC['check-alerts']).toBe(0);
    expect(ENDPOINT_CACHE_TTL_SEC['stonk-alerts']).toBe(0);
    expect(ENDPOINT_CACHE_TTL_SEC['stonk-launch-preflight']).toBe(0);
  });

  test('pays via x402, deduplicates repeat calls within TTL, honors { fresh: true }, and verifies Ed25519 provenance', async () => {
    const key = generateEd25519SeedBase64Url();
    const signer = new ProvenanceSigner({ privateKey: key.seedBase64Url });

    let nowMs = 1_000_000;
    let networkCalls = 0;
    let signCalls = 0;

    const mockClient = new x402Client();
    mockClient.register('solana:*', {
      scheme: 'exact',
      createPaymentPayload: async (v, reqs) => {
        signCalls++;
        return { x402Version: v, payload: { transaction: `tx-${signCalls}`, amount: reqs.amount } } as any;
      },
    });

    const baseFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      networkCalls++;

      if (req.url.endsWith('/.well-known/signing-key.json')) {
        return new Response(
          JSON.stringify({ issuer: 'https://api.solenrich.com', keys: [signer.publicKeyDoc] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const sig = req.headers.get('payment-signature') ?? req.headers.get('x-payment');
      if (!sig) {
        return new Response(JSON.stringify({ error: 'Payment Required' }), {
          status: 402,
          headers: {
            'content-type': 'application/json',
            'payment-required': b64Json(makeChallenge('due-diligence', '20000')),
          },
        });
      }

      const bodyBytes = Buffer.from(
        JSON.stringify({ status: 'succeeded', output: { verdict: 'SAFE', risk_score: 0.14 } }),
      );
      const settlementTx = '4nicjjDaFS8xZ6CrJFSxrrSkXw76MsiLk25TbBiL9BjxL2UUfrWYLskLTwPUv5Q66pzJoKu3isCu3wdbXftAT7Yd';
      const signed = signer.signResponse({
        endpoint: 'due-diligence',
        bodyBytes,
        degraded: false,
        settlementTx,
        paymentRail: 'x402-solana',
      });

      return new Response(bodyBytes, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'payment-response': b64Json({ success: true, transaction: settlementTx, network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }),
          'x-solenrich-receipt': signed.receiptHeader,
          'x-solenrich-signature': signed.signatureHeader,
        },
      });
    };

    const sol = await createSolEnrichClient({
      baseFetch,
      x402Client: mockClient,
      maxUsdPerCall: 0.05,
      maxUsdPerHour: 0.05,
      verifyProvenance: true,
      now: () => nowMs,
    });

    // Call 1: pays $0.02, verifies Ed25519 receipt
    const r1 = await sol.dueDiligence({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' });
    expect(r1.output.verdict).toBe('SAFE');
    expect(r1.cached).toBe(false);
    expect(r1.costUsd).toBe(0.02);
    expect(r1.provenance?.valid).toBe(true);
    expect(r1.provenance?.receipt?.endpoint).toBe('due-diligence');
    expect(signCalls).toBe(1);

    const callsAfterFirst = networkCalls;

    // Call 2 (10s later, same mint): served from local TTL cache — $0 spent, 0 network calls!
    nowMs += 10_000;
    const r2 = await sol.dueDiligence({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' });
    expect(r2.cached).toBe(true);
    expect(r2.costUsd).toBe(0);
    expect(r2.output.verdict).toBe('SAFE');
    expect(networkCalls).toBe(callsAfterFirst);
    expect(signCalls).toBe(1);

    // Call 3 ({ fresh: true }): bypasses cache and pays another $0.02 (total $0.04 <= $0.05)
    const r3 = await sol.dueDiligence({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' }, { fresh: true });
    expect(r3.cached).toBe(false);
    expect(r3.costUsd).toBe(0.02);
    expect(signCalls).toBe(2);
    expect(sol.spendSummary().spentLastHourUsd).toBe(0.04);

    // Call 4 ({ fresh: true }): $0.04 + $0.02 = $0.06 > $0.05 hourly cap → refused BEFORE signing!
    await expect(
      sol.dueDiligence({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' }, { fresh: true }),
    ).rejects.toBeInstanceOf(SpendCapError);
    expect(signCalls).toBe(2);
  });

  test('retries once with a fresh signature on transient transaction_simulation_failed without double-charging', async () => {
    let signCalls = 0;
    let paidAttempts = 0;

    const mockClient = new x402Client();
    mockClient.register('solana:*', {
      scheme: 'exact',
      createPaymentPayload: async (v, reqs) => {
        signCalls++;
        return { x402Version: v, payload: { transaction: `fresh-tx-${signCalls}`, amount: reqs.amount } } as any;
      },
    });

    const flakyFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const sig = req.headers.get('payment-signature') ?? req.headers.get('x-payment');
      if (!sig) {
        return new Response('{}', {
          status: 402,
          headers: { 'payment-required': b64Json(makeChallenge('enrich-token-light', '2000')) },
        });
      }
      paidAttempts++;
      if (paidAttempts === 1) {
        // First settlement attempt fails due to expired blockhash
        return new Response('{}', {
          status: 402,
          headers: {
            'payment-required': b64Json(makeChallenge('enrich-token-light', '2000')),
            'payment-response': b64Json({ success: false, errorReason: 'transaction_simulation_failed' }),
          },
        });
      }
      return new Response(JSON.stringify({ status: 'succeeded', output: { price_usd: 0.00002 } }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'payment-response': b64Json({ success: true, transaction: 'SolTxOk', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }),
        },
      });
    };

    const sol = await createSolEnrichClient({
      baseFetch: flakyFetch,
      x402Client: mockClient,
      maxTransientRetries: 1,
      cache: false,
    });

    const res = await sol.enrichTokenLight({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' });
    expect(res.status).toBe(200);
    expect(res.output.price_usd).toBe(0.00002);
    expect(signCalls).toBe(2); // initial + 1 fresh retry
    expect(sol.spendSummary().callsLastHour).toBe(1); // recorded ONLY once!
    expect(sol.spendSummary().spentLastHourUsd).toBe(0.002);
  });

  test('getMppSessionInfo and watchPositions stream typed SSE events cleanly', async () => {
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/mpp/sessions')) {
        return new Response(
          JSON.stringify({ enabled: true, protocol: 'mpp', method: 'solana', intent: 'session', cap_usd: 50 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/streams/position-watch')) {
        const sse = [
          'event: snapshot\nid: tick-1\ndata: {"type":"snapshot","tick":1}\n\n',
          'event: lp_pull\nid: tick-2\ndata: {"type":"lp_pull","tick":2,"summary":"LP down 30%"}\n\n',
          'event: done\ndata: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const sol = await createSolEnrichClient({ baseFetch: mockFetch });
    const info = await sol.getMppSessionInfo();
    expect(info.enabled).toBe(true);
    expect(info.method).toBe('solana');

    const events = [];
    for await (const ev of sol.watchPositions({ mints: ['DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'] })) {
      events.push(ev);
    }
    expect(events.map((e) => e.event)).toEqual(['snapshot', 'lp_pull', 'done']);
    expect(events[1].data.summary).toBe('LP down 30%');
    expect(events[2].data).toBe('[DONE]');
  });
});
