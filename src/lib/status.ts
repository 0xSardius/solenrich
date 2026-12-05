/**
 * /status verdict rules (A3, 2026-09-20). Pure: agent.ts gathers the inputs,
 * this decides ok / degraded / down and the HTTP code an uptime checker keys on.
 *
 * "Can SolEnrich take money right now?" is the question. /health (Lucid SDK)
 * only says the process is up — it said that for all five days of the CDP
 * free-tier outage.
 */
export type FacilitatorState = 'ok' | 'unreachable' | 'unknown' | 'disabled';
export type RedisState = 'ok' | 'error' | 'memory';

export interface StatusInputs {
  now: number;
  uptime_sec: number;
  payments_enabled: boolean;
  /** Production without an installed x402 middleware: paid routes return 503 (src/lib/payment-guard.ts). */
  paywall_closed?: boolean;
  facilitator: FacilitatorState;
  /** ms timestamp of the last refused settlement, if any. */
  last_settlement_failure_at: number | null;
  settlement_failures_today: number;
  /** ms timestamp of the last paid-then-failed handler, if any. */
  last_settle_first_loss_at: number | null;
  settle_first_losses_today: number;
  redis: RedisState;
  index_rows: number;
  index_last_refresh_at: number | null;
  index_last_error: string | null;
  /** "12/200 pages" while the rows come from a partial walk; null after a full refresh. */
  index_partial?: string | null;
  /** Rows in the rewards ledger the index uses; null before the first load. */
  ledger_rows?: number | null;
  /** Last ledger reload error while an older ledger is still served. */
  ledger_error?: string | null;
}

export interface StatusVerdict {
  verdict: 'ok' | 'degraded' | 'down';
  http: 200 | 503;
  reasons: string[];
}

import { sanitizeErrorMessage } from './security';

/** A refused settlement or paid error inside this window marks the service degraded. */
export const RECENT_WINDOW_MS = 15 * 60 * 1000;
/** The StonkFun index refreshes every 30 min; older than 90 min (3× cadence) is stale. */
export const INDEX_STALE_MS = 90 * 60 * 1000;
/** The rewards ledger held 52,361 rows on 2026-10-07 and only grows; fewer than this means a broken read. */
export const LEDGER_MIN_ROWS = 10_000;
/** After boot the index needs about a minute; do not call it stale before this. */
export const BOOT_GRACE_SEC = 5 * 60;

export function computeStatus(i: StatusInputs): StatusVerdict {
  const reasons: string[] = [];
  let down = false;
  let degraded = false;

  if (i.paywall_closed) {
    down = true;
    reasons.push('paywall not installed — paid endpoints return 503 until a redeploy fixes payments');
  }
  if (i.payments_enabled && i.facilitator === 'unreachable') {
    down = true;
    reasons.push('facilitator unreachable — no payment can settle');
  }
  if (i.redis === 'error') {
    down = true;
    reasons.push('redis unreachable — cache, metrics, and stonk snapshots are off');
  }
  if (i.payments_enabled && i.redis === 'memory') {
    degraded = true;
    reasons.push('cache in memory mode in production');
  }
  // A note, not degraded (2026-10-05): a refused settlement is almost always the buyer's side — an empty wallet
  // retrying (2otm6W on 10/5, WuJQtT on 10/3 with 2,133 attempts). The facilitator reports no usable reason, and a
  // 503 here told monitors we were down for a buyer's empty wallet. Paid errors (settle-first losses) still degrade.
  if (i.last_settlement_failure_at != null && i.now - i.last_settlement_failure_at <= RECENT_WINDOW_MS) {
    reasons.push(`settlement refused in the last 15 min (${i.settlement_failures_today} today; usually a buyer wallet that cannot pay)`);
  }
  if (i.last_settle_first_loss_at != null && i.now - i.last_settle_first_loss_at <= RECENT_WINDOW_MS) {
    degraded = true;
    reasons.push(`a buyer paid for an error in the last 15 min (${i.settle_first_losses_today} today)`);
  }
  const safeIndexErr = i.index_last_error ? sanitizeErrorMessage(i.index_last_error, 120) : null;
  const safeLedgerErr = i.ledger_error ? sanitizeErrorMessage(i.ledger_error, 120) : null;
  const pastGrace = i.uptime_sec > BOOT_GRACE_SEC;
  if (i.index_rows === 0) {
    if (pastGrace) {
      degraded = true;
      reasons.push(`stonk index empty after boot${safeIndexErr ? `: ${safeIndexErr}` : ''}`);
    } else {
      reasons.push('stonk index warming up (boot grace)');
    }
  } else if (i.index_last_refresh_at != null && i.now - i.index_last_refresh_at > INDEX_STALE_MS) {
    degraded = true;
    const min = Math.round((i.now - i.index_last_refresh_at) / 60_000);
    reasons.push(`stonk index stale: last refresh ${min} min ago${safeIndexErr ? ` (${safeIndexErr})` : ''}`);
  } else if (i.index_partial) {
    // Serving the top pages by volume; a retry is scheduled. A note, not degraded: callers get real rows.
    reasons.push(`stonk index partial: ${i.index_partial}`);
  }
  // A size check, not an HTTP check (2026-11-01): StonkFun's /rewards switched to 100-row pages on 2026-10-07
  // and we served 100 ledger rows for 24 days while every probe stayed green. Degraded: holders and payout
  // status are wrong for every coin outside the ledger we hold.
  if (i.ledger_rows != null && i.ledger_rows < LEDGER_MIN_ROWS) {
    degraded = true;
    reasons.push(`rewards ledger has ${i.ledger_rows} rows (< ${LEDGER_MIN_ROWS}) — holders and payout status missing for most coins`);
  }
  if (safeLedgerErr) {
    reasons.push(`rewards ledger reload failed, serving the previous one: ${safeLedgerErr}`);
  }
  if (i.payments_enabled && i.facilitator === 'unknown') {
    reasons.push('facilitator check timed out — payments state unknown');
  }

  const verdict = down ? 'down' : degraded ? 'degraded' : 'ok';
  return { verdict, http: verdict === 'ok' ? 200 : 503, reasons };
}
