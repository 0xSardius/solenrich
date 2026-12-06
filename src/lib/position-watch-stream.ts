/**
 * Milestone 5 — Position Guard Metered SSE Stream (`POST /streams/position-watch`).
 *
 * Watches 1–10 held Solana token mints on a metered Solana MPP session stream,
 * reusing `ExitSignalAnalyzer` (market tape + LP delta + whale distribution +
 * Token-2022 exit tax) to emit typed SSE events:
 *   - `metering`     — `@solana/mpp` MeteringDirective for client `MeteredSseSession`
 *   - `snapshot`     — Initial baseline state across all watched mints (tick 1)
 *   - `verdict_flip` — Exit verdict changed or exit_score crossed alert threshold
 *   - `lp_pull`      — Pool liquidity dropped >= `thresholds.lp_pull_pct`
 *   - `whale_exodus` — Top-holder flow flipped to distributing or distributing count rose
 *   - `heartbeat`    — Quiet tick summary with live prices, LP, and verdicts
 *   - `usage`        — Running `@solana/mpp` MeteringUsage (`{ deliveryId, amount }`)
 *   - `done`         — Terminal `[DONE]` marker so `MeteredSseSession.ack()` commits exact usage
 *
 * Strict resource bounds (Bun/Railway safe):
 *   - Max 2 concurrent streams per channel/caller, max 50 total streams
 *   - Hard max duration (30 min) + bounded `max_ticks`
 *   - Cleans up timers & counters on client abort, cancel, error, or completion
 */
import type { Context } from 'hono';
import { z } from 'zod';
import type { ExitSignalResult } from '../enrichers/exit-analyzer';
import type { ExitVerdict } from '../enrichers/exit-score';
import { extractClientIp } from './security';
import {
  extractSessionChannelId,
  type MeteringDirectiveDoc,
  type SolanaMppSessionSystem,
} from './mpp-session';

const SOLANA_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const POSITION_WATCH_OPEN_USD = '0.002';
export const POSITION_WATCH_TICK_MICRO = 1_000n; // $0.001 USDC per poll tick after tick 1
export const POSITION_WATCH_DEFAULT_POLL_SEC = 30;
export const POSITION_WATCH_MIN_POLL_SEC = 15;
export const POSITION_WATCH_MAX_POLL_SEC = 300;
export const POSITION_WATCH_DEFAULT_MAX_TICKS = 60;
export const POSITION_WATCH_MAX_TICKS = 240;
export const POSITION_WATCH_MAX_DURATION_MS = 30 * 60 * 1000;
export const POSITION_WATCH_MAX_PER_CALLER = 2;
export const POSITION_WATCH_MAX_TOTAL = 50;

export const positionWatchInputSchema = z.object({
  mints: z
    .array(z.string().regex(SOLANA_MINT_RE, 'Invalid Solana mint address'))
    .min(1, 'At least 1 mint is required')
    .max(10, 'At most 10 mints per stream'),
  entry_prices: z.record(z.string(), z.number().positive()).optional(),
  poll_interval_sec: z
    .number()
    .int()
    .min(POSITION_WATCH_MIN_POLL_SEC)
    .max(POSITION_WATCH_MAX_POLL_SEC)
    .optional(),
  max_ticks: z
    .number()
    .int()
    .min(1)
    .max(POSITION_WATCH_MAX_TICKS)
    .optional(),
  thresholds: z
    .object({
      lp_pull_pct: z.number().min(1).max(95).optional(),
      exit_score_alert: z.number().min(0.05).max(1).optional(),
    })
    .optional(),
});

export type PositionWatchInput = z.infer<typeof positionWatchInputSchema>;

export interface PositionSnapshotItem {
  mint: string;
  symbol: string | null;
  price_usd: number | null;
  liquidity_usd: number | null;
  exit_score: number;
  verdict: ExitVerdict;
  flags: string[];
  whales_direction: 'accumulating' | 'distributing' | 'neutral' | 'unknown';
  whales_distributing_count: number;
  unrealized_pnl_pct: number | null;
  net_pnl_after_exit_tax_pct: number | null;
  reasoning: string;
}

export interface PositionWatchThresholds {
  lp_pull_pct: number;
  exit_score_alert: number;
}

export interface PositionAlertEvent {
  type: 'verdict_flip' | 'lp_pull' | 'whale_exodus';
  mint: string;
  symbol: string | null;
  severity: 'warn' | 'critical';
  summary: string;
  current: PositionSnapshotItem;
  previous: PositionSnapshotItem;
  metrics: Record<string, number | string | null>;
}

export function toSnapshotItem(result: ExitSignalResult): PositionSnapshotItem {
  return {
    mint: result.mint,
    symbol: result.symbol,
    price_usd: result.price_usd,
    liquidity_usd: result.liquidity_usd,
    exit_score: result.exit_score,
    verdict: result.verdict,
    flags: result.flags,
    whales_direction: result.whales?.net_flow_direction ?? 'unknown',
    whales_distributing_count: result.whales?.distributing_count ?? 0,
    unrealized_pnl_pct: result.position?.unrealized_pnl_pct ?? null,
    net_pnl_after_exit_tax_pct: result.position?.net_pnl_after_exit_tax_pct ?? null,
    reasoning: result.reasoning,
  };
}

const VERDICT_RANK: Record<ExitVerdict, number> = {
  INSUFFICIENT_DATA: 0,
  HOLD: 1,
  DERISK: 2,
  EXIT: 3,
};

/**
 * Pure diff engine comparing a token's previous tick snapshot against the new
 * tick snapshot and returning zero or more structured Position Guard alerts.
 */
export function diffPositionItem(
  prev: PositionSnapshotItem,
  curr: PositionSnapshotItem,
  thresholds: PositionWatchThresholds,
): PositionAlertEvent[] {
  const alerts: PositionAlertEvent[] = [];
  const label = curr.symbol ? `${curr.symbol} (${curr.mint.slice(0, 6)}…)` : curr.mint.slice(0, 8);

  // 1. Verdict flip OR crossing exit_score alert threshold (0..1 scale)
  const verdictChanged = prev.verdict !== curr.verdict;
  const crossedScore = prev.exit_score < thresholds.exit_score_alert && curr.exit_score >= thresholds.exit_score_alert;
  if (verdictChanged || crossedScore) {
    const escalated = VERDICT_RANK[curr.verdict] > VERDICT_RANK[prev.verdict] || curr.verdict === 'EXIT';
    alerts.push({
      type: 'verdict_flip',
      mint: curr.mint,
      symbol: curr.symbol,
      severity: curr.verdict === 'EXIT' || curr.exit_score >= 0.75 ? 'critical' : 'warn',
      summary: verdictChanged
        ? `${label} verdict ${prev.verdict} → ${curr.verdict} (exit score ${prev.exit_score} → ${curr.exit_score})`
        : `${label} exit score crossed ${thresholds.exit_score_alert} (${prev.exit_score} → ${curr.exit_score}, ${curr.verdict})`,
      current: curr,
      previous: prev,
      metrics: {
        prev_verdict: prev.verdict,
        curr_verdict: curr.verdict,
        prev_exit_score: prev.exit_score,
        curr_exit_score: curr.exit_score,
        escalated: escalated ? 'true' : 'false',
      },
    });
  }

  // 2. LP pull detection (% drop in pool liquidity)
  if (
    prev.liquidity_usd !== null &&
    prev.liquidity_usd > 0 &&
    curr.liquidity_usd !== null &&
    curr.liquidity_usd < prev.liquidity_usd
  ) {
    const dropPct = ((prev.liquidity_usd - curr.liquidity_usd) / prev.liquidity_usd) * 100;
    if (dropPct >= thresholds.lp_pull_pct) {
      const roundedDrop = Math.round(dropPct * 10) / 10;
      alerts.push({
        type: 'lp_pull',
        mint: curr.mint,
        symbol: curr.symbol,
        severity: dropPct >= thresholds.lp_pull_pct * 2 || dropPct >= 35 ? 'critical' : 'warn',
        summary: `${label} liquidity dropped ${roundedDrop}% ($${Math.round(prev.liquidity_usd).toLocaleString()} → $${Math.round(curr.liquidity_usd).toLocaleString()})`,
        current: curr,
        previous: prev,
        metrics: {
          lp_drop_pct: roundedDrop,
          prev_liquidity_usd: prev.liquidity_usd,
          curr_liquidity_usd: curr.liquidity_usd,
        },
      });
    }
  }

  // 3. Whale exodus (top holders flipping to distributing or distributing count jumping)
  const flippedDistributing = prev.whales_direction !== 'distributing' && curr.whales_direction === 'distributing';
  const moreWhalesSelling =
    curr.whales_direction === 'distributing' &&
    curr.whales_distributing_count > prev.whales_distributing_count &&
    curr.whales_distributing_count >= 2;
  if (flippedDistributing || moreWhalesSelling) {
    alerts.push({
      type: 'whale_exodus',
      mint: curr.mint,
      symbol: curr.symbol,
      severity: curr.whales_distributing_count >= 3 ? 'critical' : 'warn',
      summary: flippedDistributing
        ? `${label} whale flow flipped ${prev.whales_direction} → distributing (${curr.whales_distributing_count} whales selling)`
        : `${label} whale distribution intensified (${prev.whales_distributing_count} → ${curr.whales_distributing_count} whales selling)`,
      current: curr,
      previous: prev,
      metrics: {
        prev_direction: prev.whales_direction,
        curr_direction: curr.whales_direction,
        prev_distributing_count: prev.whales_distributing_count,
        curr_distributing_count: curr.whales_distributing_count,
      },
    });
  }

  return alerts;
}

export function formatSseFrame(event: string | undefined, data: string, id?: string): string {
  let out = '';
  if (id) out += `id: ${id}\n`;
  if (event) out += `event: ${event}\n`;
  out += `data: ${data}\n\n`;
  return out;
}

export interface PositionWatchAnalyzerLike {
  analyze(mint: string, entryPriceUsd?: number): Promise<ExitSignalResult>;
}

export interface PositionWatchStreamOptions {
  analyzer: PositionWatchAnalyzerLike;
  getSessionSystem: () => SolanaMppSessionSystem | null;
  commitUrl?: string;
  /** Override poll delay in ms (used by fast deterministic tests). */
  pollIntervalMsOverride?: number;
  maxDurationMs?: number;
  maxPerCaller?: number;
  maxTotal?: number;
  tickPriceMicro?: bigint;
}

export interface PositionWatchTracker {
  activeTotal(): number;
  activeFor(callerKey: string): number;
  handler: (c: Context) => Promise<Response>;
  discoveryDoc: () => Record<string, unknown>;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createPositionWatchStream(opts: PositionWatchStreamOptions): PositionWatchTracker {
  const commitUrl = opts.commitUrl ?? 'https://api.solenrich.com/mpp/sessions/commit';
  const maxDurationMs = opts.maxDurationMs ?? POSITION_WATCH_MAX_DURATION_MS;
  const maxPerCaller = opts.maxPerCaller ?? POSITION_WATCH_MAX_PER_CALLER;
  const maxTotal = opts.maxTotal ?? POSITION_WATCH_MAX_TOTAL;
  const tickPriceMicro = opts.tickPriceMicro ?? POSITION_WATCH_TICK_MICRO;

  let totalActive = 0;
  const perCaller = new Map<string, number>();

  function acquire(callerKey: string): boolean {
    if (totalActive >= maxTotal) return false;
    const current = perCaller.get(callerKey) ?? 0;
    if (current >= maxPerCaller) return false;
    totalActive += 1;
    perCaller.set(callerKey, current + 1);
    return true;
  }

  function release(callerKey: string): void {
    totalActive = Math.max(0, totalActive - 1);
    const current = (perCaller.get(callerKey) ?? 1) - 1;
    if (current <= 0) perCaller.delete(callerKey);
    else perCaller.set(callerKey, current);
  }

  async function pollMints(
    mints: string[],
    entryPrices?: Record<string, number>,
  ): Promise<{ items: PositionSnapshotItem[]; errors: Array<{ mint: string; error: string }> }> {
    const settled = await Promise.allSettled(
      mints.map((mint) => opts.analyzer.analyze(mint, entryPrices?.[mint])),
    );
    const items: PositionSnapshotItem[] = [];
    const errors: Array<{ mint: string; error: string }> = [];
    settled.forEach((res, idx) => {
      const mint = mints[idx];
      if (res.status === 'fulfilled') {
        items.push(toSnapshotItem(res.value));
      } else {
        errors.push({
          mint,
          error: res.reason instanceof Error ? res.reason.message : 'upstream read failed',
        });
      }
    });
    return { items, errors };
  }

  const discoveryDoc = () => {
    const sys = opts.getSessionSystem();
    return {
      stream: 'position-watch',
      method: 'POST',
      path: '/streams/position-watch',
      content_type: 'text/event-stream',
      description: 'Metered Position Guard SSE stream. Monitors 1–10 held Solana tokens for LP pulls, whale exodus, and exit-signal verdict flips.',
      payment: {
        protocol: 'mpp',
        method: 'solana',
        intent: 'session',
        enabled: !!sys,
        open_usd: POSITION_WATCH_OPEN_USD,
        per_tick_usd: (Number(tickPriceMicro) / 1_000_000).toFixed(4),
        commit_url: commitUrl,
        currency: 'USDC',
      },
      limits: {
        max_mints: 10,
        min_poll_interval_sec: POSITION_WATCH_MIN_POLL_SEC,
        max_poll_interval_sec: POSITION_WATCH_MAX_POLL_SEC,
        max_ticks: POSITION_WATCH_MAX_TICKS,
        max_duration_sec: Math.round(maxDurationMs / 1000),
        max_concurrent_per_channel: maxPerCaller,
      },
      events: ['metering', 'snapshot', 'verdict_flip', 'lp_pull', 'whale_exodus', 'heartbeat', 'usage', 'done'],
    };
  };

  const handler = async (c: Context): Promise<Response> => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }

    const parsed = positionWatchInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'Invalid position-watch parameters',
          issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
        400,
      );
    }

    const mints = [...new Set(parsed.data.mints)];
    const entryPrices = parsed.data.entry_prices;
    const pollSec = parsed.data.poll_interval_sec ?? POSITION_WATCH_DEFAULT_POLL_SEC;
    const pollMs = opts.pollIntervalMsOverride ?? pollSec * 1000;
    const requestedMaxTicks = parsed.data.max_ticks ?? POSITION_WATCH_DEFAULT_MAX_TICKS;
    const thresholds: PositionWatchThresholds = {
      lp_pull_pct: parsed.data.thresholds?.lp_pull_pct ?? 15,
      exit_score_alert: parsed.data.thresholds?.exit_score_alert ?? 0.6,
    };

    const channelId = extractSessionChannelId(c.req.header('authorization'));
    const callerKey = channelId
      ? `ch:${channelId}`
      : `ip:${extractClientIp((n) => c.req.header(n))}`;

    if (!acquire(callerKey)) {
      return c.json(
        {
          error: 'Too many active position-watch streams',
          max_per_caller: maxPerCaller,
          max_total: maxTotal,
        },
        429,
      );
    }

    // Reserve metered capacity for additional ticks (ticks 2..N) when backed by an active Solana MPP channel.
    let directive: MeteringDirectiveDoc | null = null;
    let effectiveMaxTicks = requestedMaxTicks;
    const sessionSys = opts.getSessionSystem();
    if (sessionSys && channelId && requestedMaxTicks > 1) {
      try {
        const ch = await sessionSys.store.getChannel(channelId);
        if (ch && !ch.sealed && ch.closeRequestedAt === undefined) {
          const pendingTotal = ch.pendingDeliveries.reduce((sum, p) => sum + p.amount, 0n);
          const available = ch.deposit > ch.cumulative + pendingTotal
            ? ch.deposit - ch.cumulative - pendingTotal
            : 0n;
          const maxAffordableAdditional = Number(available / tickPriceMicro);
          const additionalTicks = Math.min(requestedMaxTicks - 1, maxAffordableAdditional);
          effectiveMaxTicks = 1 + Math.max(0, additionalTicks);
          if (additionalTicks > 0) {
            directive = await sessionSys.reserveDelivery({
              sessionId: channelId,
              amountMicro: BigInt(additionalTicks) * tickPriceMicro,
              commitUrl,
            });
          }
        }
      } catch (err) {
        console.warn('[position-watch] reserveDelivery skipped:', err instanceof Error ? err.message : err);
      }
    }

    const streamAbort = new AbortController();
    const reqSignal = c.req.raw.signal;
    const onReqAbort = () => streamAbort.abort();
    if (reqSignal.aborted) {
      streamAbort.abort();
    } else {
      reqSignal.addEventListener('abort', onReqAbort, { once: true });
    }

    const encoder = new TextEncoder();
    let released = false;
    const cleanup = () => {
      if (released) return;
      released = true;
      reqSignal.removeEventListener('abort', onReqAbort);
      release(callerKey);
    };

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const push = (event: string | undefined, payload: unknown, id?: string) => {
          if (closed || streamAbort.signal.aborted) return;
          const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
          try {
            controller.enqueue(encoder.encode(formatSseFrame(event, data, id)));
          } catch {
            closed = true;
            streamAbort.abort();
          }
        };

        const startedAt = Date.now();
        let additionalBilledMicro = 0n;
        let ticksDelivered = 0;
        const previousByMint = new Map<string, PositionSnapshotItem>();

        try {
          // 1. Emit @solana/mpp MeteringDirective first so MeteredSseSession captures it
          if (directive) {
            push('metering', directive);
          }

          // 2. Poll loop
          for (let tick = 1; tick <= effectiveMaxTicks; tick++) {
            if (streamAbort.signal.aborted) break;
            if (tick > 1) {
              const elapsed = Date.now() - startedAt;
              if (elapsed >= maxDurationMs) break;
              const waitMs = Math.min(pollMs, Math.max(1, maxDurationMs - elapsed));
              const stayedOpen = await sleepWithAbort(waitMs, streamAbort.signal);
              if (!stayedOpen || streamAbort.signal.aborted) break;
            }

            const { items, errors } = await pollMints(mints, entryPrices);
            if (streamAbort.signal.aborted) break;

            ticksDelivered = tick;
            const ts = new Date().toISOString();

            if (tick === 1) {
              for (const item of items) previousByMint.set(item.mint, item);
              push(
                'snapshot',
                {
                  type: 'snapshot',
                  tick,
                  ts,
                  watched_mints: mints.length,
                  poll_interval_sec: pollSec,
                  max_ticks: effectiveMaxTicks,
                  positions: items,
                  ...(errors.length > 0 ? { errors } : {}),
                },
                `tick-${tick}`,
              );
            } else {
              additionalBilledMicro += tickPriceMicro;
              let alertsFired = 0;
              for (const item of items) {
                const prev = previousByMint.get(item.mint);
                if (prev) {
                  const alerts = diffPositionItem(prev, item, thresholds);
                  for (const alert of alerts) {
                    alertsFired += 1;
                    push(
                      alert.type,
                      {
                        ...alert,
                        tick,
                        ts,
                      },
                      `tick-${tick}-${alert.type}-${item.mint.slice(0, 6)}`,
                    );
                  }
                }
                previousByMint.set(item.mint, item);
              }

              if (alertsFired === 0) {
                push(
                  'heartbeat',
                  {
                    type: 'heartbeat',
                    tick,
                    ts,
                    watched_mints: mints.length,
                    alerts_fired: 0,
                    positions: items.map((p) => ({
                      mint: p.mint,
                      symbol: p.symbol,
                      price_usd: p.price_usd,
                      liquidity_usd: p.liquidity_usd,
                      exit_score: p.exit_score,
                      verdict: p.verdict,
                    })),
                    ...(errors.length > 0 ? { errors } : {}),
                  },
                  `tick-${tick}`,
                );
              }

              if (directive) {
                push('usage', {
                  deliveryId: directive.deliveryId,
                  amount: additionalBilledMicro.toString(),
                  ticks: ticksDelivered,
                  currency: 'USDC',
                });
              }
            }
          }

          // Final usage + terminal [DONE] marker for @solana/mpp MeteredSseSession
          if (directive && additionalBilledMicro > 0n) {
            push('usage', {
              deliveryId: directive.deliveryId,
              amount: additionalBilledMicro.toString(),
              ticks: ticksDelivered,
              currency: 'USDC',
            });
          }
          push('done', '[DONE]');
        } catch (err) {
          push('error', {
            type: 'error',
            message: err instanceof Error ? err.message : 'position-watch stream error',
          });
        } finally {
          cleanup();
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              /* stream already closed */
            }
          }
        }
      },
      cancel() {
        streamAbort.abort();
        cleanup();
      },
    });

    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  };

  return {
    activeTotal: () => totalActive,
    activeFor: (key: string) => perCaller.get(key) ?? 0,
    handler,
    discoveryDoc,
  };
}
