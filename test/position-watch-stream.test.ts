/**
 * Milestone 5 — Position Guard Metered SSE Stream tests.
 *
 * Verifies:
 *  - Zod input validation (1–10 mints, poll bounds, malformed JSON)
 *  - Pure alert diffing (verdict_flip, lp_pull, whale_exodus, quiet ticks)
 *  - Full end-to-end metered SSE integration with `@solana/mpp/client`'s
 *    `SseDecoder`, `MeteredSseSession`, `SessionConsumer`, and `HttpCommitTransport`
 *    against our real `createSolanaMppSessionSystem` + `/mpp/sessions/commit`
 *  - Per-caller concurrency caps (429) and zero-leak active counter teardown
 */
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { generateKeyPairSigner } from '@solana/kit';
import {
  ActiveSession,
  HttpCommitTransport,
  MeteredSseSession,
  SessionConsumer,
  SseDecoder,
} from '@solana/mpp/client';
import type { ChannelState } from '@solana/mpp/server';
import { Challenge, Credential } from 'mppx';
import { Cache } from '../src/cache';
import type { ExitSignalResult } from '../src/enrichers/exit-analyzer';
import { createSolanaMppSessionSystem } from '../src/lib/mpp-session';
import {
  createPositionWatchStream,
  diffPositionItem,
  POSITION_WATCH_OPEN_USD,
  type PositionSnapshotItem,
} from '../src/lib/position-watch-stream';

const MINT_A = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const MINT_B = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';

function makeExitResult(overrides: Partial<ExitSignalResult> = {}): ExitSignalResult {
  return {
    mint: MINT_A,
    symbol: 'BONK',
    name: 'Bonk',
    price_usd: 0.000025,
    liquidity_usd: 200_000,
    market_cap_usd: 1_500_000_000,
    price_change_h1_pct: 2.5,
    price_change_h24_pct: 5.0,
    buys_h1: 120,
    sells_h1: 90,
    exit_score: 0.2,
    verdict: 'HOLD',
    flags: [],
    metrics: {} as any,
    whales: {
      net_flow_direction: 'neutral',
      whale_count: 5,
      distributing_count: 0,
      accumulating_count: 1,
      total_sell_volume_usd: 0,
      total_buy_volume_usd: 25_000,
      lookback_hours: 24,
    },
    position: null,
    transfer_tax: null,
    reasoning: 'Stable tape and LP.',
    delta_window_minutes: 10,
    caveats: [],
    last_updated: new Date().toISOString(),
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PositionSnapshotItem> = {}): PositionSnapshotItem {
  return {
    mint: MINT_A,
    symbol: 'BONK',
    price_usd: 0.000025,
    liquidity_usd: 200_000,
    exit_score: 0.2,
    verdict: 'HOLD',
    flags: [],
    whales_direction: 'neutral',
    whales_distributing_count: 0,
    unrealized_pnl_pct: null,
    net_pnl_after_exit_tax_pct: null,
    reasoning: 'Stable',
    ...overrides,
  };
}

describe('diffPositionItem (Position Guard alert engine)', () => {
  const thresholds = { lp_pull_pct: 15, exit_score_alert: 0.6 };

  test('returns no alerts on quiet ticks', () => {
    const prev = makeSnapshot();
    const curr = makeSnapshot({ price_usd: 0.0000248, liquidity_usd: 195_000, exit_score: 0.24 });
    expect(diffPositionItem(prev, curr, thresholds)).toEqual([]);
  });

  test('fires verdict_flip, lp_pull, and whale_exodus on rapid deterioration', () => {
    const prev = makeSnapshot();
    const curr = makeSnapshot({
      liquidity_usd: 110_000, // 45% drop
      exit_score: 0.82,
      verdict: 'EXIT',
      whales_direction: 'distributing',
      whales_distributing_count: 3,
    });
    const alerts = diffPositionItem(prev, curr, thresholds);
    expect(alerts.map((a) => a.type)).toEqual(['verdict_flip', 'lp_pull', 'whale_exodus']);
    expect(alerts.every((a) => a.severity === 'critical')).toBe(true);
    expect(alerts[1].metrics.lp_drop_pct).toBe(45);
  });

  test('fires verdict_flip when exit_score crosses exit_score_alert even without verdict enum change', () => {
    const prev = makeSnapshot({ verdict: 'DERISK', exit_score: 0.55 });
    const curr = makeSnapshot({ verdict: 'DERISK', exit_score: 0.65 });
    const alerts = diffPositionItem(prev, curr, thresholds);
    expect(alerts.length).toBe(1);
    expect(alerts[0].type).toBe('verdict_flip');
  });
});

describe('POST /streams/position-watch (metered SSE + Solana MPP)', () => {
  test('validates input bounds cleanly with HTTP 400', async () => {
    const stream = createPositionWatchStream({
      analyzer: { analyze: async () => makeExitResult() },
      getSessionSystem: () => null,
      pollIntervalMsOverride: 5,
    });
    const app = new Hono();
    app.post('/streams/position-watch', (c) => stream.handler(c));

    const badJson = await app.request('/streams/position-watch', {
      method: 'POST',
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);

    const emptyMints = await app.request('/streams/position-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mints: [] }),
    });
    expect(emptyMints.status).toBe(400);

    const badMint = await app.request('/streams/position-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mints: ['not-a-valid-mint!'] }),
    });
    expect(badMint.status).toBe(400);

    const fastPoll = await app.request('/streams/position-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mints: [MINT_A], poll_interval_sec: 5 }),
    });
    expect(fastPoll.status).toBe(400);
    expect(stream.activeTotal()).toBe(0);
  });

  test('streams metered SSE end-to-end and commits exact usage with @solana/mpp MeteredSseSession', async () => {
    const cache = new Cache();
    const recipient = '85qK21d8b5Q4zW8N1fV2R4M9tK7xP3yJ6cL9mH2vA1bC';
    const sessionSys = await createSolanaMppSessionSystem({
      secretKey: 'test-position-watch-secret-key-at-least-32-bytes',
      recipient,
      network: 'mainnet',
      capUsd: 25,
      rpcUrl: 'http://127.0.0.1:1',
      cache,
    });

    // Simulate 3 poll ticks:
    //  tick 1: healthy baseline
    //  tick 2: LP pulled 40% + verdict EXIT + whales distributing
    //  tick 3: unchanged (quiet heartbeat)
    let callNum = 0;
    const stream = createPositionWatchStream({
      analyzer: {
        async analyze(mint) {
          callNum += 1;
          if (callNum === 1) return makeExitResult({ mint });
          if (callNum === 2) {
            return makeExitResult({
              mint,
              liquidity_usd: 120_000,
              exit_score: 0.85,
              verdict: 'EXIT',
              whales: {
                net_flow_direction: 'distributing',
                whale_count: 5,
                distributing_count: 3,
                accumulating_count: 0,
                total_sell_volume_usd: 90_000,
                total_buy_volume_usd: 0,
                lookback_hours: 24,
              },
            });
          }
          return makeExitResult({
            mint,
            liquidity_usd: 120_000,
            exit_score: 85,
            verdict: 'EXIT',
            whales: {
              net_flow_direction: 'distributing',
              whale_count: 5,
              distributing_count: 3,
              accumulating_count: 0,
              total_sell_volume_usd: 90_000,
              total_buy_volume_usd: 0,
              lookback_hours: 24,
            },
          });
        },
      },
      getSessionSystem: () => sessionSys,
      commitUrl: 'http://solenrich.test/mpp/sessions/commit',
      pollIntervalMsOverride: 5,
    });

    const app = new Hono();
    const streamMppMw = sessionSys.middlewareFor('position-watch-stream', POSITION_WATCH_OPEN_USD, {
      requireSession: true,
    });
    app.get('/streams/position-watch', (c) => c.json(stream.discoveryDoc()));
    app.use('/streams/position-watch', async (c, next) => {
      if (c.req.method !== 'POST') return next();
      return streamMppMw(c, next);
    });
    app.post('/streams/position-watch', (c) => stream.handler(c));
    app.post('/mpp/sessions/commit', (c) => sessionSys.routes.commit(c.req.raw));

    // 1. Discovery GET is free
    const disc = await app.request('/streams/position-watch');
    expect(disc.status).toBe(200);
    const discBody = await disc.json() as Record<string, any>;
    expect(discBody.stream).toBe('position-watch');
    expect(discBody.payment.enabled).toBe(true);

    // 2. Unpaid POST returns HTTP 402 Solana session challenge even without X-Payment-Protocol
    const unpaid = await app.request('/streams/position-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mints: [MINT_A], max_ticks: 3 }),
    });
    expect(unpaid.status).toBe(402);
    const challenge = Challenge.fromHeaders(unpaid.headers);
    expect(challenge.method).toBe('solana');
    expect(challenge.intent).toBe('session');
    expect((challenge.request as any).minVoucherDelta).toBe('2000');

    // 3. Seed an open channel and sign the opening $0.002 voucher
    const clientSigner = await generateKeyPairSigner();
    const channelId = 'ChWatch111111111111111111111111111111111111';
    const seedChannel: ChannelState = {
      authorizedSigner: clientSigner.address,
      channelId,
      committedDeliveries: [],
      cumulative: 0n,
      deposit: 500_000n,
      mode: 'push',
      nextDeliverySequence: 0n,
      openSignature: '5OpenSigWatch11111111111111111111111111111111111111111111111111',
      operator: clientSigner.address,
      pendingDeliveries: [],
      sealed: false,
    };
    await sessionSys.store.updateChannel(channelId, () => seedChannel);

    const activeSession = new ActiveSession(channelId, clientSigner);
    const openVoucher = await activeSession.signVoucher(2_000n);
    const openCred = Credential.from({
      challenge,
      payload: { action: 'voucher', voucher: openVoucher },
    });

    // 4. Connect to the metered SSE stream with the signed opening voucher
    const sseRes = await app.request('/streams/position-watch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: Credential.serialize(openCred),
      },
      body: JSON.stringify({ mints: [MINT_A], max_ticks: 3 }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    // 5. Decode every SSE event using official @solana/mpp/client SseDecoder + MeteredSseSession!
    const transport = new HttpCommitTransport({
      commitUrl: 'http://solenrich.test/mpp/sessions/commit',
      fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    });
    const consumer = new SessionConsumer({ session: activeSession, transport });
    const sseSession = new MeteredSseSession(consumer);
    const decoder = new SseDecoder();

    const receivedTypes: string[] = [];
    const reader = sseRes.body!.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const rawEv of decoder.pushChunk(value)) {
        const parsed = sseSession.acceptEvent(rawEv, (d) => JSON.parse(d));
        if (parsed.type === 'message') {
          receivedTypes.push((parsed.data as any).type);
        }
      }
    }
    for (const rawEv of decoder.finish()) {
      const parsed = sseSession.acceptEvent(rawEv, (d) => JSON.parse(d));
      if (parsed.type === 'message') {
        receivedTypes.push((parsed.data as any).type);
      }
    }

    expect(receivedTypes).toEqual([
      'snapshot',
      'verdict_flip',
      'lp_pull',
      'whale_exodus',
      'heartbeat',
    ]);
    expect(sseSession.isDone).toBe(true);
    expect(sseSession.directive?.sessionId).toBe(channelId);
    expect(sseSession.usage?.amount).toBe('2000'); // 2 additional ticks × 1_000 micro-USDC

    // 6. Commit the metered stream usage via official MeteredSseSession.ack() → POST /mpp/sessions/commit!
    const commitReceipt = await sseSession.ack();
    expect(commitReceipt.status).toBe('committed');
    expect(commitReceipt.amount).toBe('2000');
    expect(commitReceipt.cumulative).toBe('4000'); // 2_000 open + 2_000 metered ticks
    expect((await sessionSys.store.getChannel(channelId))?.cumulative).toBe(4_000n);
    expect(stream.activeTotal()).toBe(0);
  });

  test('enforces maxPerCaller concurrency limit (429) and cleans up on cancel', async () => {
    const stream = createPositionWatchStream({
      analyzer: { analyze: async (mint) => makeExitResult({ mint }) },
      getSessionSystem: () => null,
      pollIntervalMsOverride: 500,
      maxPerCaller: 1,
    });
    const app = new Hono();
    app.post('/streams/position-watch', (c) => stream.handler(c));

    const res1 = await app.request('/streams/position-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mints: [MINT_A, MINT_B], max_ticks: 5 }),
    });
    expect(res1.status).toBe(200);
    expect(stream.activeTotal()).toBe(1);

    const res2 = await app.request('/streams/position-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mints: [MINT_A], max_ticks: 5 }),
    });
    expect(res2.status).toBe(429);

    // Cancel stream 1 and verify counter drops back to 0 immediately
    await res1.body!.cancel();
    expect(stream.activeTotal()).toBe(0);
  });
});
