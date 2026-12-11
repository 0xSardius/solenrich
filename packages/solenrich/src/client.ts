/**
 * Typed SolEnrich x402 Buyer SDK.
 *
 * Features:
 *  - Solana (with @x402/svm rpcUrl workaround baked in) and optional Base USDC.
 *  - Pre-sign SpendGuard (per-call & rolling hourly USDC caps + dry-run).
 *  - Default-on client-side TTL dedup cache aligned to server cache windows ({ fresh: true } override).
 *  - Safe 1× retry with fresh blockhash on transient facilitator/RPC errors.
 *  - Built-in Ed25519 provenance receipt verification against /.well-known/signing-key.json.
 */
import { createKeyPairSignerFromBytes } from '@solana/kit';
import { x402Client } from '@x402/core/client';
import { toClientSvmSigner } from '@x402/svm';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import { ExactSvmSchemeV1 } from '@x402/svm/exact/v1/client';
import {
  decodeBase64Json,
  decodeSolanaSecretKey,
  verifyReceipt,
  type SigningKeyEntry,
  type VerifyReceiptResult,
} from './crypto.js';
import {
  SpendGuard,
  createHardenedPaidFetch,
  type FetchLike,
  type SpendEvent,
} from './spend-guard.js';
import {
  ENDPOINT_CACHE_TTL_SEC,
  type AudaceIntentCheckInput,
  type AttentionMomentumInput,
  type BatchEnrichInput,
  type CallOptions,
  type CheckAlertsInput,
  type CompareTokensInput,
  type CompareWalletsInput,
  type ConsensusSignalInput,
  type CopyTradeInput,
  type DueDiligenceInput,
  type EndpointKey,
  type ExitSignalInput,
  type FeedLatestInput,
  type FormatInput,
  type GachaEvScanInput,
  type HyperliquidSmartMoneyInput,
  type NewTokensInput,
  type ParseTransactionInput,
  type PerpsBasisSignalInput,
  type PerpsCrossVenueInput,
  type PerpsVenueComparisonInput,
  type PortfolioHistoryInput,
  type ProtocolProfileInput,
  type QueryInput,
  type RunnerScanInput,
  type SmartMoneyFlowInput,
  type SmartMoneyTrenchesInput,
  type StonkAlertsInput,
  type StonkCreatorInput,
  type StonkGemsInput,
  type StonkLaunchIntelInput,
  type StonkLaunchPreflightInput,
  type StonkPairsInput,
  type StonkQuoteInput,
  type StonkScreenerInput,
  type StonkYieldBatchInput,
  type TokenInput,
  type TokenTrendInput,
  type TrenchesScanInput,
  type TrendLookbackInput,
  type TrendingSignalsInput,
  type WalletGraphInput,
  type WalletHistoryInput,
  type WalletInput,
  type WalletLinkCheckInput,
  type WhaleWatchInput,
  type XstockBasisInput,
} from './types.js';

export const DEFAULT_BASE_URL = 'https://api.solenrich.com';
const SOLANA_V1_NETWORKS = ['solana', 'solana-devnet', 'solana-testnet'] as const;

export interface SolEnrichClientOptions {
  /** Base URL of the SolEnrich API (default: https://api.solenrich.com). */
  baseUrl?: string;
  /** Optional SolEnrich Developer API key (`sl_free_...` or `sl_pro_...`). */
  apiKey?: string;
  /** Solana private key (base58 or 64-byte JSON array). */
  solanaPrivateKey?: string;
  /** Custom Solana RPC URL (strongly recommended; avoids public mainnet-beta drops). */
  solanaRpcUrl?: string;
  /** Optional Helius API key (used for RPC if solanaRpcUrl is not provided). */
  heliusApiKey?: string;
  /** Optional Base EVM private key (0x...) to pay in Base USDC (requires @x402/evm + viem). */
  evmPrivateKey?: string;
  /** Optional Base RPC URL for EVM client reads. */
  baseRpcUrl?: string;
  /** Max USDC allowed per single call (default: 0.25). */
  maxUsdPerCall?: number;
  /** Max USDC allowed per rolling hour (default: 1.00). */
  maxUsdPerHour?: number;
  /** If true, checks exact 402 prices without signing transactions. */
  dryRun?: boolean;
  /** Enable client-side TTL dedup cache (default: true). Pass { fresh: true } per call to bypass. */
  cache?: boolean;
  /** Max local dedup cache entries (default: 500). */
  maxCacheEntries?: number;
  /** Verify Ed25519 X-SolEnrich-Receipt / Signature on every call by default (default: false). */
  verifyProvenance?: boolean;
  /** Transient settlement retries with a fresh blockhash (default: 1). */
  maxTransientRetries?: number;
  /** Custom base fetch implementation (for testing or custom transports). */
  baseFetch?: FetchLike;
  /** Optional custom x402Client (for testing or custom signers). */
  x402Client?: x402Client;
  /** Called whenever a paid call settles. */
  onSpend?: (event: SpendEvent) => void;
  /** Custom User-Agent header sent on requests. */
  userAgent?: string;
  /** Clock injection for deterministic testing. */
  now?: () => number;
}

export interface SolEnrichResponse<T = any> {
  output: T;
  rawBody: string;
  status: number;
  costUsd: number;
  cached: boolean;
  latencyMs: number;
  receipt: Record<string, unknown> | null;
  provenance: VerifyReceiptResult | null;
  headers: Record<string, string>;
}

interface CacheRecord {
  expiresAt: number;
  response: SolEnrichResponse<any>;
}

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const keys = Object.keys(val as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((val as Record<string, unknown>)[k])}`).join(',')}}`;
}

export interface MppSessionInfo {
  enabled: boolean;
  protocol: string;
  method: string;
  intent: string;
  network?: string;
  currency?: string;
  decimals?: number;
  recipient?: string | null;
  operator?: string | null;
  cap_usd?: number;
  modes?: string[];
  how_to_request?: string;
  routes?: {
    commit: string;
    streams: string[];
  };
}

export interface PositionWatchStreamInput {
  mints: string[];
  entry_prices?: Record<string, number>;
  poll_interval_sec?: number;
  max_ticks?: number;
  thresholds?: {
    lp_pull_pct?: number;
    exit_score_alert?: number;
  };
}

export interface PositionWatchStreamOptions {
  /** Custom fetch (e.g. `@solana/mpp/client`'s `createSessionFetch`) for session auth. */
  fetch?: FetchLike;
  /** Optional `Authorization: Payment ...` header if driving an ActiveSession manually. */
  authorization?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface PositionWatchEvent {
  event: string;
  id?: string;
  data: any;
  raw: string;
}

export interface SolEnrichClient {
  readonly baseUrl: string;
  readonly wallets: { solana?: string; base?: string };
  readonly fetch: FetchLike;
  readonly guard: SpendGuard;

  call<T = any>(endpoint: EndpointKey | (string & {}), input?: Record<string, unknown>, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  spendSummary(): ReturnType<SpendGuard['summary']>;
  clearCache(): void;
  fetchSigningKeys(forceRefresh?: boolean): Promise<SigningKeyEntry[]>;
  verifyResponse(res: Pick<SolEnrichResponse, 'rawBody' | 'headers'>): Promise<VerifyReceiptResult>;
  getKeyUsage(): Promise<Record<string, any>>;
  getMppSessionInfo(): Promise<MppSessionInfo>;
  watchPositions(input: PositionWatchStreamInput, opts?: PositionWatchStreamOptions): AsyncGenerator<PositionWatchEvent, void, void>;

  // Core pre-trade & primitives
  dueDiligence<T = any>(input: DueDiligenceInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  enrichTokenLight<T = any>(input: TokenInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  enrichTokenFull<T = any>(input: TokenInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  enrichWalletLight<T = any>(input: WalletInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  enrichWalletFull<T = any>(input: WalletInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  parseTransaction<T = any>(input: ParseTransactionInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // Trenches
  runnerScan<T = any>(input?: RunnerScanInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  smartMoneyTrenches<T = any>(input?: SmartMoneyTrenchesInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  trenchesCheck<T = any>(input: TokenInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  trenchesScan<T = any>(input?: TrenchesScanInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  exitSignal<T = any>(input: ExitSignalInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  audaceIntentCheck<T = any>(input: AudaceIntentCheckInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  attentionMomentum<T = any>(input?: AttentionMomentumInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // Perps
  perpsVenueComparison<T = any>(input: PerpsVenueComparisonInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  perpsCrossVenueFunding<T = any>(input: PerpsCrossVenueInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  perpsMarketStructure<T = any>(input?: FormatInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  perpsBasisSignal<T = any>(input: PerpsBasisSignalInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  xstockBasis<T = any>(input: XstockBasisInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  perpsMarketTrend<T = any>(input?: TrendLookbackInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  perpsTraderProfile<T = any>(input: WalletInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // Smart money & whales
  smartMoneyFlow<T = any>(input?: SmartMoneyFlowInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  copyTradeSignals<T = any>(input: CopyTradeInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  whaleWatch<T = any>(input: WhaleWatchInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  hyperliquidSmartMoney<T = any>(input?: HyperliquidSmartMoneyInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  hyperliquidTraderProfile<T = any>(input: WalletInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // Discovery, signals & alerts
  query<T = any>(input: QueryInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  trendingSignals<T = any>(input?: TrendingSignalsInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  newTokens<T = any>(input?: NewTokensInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  consensusSignal<T = any>(input?: ConsensusSignalInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  feedLatest<T = any>(input?: FeedLatestInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  checkAlerts<T = any>(input: CheckAlertsInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  protocolProfile<T = any>(input: ProtocolProfileInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // Temporal
  tokenTrend<T = any>(input: TokenTrendInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  walletHistory<T = any>(input: WalletHistoryInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  portfolioHistory<T = any>(input: PortfolioHistoryInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // Composition
  batchEnrich<T = any>(input: BatchEnrichInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  compareTokens<T = any>(input: CompareTokensInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  compareWallets<T = any>(input: CompareWalletsInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  walletGraph<T = any>(input: WalletGraphInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  walletLinkCheck<T = any>(input: WalletLinkCheckInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // StonkFun
  stonkPairs<T = any>(input?: StonkPairsInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkGems<T = any>(input?: StonkGemsInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkScreener<T = any>(input?: StonkScreenerInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkRewardRisk<T = any>(input: TokenInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkYield<T = any>(input: TokenInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkYieldBatch<T = any>(input?: StonkYieldBatchInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkAlerts<T = any>(input: StonkAlertsInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkQuote<T = any>(input: StonkQuoteInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkCreator<T = any>(input: StonkCreatorInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkMarketPulse<T = any>(input?: FormatInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkLaunchIntel<T = any>(input?: StonkLaunchIntelInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
  stonkLaunchPreflight<T = any>(input: StonkLaunchPreflightInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;

  // Collectibles
  gachaEvScan<T = any>(input?: GachaEvScanInput, opts?: CallOptions): Promise<SolEnrichResponse<T>>;
}

export async function createSolEnrichClient(opts: SolEnrichClientOptions = {}): Promise<SolEnrichClient> {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  const apiKey = opts.apiKey?.trim() || undefined;
  const baseFetch: FetchLike = opts.baseFetch ?? globalThis.fetch;
  const now = opts.now ?? (() => Date.now());
  const cacheEnabled = opts.cache ?? true;
  const maxCacheEntries = opts.maxCacheEntries ?? 500;
  const defaultVerify = opts.verifyProvenance ?? false;
  const userAgent = opts.userAgent ?? 'solenrich-sdk/1.0.0';

  const wallets: { solana?: string; base?: string } = {};
  const preferredNetworks: string[] = [];
  let client = opts.x402Client ?? null;

  const solanaSecret = opts.solanaPrivateKey?.trim();
  const evmSecret = opts.evmPrivateKey?.trim();

  if (!client && (solanaSecret || evmSecret)) {
    client = new x402Client();
    const rpcUrl = opts.solanaRpcUrl?.trim()
      || (opts.heliusApiKey?.trim() ? `https://mainnet.helius-rpc.com/?api-key=${opts.heliusApiKey.trim()}` : undefined);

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
      let evmMods: [any, any, any, any, any];
      try {
        evmMods = await Promise.all([
          import('viem'),
          import('viem/chains'),
          import('viem/accounts'),
          import('@x402/evm'),
          import('@x402/evm/exact/client'),
        ]);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Base (EVM) payments require optional peer packages (@x402/evm and viem). Install them with: npm install @x402/evm viem (${detail})`,
        );
      }
      const [{ createPublicClient, http }, { base }, { privateKeyToAccount }, { toClientEvmSigner }, { ExactEvmScheme }] = evmMods;
      const account = privateKeyToAccount(hexKey);
      const publicClient = createPublicClient({
        chain: base,
        transport: http(opts.baseRpcUrl?.trim() || undefined),
      });
      const evmSigner = toClientEvmSigner(account, publicClient);
      wallets.base = account.address;
      preferredNetworks.push('eip155:8453');
      client.register('eip155:*', new ExactEvmScheme(evmSigner) as any);
    }
  }

  const guard = new SpendGuard({
    maxPerCallUsd: opts.maxUsdPerCall,
    maxPerHourUsd: opts.maxUsdPerHour,
    dryRun: opts.dryRun,
    now,
  });

  let lastCallCostUsd = 0;
  const rawPaidFetch: FetchLike = client
    ? createHardenedPaidFetch(baseFetch, client, guard, {
        preferredNetworks: preferredNetworks.length > 0 ? preferredNetworks : ['solana', 'eip155:8453'],
        maxTransientRetries: opts.maxTransientRetries,
        onSpend: (ev) => {
          lastCallCostUsd = ev.usd;
          opts.onSpend?.(ev);
        },
      })
    : baseFetch;

  const paidFetch: FetchLike = apiKey
    ? (input, init) => {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (!headers.has('x-api-key')) headers.set('x-api-key', apiKey);
        return rawPaidFetch(input, { ...init, headers });
      }
    : rawPaidFetch;

  const dedupCache = new Map<string, CacheRecord>();
  let signingKeysCache: { fetchedAt: number; keys: SigningKeyEntry[] } | null = null;

  async function fetchSigningKeys(forceRefresh = false): Promise<SigningKeyEntry[]> {
    if (!forceRefresh && signingKeysCache && now() - signingKeysCache.fetchedAt < 5 * 60_000) {
      return signingKeysCache.keys;
    }
    const res = await baseFetch(`${baseUrl}/.well-known/signing-key.json`, {
      headers: { accept: 'application/json', 'user-agent': userAgent },
    });
    if (!res.ok) throw new Error(`Failed to fetch signing keys: HTTP ${res.status}`);
    const json = (await res.json()) as { keys?: SigningKeyEntry[] };
    const keys = Array.isArray(json.keys) ? json.keys : [];
    signingKeysCache = { fetchedAt: now(), keys };
    return keys;
  }

  async function verifyResponse(res: Pick<SolEnrichResponse, 'rawBody' | 'headers'>): Promise<VerifyReceiptResult> {
    const receiptHeader = res.headers['x-solenrich-receipt'];
    const signatureHeader = res.headers['x-solenrich-signature'];
    if (!receiptHeader || !signatureHeader) {
      return { valid: false, reason: 'Response does not carry X-SolEnrich-Receipt / X-SolEnrich-Signature headers' };
    }
    let kid: string | undefined;
    try {
      const parsed = JSON.parse(Buffer.from(receiptHeader, 'base64url').toString('utf8')) as { kid?: string };
      kid = parsed.kid;
    } catch {
      return { valid: false, reason: 'Malformed X-SolEnrich-Receipt header' };
    }

    let keys = await fetchSigningKeys(false);
    let key = keys.find((k) => k.kid === kid) ?? keys[0];
    if (!key) {
      keys = await fetchSigningKeys(true);
      key = keys.find((k) => k.kid === kid) ?? keys[0];
    }
    if (!key) {
      return { valid: false, reason: `No matching signing key found for kid=${kid ?? 'unknown'}` };
    }
    return verifyReceipt({
      receiptHeader,
      signatureHeader,
      bodyBytes: res.rawBody,
      publicKeyBase64Url: key.public_key_base64url,
    });
  }

  async function call<T = any>(
    endpoint: EndpointKey | (string & {}),
    input: Record<string, unknown> = {},
    callOpts: CallOptions = {},
  ): Promise<SolEnrichResponse<T>> {
    const ttlSec = ENDPOINT_CACHE_TTL_SEC[endpoint as EndpointKey] ?? 60;
    const useCache = cacheEnabled && !callOpts.fresh && ttlSec > 0;
    const cacheKey = useCache ? `${endpoint}:${stableStringify(input)}` : '';

    if (useCache) {
      const hit = dedupCache.get(cacheKey);
      if (hit && now() < hit.expiresAt) {
        return { ...hit.response, cached: true, costUsd: 0, latencyMs: 0 };
      }
      if (hit) dedupCache.delete(cacheKey);
    }

    const t0 = now();
    lastCallCostUsd = 0;
    const res = await paidFetch(`${baseUrl}/entrypoints/${endpoint}/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': userAgent,
      },
      body: JSON.stringify(input),
    });
    const latencyMs = now() - t0;
    const rawBody = await res.text();

    if (!res.ok) {
      throw new Error(`SolEnrich ${endpoint} failed (HTTP ${res.status}): ${rawBody.slice(0, 300)}`);
    }

    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });

    let parsed: any;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = rawBody;
    }

    if (parsed && typeof parsed === 'object' && parsed.status === 'failed') {
      throw new Error(`SolEnrich ${endpoint} failed: ${parsed.error ?? 'unknown error'}`);
    }

    const output = (parsed && typeof parsed === 'object' && 'output' in parsed ? parsed.output : parsed) as T;
    const receipt = decodeBase64Json(headers['payment-response'] ?? headers['x-payment-response']);

    const shouldVerify = callOpts.verifyProvenance ?? defaultVerify;
    const provenance = shouldVerify ? await verifyResponse({ rawBody, headers }) : null;

    const result: SolEnrichResponse<T> = {
      output,
      rawBody,
      status: res.status,
      costUsd: lastCallCostUsd,
      cached: false,
      latencyMs,
      receipt,
      provenance,
      headers,
    };

    if (useCache) {
      if (dedupCache.size >= maxCacheEntries) {
        const oldest = dedupCache.keys().next().value;
        if (oldest !== undefined) dedupCache.delete(oldest);
      }
      dedupCache.set(cacheKey, { expiresAt: now() + ttlSec * 1000, response: result });
    }

    return result;
  }

  async function getKeyUsage(): Promise<Record<string, any>> {
    if (!apiKey) {
      throw new Error('getKeyUsage() requires apiKey to be configured in createSolEnrichClient({ apiKey }).');
    }
    const res = await baseFetch(`${baseUrl}/keys/usage`, {
      headers: { Accept: 'application/json', 'User-Agent': userAgent, 'X-API-Key': apiKey },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Failed to fetch key usage: HTTP ${res.status} ${text.slice(0, 200)}`);
    return JSON.parse(text) as Record<string, any>;
  }

  async function getMppSessionInfo(): Promise<MppSessionInfo> {
    const res = await baseFetch(`${baseUrl}/mpp/sessions`, {
      headers: { Accept: 'application/json', 'User-Agent': userAgent },
    });
    if (!res.ok) throw new Error(`Failed to fetch /mpp/sessions (HTTP ${res.status})`);
    return (await res.json()) as MppSessionInfo;
  }

  async function* watchPositions(
    input: PositionWatchStreamInput,
    streamOpts: PositionWatchStreamOptions = {},
  ): AsyncGenerator<PositionWatchEvent, void, void> {
    const fetchImpl = streamOpts.fetch ?? paidFetch;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'User-Agent': userAgent,
      ...(streamOpts.authorization ? { Authorization: streamOpts.authorization } : {}),
      ...(streamOpts.headers ?? {}),
    };
    const res = await fetchImpl(`${baseUrl}/streams/position-watch`, {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
      signal: streamOpts.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`position-watch stream failed (HTTP ${res.status}): ${text || res.statusText}`);
    }
    if (!res.body) return;

    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    let buffer = '';

    const parseBlock = (block: string): PositionWatchEvent | null => {
      let event = 'message';
      let id: string | undefined;
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const idx = line.indexOf(':');
        const field = idx === -1 ? line : line.slice(0, idx);
        const value = idx === -1 ? '' : line.slice(idx + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'id') id = value;
        else if (field === 'data') dataLines.push(value);
      }
      if (dataLines.length === 0) return null;
      const raw = dataLines.join('\n');
      let data: any = raw;
      if (raw !== '[DONE]') {
        try { data = JSON.parse(raw); } catch { /* keep string */ }
      }
      return { event, ...(id ? { id } : {}), data, raw };
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const ev = parseBlock(block);
          if (ev) yield ev;
          boundary = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const ev = parseBlock(buffer);
        if (ev) yield ev;
      }
    } finally {
      reader.releaseLock();
    }
  }

  return {
    baseUrl,
    wallets,
    fetch: paidFetch,
    guard,
    call,
    spendSummary: () => guard.summary(),
    clearCache: () => dedupCache.clear(),
    fetchSigningKeys,
    verifyResponse,
    getKeyUsage,
    getMppSessionInfo,
    watchPositions,

    // Core
    dueDiligence: (input, o) => call('due-diligence', input as any, o),
    enrichTokenLight: (input, o) => call('enrich-token-light', input as any, o),
    enrichTokenFull: (input, o) => call('enrich-token-full', input as any, o),
    enrichWalletLight: (input, o) => call('enrich-wallet-light', input as any, o),
    enrichWalletFull: (input, o) => call('enrich-wallet-full', input as any, o),
    parseTransaction: (input, o) => call('parse-transaction', input as any, o),

    // Trenches
    runnerScan: (input = {}, o) => call('runner-scan', input as any, o),
    smartMoneyTrenches: (input = {}, o) => call('smart-money-trenches', input as any, o),
    trenchesCheck: (input, o) => call('trenches-check', input as any, o),
    trenchesScan: (input = {}, o) => call('trenches-scan', input as any, o),
    exitSignal: (input, o) => call('exit-signal', input as any, o),
    audaceIntentCheck: (input, o) => call('audace-intent-check', input as any, o),
    attentionMomentum: (input = {}, o) => call('attention-momentum', input as any, o),

    // Perps
    perpsVenueComparison: (input, o) => call('perps-venue-comparison', input as any, o),
    perpsCrossVenueFunding: (input, o) => call('perps-cross-venue-funding', input as any, o),
    perpsMarketStructure: (input = {}, o) => call('perps-market-structure', input as any, o),
    perpsBasisSignal: (input, o) => call('perps-basis-signal', input as any, o),
    xstockBasis: (input, o) => call('xstock-basis', input as any, o),
    perpsMarketTrend: (input = {}, o) => call('perps-market-trend', input as any, o),
    perpsTraderProfile: (input, o) => call('perps-trader-profile', input as any, o),

    // Smart money & whales
    smartMoneyFlow: (input = {}, o) => call('smart-money-flow', input as any, o),
    copyTradeSignals: (input, o) => call('copy-trade-signals', input as any, o),
    whaleWatch: (input, o) => call('whale-watch', input as any, o),
    hyperliquidSmartMoney: (input = {}, o) => call('hyperliquid-smart-money', input as any, o),
    hyperliquidTraderProfile: (input, o) => call('hyperliquid-trader-profile', input as any, o),

    // Discovery, signals & alerts
    query: (input, o) => call('query', input as any, o),
    trendingSignals: (input = {}, o) => call('trending-signals', input as any, o),
    newTokens: (input = {}, o) => call('new-tokens', input as any, o),
    consensusSignal: (input = {}, o) => call('consensus-signal', input as any, o),
    feedLatest: (input = {}, o) => call('feed-latest', input as any, o),
    checkAlerts: (input, o) => call('check-alerts', input as any, o),
    protocolProfile: (input, o) => call('protocol-profile', input as any, o),

    // Temporal
    tokenTrend: (input, o) => call('token-trend', input as any, o),
    walletHistory: (input, o) => call('wallet-history', input as any, o),
    portfolioHistory: (input, o) => call('portfolio-history', input as any, o),

    // Composition
    batchEnrich: (input, o) => call('batch-enrich', input as any, o),
    compareTokens: (input, o) => call('compare-tokens', input as any, o),
    compareWallets: (input, o) => call('compare-wallets', input as any, o),
    walletGraph: (input, o) => call('wallet-graph', input as any, o),
    walletLinkCheck: (input, o) => call('wallet-link-check', input as any, o),

    // StonkFun
    stonkPairs: (input = {}, o) => call('stonk-pairs', input as any, o),
    stonkGems: (input = {}, o) => call('stonk-gems', input as any, o),
    stonkScreener: (input = {}, o) => call('stonk-screener', input as any, o),
    stonkRewardRisk: (input, o) => call('stonk-reward-risk', input as any, o),
    stonkYield: (input, o) => call('stonk-yield', input as any, o),
    stonkYieldBatch: (input = {}, o) => call('stonk-yield-batch', input as any, o),
    stonkAlerts: (input, o) => call('stonk-alerts', input as any, o),
    stonkQuote: (input, o) => call('stonk-quote', input as any, o),
    stonkCreator: (input, o) => call('stonk-creator', input as any, o),
    stonkMarketPulse: (input = {}, o) => call('stonk-market-pulse', input as any, o),
    stonkLaunchIntel: (input = {}, o) => call('stonk-launch-intel', input as any, o),
    stonkLaunchPreflight: (input, o) => call('stonk-launch-preflight', input as any, o),

    // Collectibles
    gachaEvScan: (input = {}, o) => call('gacha-ev-scan', input as any, o),
  };
}
