/**
 * Solana Native MPP Session Channels (Milestone 4).
 *
 * Uses `@solana/mpp@0.7.0` (`solana.session`) + `mppx/hono` to let high-volume
 * agents deposit USDC once into a Solana payment channel, pay per call via
 * sub-millisecond off-chain cumulative vouchers (~$0 per-call settlement fee),
 * and settle once on-chain on close.
 *
 * Coexists cleanly alongside x402 (default) and MPP/Stripe:
 *  - Default unpaid requests still return x402 HTTP 402 (zero regression).
 *  - Sending `X-Payment-Protocol: mpp-session` (or `X-MPP-Intent: session`)
 *    returns the Solana MPP `session` 402 challenge (`WWW-Authenticate: Payment`).
 *  - Sending `Authorization: Payment <solana-session-credential>` routes straight
 *    to the Solana MPP session verifier (while Stripe credentials still route to Stripe).
 *  - Channel state persists in Upstash Redis via `createRedisSessionStore` with
 *    per-channel async locking and lossless bigint serialization.
 */
import type { MiddlewareHandler } from 'hono';
import { createKeyPairSignerFromBytes, createSolanaRpc, type TransactionPartialSigner } from '@solana/kit';
import { solana, type ChannelMutator, type ChannelState, type ListChannelsFilter, type SessionStore } from '@solana/mpp/server';
import { Mppx } from 'mppx/hono';
import type { Cache } from '../cache';
import { CONFIG } from '../config';
import { decodeSolanaSecretKey, usdToMicro } from './mcp-payer';

const SESSION_CHANNEL_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const SESSION_KEY_PREFIX = 'mpp:session:ch:';
const SESSION_INDEX_KEY = 'mpp:session:index';

// --- Bigint-safe JSON serialization for ChannelState ---

interface TaggedBigInt {
  __bigint__: string;
}

function isTaggedBigInt(v: unknown): v is TaggedBigInt {
  return !!v && typeof v === 'object' && '__bigint__' in v && typeof (v as TaggedBigInt).__bigint__ === 'string';
}

export function serializeChannelState(state: ChannelState): string {
  return JSON.stringify(state, (_key, value) =>
    typeof value === 'bigint' ? { __bigint__: value.toString() } : value,
  );
}

export function deserializeChannelState(raw: string): ChannelState {
  return JSON.parse(raw, (_key, value) =>
    isTaggedBigInt(value) ? BigInt(value.__bigint__) : value,
  ) as ChannelState;
}

/**
 * Redis-backed `@solana/mpp` SessionStore with per-channel async mutex locking.
 * Guarantees concurrent vouchers for the same channelId execute strictly
 * sequentially while different channels run concurrently, and persists watermarks
 * across Railway restarts.
 */
export function createRedisSessionStore(
  cache: Cache,
  opts: { ttlSec?: number } = {},
): SessionStore {
  const ttlSec = opts.ttlSec ?? SESSION_CHANNEL_TTL_SEC;
  const locks = new Map<string, Promise<unknown>>();

  async function withChannelLock<T>(channelId: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(channelId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    locks.set(channelId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(channelId) === tail) {
        locks.delete(channelId);
      }
    }
  }

  async function readChannel(channelId: string): Promise<ChannelState | undefined> {
    const raw = await cache.get<string>(`${SESSION_KEY_PREFIX}${channelId}`);
    if (!raw || typeof raw !== 'string') return undefined;
    try {
      return deserializeChannelState(raw);
    } catch (err) {
      console.warn(`[mpp-session] corrupt channel state for ${channelId}:`, err);
      return undefined;
    }
  }

  async function writeChannel(channelId: string, state: ChannelState): Promise<void> {
    await cache.set(`${SESSION_KEY_PREFIX}${channelId}`, serializeChannelState(state), ttlSec);
    await cache.sadd(SESSION_INDEX_KEY, channelId, ttlSec);
  }

  return {
    async getChannel(channelId: string): Promise<ChannelState | undefined> {
      return readChannel(channelId);
    },

    async deleteChannel(channelId: string): Promise<void> {
      await withChannelLock(channelId, async () => {
        await cache.del(`${SESSION_KEY_PREFIX}${channelId}`);
      });
    },

    async listChannels(filter?: ListChannelsFilter): Promise<readonly ChannelState[]> {
      const ids = await cache.smembers(SESSION_INDEX_KEY);
      if (ids.length === 0) return [];
      const raws = await cache.mget<string>(ids.map((id) => `${SESSION_KEY_PREFIX}${id}`));
      const out: ChannelState[] = [];
      for (const raw of raws) {
        if (!raw || typeof raw !== 'string') continue;
        try {
          const ch = deserializeChannelState(raw);
          if (filter?.sealed !== undefined && ch.sealed !== filter.sealed) continue;
          if (filter?.closePending !== undefined) {
            const hasClose = ch.closeRequestedAt !== undefined;
            if (hasClose !== filter.closePending) continue;
          }
          out.push(ch);
        } catch {
          /* skip unparseable entries */
        }
      }
      return out;
    },

    async markSealed(channelId: string): Promise<ChannelState> {
      return withChannelLock(channelId, async () => {
        const current = await readChannel(channelId);
        if (!current) throw new Error(`Channel not found: ${channelId}`);
        const next: ChannelState = { ...current, sealed: true };
        await writeChannel(channelId, next);
        return next;
      });
    },

    async updateChannel(channelId: string, mutator: ChannelMutator): Promise<ChannelState> {
      return withChannelLock(channelId, async () => {
        const current = await readChannel(channelId);
        const next = await mutator(current);
        await writeChannel(channelId, next);
        return next;
      });
    },
  };
}

// --- Request routing helpers (coexistence with x402 and Stripe MPP) ---

/** True when an unpaid caller explicitly asks for a Solana MPP session challenge. */
export function wantsSolanaSessionChallenge(getHeader: (name: string) => string | undefined): boolean {
  const proto = getHeader('x-payment-protocol')?.trim().toLowerCase();
  if (proto === 'mpp-session' || proto === 'solana-session' || proto === 'mpp') return true;
  const intent = getHeader('x-mpp-intent')?.trim().toLowerCase();
  if (intent === 'session') return true;
  const acceptPay = getHeader('accept-payment')?.trim().toLowerCase();
  if (acceptPay?.includes('mpp-session') || acceptPay?.includes('solana/session')) return true;
  return false;
}

/**
 * Inspects an `Authorization: Payment <token>` header to distinguish Solana MPP
 * credentials from Stripe MPP credentials without throwing on malformed input.
 */
export function isSolanaMppCredential(authHeader: string | undefined): boolean {
  if (!authHeader?.startsWith('Payment ')) return false;
  const token = authHeader.slice('Payment '.length).trim();
  if (!token) return false;
  try {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8')) as Record<string, any>;
    const method = decoded?.challenge?.method ?? decoded?.method;
    if (typeof method === 'string') return method.toLowerCase() === 'solana';
    // Fallback: inspect Solana session payload action shape
    const action = decoded?.payload?.action;
    if (action === 'open' || action === 'voucher' || action === 'commit' || action === 'topUp' || action === 'close') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Extracts the Solana payment channel ID from an `Authorization: Payment`
 * credential (for `voucher`, `open`, `commit`, `topUp`, or `close` payloads).
 * Returns `null` if absent or malformed.
 */
export function extractSessionChannelId(authHeader: string | undefined): string | null {
  if (!authHeader?.startsWith('Payment ')) return null;
  const token = authHeader.slice('Payment '.length).trim();
  if (!token) return null;
  try {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8')) as Record<string, any>;
    const payload = decoded?.payload;
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.channelId === 'string' && payload.channelId.length > 0) {
      return payload.channelId;
    }
    const voucherChannelId = payload.voucher?.data?.channelId;
    if (typeof voucherChannelId === 'string' && voucherChannelId.length > 0) {
      return voucherChannelId;
    }
    return null;
  } catch {
    return null;
  }
}

/** True when x402 middleware should step aside for Solana MPP session handling. */
export function shouldRouteToSolanaSession(
  getHeader: (name: string) => string | undefined,
  sessionActive: boolean,
): boolean {
  if (!sessionActive) return false;
  return wantsSolanaSessionChallenge(getHeader) || isSolanaMppCredential(getHeader('authorization'));
}

// --- Server assembly ---

export interface SolanaMppSessionInfo {
  enabled: boolean;
  protocol: 'mpp';
  method: 'solana';
  intent: 'session';
  network: string;
  currency: 'USDC';
  decimals: 6;
  recipient: string | null;
  operator: string | null;
  cap_usd: number;
  modes: readonly string[];
  how_to_request: string;
  routes: {
    commit: string;
    streams: string[];
  };
}

export interface ReserveDeliveryParams {
  sessionId: string;
  amountMicro: bigint;
  commitUrl?: string;
  deliveryId?: string;
  expiresAt?: number;
}

export interface MeteringDirectiveDoc {
  sessionId: string;
  deliveryId: string;
  amount: string;
  currency: string;
  sequence: number;
  expiresAt: number;
  commitUrl?: string;
}

export interface SolanaMppSessionSystem {
  readonly store: SessionStore;
  readonly routes: ReturnType<typeof solana.session.routes>;
  readonly info: SolanaMppSessionInfo;
  middlewareFor(endpointKey: string, amountUsd: string, opts?: { requireSession?: boolean }): MiddlewareHandler;
  reserveDelivery(params: ReserveDeliveryParams): Promise<MeteringDirectiveDoc>;
}

export interface CreateSolanaMppSessionOptions {
  secretKey: string;
  recipient: string;
  /** Optional dedicated operator private key (base58 or 64-byte JSON array) for server-side settle_and_seal. */
  operatorPrivateKey?: string;
  /** Fallback operator public key (base58) if no server signer key is provided (defaults to recipient). */
  operatorAddress?: string;
  network?: 'mainnet' | 'devnet';
  capUsd?: number;
  closeDelayMs?: number;
  rpcUrl?: string;
  cache: Cache;
}

export async function createSolanaMppSessionSystem(
  opts: CreateSolanaMppSessionOptions,
): Promise<SolanaMppSessionSystem> {
  const network = opts.network ?? 'mainnet';
  const capUsd = opts.capUsd ?? 50;
  const capMicro = usdToMicro(capUsd);
  const rpcUrl = opts.rpcUrl
    || (CONFIG.helius.apiKey ? CONFIG.helius.rpcUrl : CONFIG.solana.rpcUrl);

  let signer: TransactionPartialSigner | undefined;
  let operator = opts.operatorAddress?.trim() || opts.recipient;

  if (opts.operatorPrivateKey?.trim()) {
    const kp = await createKeyPairSignerFromBytes(decodeSolanaSecretKey(opts.operatorPrivateKey));
    signer = kp;
    operator = kp.address;
  }

  const store = createRedisSessionStore(opts.cache);
  const rpc = createSolanaRpc(rpcUrl);

  const baseSessionParams: solana.SessionParameters = {
    operator,
    recipient: opts.recipient,
    ...(signer ? { signer } : {}),
    cap: capMicro,
    currency: 'USDC',
    decimals: 6,
    network,
    modes: ['push'],
    pricing: { perDelivery: 1_000n },
    rpc,
    rpcUrl,
    store,
    // Disable split per-tier idle timers; explicit client `close` settles immediately
    // on-chain when `signer` is configured.
    closeDelayMs: 0,
  };

  const routes = solana.session.routes(baseSessionParams);

  // Cache one `solana.session` + `Mppx` handler factory per distinct price tier
  // (`minVoucherDelta`) so every endpoint cryptographically enforces its exact
  // per-call price while sharing the single Redis `store` across all tiers.
  const tierHandlers = new Map<string, (reqParams: Record<string, unknown>) => MiddlewareHandler>();
  function getTierHandler(minVoucherDelta: bigint): (reqParams: Record<string, unknown>) => MiddlewareHandler {
    const tierKey = minVoucherDelta.toString();
    const existing = tierHandlers.get(tierKey);
    if (existing) return existing;

    const method = solana.session({
      ...baseSessionParams,
      minVoucherDelta,
      pricing: { perDelivery: minVoucherDelta > 0n ? minVoucherDelta : 1_000n },
    });
    const mppx = Mppx.create({
      secretKey: opts.secretKey,
      methods: [method],
    });
    const handler = (mppx as any)['solana/session'] ?? (mppx as any).session;
    if (!handler) {
      throw new Error(`No solana/session handler found on Mppx instance (keys: ${Object.keys(mppx as any).join(', ')})`);
    }
    tierHandlers.set(tierKey, handler);
    return handler;
  }

  // Validate the default $0.001 tier eagerly at startup so misconfigurations fail fast.
  getTierHandler(1_000n);

  const info: SolanaMppSessionInfo = {
    enabled: true,
    protocol: 'mpp',
    method: 'solana',
    intent: 'session',
    network,
    currency: 'USDC',
    decimals: 6,
    recipient: opts.recipient,
    operator,
    cap_usd: capUsd,
    modes: ['push'],
    how_to_request: 'Send X-Payment-Protocol: mpp-session on any POST /entrypoints/{key}/invoke (or POST /streams/position-watch) to receive a Solana MPP session challenge, then open a channel and send off-chain vouchers via Authorization: Payment.',
    routes: {
      commit: '/mpp/sessions/commit',
      streams: ['/streams/position-watch'],
    },
  };

  return {
    store,
    routes,
    info,
    middlewareFor(endpointKey: string, amountUsd: string, mwOpts?: { requireSession?: boolean }): MiddlewareHandler {
      const perCallMicro = usdToMicro(Number(amountUsd));
      const sessionHandler = getTierHandler(perCallMicro);
      const handler = sessionHandler({
        cap: capMicro.toString(),
        currency: 'USDC',
        decimals: 6,
        description: `SolEnrich ${endpointKey} ($${amountUsd} USDC via Solana MPP session)`,
        minVoucherDelta: perCallMicro.toString(),
        network,
        operator,
        recipient: opts.recipient,
      });

      if (mwOpts?.requireSession) {
        return handler;
      }
      return async (c, next) => {
        if (!shouldRouteToSolanaSession((n) => c.req.header(n), true)) {
          return next();
        }
        return handler(c, next);
      };
    },

    async reserveDelivery(params: ReserveDeliveryParams): Promise<MeteringDirectiveDoc> {
      const req = new Request('https://internal.solenrich.local/mpp/sessions/deliveries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: params.sessionId,
          amount: params.amountMicro.toString(),
          ...(params.commitUrl ? { commitUrl: params.commitUrl } : {}),
          ...(params.deliveryId ? { deliveryId: params.deliveryId } : {}),
          ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
        }),
      });
      const res = await routes.deliveries(req);
      const body = await res.json() as Record<string, any>;
      if (!res.ok) {
        throw new Error(typeof body?.error === 'string' ? body.error : `Failed to reserve delivery (${res.status})`);
      }
      return body as MeteringDirectiveDoc;
    },
  };
}
