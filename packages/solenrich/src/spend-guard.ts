/**
 * Hardened x402 payment transport:
 *  - Integer micro-USDC SpendGuard checked BEFORE signing any transaction.
 *  - Replays initial 402 without double-hitting the server.
 *  - Retries once with a fresh blockhash on transient facilitator 5xx, RPC
 *    socket drops, or expired-blockhash `transaction_simulation_failed`,
 *    NEVER retrying if settlement already succeeded.
 */
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { decodeBase64Json } from './crypto.js';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export const DEFAULT_MAX_USD_PER_CALL = 0.25;
export const DEFAULT_MAX_USD_PER_HOUR = 1.0;
const HOUR_MS = 60 * 60 * 1000;
const MICRO_PER_USD = 1_000_000;

export function usdToMicro(usd: number): bigint {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`Invalid USD amount: ${usd}`);
  return BigInt(Math.round(usd * MICRO_PER_USD));
}

export function microToUsd(micro: bigint): number {
  return Number(micro) / MICRO_PER_USD;
}

export interface SpendGuardOptions {
  maxPerCallUsd?: number;
  maxPerHourUsd?: number;
  dryRun?: boolean;
  windowMs?: number;
  now?: () => number;
}

export interface SpendCheckResult {
  allowed: boolean;
  reason?: string;
  spentLastHourUsd: number;
  maxPerHourUsd: number;
  maxPerCallUsd: number;
}

export class SpendCapError extends Error {
  readonly code = 'SPEND_CAP_EXCEEDED' as const;
  readonly endpoint: string;
  readonly requestedUsd: number | null;

  constructor(message: string, endpoint: string, requestedUsd: number | null) {
    super(message);
    this.name = 'SpendCapError';
    this.endpoint = endpoint;
    this.requestedUsd = requestedUsd;
  }
}

export class SpendGuard {
  private readonly maxPerCallMicro: bigint;
  private readonly maxPerHourMicro: bigint;
  private readonly dryRun: boolean;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly entries: Array<{ at: number; microUsdc: bigint; endpoint: string }> = [];

  constructor(opts: SpendGuardOptions = {}) {
    this.maxPerCallMicro = usdToMicro(opts.maxPerCallUsd ?? DEFAULT_MAX_USD_PER_CALL);
    this.maxPerHourMicro = usdToMicro(opts.maxPerHourUsd ?? DEFAULT_MAX_USD_PER_HOUR);
    this.dryRun = opts.dryRun ?? false;
    this.windowMs = opts.windowMs ?? HOUR_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private prune(at: number): void {
    const cutoff = at - this.windowMs;
    while (this.entries.length > 0 && this.entries[0].at <= cutoff) {
      this.entries.shift();
    }
  }

  private spentMicro(at: number): bigint {
    this.prune(at);
    let total = 0n;
    for (const e of this.entries) total += e.microUsdc;
    return total;
  }

  check(microUsdc: bigint, endpoint: string): SpendCheckResult {
    const at = this.now();
    const spent = this.spentMicro(at);
    const reqUsd = microToUsd(microUsdc);
    const spentUsd = microToUsd(spent);
    const maxCallUsd = microToUsd(this.maxPerCallMicro);
    const maxHourUsd = microToUsd(this.maxPerHourMicro);

    if (this.dryRun) {
      return {
        allowed: false,
        reason: `[dry-run] Would pay $${reqUsd.toFixed(4)} USDC for ${endpoint} (1h spend: $${spentUsd.toFixed(4)}/$${maxHourUsd.toFixed(2)}).`,
        spentLastHourUsd: spentUsd,
        maxPerHourUsd: maxHourUsd,
        maxPerCallUsd: maxCallUsd,
      };
    }
    if (microUsdc > this.maxPerCallMicro) {
      return {
        allowed: false,
        reason: `Refused to pay $${reqUsd.toFixed(4)} USDC for ${endpoint}: exceeds per-call cap of $${maxCallUsd.toFixed(4)}.`,
        spentLastHourUsd: spentUsd,
        maxPerHourUsd: maxHourUsd,
        maxPerCallUsd: maxCallUsd,
      };
    }
    if (spent + microUsdc > this.maxPerHourMicro) {
      return {
        allowed: false,
        reason: `Refused to pay $${reqUsd.toFixed(4)} USDC for ${endpoint}: would exceed hourly cap of $${maxHourUsd.toFixed(2)} (spent $${spentUsd.toFixed(4)} in the last hour).`,
        spentLastHourUsd: spentUsd,
        maxPerHourUsd: maxHourUsd,
        maxPerCallUsd: maxCallUsd,
      };
    }
    return { allowed: true, spentLastHourUsd: spentUsd, maxPerHourUsd: maxHourUsd, maxPerCallUsd: maxCallUsd };
  }

  record(microUsdc: bigint, endpoint: string): void {
    const at = this.now();
    this.prune(at);
    this.entries.push({ at, microUsdc, endpoint });
  }

  summary(): { spentLastHourUsd: number; maxPerHourUsd: number; maxPerCallUsd: number; callsLastHour: number } {
    const at = this.now();
    const spent = this.spentMicro(at);
    return {
      spentLastHourUsd: microToUsd(spent),
      maxPerHourUsd: microToUsd(this.maxPerHourMicro),
      maxPerCallUsd: microToUsd(this.maxPerCallMicro),
      callsLastHour: this.entries.length,
    };
  }
}

export interface PaymentQuote {
  microUsdc: bigint;
  usd: number;
  network: string;
  payTo: string;
}

export async function extractPaymentQuote(
  res: Response,
  preferredPrefixes: readonly string[] = ['solana', 'eip155:8453'],
): Promise<PaymentQuote | null> {
  const header = res.headers.get('payment-required') ?? res.headers.get('x-payment-required');
  let payload = decodeBase64Json(header);
  if (!payload) {
    try {
      const text = await res.clone().text();
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  const accepts = Array.isArray(payload?.accepts)
    ? (payload.accepts as Array<Record<string, unknown>>)
    : [];
  if (accepts.length === 0) return null;

  let chosen = accepts[0];
  for (const prefix of preferredPrefixes) {
    const match = accepts.find((a) => typeof a.network === 'string' && a.network.startsWith(prefix));
    if (match) {
      chosen = match;
      break;
    }
  }

  const rawAmount = chosen.amount ?? chosen.maxAmountRequired;
  if (rawAmount === undefined || rawAmount === null) return null;
  const amountStr = String(rawAmount).trim();
  if (!/^\d+$/.test(amountStr)) return null;

  const microUsdc = BigInt(amountStr);
  return {
    microUsdc,
    usd: microToUsd(microUsdc),
    network: String(chosen.network ?? 'unknown'),
    payTo: String(chosen.payTo ?? ''),
  };
}

export interface SpendEvent {
  endpoint: string;
  usd: number;
  network: string;
  spentLastHourUsd: number;
  maxPerHourUsd: number;
}

export interface HardenedFetchOptions {
  preferredNetworks?: readonly string[];
  /** Retry once with a fresh blockhash on transient facilitator 5xx / simulation expiry. Default: 1. */
  maxTransientRetries?: number;
  retryDelayMs?: number;
  onSpend?: (event: SpendEvent) => void;
}

function endpointFromUrl(input: RequestInfo | URL): string {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const match = raw.match(/\/entrypoints\/([^/]+)\//);
  return match?.[1] ?? raw;
}

const TRANSIENT_REASONS = /transaction_simulation_failed|blockhash|timeout|temporarily|rate_limit|502|503|504/i;

function isTransientSettlementFailure(res: Response): boolean {
  if (res.status === 502 || res.status === 503 || res.status === 504) return true;
  if (res.status !== 402) return false;
  const receipt = decodeBase64Json(res.headers.get('payment-response') ?? res.headers.get('x-payment-response'));
  if (receipt?.success === true) return false;
  const reason = typeof receipt?.errorReason === 'string' ? receipt.errorReason : '';
  return TRANSIENT_REASONS.test(reason);
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /socket|ECONNRESET|ETIMEDOUT|fetch failed|blockhash|network/i.test(msg);
}

/**
 * Wraps fetch + x402Client with:
 *  1. Pre-sign SpendGuard checks (fail-closed on unreadable price)
 *  2. Zero duplicate 402 round-trips (replays initial 402 into wrapFetchWithPayment)
 *  3. Safe 1× retry with a fresh blockhash on transient settlement failures
 */
export function createHardenedPaidFetch(
  baseFetch: FetchLike,
  client: x402Client,
  guard: SpendGuard,
  opts: HardenedFetchOptions = {},
): FetchLike {
  const maxRetries = opts.maxTransientRetries ?? 1;
  const retryDelayMs = opts.retryDelayMs ?? 350;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const endpoint = endpointFromUrl(input);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let initialRes: Response;
      try {
        initialRes = await baseFetch(input, init);
      } catch (err) {
        if (attempt < maxRetries && isTransientError(err)) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        throw err;
      }

      if (initialRes.status !== 402) return initialRes;

      const quote = await extractPaymentQuote(initialRes, opts.preferredNetworks);
      if (!quote) {
        await initialRes.text().catch(() => {});
        throw new SpendCapError(
          `Refused to sign payment for ${endpoint}: could not read USDC price from 402 challenge.`,
          endpoint,
          null,
        );
      }

      const check = guard.check(quote.microUsdc, endpoint);
      if (!check.allowed) {
        await initialRes.text().catch(() => {});
        throw new SpendCapError(check.reason ?? 'Spend cap exceeded', endpoint, quote.usd);
      }

      let replayed = false;
      const replayOnceFetch: FetchLike = async (reqInput, reqInit) => {
        if (!replayed) {
          replayed = true;
          return initialRes;
        }
        return baseFetch(reqInput, reqInit);
      };

      const paidFetch = wrapFetchWithPayment(replayOnceFetch as typeof fetch, client);
      let paidRes: Response;
      try {
        paidRes = await paidFetch(input, init);
      } catch (err) {
        if (attempt < maxRetries && isTransientError(err)) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        throw err;
      }

      const receipt = decodeBase64Json(
        paidRes.headers.get('payment-response') ?? paidRes.headers.get('x-payment-response'),
      );
      const settled = (paidRes.status >= 200 && paidRes.status < 300) || receipt?.success === true;
      if (settled) {
        guard.record(quote.microUsdc, endpoint);
        const s = guard.summary();
        opts.onSpend?.({
          endpoint,
          usd: quote.usd,
          network: quote.network,
          spentLastHourUsd: s.spentLastHourUsd,
          maxPerHourUsd: s.maxPerHourUsd,
        });
        return paidRes;
      }

      // Not settled — safe to retry with a fresh blockhash if transient.
      if (attempt < maxRetries && isTransientSettlementFailure(paidRes)) {
        await paidRes.text().catch(() => {});
        await new Promise((r) => setTimeout(r, retryDelayMs));
        continue;
      }

      return paidRes;
    }

    throw new Error(`SolEnrich ${endpoint}: exhausted transient retries`);
  };
}
