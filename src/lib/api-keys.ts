/**
 * Credit-Weighted Developer API Keys (Pillar 0).
 *
 * Runs purely on the existing Upstash Redis Cache (zero new database) and plugs
 * cleanly ahead of x402 / Solana MPP in `src/lib/agent.ts`.
 *
 * Design invariants:
 *  - Only SHA-256 hashes of API keys are stored in Redis; raw keys are returned
 *    once at creation (or within a 15-min post-Stripe-Checkout reveal window).
 *  - Every paid endpoint price in `src/config.ts` maps cleanly to credits at
 *    1 credit = $0.001 USDC (`due-diligence` $0.02 = 20 credits, `-light` $0.002 = 2).
 *  - Requests without an `sl_free_` / `sl_pro_` key perform ZERO Redis lookups
 *    and fall straight through to x402 / Solana MPP untouched.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Cache } from '../cache';
import { FREE_ENDPOINTS, PRICING } from '../config';

export type ApiKeyPlanId = 'free' | 'pro';
export type ApiKeyStatus = 'active' | 'suspended' | 'revoked';

export interface ApiKeyPlanConfig {
  id: ApiKeyPlanId;
  label: string;
  priceMonthlyUsd: number;
  creditsPerWindow: number;
  window: 'day' | 'month';
  burstPerMinute: number;
  maxSingleCallCredits: number;
  allowPositionWatchStream: boolean;
}

export const API_KEY_PLANS: Record<ApiKeyPlanId, ApiKeyPlanConfig> = {
  free: {
    id: 'free',
    label: 'Free Sandbox',
    priceMonthlyUsd: 0,
    creditsPerWindow: 100, // $0.10/day face value = 5 due-diligence or 50 -light calls/day
    window: 'day',
    burstPerMinute: 10,
    maxSingleCallCredits: 50, // <= $0.05/call (protects $0.10–$0.25 heavy scans from free abuse)
    allowPositionWatchStream: false,
  },
  pro: {
    id: 'pro',
    label: 'Pro',
    priceMonthlyUsd: 39,
    creditsPerWindow: 50_000, // $50/mo pay-per-call face value (~22% bundle discount)
    window: 'month',
    burstPerMinute: 120,
    maxSingleCallCredits: 1_000, // all 53 endpoints unlocked
    allowPositionWatchStream: true,
  },
};

/** Credits charged on Position Guard SSE stream open for Pro API keys ($0.01 equiv). */
export const POSITION_WATCH_API_KEY_CREDITS = 10;

const KEY_RECORD_TTL_SEC = 400 * 86400; // ~13 months; refreshed on renewals
const FREE_SIGNUP_WINDOW_SEC = 30 * 86400; // 30-day abuse window for free signup limits
const MAX_FREE_KEYS_PER_IP = 2;
const REVEAL_TOKEN_TTL_SEC = 15 * 60; // 15 minutes post-Stripe checkout reveal

const FREE_ENDPOINT_SET = new Set<string>(FREE_ENDPOINTS);
const API_KEY_PREFIX_RE = /^sl_(free|pro)_[0-9a-f]{32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface ApiKeyRecord {
  prefix: string;
  hash: string;
  plan: ApiKeyPlanId;
  status: ApiKeyStatus;
  creditsLimit: number;
  email?: string | null;
  label?: string | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  /** Optional billing cycle key (e.g. Stripe invoice period) overriding calendar YYYY-MM. */
  billingPeriodKey?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKeyRevealRecord {
  rawKey: string;
  prefix: string;
  plan: ApiKeyPlanId;
  creditsLimit: number;
  email: string | null;
  createdAt: string;
}

export interface ApiKeyChargeSuccess {
  ok: true;
  record: ApiKeyRecord;
  plan: ApiKeyPlanConfig;
  costCredits: number;
  creditsUsed: number;
  creditsRemaining: number;
  creditsLimit: number;
  resetsAt: string;
  headers: Record<string, string>;
}

export interface ApiKeyChargeFailure {
  ok: false;
  status: 401 | 403 | 429;
  code:
    | 'invalid_api_key'
    | 'api_key_suspended'
    | 'plan_upgrade_required'
    | 'rate_limit_exceeded'
    | 'insufficient_credits';
  message: string;
  details?: Record<string, unknown>;
  headers?: Record<string, string>;
}

export type ApiKeyChargeResult = ApiKeyChargeSuccess | ApiKeyChargeFailure;

export interface ApiKeyUsageSummary {
  prefix: string;
  plan: ApiKeyPlanId;
  plan_label: string;
  status: ApiKeyStatus;
  window: 'day' | 'month';
  credits_used: number;
  credits_remaining: number;
  credits_limit: number;
  resets_at: string;
  burst_per_minute: number;
  max_single_call_credits: number;
  allow_position_watch_stream: boolean;
  has_stripe_billing: boolean;
  created_at: string;
}

/** Convert a USDC decimal price string (e.g. "0.020") to integer credits (1 credit = $0.001). */
export function priceUsdToCredits(priceDecimal: string): number {
  const num = Number(priceDecimal);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(1, Math.round(num * 1000));
}

/** Credit cost for any entrypoint key (0 for free endpoints). */
export function endpointCreditCost(endpointKey: string): number {
  if (FREE_ENDPOINT_SET.has(endpointKey)) return 0;
  const price = PRICING[endpointKey as keyof typeof PRICING];
  if (!price) return 0;
  return priceUsdToCredits(price);
}

/** SHA-256 hex digest helper. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Extract a SolEnrich API key (`sl_free_...` or `sl_pro_...`) from request headers.
 *
 * Intentionally ignores `Authorization: Payment ...` (MPP) and any non-`sl_`
 * Bearer tokens (such as `METRICS_TOKEN`), returning `null` in O(1) with zero
 * Redis calls for x402 / MPP traffic.
 */
export function extractApiKey(
  getHeader: (name: string) => string | undefined,
): string | null {
  const explicit = getHeader('x-api-key')?.trim();
  if (explicit) return explicit;

  const auth = getHeader('authorization')?.trim();
  if (auth && /^Bearer\s+sl_/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  return null;
}

/** Safe display prefix for a raw SolEnrich key (e.g. `sl_free_a1b2c3d4`). */
export function apiKeyPrefix(rawKey: string): string {
  if (rawKey.startsWith('sl_free_')) return rawKey.slice(0, 16);
  if (rawKey.startsWith('sl_pro_')) return rawKey.slice(0, 15);
  return rawKey.slice(0, 12);
}

export function isValidApiKeyFormat(rawKey: string): boolean {
  return API_KEY_PREFIX_RE.test(rawKey);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  const n = normalizeEmail(email);
  return n.length <= 254 && EMAIL_RE.test(n);
}

function getWindowMeta(
  plan: ApiKeyPlanConfig,
  record: ApiKeyRecord,
  nowMs: number,
): { periodKey: string; resetsAt: string; ttlSec: number } {
  const d = new Date(nowMs);
  if (plan.window === 'day') {
    const dayStr = d.toISOString().slice(0, 10); // YYYY-MM-DD
    const nextUtcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
    return {
      periodKey: dayStr,
      resetsAt: new Date(nextUtcMidnight).toISOString(),
      ttlSec: 2 * 86400,
    };
  }
  const monthStr = record.billingPeriodKey || d.toISOString().slice(0, 7); // YYYY-MM or Stripe cycle key
  const nextUtcMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0);
  return {
    periodKey: monthStr,
    resetsAt: new Date(nextUtcMonth).toISOString(),
    ttlSec: 35 * 86400,
  };
}

export interface ApiKeyManagerOptions {
  cache: Cache;
  now?: () => number;
}

export class ApiKeyManager {
  private readonly cache: Cache;
  private readonly now: () => number;
  /** Per-process sliding 1-minute burst counters (avoids burning an extra Redis command per request). */
  private readonly burstMap = new Map<string, { bucket: number; count: number }>();

  constructor(opts: ApiKeyManagerOptions) {
    this.cache = opts.cache;
    this.now = opts.now ?? (() => Date.now());
  }

  private checkBurst(hash: string, limitPerMinute: number): { allowed: boolean; retryAfterSec: number } {
    const nowMs = this.now();
    const bucket = Math.floor(nowMs / 60_000);
    // Prune stale buckets if map grows large
    if (this.burstMap.size > 5_000) {
      for (const [k, v] of this.burstMap) {
        if (v.bucket < bucket) this.burstMap.delete(k);
      }
    }
    const cur = this.burstMap.get(hash);
    if (!cur || cur.bucket !== bucket) {
      this.burstMap.set(hash, { bucket, count: 1 });
      return { allowed: true, retryAfterSec: 0 };
    }
    if (cur.count >= limitPerMinute) {
      const retryAfterSec = Math.max(1, Math.ceil(((bucket + 1) * 60_000 - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    cur.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }

  /** Mint a new API key and store only its SHA-256 hash in Redis. */
  async mintKey(opts: {
    plan: ApiKeyPlanId;
    email?: string | null;
    label?: string | null;
    creditsLimit?: number;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
    billingPeriodKey?: string | null;
  }): Promise<{ rawKey: string; record: ApiKeyRecord }> {
    const planCfg = API_KEY_PLANS[opts.plan];
    const secret = randomBytes(16).toString('hex');
    const rawKey = `sl_${opts.plan}_${secret}`;
    const prefix = apiKeyPrefix(rawKey);
    const hash = sha256Hex(rawKey);
    const nowIso = new Date(this.now()).toISOString();

    const record: ApiKeyRecord = {
      prefix,
      hash,
      plan: opts.plan,
      status: 'active',
      creditsLimit: opts.creditsLimit ?? planCfg.creditsPerWindow,
      email: opts.email ? normalizeEmail(opts.email) : null,
      label: opts.label?.trim().slice(0, 80) ?? null,
      stripeCustomerId: opts.stripeCustomerId ?? null,
      stripeSubscriptionId: opts.stripeSubscriptionId ?? null,
      billingPeriodKey: opts.billingPeriodKey ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await this.saveRecord(record);
    return { rawKey, record };
  }

  private async saveRecord(record: ApiKeyRecord): Promise<void> {
    await this.cache.set(`apikey:hash:${record.hash}`, record, KEY_RECORD_TTL_SEC);
    await this.cache.set(`apikey:prefix:${record.prefix}`, { hash: record.hash }, KEY_RECORD_TTL_SEC);
    if (record.stripeSubscriptionId) {
      await this.cache.set(
        `apikey:stripe_sub:${record.stripeSubscriptionId}`,
        { hash: record.hash, prefix: record.prefix },
        KEY_RECORD_TTL_SEC,
      );
    }
  }

  /** Self-serve Free Sandbox key issuance with email + IP anti-abuse caps. */
  async issueFreeKey(opts: {
    email: string;
    ip: string;
  }): Promise<
    | { ok: true; rawKey: string; record: ApiKeyRecord; plan: ApiKeyPlanConfig }
    | { ok: false; status: 400 | 409 | 429; code: string; message: string }
  > {
    if (!isValidEmail(opts.email)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_email',
        message: 'Please provide a valid email address.',
      };
    }

    const normalizedEmail = normalizeEmail(opts.email);
    const emailHash = sha256Hex(normalizedEmail);
    const emailLockKey = `apikey:free_email:${emailHash}`;
    const existingEmail = await this.cache.get<{ prefix: string }>(emailLockKey);
    if (existingEmail) {
      return {
        ok: false,
        status: 409,
        code: 'free_key_already_issued',
        message: `A Free Sandbox key (${existingEmail.prefix}…) was already issued for this email. Upgrade to Pro or pay per call with x402 for higher limits.`,
      };
    }

    const ipNorm = (opts.ip || 'unknown').trim();
    const ipCounterKey = `apikey:free_ip:${sha256Hex(ipNorm)}`;
    const ipCount = await this.cache.incr(ipCounterKey, FREE_SIGNUP_WINDOW_SEC);
    if (ipCount > MAX_FREE_KEYS_PER_IP) {
      return {
        ok: false,
        status: 429,
        code: 'free_signup_rate_limited',
        message: 'Free key limit reached for this network. Use an existing key, upgrade to Pro, or pay per call with x402.',
      };
    }

    const minted = await this.mintKey({ plan: 'free', email: normalizedEmail, label: 'self-serve-free' });
    await this.cache.set(emailLockKey, { prefix: minted.record.prefix, createdAt: minted.record.createdAt }, FREE_SIGNUP_WINDOW_SEC);

    return {
      ok: true,
      rawKey: minted.rawKey,
      record: minted.record,
      plan: API_KEY_PLANS.free,
    };
  }

  async lookupKey(rawKey: string): Promise<ApiKeyRecord | null> {
    if (!isValidApiKeyFormat(rawKey)) return null;
    const hash = sha256Hex(rawKey);
    return this.cache.get<ApiKeyRecord>(`apikey:hash:${hash}`);
  }

  async lookupByPrefix(prefix: string): Promise<ApiKeyRecord | null> {
    const idx = await this.cache.get<{ hash: string }>(`apikey:prefix:${prefix.trim()}`);
    if (!idx?.hash) return null;
    return this.cache.get<ApiKeyRecord>(`apikey:hash:${idx.hash}`);
  }

  async setStatusByPrefix(prefix: string, status: ApiKeyStatus): Promise<ApiKeyRecord | null> {
    const rec = await this.lookupByPrefix(prefix);
    if (!rec) return null;
    const updated: ApiKeyRecord = {
      ...rec,
      status,
      updatedAt: new Date(this.now()).toISOString(),
    };
    await this.saveRecord(updated);
    return updated;
  }

  async lookupByStripeSubscription(subscriptionId: string): Promise<ApiKeyRecord | null> {
    const idx = await this.cache.get<{ hash: string }>(`apikey:stripe_sub:${subscriptionId}`);
    if (!idx?.hash) return null;
    return this.cache.get<ApiKeyRecord>(`apikey:hash:${idx.hash}`);
  }

  async setStatusByStripeSubscription(subscriptionId: string, status: ApiKeyStatus): Promise<ApiKeyRecord | null> {
    const rec = await this.lookupByStripeSubscription(subscriptionId);
    if (!rec) return null;
    const updated: ApiKeyRecord = {
      ...rec,
      status,
      updatedAt: new Date(this.now()).toISOString(),
    };
    await this.saveRecord(updated);
    return updated;
  }

  async renewByStripeSubscription(subscriptionId: string, billingPeriodKey: string): Promise<ApiKeyRecord | null> {
    const rec = await this.lookupByStripeSubscription(subscriptionId);
    if (!rec) return null;
    const updated: ApiKeyRecord = {
      ...rec,
      status: 'active',
      billingPeriodKey,
      updatedAt: new Date(this.now()).toISOString(),
    };
    await this.saveRecord(updated);
    return updated;
  }

  async storeRevealToken(sessionId: string, reveal: ApiKeyRevealRecord): Promise<void> {
    await this.cache.set(`apikey:reveal:${sessionId}`, reveal, REVEAL_TOKEN_TTL_SEC);
  }

  async getRevealToken(sessionId: string): Promise<ApiKeyRevealRecord | null> {
    return this.cache.get<ApiKeyRevealRecord>(`apikey:reveal:${sessionId}`);
  }

  /** Idempotency guard for Stripe checkout sessions so webhook retries never mint duplicate keys. */
  async claimCheckoutSession(sessionId: string): Promise<boolean> {
    return this.cache.setIfAbsent(`apikey:checkout_claimed:${sessionId}`, { claimedAt: this.now() }, KEY_RECORD_TTL_SEC);
  }

  /** Validate API key, enforce plan/burst rules, and atomically deduct credits. */
  async authorizeAndCharge(opts: {
    rawKey: string;
    endpointKey: string;
    costCredits?: number;
    isStream?: boolean;
  }): Promise<ApiKeyChargeResult> {
    const record = await this.lookupKey(opts.rawKey);
    if (!record) {
      return {
        ok: false,
        status: 401,
        code: 'invalid_api_key',
        message: 'Invalid SolEnrich API key. Get a Free Sandbox key at https://www.solenrich.com/pricing or omit the key to pay per call with x402.',
      };
    }
    if (record.status !== 'active') {
      return {
        ok: false,
        status: 403,
        code: 'api_key_suspended',
        message: `API key ${record.prefix}… is ${record.status}. Renew your subscription at https://www.solenrich.com/pricing or pay per call with x402.`,
      };
    }

    const plan = API_KEY_PLANS[record.plan];
    const costCredits = opts.costCredits ?? endpointCreditCost(opts.endpointKey);

    if (opts.isStream && !plan.allowPositionWatchStream) {
      return {
        ok: false,
        status: 403,
        code: 'plan_upgrade_required',
        message: 'Position Guard SSE streams require a Pro API key ($39/mo) or a Solana MPP Session Channel.',
        details: {
          plan: record.plan,
          upgrade_url: 'https://www.solenrich.com/pricing',
          mpp_sessions_url: 'https://api.solenrich.com/mpp/sessions',
        },
      };
    }

    if (costCredits > plan.maxSingleCallCredits) {
      return {
        ok: false,
        status: 403,
        code: 'plan_upgrade_required',
        message: `Endpoint "${opts.endpointKey}" costs ${costCredits} credits ($${(costCredits / 1000).toFixed(3)}), which exceeds the ${plan.label} per-call cap (${plan.maxSingleCallCredits} credits). Upgrade to Pro or call directly with x402.`,
        details: {
          plan: record.plan,
          endpoint: opts.endpointKey,
          cost_credits: costCredits,
          max_single_call_credits: plan.maxSingleCallCredits,
          upgrade_url: 'https://www.solenrich.com/pricing',
        },
      };
    }

    const burst = this.checkBurst(record.hash, plan.burstPerMinute);
    if (!burst.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'rate_limit_exceeded',
        message: `Burst rate limit exceeded (${plan.burstPerMinute} req/min on ${plan.label}). Retry in ${burst.retryAfterSec}s.`,
        headers: { 'Retry-After': String(burst.retryAfterSec) },
        details: {
          plan: record.plan,
          burst_per_minute: plan.burstPerMinute,
          retry_after_sec: burst.retryAfterSec,
        },
      };
    }

    const { periodKey, resetsAt, ttlSec } = getWindowMeta(plan, record, this.now());
    const usageKey = `apikey:usage:${record.hash}:${periodKey}`;

    let creditsUsed: number;
    if (costCredits === 0) {
      const rawUsed = await this.cache.getRaw(usageKey);
      creditsUsed = rawUsed ? parseInt(rawUsed, 10) || 0 : 0;
    } else {
      creditsUsed = await this.cache.incrby(usageKey, costCredits, ttlSec);
      if (creditsUsed > record.creditsLimit) {
        // Roll back over-budget deduction so the remaining balance stays accurate.
        await this.cache.incrby(usageKey, -costCredits, ttlSec);
        const currentUsed = Math.max(0, creditsUsed - costCredits);
        const remaining = Math.max(0, record.creditsLimit - currentUsed);
        return {
          ok: false,
          status: 429,
          code: 'insufficient_credits',
          message: `${plan.label} credit allowance exhausted (${remaining}/${record.creditsLimit} credits remaining; "${opts.endpointKey}" costs ${costCredits}). Resets at ${resetsAt}, or omit the API key header to pay per call with x402.`,
          headers: {
            'X-SolEnrich-Plan': record.plan,
            'X-SolEnrich-Credits-Cost': String(costCredits),
            'X-SolEnrich-Credits-Remaining': String(remaining),
            'X-SolEnrich-Credits-Limit': String(record.creditsLimit),
            'X-SolEnrich-Credits-Reset': resetsAt,
          },
          details: {
            plan: record.plan,
            endpoint: opts.endpointKey,
            cost_credits: costCredits,
            credits_remaining: remaining,
            credits_limit: record.creditsLimit,
            resets_at: resetsAt,
            upgrade_url: 'https://www.solenrich.com/pricing',
          },
        };
      }
    }

    const creditsRemaining = Math.max(0, record.creditsLimit - creditsUsed);
    const headers: Record<string, string> = {
      'X-SolEnrich-Plan': record.plan,
      'X-SolEnrich-Credits-Cost': String(costCredits),
      'X-SolEnrich-Credits-Remaining': String(creditsRemaining),
      'X-SolEnrich-Credits-Limit': String(record.creditsLimit),
      'X-SolEnrich-Credits-Reset': resetsAt,
    };

    return {
      ok: true,
      record,
      plan,
      costCredits,
      creditsUsed,
      creditsRemaining,
      creditsLimit: record.creditsLimit,
      resetsAt,
      headers,
    };
  }

  async getUsage(rawKey: string): Promise<ApiKeyUsageSummary | null> {
    const record = await this.lookupKey(rawKey);
    if (!record) return null;
    const plan = API_KEY_PLANS[record.plan];
    const { periodKey, resetsAt } = getWindowMeta(plan, record, this.now());
    const rawUsed = await this.cache.getRaw(`apikey:usage:${record.hash}:${periodKey}`);
    const creditsUsed = Math.max(0, rawUsed ? parseInt(rawUsed, 10) || 0 : 0);
    return {
      prefix: record.prefix,
      plan: record.plan,
      plan_label: plan.label,
      status: record.status,
      window: plan.window,
      credits_used: creditsUsed,
      credits_remaining: Math.max(0, record.creditsLimit - creditsUsed),
      credits_limit: record.creditsLimit,
      resets_at: resetsAt,
      burst_per_minute: plan.burstPerMinute,
      max_single_call_credits: plan.maxSingleCallCredits,
      allow_position_watch_stream: plan.allowPositionWatchStream,
      has_stripe_billing: !!record.stripeCustomerId,
      created_at: record.createdAt,
    };
  }
}
