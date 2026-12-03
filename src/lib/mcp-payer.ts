/**
 * x402 payer + spend-cap guard for SolEnrich MCP (stdio) and buyer clients.
 *
 * Handles:
 *  - Solana USDC payments via @x402/svm with the `rpcUrl` workaround baked in
 *    (`registerExactSvmScheme` drops `rpcUrl` and falls back to public mainnet-beta,
 *    which closes sockets under Bun — we register ExactSvmScheme / V1 directly).
 *  - Optional Base USDC payments via @x402/evm when EVM_PRIVATE_KEY is set.
 *  - Hard per-call and rolling 1-hour USDC spend caps checked BEFORE any
 *    transaction is signed (integer micro-USDC math, fail-closed on unreadable price).
 *  - Dry-run mode (`SOLENRICH_DRY_RUN=true`) that reports exact prices without signing.
 */

import { createKeyPairSignerFromBytes } from '@solana/kit';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { toClientSvmSigner } from '@x402/svm';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import { ExactSvmSchemeV1 } from '@x402/svm/exact/v1/client';
import { decodeBase64Json, type McpFetcher } from '../mcp-tools';

export const DEFAULT_MAX_USD_PER_CALL = 0.25;
export const DEFAULT_MAX_USD_PER_HOUR = 1.0;
const HOUR_MS = 60 * 60 * 1000;
const MICRO_PER_USD = 1_000_000;

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>([...BASE58_ALPHABET].map((c, i) => [c, i]));

/** Zero-dependency base58 decoder (RFC / Bitcoin / Solana alphabet). */
export function decodeBase58(input: string): Uint8Array {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Empty base58 string');
  const bytes: number[] = [];
  for (const ch of trimmed) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) throw new Error(`Invalid base58 character: "${ch}"`);
    let carry = val;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < trimmed.length && trimmed[i] === '1'; i++) {
    bytes.push(0);
  }
  return new Uint8Array(bytes.reverse());
}

/**
 * Parses a Solana private key from either base58 (Phantom / SolScout format)
 * or a JSON byte array (solana-keygen `id.json` format, 64 bytes).
 */
export function decodeSolanaSecretKey(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr) || arr.length !== 64 || arr.some((n) => typeof n !== 'number' || n < 0 || n > 255)) {
      throw new Error('SOLANA_PRIVATE_KEY JSON array must contain 64 byte values (0-255)');
    }
    return new Uint8Array(arr);
  }
  const decoded = decodeBase58(trimmed);
  if (decoded.length !== 64) {
    throw new Error(`SOLANA_PRIVATE_KEY decoded to ${decoded.length} bytes; expected 64`);
  }
  return decoded;
}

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

interface SpendEntry {
  at: number;
  microUsdc: bigint;
  endpoint: string;
}

/**
 * Pure, deterministic spend cap enforcer (rolling window, integer micro-USDC).
 * Checked BEFORE any x402 payment transaction is signed.
 */
export class SpendGuard {
  private readonly maxPerCallMicro: bigint;
  private readonly maxPerHourMicro: bigint;
  private readonly dryRun: boolean;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly entries: SpendEntry[] = [];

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
        reason: `[dry-run] Would pay $${reqUsd.toFixed(4)} USDC for ${endpoint} (1h spend: $${spentUsd.toFixed(4)}/$${maxHourUsd.toFixed(2)}). Unset SOLENRICH_DRY_RUN to sign payments.`,
        spentLastHourUsd: spentUsd,
        maxPerHourUsd: maxHourUsd,
        maxPerCallUsd: maxCallUsd,
      };
    }

    if (microUsdc > this.maxPerCallMicro) {
      return {
        allowed: false,
        reason: `Refused to pay $${reqUsd.toFixed(4)} USDC for ${endpoint}: exceeds per-call cap of $${maxCallUsd.toFixed(4)} (set SOLENRICH_MAX_USD_PER_CALL to raise).`,
        spentLastHourUsd: spentUsd,
        maxPerHourUsd: maxHourUsd,
        maxPerCallUsd: maxCallUsd,
      };
    }

    if (spent + microUsdc > this.maxPerHourMicro) {
      return {
        allowed: false,
        reason: `Refused to pay $${reqUsd.toFixed(4)} USDC for ${endpoint}: would exceed hourly cap of $${maxHourUsd.toFixed(2)} (already spent $${spentUsd.toFixed(4)} in the last hour; set SOLENRICH_MAX_USD_PER_HOUR to raise).`,
        spentLastHourUsd: spentUsd,
        maxPerHourUsd: maxHourUsd,
        maxPerCallUsd: maxCallUsd,
      };
    }

    return {
      allowed: true,
      spentLastHourUsd: spentUsd,
      maxPerHourUsd: maxHourUsd,
      maxPerCallUsd: maxCallUsd,
    };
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

/**
 * Extracts the USDC base-unit price from an x402 402 response without consuming
 * the response body when the v2 `Payment-Required` header is present.
 */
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

export interface SpendCapFetchOptions {
  preferredNetworks?: readonly string[];
  onSpend?: (event: { endpoint: string; usd: number; network: string; spentLastHourUsd: number; maxPerHourUsd: number }) => void;
}

function endpointFromUrl(input: RequestInfo | URL): string {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const match = raw.match(/\/entrypoints\/([^/]+)\//);
  return match?.[1] ?? raw;
}

/**
 * Wraps a base fetch and an x402 client with pre-sign spend cap enforcement.
 * Avoids double-hitting the server on 402 by replaying the initial 402 response
 * into `wrapFetchWithPayment` once the spend check passes.
 */
export function createSpendCappedFetch(
  baseFetch: McpFetcher,
  client: x402Client,
  guard: SpendGuard,
  opts: SpendCapFetchOptions = {},
): McpFetcher {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const initialRes = await baseFetch(input, init);
    if (initialRes.status !== 402) return initialRes;

    const endpoint = endpointFromUrl(input);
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

    // Feed the already-fetched 402 response into wrapFetchWithPayment on its first
    // call, then let its signed retry hit the real network.
    let replayed = false;
    const replayOnceFetch: McpFetcher = async (reqInput, reqInit) => {
      if (!replayed) {
        replayed = true;
        return initialRes;
      }
      return baseFetch(reqInput, reqInit);
    };

    const paidFetch = wrapFetchWithPayment(replayOnceFetch as typeof fetch, client);
    const paidRes = await paidFetch(input, init);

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
    }

    return paidRes;
  };
}

export interface McpPayerHandle {
  fetcher: McpFetcher;
  wallets: { solana?: string; base?: string };
  guard: SpendGuard;
  rpcLabel: string;
}

function parsePositiveEnvNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a non-negative number (got "${raw}")`);
  }
  return n;
}

const SOLANA_V1_NETWORKS = ['solana', 'solana-devnet', 'solana-testnet'] as const;

/**
 * Builds a spend-capped x402 payer from environment variables for `mcp/server.ts`.
 * Returns null if neither SOLANA_PRIVATE_KEY nor EVM_PRIVATE_KEY is set (read-only mode).
 */
export async function createMcpPayerFromEnv(
  env: Record<string, string | undefined> = process.env,
  log: (msg: string) => void = (msg) => console.error(msg),
): Promise<McpPayerHandle | null> {
  const solanaSecret = env.SOLANA_PRIVATE_KEY?.trim();
  const evmSecret = env.EVM_PRIVATE_KEY?.trim();
  if (!solanaSecret && !evmSecret) return null;

  const client = new x402Client();
  const wallets: { solana?: string; base?: string } = {};
  const preferredNetworks: string[] = [];

  const rpcUrl = env.SOLANA_RPC_URL?.trim()
    || (env.HELIUS_API_KEY?.trim() ? `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY.trim()}` : undefined);
  const rpcLabel = env.SOLANA_RPC_URL?.trim()
    ? 'custom SOLANA_RPC_URL'
    : env.HELIUS_API_KEY?.trim()
      ? 'Helius RPC'
      : 'public mainnet-beta RPC (set SOLANA_RPC_URL or HELIUS_API_KEY for reliability)';

  if (solanaSecret) {
    const keypair = await createKeyPairSignerFromBytes(decodeSolanaSecretKey(solanaSecret));
    const signer = toClientSvmSigner(keypair);
    wallets.solana = keypair.address;
    preferredNetworks.push('solana');

    // Register directly — @x402/svm's registerExactSvmScheme ignores rpcUrl.
    client.register('solana:*', new ExactSvmScheme(signer, { rpcUrl }));
    for (const net of SOLANA_V1_NETWORKS) {
      client.registerV1(net, new ExactSvmSchemeV1(signer, net === 'solana' ? { rpcUrl } : undefined));
    }
  }

  if (evmSecret) {
    const hexKey = (evmSecret.startsWith('0x') ? evmSecret : `0x${evmSecret}`) as `0x${string}`;
    const [{ createPublicClient, http }, { base }, { privateKeyToAccount }, { toClientEvmSigner }, { ExactEvmScheme }] = await Promise.all([
      import('viem'),
      import('viem/chains'),
      import('viem/accounts'),
      import('@x402/evm'),
      import('@x402/evm/exact/client'),
    ]);
    const account = privateKeyToAccount(hexKey);
    const publicClient = createPublicClient({
      chain: base,
      transport: http(env.BASE_RPC_URL?.trim() || undefined),
    });
    const evmSigner = toClientEvmSigner(account, publicClient);
    wallets.base = account.address;
    preferredNetworks.push('eip155:8453');
    client.register('eip155:*', new ExactEvmScheme(evmSigner) as any);
  }

  const maxPerCallUsd = parsePositiveEnvNumber(
    env.SOLENRICH_MAX_USD_PER_CALL,
    DEFAULT_MAX_USD_PER_CALL,
    'SOLENRICH_MAX_USD_PER_CALL',
  );
  const maxPerHourUsd = parsePositiveEnvNumber(
    env.SOLENRICH_MAX_USD_PER_HOUR,
    DEFAULT_MAX_USD_PER_HOUR,
    'SOLENRICH_MAX_USD_PER_HOUR',
  );
  const dryRun = env.SOLENRICH_DRY_RUN?.toLowerCase() === 'true';

  const guard = new SpendGuard({ maxPerCallUsd, maxPerHourUsd, dryRun });
  const fetcher = createSpendCappedFetch(globalThis.fetch, client, guard, {
    preferredNetworks,
    onSpend: (e) => {
      log(
        `[solenrich-mcp] paid $${e.usd.toFixed(4)} USDC (${e.network}) for ${e.endpoint} — 1h spend: $${e.spentLastHourUsd.toFixed(4)}/$${e.maxPerHourUsd.toFixed(2)}`,
      );
    },
  });

  return { fetcher, wallets, guard, rpcLabel };
}
