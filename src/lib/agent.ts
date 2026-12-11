import { createAgentApp } from "@lucid-agents/hono";
import { blockTaskRoutes } from "./tasks-guard";
import {
  decodePaymentFailureReason,
  isRealPaymentAttempt,
  paymentsRequired,
  paywallClosedMiddleware,
  skipX402ForMpp,
} from "./payment-guard";
import { extractClientIp, sanitizeErrorMessage, timingSafeBearerMatch } from "./security";
import { ProvenanceSigner, detectDegradedBody, extractSettlementMeta } from "./provenance";
import {
  createSolanaMppSessionSystem,
  isSolanaMppCredential,
  shouldRouteToSolanaSession,
  type SolanaMppSessionSystem,
} from "./mpp-session";
import {
  createPositionWatchStream,
  POSITION_WATCH_OPEN_USD,
} from "./position-watch-stream";
import {
  ApiKeyManager,
  POSITION_WATCH_API_KEY_CREDITS,
  extractApiKey,
  type ApiKeyChargeSuccess,
  type ApiKeyPlanId,
  type ApiKeyStatus,
} from "./api-keys";
import { BillingService } from "./billing";
import { createAgent } from "@lucid-agents/core";
import { http } from "@lucid-agents/http";
// NOTE: Lucid's payments plugin only supports EVM (ExactEvmScheme).
// We handle Solana x402 payments manually with @x402/svm below.

// x402 payment middleware
import { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer } from "@x402/hono";
import { x402ResourceServer } from "@x402/hono";
import { settleFirstMiddleware, settleFirstStats, rollDay as rollSettleFirstDay } from "./settle-first";
import { CacheWarmer } from "./cache-warmer";
import { computeStatus, type FacilitatorState } from "./status";
import { UpstreamCanary, NULL_CACHE, canaryReasons } from "./upstream-canary";
import { buildLlmsFull } from "./llms-full";
import { buildLlmsTxt } from "./llms-txt";
import { ENDPOINT_SUITES } from "./suites";
import { API_ROBOTS_TXT } from "./root";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import type { RoutesConfig } from "@x402/core/server";

// Data source clients
import { Cache } from "../cache";
import { HeliusClient } from "../sources/helius";
import { DexScreenerClient } from "../sources/dexscreener";
import { JupiterClient } from "../sources/jupiter";
import { SolanaRpcClient } from "../sources/solana-rpc";
import { SERVICE_DESCRIPTION } from "./service-description";
import { DefiLlamaClient } from "../sources/defi-llama";
import { BirdeyeClient } from "../sources/birdeye";

// Enrichers
import { WalletProfiler } from "../enrichers/wallet-profiler";
import { TokenAnalyzer } from "../enrichers/token-analyzer";
import { TxParser } from "../enrichers/tx-parser";
import { WhaleWatcher } from "../enrichers/whale-watch";
import { GraphMapper } from "../enrichers/graph-mapper";
import { CopyTradeAnalyzer } from "../enrichers/copy-trade-analyzer";
import { DueDiligenceAnalyzer } from "../enrichers/due-diligence";
import { ProtocolAnalyzer } from "../enrichers/protocol-analyzer";
import { PerpsAnalyzer } from "../enrichers/perps-analyzer";
import { JupiterPerpsClient } from "../sources/jupiter-perps";
import { TrendingSignalsAnalyzer } from "../enrichers/trending-signals";
import { SmartMoneyAnalyzer } from "../enrichers/smart-money-flow";
import { TrenchesSmartMoneyAnalyzer } from "../enrichers/trenches-smart-money";
import { RunnerDetector } from "../enrichers/runner-detector";

// Entrypoint registration
import { registerWalletEntrypoints } from "../entrypoints/wallet";
import { registerTokenEntrypoints } from "../entrypoints/token";
import { registerTransactionEntrypoint } from "../entrypoints/transaction";
import { registerWhaleWatchEntrypoint } from "../entrypoints/whale-watch";
import { registerBatchEntrypoint } from "../entrypoints/batch";
import { registerGraphEntrypoint } from "../entrypoints/graph";
import { registerWalletLinkEntrypoint } from "../entrypoints/wallet-link";
import { WalletLinkChecker } from "../enrichers/wallet-link";
import { registerCopyTradeEntrypoint } from "../entrypoints/copy-trade";
import { registerDueDiligenceEntrypoint } from "../entrypoints/due-diligence";
import { registerQueryEntrypoint } from "../entrypoints/query";
import { registerCompareEntrypoints } from "../entrypoints/compare";
import { registerTrendEntrypoints } from "../entrypoints/trend";
import { registerDiscoveryEntrypoint } from "../entrypoints/discovery";
import { registerProtocolEntrypoint } from "../entrypoints/protocol";
import { registerPerpsEntrypoints } from "../entrypoints/perps";
import { registerPerpsCrossVenueEntrypoint } from "../entrypoints/perps-cross-venue";
import { registerPerpsVenueComparisonEntrypoint } from "../entrypoints/perps-venue-comparison";
import { registerPerpsBasisSignalEntrypoint } from "../entrypoints/perps-basis-signal";
import { AdrenaClient } from "../sources/adrena";
import { PerpReferenceClient } from "../sources/perp-reference";
import { FlashPerpsClient } from "../sources/flash-perps";
import { PhoenixPerpsClient } from "../sources/phoenix-perps";
import { HyperliquidAnalyzer } from "../enrichers/hyperliquid-analyzer";
import { HyperliquidSmartMoneyAnalyzer } from "../enrichers/hyperliquid-smart-money";
import { registerHyperliquidEntrypoints } from "../entrypoints/hyperliquid";
import { PerpsCrossVenueAnalyzer } from "../enrichers/perps-cross-venue";
import { PerpsVenueComparator } from "../enrichers/perps-venue-comparison";
import { PerpsBasisAnalyzer } from "../enrichers/perps-basis-signal";
import { CollectorCryptClient } from "../sources/collector-crypt";
import { GachaAnalyzer } from "../enrichers/gacha-analyzer";
import { registerGachaEntrypoint } from "../entrypoints/gacha";
import { registerOrchestrationEntrypoints } from "../entrypoints/orchestration";
import { registerTrenchesEntrypoints, registerTrenchesScanEntrypoint, registerTrenchesCheckEntrypoint } from "../entrypoints/trenches";
import { TrenchesScanOrchestrator } from "../enrichers/trenches-scan";
import { TrenchesCheckAnalyzer } from "../enrichers/trenches-check";
import { registerExitSignalEntrypoint } from "../entrypoints/exit";
import { ExitSignalAnalyzer } from "../enrichers/exit-analyzer";
import { registerXstockBasisEntrypoint } from "../entrypoints/xstock-basis";
import { XstockBasisAnalyzer } from "../enrichers/xstock-basis";
import { registerAudaceEntrypoints } from "../entrypoints/audace";
import { AudaceIntentChecker } from "../enrichers/audace-intent-check";
import { StonkFunClient } from "../sources/stonkfun";
import { TransferTaxReader } from "../sources/token-2022";
import { StonkIndex } from "../enrichers/stonk-index";
import { StonkRewardRiskAnalyzer } from "../enrichers/stonk-reward-risk";
import { StonkYieldAnalyzer } from "../enrichers/stonk-yield";
import { StonkPreflightAnalyzer } from "../enrichers/stonk-preflight";
import { StonkQuoteAnalyzer } from "../enrichers/stonk-quote";
import { registerStonkEntrypoints } from "../entrypoints/stonk";
import { StonkCreatorAnalyzer } from "../enrichers/stonk-creator";
import { StonkPulseAnalyzer } from "../enrichers/stonk-pulse";
import { formatStonkRewardRiskBriefing } from "../formatters/llm-stonk";
import { INPUT_EXAMPLES } from "./input-examples";
import OUTPUT_EXAMPLES from "./output-examples.json";
import { describeSchema, rankTags } from "./discovery-meta";
import { registerRunnerEntrypoint } from "../entrypoints/runner";
import { registerFeedEntrypoint } from "../entrypoints/feed";
import { FeedStore } from "../enrichers/feed-store";
import { registerSignalEntrypoint } from "../entrypoints/signals";
import { SignalTracker } from "../enrichers/signal-tracker";
import { registerAlertEntrypoint } from "../entrypoints/alerts";
import { AlertChecker } from "../enrichers/alert-checker";
import { CONFIG, PRICING, FREE_ENDPOINTS, CACHE_TTL, SETTLE_FIRST_ENDPOINTS, WARM_DEMAND_WINDOW_SEC } from "../config";

// --- Agent setup ---

const agent = await createAgent({
  name: process.env.AGENT_NAME ?? "SolEnrich",
  version: process.env.AGENT_VERSION ?? "1.0.0",
  description:
    process.env.AGENT_DESCRIPTION ?? SERVICE_DESCRIPTION,
})
  .use(http())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent, { beforeMount: blockTaskRoutes });

// --- Shared cache ---
// One instance for data + metrics: a silent Redis init failure can't split
// them across different backends (Redis vs in-memory).

const cache = new Cache();
const apiKeyManager = new ApiKeyManager({ cache });
const billingService = new BillingService({ apiKeys: apiKeyManager });
/** Tracks requests authorized via API key so x402/MPP/paywallClosed step aside cleanly. */
const apiKeyAuthByReq = new WeakMap<Request, ApiKeyChargeSuccess>();

// --- Metrics middleware (fire-and-forget Redis counters) ---
// Registered BEFORE the payment middleware so the request body can be cloned
// while the stream is still pristine — Request.clone() throws once the handler
// has consumed the body, which silently broke entity metrics when this ran last.

const metricsCache = cache;
const METRICS_TTL = 90 * 86400; // 90 days for daily aggregates
const HOURLY_TTL = 96 * 3600;   // 96h for hourly buckets — attention-momentum needs 3×24h windows + margin

// Caller identity extraction lives in ./caller-id (pure, unit-tested —
// see test/caller-id.test.ts). Handles x402 Solana + Base/EVM payloads,
// MPP credential hashes, and IP fallback.
import { extractCaller, dogfoodCallerIds } from './caller-id';

// Our own wallets (list in ./caller-id). Extend with DOGFOOD_WALLETS=addr1,addr2.
const DOGFOOD_CALLER_IDS = dogfoodCallerIds(process.env.DOGFOOD_WALLETS);

// --- OOM hardening (2026-07-16): in-flight tracker + memory watchdog ---
// The Jul 5 + Jul 15 8GB OOM kills left no trace in logs (no invoke lines at
// spike time). Track what's running so the next spike identifies itself.
const inflight = new Map<string, number>();
app.use('*', async (c, next) => {
  const route = `${c.req.method} ${c.req.path}`;
  inflight.set(route, (inflight.get(route) ?? 0) + 1);
  try {
    await next();
  } finally {
    const n = (inflight.get(route) ?? 1) - 1;
    if (n <= 0) inflight.delete(route);
    else inflight.set(route, n);
  }
});

const RSS_WARN_BYTES = 1_073_741_824; // 1GB — ~5x normal baseline, far below the 8GB cap
// Redis command budget watch (2026-09-16). Upstash bills per command; a
// background regression (the price refresh, ~75K/day) exhausted the free
// tier before anyone noticed. Warn once an hour once today's count passes
// the threshold. Default 100K/day ≈ $0.20/day on pay-as-you-go.
const REDIS_WARN_PER_DAY = Number(process.env.REDIS_WARN_PER_DAY ?? 100_000);
let redisDay = new Date().toISOString().slice(0, 10);
let redisDayStart = cache.commandCount;
let redisLastWarnHour = '';
setInterval(() => {
  const rss = process.memoryUsage().rss;
  if (rss > RSS_WARN_BYTES) {
    const active = [...inflight.entries()].map(([r, n]) => `${r} x${n}`).join(', ') || 'none';
    console.warn(`[memwatch] RSS ${(rss / 1e6).toFixed(0)}MB — in-flight: ${active}`);
  }
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  if (day !== redisDay) { redisDay = day; redisDayStart = cache.commandCount; }
  if (day !== settleFailures.day) {
    settleFailures.day = day;
    settleFailures.today = 0;
    settleFailures.malformedProbesToday = 0;
    settleFailures.byReason = {};
  }
  const today = cache.commandCount - redisDayStart;
  const hour = now.toISOString().slice(0, 13);
  if (today > REDIS_WARN_PER_DAY && hour !== redisLastWarnHour) {
    redisLastWarnHour = hour;
    const byOp = Object.entries(cache.stats().by_op).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k}=${v}`).join(' ');
    console.warn(`[rediswatch] ${today.toLocaleString()} Redis commands since 00:00 UTC (threshold ${REDIS_WARN_PER_DAY.toLocaleString()}; ≈$${((today * 30) / 100_000 * 0.2).toFixed(2)}/mo at this pace) — top ops since boot: ${byOp}`);
  }
}, 60_000).unref?.();

// Free surfaces were invisible in logs — log hits with IP so unpaid traffic
// (crawlers, scanners) leaves a trace.
const clientIp = (c: { req: { header: (name: string) => string | undefined }; env?: any }) =>
  extractClientIp((name) => c.req.header(name), c.env?.IP?.address);
app.use('/demo/*', async (c, next) => {
  console.log(`[demo] ${c.req.method} ${c.req.path} from ${clientIp(c)}`);
  await next();
});
app.use('/mcp', async (c, next) => {
  console.log(`[mcp] ${c.req.method} from ${clientIp(c)}`);
  await next();
});

// Per-endpoint Redis cost, in memory, since boot. Approximate under concurrency
// (the delta spans every command issued while this request was in flight), but
// it answers "what does a buyer like 2otm6W… cost us in commands" without a
// dashboard. Surfaced in /metrics → process.redis.
const redisPerCall = new Map<string, { calls: number; commands: number }>();
// Demand-driven cache warmer for the slow default-input endpoints. Entries are
// registered once the enrichers exist (below); demand is noted per 200 here.
const warmer = new CacheWarmer({ defaultDemandWindowSec: WARM_DEMAND_WINDOW_SEC });
// Paid attempts that came back 402 (payment attached, verification or settlement refused).
const settleFailures = {
  today: 0,
  malformedProbesToday: 0,
  day: new Date().toISOString().slice(0, 10),
  lastReason: null as string | null,
  lastPayer: null as string | null,
  lastEndpoint: null as string | null,
  lastAt: null as number | null,
  byReason: {} as Record<string, number>,
};

// Dedicated zero-funds Ed25519 attestation signer (Milestone 3). Never uses the
// treasury/payout private key. Active when PROVENANCE_SIGNING_KEY is set.
let provenanceSigner: ProvenanceSigner | null = null;
if (process.env.PROVENANCE_SIGNING_KEY?.trim()) {
  try {
    provenanceSigner = new ProvenanceSigner({
      privateKey: process.env.PROVENANCE_SIGNING_KEY,
      kid: process.env.PROVENANCE_KEY_ID,
    });
    console.log(`[provenance] Ed25519 receipt signer enabled — kid=${provenanceSigner.kid}, pubkey=${provenanceSigner.publicKeyDoc.public_key_base58}`);
  } catch (err) {
    console.error('[provenance] Failed to init PROVENANCE_SIGNING_KEY — receipts disabled:', err instanceof Error ? err.message : err);
  }
}

app.use('/entrypoints/*/invoke', async (c, next) => {
  const startedAt = Date.now();
  const redisBefore = cache.commandCount;
  // Clone before next() — payment middleware + handler consume the body stream.
  let reqClone: Request | null = null;
  try { reqClone = c.req.raw.clone(); } catch { reqClone = null; }
  // x402 v2 sends the payment in `payment-signature`; v1 used `x-payment`.
  // Reading only the v1 name silently IP-attributed every v2 payer until
  // 2026-08-02 (found via the paid-200-attributed-to-IP diagnostic).
  const xPaymentHeader = c.req.header('payment-signature') ?? c.req.header('x-payment');
  const authHeader = c.req.header('authorization');
  const apiKeyHeader = c.req.header('x-api-key');
  const forwardedFor = c.req.header('x-forwarded-for');

  await next();

  // ALWAYS drain the clone, whatever the status. `Request.clone()` tees the body
  // stream; on Bun 1.3.14 an abandoned tee branch retains ~260KB per request and
  // is never reclaimed (measured: 15k requests -> +3.8GB, twice, reproducibly).
  // 402 is our most common response, so this was the whole 1.9GB/day OOM climb.
  // Cancelling the branch does NOT release it — it has to be read. Do not move
  // this below the status check. Root-caused 2026-08-09.
  let cloneText: string | null = null;
  if (reqClone) {
    try { cloneText = await reqClone.text(); } catch { cloneText = null; }
  }

  // One structured line per invocation, every status. Added 2026-09-16 after
  // "which endpoint did the 1,047-call buyer use?" took an hour of on-chain
  // forensics because Redis was capped and nothing else recorded the key.
  // grep '[invoke]' in Railway logs answers it from now on. Payer is the x402
  // wallet (public), the MPP credential hash, or an IP for unpaid calls.
  const endpointKey = c.req.path.split('/')[2];
  const payer = extractCaller(xPaymentHeader, authHeader, forwardedFor, apiKeyHeader) ?? 'unknown';
  const redisUsed = cache.commandCount - redisBefore;
  // user-agent names the client (x402 fetch lib, pay CLI, python, a platform)
  // — the only hint we get about WHERE a caller found us (2026-09-16: the
  // first organic buyer's discovery channel could not be reconstructed).
  const ua = (c.req.header('user-agent') ?? '-').replace(/\s+/g, ' ').slice(0, 80);
  console.log(`[invoke] key=${endpointKey} status=${c.res.status} ms=${Date.now() - startedAt} redis=${redisUsed} payer=${payer} ua="${ua}"`);
  // A 402 with a payment attached is a FAILED SETTLEMENT, not an unpaid probe.
  // 2026-09-12 → 09-17: CDP's free tier (1,000 settlements/month) ran out
  // mid-session for the first organic buyer and every paid call after it was
  // refused for five days with nothing in the logs but ordinary-looking 402s.
  // Decode the facilitator's reason so the line says why.
  if (c.res.status === 402 && (payer.startsWith('x402:') || payer.startsWith('mpp:'))) {
    const reason = decodePaymentFailureReason(c.res.headers);
    if (isRealPaymentAttempt(payer)) {
      settleFailures.today++;
      settleFailures.lastReason = reason;
      settleFailures.lastPayer = payer;
      settleFailures.lastEndpoint = endpointKey;
      settleFailures.lastAt = Date.now();
      if (Object.keys(settleFailures.byReason).length < 20 || reason in settleFailures.byReason) {
        settleFailures.byReason[reason] = (settleFailures.byReason[reason] ?? 0) + 1;
      }
      console.warn(`[settle-fail] key=${endpointKey} payer=${payer} reason="${reason}"`);
    } else {
      settleFailures.malformedProbesToday++;
      console.warn(`[settle-probe] key=${endpointKey} payer=${payer} reason="${reason}" ua="${ua}"`);
    }
  }
  if (c.res.status === 200) {
    warmer.note(endpointKey);
    const r = redisPerCall.get(endpointKey) ?? { calls: 0, commands: 0 };
    r.calls++; r.commands += redisUsed; redisPerCall.set(endpointKey, r);

    // Attach Ed25519 signed provenance receipt via HTTP headers (zero JSON body changes).
    // Consume the body once (no Response.clone() — avoids Bun's tee retention leak).
    if (provenanceSigner) {
      try {
        const bodyBytes = new Uint8Array(await c.res.arrayBuffer());
        const bodyText = new TextDecoder().decode(bodyBytes);
        const isFree = !(endpointKey in PRICING);
        const { settlementTx, paymentRail } = extractSettlementMeta(
          c.res.headers.get('payment-response') ?? c.res.headers.get('x-payment-response'),
          authHeader,
          isFree,
          apiKeyAuthByReq.has(c.req.raw),
        );
        const signed = provenanceSigner.signResponse({
          endpoint: endpointKey,
          bodyBytes,
          degraded: detectDegradedBody(bodyText),
          settlementTx,
          paymentRail,
        });
        const headers = new Headers(c.res.headers);
        headers.set('X-SolEnrich-Receipt', signed.receiptHeader);
        headers.set('X-SolEnrich-Signature', signed.signatureHeader);
        headers.delete('Content-Length');
        c.res = new Response(bodyBytes, { status: c.res.status, headers });
      } catch (err) {
        console.warn('[provenance] signing failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  // Only count successful responses
  if (c.res.status !== 200) return;
  try {
    const path = c.req.path; // e.g. /entrypoints/enrich-wallet-light/invoke
    const endpoint = path.split('/')[2]; // extract key
    const now = new Date();
    const date = now.toISOString().slice(0, 10); // YYYY-MM-DD
    const hour = now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
    const warnWrite = (err: unknown) => console.warn('[metrics] write failed:', err);

    // Fire-and-forget — don't await, don't block response
    metricsCache.incr(`metrics:calls:${endpoint}:${date}`, METRICS_TTL).catch(warnWrite);
    metricsCache.incr(`metrics:calls:total:${date}`, METRICS_TTL).catch(warnWrite);

    // Distinct-caller tracking — Feed V1 validation gate prerequisite
    const caller = extractCaller(xPaymentHeader, authHeader, forwardedFor, apiKeyHeader);
    if (caller) {
      metricsCache.sadd(`metrics:callers:${endpoint}:${date}`, caller, METRICS_TTL).catch(warnWrite);
      metricsCache.sadd(`metrics:callers:total:${date}`, caller, METRICS_TTL).catch(warnWrite);
      // A paid endpoint returned 200 but attribution fell through to IP — some
      // payment rail we don't recognize. Log header NAMES (never values) so we
      // can identify the rail from prod logs. (Observed 2026-08-02: several
      // paid 200s tracked as ip:* — see CHECKPOINT.)
      if (caller.startsWith('ip:') && endpoint in PRICING) {
        console.warn(`[caller-id] paid 200 on ${endpoint} attributed to ${caller} — headers: ${[...c.req.raw.headers.keys()].sort().join(',')}`);
      }
    }

    // Extract the queried address/mint from the pre-handler body clone (already
    // drained to `cloneText` above — never re-read the stream).
    // Our own wallets are skipped: these counters feed consensus-signal and
    // attention-momentum, which sell other agents' interest, not our bots'.
    if (cloneText && !(caller && DOGFOOD_CALLER_IDS.has(caller))) {
      try {
        const body = JSON.parse(cloneText);
        const input = body?.input ?? body;
        const address = input?.address || input?.mint || input?.protocol;
        if (address && typeof address === 'string') {
          const type = input?.mint ? 'token' : input?.protocol ? 'protocol' : 'wallet';
          metricsCache.incr(`metrics:${type}s:${address}:${date}`, METRICS_TTL).catch(warnWrite);
          metricsCache.incr(`metrics:${type}s:${address}:hour:${hour}`, HOURLY_TTL).catch(warnWrite);
        }
        // Track batch items
        if (input?.items && Array.isArray(input.items)) {
          for (const item of input.items) {
            const addr = item?.address || item?.mint;
            if (addr) {
              const t = item?.mint ? 'token' : 'wallet';
              metricsCache.incr(`metrics:${t}s:${addr}:${date}`, METRICS_TTL).catch(warnWrite);
              metricsCache.incr(`metrics:${t}s:${addr}:hour:${hour}`, HOURLY_TTL).catch(warnWrite);
            }
          }
        }
        // Track comparison addresses
        if (input?.addresses && Array.isArray(input.addresses)) {
          for (const addr of input.addresses) {
            if (typeof addr === 'string') {
              metricsCache.incr(`metrics:entities:${addr}:${date}`, METRICS_TTL).catch(warnWrite);
              metricsCache.incr(`metrics:entities:${addr}:hour:${hour}`, HOURLY_TTL).catch(warnWrite);
            }
          }
        }
      } catch { /* body parse failed — still count the endpoint call */ }
    }
  } catch { /* metrics must never break the response */ }
});

console.log('[metrics] Request counter middleware enabled');

// --- x402 Payment Middleware (Solana USDC + optional Base USDC) ---

const PAYMENT_NETWORK = (
  process.env.PAYMENT_NETWORK === "devnet"
    ? "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
    : "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
) as `${string}:${string}`;
const PAY_TO = process.env.AGENT_WALLET_ADDRESS ?? CONFIG.solana.walletAddress;
const PAYMENTS_ENABLED = process.env.PAYMENTS_ENABLED?.toLowerCase() === "true" && PAY_TO !== "";

// Base USDC as a second accepts entry (dual-network is the x402 ecosystem norm —
// 98.7% of Solana-accepting bazaar services also quote Base; see CLAUDE.md
// "Distribution strategy" 2026-07-07). Flag-gated: activates only when
// EVM_PAY_TO (a Base address we control) is set. CDP is Base's home
// facilitator, so the same facilitator client settles both networks.
const BASE_NETWORK = "eip155:8453" as `${string}:${string}`;
const EVM_PAY_TO = process.env.EVM_PAY_TO ?? "";
const BASE_ACCEPTS_ENABLED = PAYMENTS_ENABLED && EVM_PAY_TO !== "";
// Set true once the MPP charge handlers are installed (see skipX402ForMpp).
let mppActive = false;
// Set once Solana native MPP session channels are installed (Milestone 4).
let solanaSessionSystem: SolanaMppSessionSystem | null = null;

// Build x402 resource server eagerly so we can catch auth/network failures before
// the process enters its restart loop. If init fails we log and fall back to
// MPP/Stripe + free endpoints only — no crash, no Railway health-check flapping.
let resourceServer: x402ResourceServer | null = null;
// Kept for /status: one cheap authenticated call to the facilitator's
// supported-networks route, cached 5 min, proves "a payment could settle now".
let statusFacilitator: HTTPFacilitatorClient | null = null;
if (PAYMENTS_ENABLED) {
  // CDP x402 facilitator — speaks current @x402/core 2.6 schema, supports Solana mainnet,
  // and auto-registers us on the x402 bazaar. Reads CDP_API_KEY_ID + CDP_API_KEY_SECRET from env.
  const { facilitator } = await import("@coinbase/x402");
  const facilitatorClient = new HTTPFacilitatorClient(facilitator);
  statusFacilitator = facilitatorClient;
  try {
    const rs = new x402ResourceServer(facilitatorClient)
      .register(PAYMENT_NETWORK, new ExactSvmScheme());
    if (BASE_ACCEPTS_ENABLED) {
      rs.register(BASE_NETWORK, new ExactEvmScheme());
    }
    await rs.initialize();
    resourceServer = rs;
    console.log(`[x402] Facilitator reachable, auth verified${BASE_ACCEPTS_ENABLED ? ' (Solana + Base accepts)' : ' (Solana only — set EVM_PAY_TO to add Base)'}`);
  } catch (err) {
    console.error('[x402] Facilitator init failed — x402 payments DISABLED for this process. Fix CDP_API_KEY_ID/CDP_API_KEY_SECRET or FACILITATOR_URL and redeploy. Error:', err);
  }
}

// Production must never serve paid endpoints unpaid: if the x402 middleware
// cannot be installed there, paid routes return 503 (see the else-if below).
const PAYMENTS_REQUIRED = paymentsRequired(process.env);
const PAYWALL_CLOSED = PAYMENTS_REQUIRED && !(PAYMENTS_ENABLED && resourceServer);

// --- Credit-Weighted Developer API Keys (Pillar 0) ---
// Runs ahead of x402 / MPP. Requests WITHOUT an `sl_free_...` or `sl_pro_...`
// key return `next()` immediately with zero Redis calls and zero behavior change.
app.use("/entrypoints/*", async (c, next) => {
  if (c.req.method !== 'POST') return next();
  const [, , key = '', action = ''] = c.req.path.split('/');
  if (!key || (action !== 'invoke' && action !== 'stream')) return next();

  const rawKey = extractApiKey((name) => c.req.header(name));
  if (!rawKey) return next();

  const charge = await apiKeyManager.authorizeAndCharge({ rawKey, endpointKey: key });
  if (!charge.ok) {
    if (charge.headers) {
      for (const [hk, hv] of Object.entries(charge.headers)) c.header(hk, hv);
    }
    return c.json(
      {
        error: charge.code,
        message: charge.message,
        ...(charge.details ?? {}),
      },
      charge.status,
    );
  }

  apiKeyAuthByReq.set(c.req.raw, charge);
  for (const [hk, hv] of Object.entries(charge.headers)) c.header(hk, hv);
  await next();
});

if (PAYMENTS_ENABLED && resourceServer) {

  // Build per-route pricing config with Bazaar discovery metadata.
  // Declaring `extensions.bazaar` on each route tells @x402/hono to load the
  // bazaar extension, and the facilitator catalogs us on every settlement.
  // Without this, CDP sees our payments but never indexes us into agentic.market
  // or the x402 bazaar.
  const { declareDiscoveryExtension } = await import('@x402/extensions');

  // Per-endpoint bazaar search tags (@x402 2.17+). Up to 5 per resource, each <=32
  // ASCII chars. These are the DEDICATED bazaar search field — they make us rank for
  // the capability queries agents type ("cross-venue perps funding", "wallet risk",
  // "rug check"), not just brand/description matches. DEFAULT_TAGS covers anything
  // unmapped. Invalid values are soft-dropped by the facilitator (never break the 402).
  const DEFAULT_TAGS = ['solana', 'onchain-data', 'ai-agents', 'defi', 'x402'];
  const BAZAAR_TAGS: Record<string, string[]> = {
    'enrich-wallet-light': ['solana', 'wallet-risk', 'wallet-profiling', 'onchain', 'ai-agents'],
    'enrich-wallet-full': ['solana', 'wallet-risk', 'defi-positions', 'onchain', 'ai-agents'],
    'wallet-graph': ['solana', 'wallet-graph', 'wallet-clustering', 'smart-money', 'onchain'],
    'wallet-link-check': ['solana', 'wallet-link', 'same-owner', 'x402-trust', 'sybil-detection'],
    'wallet-history': ['solana', 'wallet-history', 'portfolio', 'onchain', 'ai-agents'],
    'compare-wallets': ['solana', 'wallet-comparison', 'wallet-risk', 'onchain', 'ai-agents'],
    'copy-trade-signals': ['solana', 'copy-trade', 'smart-money', 'trader-pnl', 'ai-agents'],
    'portfolio-history': ['solana', 'portfolio', 'wallet-history', 'onchain', 'ai-agents'],
    'enrich-token-light': ['solana', 'token-risk', 'onchain', 'ai-agents', 'defi'],
    'enrich-token-full': ['solana', 'token-risk', 'holder-analysis', 'rug-detection', 'onchain'],
    'due-diligence': ['solana', 'due-diligence', 'rug-detection', 'token-risk', 'ai-agents'],
    'compare-tokens': ['solana', 'token-comparison', 'token-risk', 'due-diligence', 'onchain'],
    'token-trend': ['solana', 'token-trend', 'onchain', 'ai-agents', 'defi'],
    'new-tokens': ['solana', 'new-tokens', 'token-discovery', 'rug-detection', 'trending'],
    'protocol-profile': ['solana', 'defi', 'protocol-analytics', 'tvl', 'yield'],
    'parse-transaction': ['solana', 'transaction', 'tx-parsing', 'onchain', 'ai-agents'],
    'batch-enrich': ['solana', 'batch', 'enrichment', 'onchain', 'ai-agents'],
    'whale-watch': ['solana', 'whale-tracking', 'smart-money', 'onchain', 'ai-agents'],
    'smart-money-flow': ['solana', 'smart-money', 'netflow', 'whale-tracking', 'trending'],
    'smart-money-trenches': ['solana', 'memecoin', 'smart-money', 'new-tokens', 'trenches'],
    'runner-scan': ['solana', 'memecoin', 'momentum', 'token-discovery', 'trenches'],
    'trenches-scan': ['solana', 'memecoin', 'smart-money', 'momentum', 'trenches'],
    'trenches-check': ['solana', 'memecoin', 'token-vetting', 'smart-money', 'trenches'],
    'exit-signal': ['solana', 'memecoin', 'exit', 'sell-signal', 'trenches'],
    'audace-intent-check': ['solana', 'trading-league', 'swap-intent', 'exit', 'trenches'],
    'trending-signals': ['solana', 'trending', 'smart-money', 'new-tokens', 'signals'],
    'consensus-signal': ['solana', 'agent-attention', 'consensus', 'signals', 'smart-money'],
    'attention-momentum': ['solana', 'agent-attention', 'momentum', 'signals', 'divergence'],
    'query': ['solana', 'onchain-data', 'natural-language', 'ai-agents', 'defi'],
    'feed-latest': ['solana', 'intelligence-feed', 'trending', 'onchain', 'ai-agents'],
    'check-alerts': ['solana', 'alerts', 'perps-alerts', 'whale-tracking', 'ai-agents'],
    'perps-market-structure': ['solana', 'perps', 'funding-rate', 'jupiter-perps', 'open-interest'],
    'perps-trader-profile': ['solana', 'perps', 'trader-profile', 'trader-pnl', 'smart-money'],
    'perps-cross-venue-funding': ['solana', 'perps', 'funding-rate', 'cross-venue', 'arbitrage'],
    'perps-venue-comparison': ['solana', 'perps', 'venue-comparison', 'funding-rate', 'best-entry'],
    'perps-basis-signal': ['solana', 'perps', 'basis-trade', 'funding-rate', 'yield'],
    'xstock-basis': ['xstocks', 'tokenized-stocks', 'basis-trade', 'funding-rate', 'rwa'],
    'perps-market-trend': ['solana', 'perps', 'market-trend', 'open-interest', 'funding-rate'],
    'hyperliquid-trader-profile': ['hyperliquid', 'perps', 'trader-profile', 'trader-pnl', 'smart-money'],
    'hyperliquid-smart-money': ['hyperliquid', 'smart-money', 'perps', 'positioning', 'copy-trade'],
    'gacha-ev-scan': ['solana', 'jupiter-gacha', 'expected-value', 'trading-cards', 'rwa'],
    // StonkFun: 5 specific terms each (the bazaar keeps 5; agents search "stonkfun yield", "payout status", …).
    'stonk-reward-risk': ['stonkfun', 'payout-status', 'reward-coin', 'transfer-tax', 'token-risk'],
    'stonk-yield': ['stonkfun', 'holder-yield', 'payout-status', 'reward-coin', 'xstocks'],
    'stonk-yield-batch': ['stonkfun', 'holder-yield', 'batch', 'reward-coin', 'xstocks'],
    'stonk-alerts': ['stonkfun', 'payout-alerts', 'watchlist', 'reward-coin', 'holder-yield'],
    'stonk-screener': ['stonkfun', 'screener', 'payout-status', 'holder-yield', 'xstocks'],
    'stonk-launch-preflight': ['stonkfun', 'launchlab', 'launch-preflight', 'token-2022', 'reward-coin'],
    'stonk-gems': ['stonkfun', 'gems', 'reward-coin', 'payout-status', 'xstocks'],
    'stonk-launch-intel': ['stonkfun', 'launch', 'quote-assets', 'xstocks', 'reward-coin'],
    'stonk-quote': ['stonkfun', 'trade-cost', 'transfer-tax', 'holder-yield', 'reward-coin'],
    'stonk-creator': ['stonkfun', 'creator-reputation', 'dev-reputation', 'rug-filter', 'reward-coin'],
    'stonk-market-pulse': ['stonkfun', 'market-breadth', 'market-regime', 'risk-on-risk-off', 'reward-coin'],
  };

  // --- Bazaar input + output examples: src/lib/input-examples.ts + src/lib/output-examples.json ---
  // Input: CDP's bazaar catalogs a parameterized endpoint only with a concrete example (canary 2026-06-28), and
  // agentic.market builds its parameter list ONLY from the example keys (2026-09-25) — so every endpoint has one.
  // Output: one trimmed real response per endpoint (scripts/build-output-examples.ts), replacing the single
  // placeholder every endpoint sent until 2026-09-25. Metadata only; the payment flow is untouched.

  const routeConfig = (key: string, price: string) => {
    const meta = ENDPOINT_META[key];
    const inputSchema = describeSchema(meta?.schema ?? { type: 'object', properties: {} });
    return {
      // Solana USDC first (native chain for the data), Base USDC second when
      // enabled. The payer picks whichever network their wallet signs.
      accepts: [
        {
          scheme: "exact" as const,
          price,
          network: PAYMENT_NETWORK,
          payTo: PAY_TO,
        },
        ...(BASE_ACCEPTS_ENABLED
          ? [{
              scheme: "exact" as const,
              price,
              network: BASE_NETWORK,
              payTo: EVM_PAY_TO,
            }]
          : []),
      ],
      // Pin the canonical HTTPS resource URL. Without this, @x402/core derives the
      // URL from the inbound request — which is `http://` behind Railway's
      // TLS-terminating proxy (it doesn't honor X-Forwarded-Proto). CDP's bazaar
      // indexer drops/mis-keys insecure-scheme resources, which is why our 31 direct
      // per-endpoint resources never cataloged (only the https Orbis proxy row did).
      resource: `https://api.solenrich.com/entrypoints/${key}/invoke`,
      // Bazaar ranking fields (@x402 2.17+): serviceName + per-endpoint tags are the
      // dedicated SEARCH fields the bazaar/agentic.market rank on.
      serviceName: "SolEnrich",
      // The stylized SE mark (1024², black background baked in, so it reads on light and dark pages). Unset until
      // 2026-09-23; curated bazaar/agentic.market entries (e.g. Exa) carry one.
      iconUrl: "https://www.solenrich.com/logo.png",
      tags: rankTags(BAZAAR_TAGS[key] ?? DEFAULT_TAGS),
      description: meta?.description ?? "SolEnrich enrichment endpoint",
      mimeType: "application/json",
      // `declareDiscoveryExtension` already returns `{ bazaar: {...} }`, so assign it
      // DIRECTLY to `extensions`. Wrapping it again under `bazaar` double-nested the
      // metadata (`extensions.bazaar.bazaar.{info,schema}`), which CDP's bazaar indexer
      // can't parse — the root cause of SolEnrich being absent from the x402 Bazaar.
      // This changes only discovery metadata; `accepts[]` and the payment flow are untouched.
      extensions: declareDiscoveryExtension({
        bodyType: 'json',
        input: INPUT_EXAMPLES[key],
        inputSchema: inputSchema as Record<string, unknown>,
        output: {
          example: {
            run_id: 'uuid',
            status: 'succeeded',
            output: (OUTPUT_EXAMPLES as Record<string, unknown>)[key] ?? { briefing: 'string (llm format) or object (json format)' },
          },
        },
      }),
    };
  };

  // Dual-protocol payments: x402 (Solana USDC) + MPP (Stripe fiat) on ALL routes.
  // x402 activates when X-Payment header is present, MPP handles everything else.
  // Agents choose their payment rail — crypto agents use x402, fiat agents use Stripe.
  const MPP_ENABLED = !!process.env.MPP_SECRET_KEY && !!process.env.STRIPE_SECRET_KEY;

  // x402 routes cover ALL endpoints
  const x402RouteEntries = Object.entries(PRICING)
    .map(([key, price]) => [`POST /entrypoints/${key}/invoke`, routeConfig(key, price)] as const);
  const x402Routes: RoutesConfig = Object.fromEntries(x402RouteEntries);
  // One HTTP resource server shared by both middlewares below, so route config,
  // facilitator, and bazaar extension are identical whichever order settles.
  const x402HttpServer = new x402HTTPResourceServer(resourceServer, x402Routes);
  const x402MW = paymentMiddlewareFromHTTPServer(x402HttpServer);
  // Slow endpoints settle BEFORE the handler (see src/lib/settle-first.ts):
  // the stock verify → handler → settle order loses the payment when the
  // handler outlives the payer's ~60s blockhash. Losses (paid, then 5xx) are
  // logged and counted; they are the price of not refusing every settlement.
  const settleFirstMW = settleFirstMiddleware(x402HttpServer, {
    onLoss: ({ key, status, error }) =>
      console.warn(`[settle-first-loss] key=${key} status=${status}${error ? ` error="${error.slice(0, 160)}"` : ''} — buyer paid, handler failed`),
    // Check the input against the entrypoint's own Zod schema before
    // settlement, so a malformed request is refused without a charge.
    validate: (key, input) => {
      const parsed = agent.agent.getEntrypoint(key)?.input?.safeParse(input);
      return parsed && !parsed.success ? parsed.error.issues : null;
    },
  });
  const isSettleFirst = (path: string) => SETTLE_FIRST_ENDPOINTS.has(path.split('/')[2] ?? '');

  // Conditional x402 middleware: x402 is the default payment protocol.
  // Only skip x402 when an explicit MPP credential (Authorization: Payment) is present.
  // No credential → x402 returns 402 with x402 challenge (preferred protocol).
  // X-Payment header → x402 verifies the payment.
  // Authorization: Payment → skip x402, let MPP handle below.
  // Authorization: Payment → skip x402 ONLY when MPP is installed (mppActive);
  // otherwise x402 handles the request, so a stray header cannot skip payment.
  app.use("/entrypoints/*", async (c, next) => {
    if (apiKeyAuthByReq.has(c.req.raw)) {
      // Authorized & charged via Developer API key — skip x402
      await next();
      return;
    }
    if (shouldRouteToSolanaSession((n) => c.req.header(n), !!solanaSessionSystem)) {
      // Solana MPP session challenge request or session voucher credential
      await next();
      return;
    }
    if (skipX402ForMpp(c.req.header('authorization'), mppActive)) {
      // Stripe MPP credential present — skip x402, let MPP middleware handle
      await next();
      return;
    }
    // x402 handles: validates X-Payment if present, returns 402 challenge if not
    if (isSettleFirst(c.req.path)) return settleFirstMW(c, next);
    return x402MW(c, next);
  });

  console.log(`[x402] Payment middleware enabled on ${Object.keys(x402Routes).length} endpoints — ${PAYMENT_NETWORK}, payTo: ${PAY_TO}; settle-first on ${SETTLE_FIRST_ENDPOINTS.size}: ${[...SETTLE_FIRST_ENDPOINTS].join(', ')}`);

  // --- Solana Native MPP Session Channels (Milestone 4) ---
  // Active whenever MPP_SECRET_KEY + PAY_TO are configured. Uses dedicated
  // MPP_SOLANA_OPERATOR_KEY if provided (keeps payout wallet isolated).
  if (process.env.MPP_SECRET_KEY && PAY_TO) {
    try {
      const capUsd = Number(process.env.MPP_SOLANA_CAP_USD ?? '50');
      const closeDelayMin = Number(process.env.MPP_SOLANA_CLOSE_DELAY_MIN ?? '30');
      solanaSessionSystem = await createSolanaMppSessionSystem({
        secretKey: process.env.MPP_SECRET_KEY,
        recipient: PAY_TO,
        operatorPrivateKey: process.env.MPP_SOLANA_OPERATOR_KEY,
        operatorAddress: process.env.MPP_SOLANA_OPERATOR_ADDRESS,
        network: process.env.PAYMENT_NETWORK === 'devnet' ? 'devnet' : 'mainnet',
        capUsd: Number.isFinite(capUsd) && capUsd > 0 ? capUsd : 50,
        closeDelayMs: Number.isFinite(closeDelayMin) && closeDelayMin >= 0 ? closeDelayMin * 60_000 : 30 * 60_000,
        cache,
      });
      for (const [key, price] of Object.entries(PRICING)) {
        const sessionMw = solanaSessionSystem.middlewareFor(key, price);
        app.use(`/entrypoints/${key}/invoke`, async (c, next) => {
          if (apiKeyAuthByReq.has(c.req.raw)) return next();
          return sessionMw(c, next);
        });
      }
      console.log(`[mpp-session] Solana MPP Session Channels enabled on ${Object.keys(PRICING).length} endpoints — network=${solanaSessionSystem.info.network}, cap=$${solanaSessionSystem.info.cap_usd} USDC, operator=${solanaSessionSystem.info.operator}`);
    } catch (err) {
      console.error('[mpp-session] Failed to initialize Solana MPP sessions — continuing without sessions:', err instanceof Error ? err.message : err);
      solanaSessionSystem = null;
    }
  }

  // --- MPP Payment Middleware (Stripe fiat fallback on all endpoints) ---

  if (MPP_ENABLED) {
    const { Mppx } = await import('mppx/hono');
    const { stripe: stripeMpp } = await import('mppx/server');
    const { default: Stripe } = await import('stripe');

    const stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY!);

    const mppx = Mppx.create({
      secretKey: process.env.MPP_SECRET_KEY!,
      methods: [
        stripeMpp.charge({
          client: stripeClient,
          currency: 'usd',
          decimals: 6,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
    });

    const chargeHandler = (mppx as any)['stripe/charge'] ?? (mppx as any).charge;
    if (!chargeHandler) {
      console.error('[mpp] FATAL: No charge handler found on mppx object. Keys:', Object.keys(mppx as any));
    } else {
      for (const key of Object.keys(PRICING)) {
        const mppHandler = chargeHandler({
          amount: PRICING[key as keyof typeof PRICING],
          recipient: PAY_TO,
        });
        // Gate MPP: only run when an MPP credential is actually present.
        // Without this, MPP's paywall overwrites x402's response on every request,
        // including successful x402 payments — we'd see an MPP 402 instead of the
        // enriched 200. This also preserves x402's 402 challenge on the first
        // request (no-payment-yet case), so the client gets the right feePayer.
        app.use(`/entrypoints/${key}/invoke`, async (c, next) => {
          if (apiKeyAuthByReq.has(c.req.raw)) return next();
          const auth = c.req.header('authorization');
          const hasMppCredential = auth?.startsWith('Payment ') && !isSolanaMppCredential(auth);
          if (!hasMppCredential) return next();
          return mppHandler(c, next);
        });
      }
      mppActive = true;
      console.log(`[mpp] MPP + Stripe enabled on ${Object.keys(PRICING).length} endpoints (gated — only runs with Authorization: Payment header)`);
    }
  }
} else if (PAYWALL_CLOSED) {
  // Fail closed (src/lib/payment-guard.ts): without the x402 middleware, Lucid
  // would serve every paid endpoint free. Registered before addEntrypoint.
  app.use("/entrypoints/*", paywallClosedMiddleware(FREE_ENDPOINTS, (req) => apiKeyAuthByReq.has(req)));
  console.error(`[x402] PAYWALL CLOSED — ${!PAYMENTS_ENABLED ? 'PAYMENTS_ENABLED is not "true" or AGENT_WALLET_ADDRESS is empty' : 'facilitator init failed'}. Paid endpoints return 503 until a redeploy fixes it.`);
} else if (!PAYMENTS_ENABLED) {
  console.log("[x402] Payments disabled (not production) — paid endpoints run unpaid. Set AGENT_WALLET_ADDRESS and PAYMENTS_ENABLED=true to enable");
} else {
  console.warn("[x402] Payments enabled but facilitator init failed (not production) — paid endpoints run unpaid in this process.");
}

// --- Dependency injection ---

import { PriceAggregator } from "../utils/price-aggregator";
import { upstreamStats } from "../utils/upstream-stats";
import { WALLET_RISK_WEIGHTS, TOKEN_RISK_WEIGHTS, riskLevelRanges } from "../enrichers/risk-scorer";

import { SnapshotStore } from '../enrichers/snapshot-store';
import { TrendAnalyzer } from '../enrichers/trend-analyzer';

// `cache` is the shared instance created above the metrics middleware
const snapshotStore = new SnapshotStore(cache);
const helius = new HeliusClient(cache);
const dexscreener = new DexScreenerClient(cache);
const jupiter = new JupiterClient(cache);
const solanaRpc = new SolanaRpcClient();
const birdeye = CONFIG.birdeye.apiKey ? new BirdeyeClient(cache) : undefined;
const priceAggregator = new PriceAggregator(dexscreener, jupiter);

const walletProfiler = new WalletProfiler(helius, solanaRpc, dexscreener, cache, priceAggregator, snapshotStore);
// Token-2022 transfer tax as a trading cost (StonkFun reward coins charge 100/300 bps).
// One cached RPC read per mint per hour; shared by the token analyzer and the trenches suite.
const transferTaxReader = new TransferTaxReader(solanaRpc.getConnection(), cache);
const tokenAnalyzer = new TokenAnalyzer(helius, dexscreener, solanaRpc, jupiter, cache, snapshotStore, birdeye, transferTaxReader);
const txParser = new TxParser(helius, cache);
const whaleWatcher = new WhaleWatcher(helius, dexscreener, solanaRpc, cache, priceAggregator, birdeye);
const graphMapper = new GraphMapper(helius, cache);
const walletLinkChecker = new WalletLinkChecker(helius, solanaRpc, cache);
const copyTradeAnalyzer = new CopyTradeAnalyzer(helius, dexscreener, cache, priceAggregator);
const dueDiligenceAnalyzer = new DueDiligenceAnalyzer(tokenAnalyzer, whaleWatcher, cache);
const defiLlama = new DefiLlamaClient(cache);
const protocolAnalyzer = new ProtocolAnalyzer(defiLlama, helius, cache);
const jupiterPerps = new JupiterPerpsClient(cache);
const adrenaClient = new AdrenaClient(cache);
const perpsAnalyzer = new PerpsAnalyzer(jupiterPerps, adrenaClient, jupiter);
const perpReference = new PerpReferenceClient(cache);
const flashPerps = new FlashPerpsClient(cache);
const hyperliquidAnalyzer = new HyperliquidAnalyzer(perpReference);
const hyperliquidSmartMoney = new HyperliquidSmartMoneyAnalyzer(perpReference, hyperliquidAnalyzer, cache);
const phoenixPerps = new PhoenixPerpsClient(cache);
const perpsCrossVenueAnalyzer = new PerpsCrossVenueAnalyzer(
  jupiterPerps,
  adrenaClient,
  perpReference,
  flashPerps,
  cache,
  phoenixPerps,
);
const perpsVenueComparator = new PerpsVenueComparator(
  perpsCrossVenueAnalyzer,
  jupiter,
  jupiterPerps,
  cache,
);
const perpsBasisAnalyzer = new PerpsBasisAnalyzer(
  perpsCrossVenueAnalyzer,
  priceAggregator,
  cache,
);
const gachaAnalyzer = new GachaAnalyzer(new CollectorCryptClient(cache), cache);

import { TokenComparator, WalletComparator } from '../enrichers/comparator';
const tokenComparator = new TokenComparator(tokenAnalyzer);
const walletComparator = new WalletComparator(walletProfiler);

// --- Register entrypoints ---

// Core (Phase 5-6)
registerWalletEntrypoints(addEntrypoint, walletProfiler);
registerTokenEntrypoints(addEntrypoint, tokenAnalyzer);
registerTransactionEntrypoint(addEntrypoint, txParser);

// Premium (Phase 9)
registerWhaleWatchEntrypoint(addEntrypoint, whaleWatcher);
registerBatchEntrypoint(addEntrypoint, walletProfiler, tokenAnalyzer);
registerGraphEntrypoint(addEntrypoint, graphMapper);
// Same-owner check for two wallets (2026-10-03, requested by Lumière PayCheck for payout-wallet changes).
registerWalletLinkEntrypoint(addEntrypoint, walletLinkChecker);
registerCopyTradeEntrypoint(addEntrypoint, copyTradeAnalyzer);
registerDueDiligenceEntrypoint(addEntrypoint, dueDiligenceAnalyzer);

// Comparison (side-by-side analysis)
registerCompareEntrypoints(addEntrypoint, tokenComparator, walletComparator);

// Temporal context (trends over time)
const trendAnalyzer = new TrendAnalyzer(tokenAnalyzer, walletProfiler, snapshotStore, cache, jupiterPerps);
registerTrendEntrypoints(addEntrypoint, trendAnalyzer);

// New token discovery
import { TokenDiscovery } from '../enrichers/token-discovery';
const tokenDiscovery = new TokenDiscovery(dexscreener, tokenAnalyzer, cache);
registerDiscoveryEntrypoint(addEntrypoint, tokenDiscovery);

// Protocol analytics
registerProtocolEntrypoint(addEntrypoint, protocolAnalyzer);

// Jupiter Perps — market structure + trader profile
registerPerpsEntrypoints(addEntrypoint, perpsAnalyzer);

// Jupiter Gacha — tokenized-card pack EV scan (net-of-exit-mechanics verdict)
registerGachaEntrypoint(addEntrypoint, gachaAnalyzer);

// Hyperliquid — trader profile + smart-money positioning. First first-class
// off-Solana venue (perps intelligence is venue-agnostic).
registerHyperliquidEntrypoints(addEntrypoint, hyperliquidAnalyzer, hyperliquidSmartMoney);

// Cross-venue perps funding — aggregates Jupiter Perps + Adrena + reference
// venues (Hyperliquid, dYdX v4). Foundation endpoint for the Phase 2D perps
// roadmap — unblocks venue-comparison, basis-signal, and market-trend.
registerPerpsCrossVenueEntrypoint(addEntrypoint, perpsCrossVenueAnalyzer);

// Venue comparison — composes cross-venue + Jupiter slippage quote + OI cap
// headroom to answer "where should I trade this at this size?" Returns
// rankings + a recommendation string with warnings.
registerPerpsVenueComparisonEntrypoint(addEntrypoint, perpsVenueComparator);

// Basis signal — composes cross-venue marks + PriceAggregator spot to compute
// net-yield-after-borrow per venue. Funding-rate venues (HL, dYdX) generate
// real yield; pool perps (Jupiter, Adrena) flagged as not viable. Returns
// per-venue trade + filtered opportunities + best trade.
registerPerpsBasisSignalEntrypoint(addEntrypoint, perpsBasisAnalyzer);

// xStock basis — tokenized stock (Jupiter) vs its Phoenix equity perp: funding carry
// against the real round-trip cost at size (Jupiter quotes + Phoenix book walk).
registerXstockBasisEntrypoint(addEntrypoint, new XstockBasisAnalyzer(phoenixPerps, jupiter, cache));

// Smart Money Orchestration — trending-signals + smart-money-flow
// Composes token-discovery, whale-watch, copy-trade, graph-mapper into synthesized
// intelligence. Higher-margin endpoints ($0.05-$0.10) reflecting the work of
// chaining 3-5 sub-enrichers per call.
const trendingSignalsAnalyzer = new TrendingSignalsAnalyzer(tokenDiscovery, whaleWatcher, cache);
const smartMoneyAnalyzer = new SmartMoneyAnalyzer(copyTradeAnalyzer, whaleWatcher, graphMapper, cache, tokenDiscovery);
registerOrchestrationEntrypoints(addEntrypoint, trendingSignalsAnalyzer, smartMoneyAnalyzer);

// Trenches — memecoin intelligence vertical. smart-money-trenches overlays a
// vetted proven-winner seed set's live buys against fresh launches (T3 in
// docs/trenches-scope.md — first trenches endpoint, Eris's first signal).
const trenchesSmartMoney = new TrenchesSmartMoneyAnalyzer(helius, dexscreener, copyTradeAnalyzer, cache);
registerTrenchesEntrypoints(addEntrypoint, trenchesSmartMoney);

// Warm the default-input results of the two slowest cacheable endpoints while
// they are in demand. The `run` calls mirror the handlers' schema defaults so
// they fill the same cache key (smart-money-flow: 14d / 0.55 / 10 / graph;
// smart-money-trenches: 12h / 6h / 1 / 10). trenches-scan (90s TTL) and
// trenches-check (per mint) are not warmed — settle-first covers them.
warmer.register({ key: 'smart-money-flow', ttlSec: CACHE_TTL.copyTrade, run: () => smartMoneyAnalyzer.enrich(undefined, 14, 0.55, 10, true) });
warmer.register({ key: 'smart-money-trenches', ttlSec: CACHE_TTL.trenches, run: () => trenchesSmartMoney.enrich(12, 6, 1, 10) });
if (process.env.NODE_ENV !== 'test') warmer.start();

// runner-scan — the "WHAT is the token doing" half of runner detection
// (docs/runner-detection-scope.md). On-chain velocity: accelerating buy rate,
// buy pressure, volume/price velocity, holder growth, liquidity trend. Pairs
// with smart-money-trenches (the "WHO is buying" half); both feed trenches-scan.
const runnerDetector = new RunnerDetector(dexscreener, cache, birdeye, transferTaxReader);
registerRunnerEntrypoint(addEntrypoint, runnerDetector);

// NL query — routes to the right enricher(s). Single-intent questions hit one
// enricher; compound questions ("should I buy X?", "wallet deep dive", "what's
// trending?") chain 2-3 enrichers in parallel and return a unified briefing.
// Registered after all dependency analyzers are constructed above.
registerQueryEntrypoint(
  addEntrypoint,
  walletProfiler,
  tokenAnalyzer,
  txParser,
  whaleWatcher,
  dueDiligenceAnalyzer,
  copyTradeAnalyzer,
  graphMapper,
  trendAnalyzer,
  perpsAnalyzer,
  trendingSignalsAnalyzer,
);

// Intelligence Feed V1 — daily brief lazy-cached via trending-signals.
// Recurring-revenue model: agents poll a fixed endpoint, pay per call,
// receive the same brief everyone else got that day.
const feedStore = new FeedStore(trendingSignalsAnalyzer, cache);
registerFeedEntrypoint(addEntrypoint, feedStore);

// Consensus Signal — derives "what are agents researching right now" from the
// hourly metrics counters the middleware writes on every paid call. Proprietary
// data: only we have agent query history. Reads metricsCache (same Redis
// instance), no new state.
const signalTracker = new SignalTracker(metricsCache, dexscreener);
registerSignalEntrypoint(addEntrypoint, signalTracker);

// Trenches Scan — the three-signal orchestrator (runner velocity × proven-winner
// buys × agent attention). Registered here rather than with the other trenches
// entrypoints because it needs signalTracker, which depends on metricsCache.
const trenchesScanOrchestrator = new TrenchesScanOrchestrator(
  runnerDetector,
  trenchesSmartMoney,
  signalTracker,
  cache,
);
registerTrenchesScanEntrypoint(addEntrypoint, trenchesScanOrchestrator);

// Trenches Check — the suite pointed at one caller-supplied mint. Shares the
// runner snapshot history and the cached smart-money seed scan.
const trenchesCheckAnalyzer = new TrenchesCheckAnalyzer(
  dexscreener,
  trenchesSmartMoney,
  signalTracker,
  cache,
  birdeye,
  transferTaxReader,
);
registerTrenchesCheckEntrypoint(addEntrypoint, trenchesCheckAnalyzer);

// Exit Signal — the sell-side verdict for a held position. Shares the runner
// snapshot rails (liquidity/holder deltas) and composes whale-watch for
// top-holder flow. Works on tokens of any age, not just fresh launches.
const exitSignalAnalyzer = new ExitSignalAnalyzer(dexscreener, whaleWatcher, cache, birdeye, transferTaxReader);
registerExitSignalEntrypoint(addEntrypoint, exitSignalAnalyzer);

// AudaceFi league intent check — one call per swap intent, composed from the
// token analyzer, trenches-check and exit-signal above. Adds the season-end clock.
registerAudaceEntrypoints(addEntrypoint, new AudaceIntentChecker(tokenAnalyzer, trenchesCheckAnalyzer, exitSignalAnalyzer));

// StonkFun product line — quote-paired + reward-mode (transfer-tax) coins.
// The index ingests every reward coin + the rewards ledger every 10 minutes
// and records daily snapshots for trailing-yield windows (persisted to Redis).
// Ingest is skipped under `bun test` and when STONK_INGEST=off.
const stonkfun = new StonkFunClient(cache);
const stonkIndex = new StonkIndex(stonkfun, jupiter, cache);
const stonkRewardRisk = new StonkRewardRiskAnalyzer(stonkfun, solanaRpc, cache, formatStonkRewardRiskBriefing);
const stonkYield = new StonkYieldAnalyzer(stonkfun, stonkIndex, jupiter, cache);
const stonkPreflight = new StonkPreflightAnalyzer(stonkfun, solanaRpc.getConnection());
const stonkQuote = new StonkQuoteAnalyzer(stonkRewardRisk, stonkYield, tokenAnalyzer, cache);
const stonkPulse = new StonkPulseAnalyzer(stonkfun, stonkIndex, cache);
registerStonkEntrypoints(addEntrypoint, {
  client: stonkfun,
  index: stonkIndex,
  rewardRisk: stonkRewardRisk,
  yieldAnalyzer: stonkYield,
  preflight: stonkPreflight,
  quote: stonkQuote,
  creator: new StonkCreatorAnalyzer(stonkfun, stonkIndex, cache),
  pulse: stonkPulse,
  cache,
});
if (process.env.NODE_ENV !== 'test' && process.env.STONK_INGEST !== 'off') {
  void stonkIndex.start();
  // Hourly breadth snapshot for the stonk-market-pulse trend line (one SETNX an hour; skipped while the index is empty).
  const snapshotPulse = () => stonkPulse.recordSnapshot().catch((err) => console.warn('[stonk-pulse] snapshot failed:', err instanceof Error ? err.message : err));
  setTimeout(snapshotPulse, 10 * 60_000);
  setInterval(snapshotPulse, 60 * 60_000).unref?.();
}

// Upstream canary (2026-10-14): hourly known-input calls through our own client code; failures show in /status.
// Separate client instances with a cache that stores nothing, so probes always reach the upstream.
const CANARY_TX = 'zMCtSYWy7KoZkmodg1VtUWVhVhWTY9SreiskrkH5U88CvzAAG1sjkaJwCQT1JyR6Bha8dHvEZ1rhmvHAfg5SFGc';
const CANARY_BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const CANARY_JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const CANARY_SOL = 'So11111111111111111111111111111111111111112';
const canaryJupiter = new JupiterClient(NULL_CACHE);
const canaryBirdeye = CONFIG.birdeye.apiKey ? new BirdeyeClient(NULL_CACHE) : null;
const upstreamCanary = new UpstreamCanary([
  { name: 'helius_enhanced_tx', run: async () => (await new HeliusClient(NULL_CACHE).getEnhancedTransactions([CANARY_TX])).length > 0 },
  { name: 'helius_rpc', run: async () => typeof (await solanaRpc.getBalance('66Qvhr1xnwqbCT36KfHfZF1JpoWdmCQ3uFYTN335CGXe')) === 'number' },
  { name: 'jupiter_tokens', run: async () => (await canaryJupiter.getTokenInfo(CANARY_JUP))?.address === CANARY_JUP },
  { name: 'jupiter_price', run: async () => CANARY_SOL in (await canaryJupiter.getPriceUncached([CANARY_SOL])) },
  { name: 'dexscreener', run: async () => (await new DexScreenerClient(NULL_CACHE).getTokenData(CANARY_BONK)) != null },
  { name: 'stonkfun', run: async () => (await new StonkFunClient(NULL_CACHE).getTokens({ sort: 'volume', pageSize: 1 })).tokens.length > 0 },
  ...(canaryBirdeye ? [{ name: 'birdeye', run: async () => (await canaryBirdeye.getTokenOverview(CANARY_BONK)) != null }] : []),
  // Perps venues (2026-11-02): Flash returned nothing from 9/22 to 11/2 and every response blamed the venue.
  { name: 'perps_jupiter', run: async () => (await new JupiterPerpsClient(NULL_CACHE).getMarketStructure()).markets.length > 0 },
  { name: 'perps_adrena', run: async () => (await new AdrenaClient(NULL_CACHE).getMarket('SOL')) != null },
  { name: 'perps_flash', run: async () => {
    const c = new FlashPerpsClient(NULL_CACHE);
    if (await c.getMarket('SOL')) return true;
    if (c.sourceStatus() === 'unreachable') throw new Error('flashapi.trade not responding');
    return false;
  } },
  { name: 'perps_phoenix', run: async () => {
    const c = new PhoenixPerpsClient(NULL_CACHE);
    if (await c.getMarket('SOL')) return true;
    if (c.sourceStatus() === 'unreachable') throw new Error('perp-api.phoenix.trade not responding');
    return false;
  } },
  { name: 'perps_hyperliquid_dydx', run: async () => { const r = await new PerpReferenceClient(NULL_CACHE).getBoth('SOL'); return r.hyperliquid != null && r.dydx != null; } },
]);
if (process.env.NODE_ENV !== 'test') upstreamCanary.start();

// Event-Driven Alerts (Priority 13) — poll-based V1. Stateless: agent passes
// watchlist + `since` cursor each call. Detection composes token-analyzer,
// wallet-profiler, whale-watcher, and snapshot diffs in parallel. SSE + webhook
// steps come later if poll-v1 validates.
const alertChecker = new AlertChecker(tokenAnalyzer, walletProfiler, whaleWatcher, snapshotStore, jupiterPerps);
registerAlertEntrypoint(addEntrypoint, alertChecker);

// --- Demo endpoint (free, rate-limited, for landing page) ---

import { formatResponse } from '../formatters/index';
import { formatWalletBriefing } from '../formatters/llm-wallet';
import { formatTokenBriefing } from '../formatters/llm-token';

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

// Upstream usage counters (src/utils/upstream-stats.ts): flush deltas to Redis every 15 min.
setInterval(() => { upstreamStats.flush(cache).catch((e) => console.warn('[upstream-stats] flush failed:', e)); }, 15 * 60_000).unref?.();

// In-memory rate limiter: IP → { count, resetAt }
const demoRateLimits = new Map<string, { count: number; resetAt: number }>();
const DEMO_MAX_REQUESTS = 10;
const DEMO_WINDOW_MS = 60 * 60 * 1000; // 1 hour

// Cleanup expired entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of demoRateLimits) {
    if (now > entry.resetAt) demoRateLimits.delete(ip);
  }
}, 10 * 60 * 1000).unref?.();

// X-Forwarded-For is client-influenced, so unique keys are unbounded within a
// window — cap the map and evict oldest (insertion order) on overflow.
const DEMO_RATE_LIMIT_MAX_IPS = 10_000;

function getDemoRateLimit(ip: string): { allowed: boolean; remaining: number; resetAt: number } {
  const now = Date.now();
  let entry = demoRateLimits.get(ip);
  if (!entry || now > entry.resetAt) {
    if (!demoRateLimits.has(ip) && demoRateLimits.size >= DEMO_RATE_LIMIT_MAX_IPS) {
      const oldest = demoRateLimits.keys().next().value;
      if (oldest !== undefined) demoRateLimits.delete(oldest);
    }
    entry = { count: 0, resetAt: now + DEMO_WINDOW_MS };
    demoRateLimits.set(ip, entry);
  }
  if (entry.count >= DEMO_MAX_REQUESTS) {
    return { allowed: false, remaining: 0, resetAt: entry.resetAt };
  }
  entry.count++;
  return { allowed: true, remaining: DEMO_MAX_REQUESTS - entry.count, resetAt: entry.resetAt };
}

// CORS for demo routes (landing page on Vercel)
app.use('/demo/*', cors({
  origin: '*',
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: ['Content-Type'],
}));

// CORS for public discovery endpoints (browsable from landing page + agent clients)
app.use('/docs', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'], allowHeaders: ['Accept', 'Content-Type'] }));
app.use('/openapi.json', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'], allowHeaders: ['Accept', 'Content-Type'] }));
app.use('/.well-known/*', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'], allowHeaders: ['Accept', 'Content-Type'] }));
app.use('/entrypoints', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'], allowHeaders: ['Accept', 'Content-Type'] }));
app.use('/agent-card-extended', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'], allowHeaders: ['Accept', 'Content-Type'] }));
app.use('/health', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'], allowHeaders: ['Accept', 'Content-Type'] }));
// Allow www.solenrich.com/verify to fetch a live free receipt from stonk-pairs in 1 click.
app.use('/entrypoints/stonk-pairs/invoke', cors({
  origin: '*',
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: ['Accept', 'Content-Type'],
  exposeHeaders: ['X-SolEnrich-Receipt', 'X-SolEnrich-Signature'],
}));

app.post('/demo/enrich', async (c) => {
  const ip = clientIp(c);

  const rateLimit = getDemoRateLimit(ip);
  if (!rateLimit.allowed) {
    return c.json({
      error: 'Rate limit exceeded',
      resets_at: new Date(rateLimit.resetAt).toISOString(),
    }, 429);
  }

  let body: { address?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const address = body.address?.trim();
  if (!address || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return c.json({ error: 'Invalid Solana address' }, 400);
  }

  try {
    // Detect wallet vs token via account owner
    let isToken = false;
    try {
      const accountInfo = await solanaRpc.getAccountInfo(address);
      if (accountInfo) {
        const owner = accountInfo.owner.toBase58();
        isToken = owner === TOKEN_PROGRAM_ID || owner === TOKEN_2022_PROGRAM_ID;
      }
    } catch {
      // RPC failed — default to wallet
    }

    let result: any;
    if (isToken) {
      const data = await tokenAnalyzer.enrich(address, false);
      result = formatResponse(data, 'both', formatTokenBriefing);
    } else {
      const data = await walletProfiler.enrich(address, 'light');
      result = formatResponse(data, 'both', formatWalletBriefing);
    }

    return c.json({
      _demo: {
        type: isToken ? 'token' : 'wallet',
        queries_remaining: rateLimit.remaining,
        resets_at: new Date(rateLimit.resetAt).toISOString(),
      },
      ...result,
    });
  } catch (err: any) {
    // Log full error server-side only — upstream errors can embed
    // API-key-bearing URLs (Helius key lives in the RPC URL).
    console.error('[demo] Enrichment error:', err);
    return c.json({ error: 'Enrichment failed', message: 'Upstream data fetch failed — try again shortly' }, 500);
  }
});

import { formatTokenComparisonBriefing } from '../formatters/llm-compare';

app.post('/demo/compare', async (c) => {
  const ip = clientIp(c);

  const rateLimit = getDemoRateLimit(ip);
  if (!rateLimit.allowed) {
    return c.json({
      error: 'Rate limit exceeded',
      resets_at: new Date(rateLimit.resetAt).toISOString(),
    }, 429);
  }

  let body: { mints?: string[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const mints = body.mints;
  if (!Array.isArray(mints) || mints.length < 2 || mints.length > 3) {
    return c.json({ error: 'Provide 2-3 token mint addresses in the "mints" array' }, 400);
  }

  const addressRegex = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  for (const mint of mints) {
    if (!addressRegex.test(mint)) {
      return c.json({ error: `Invalid Solana address: ${mint}` }, 400);
    }
  }

  try {
    const data = await tokenComparator.compare(mints);
    const result = formatResponse(data, 'both', formatTokenComparisonBriefing);

    return c.json({
      _demo: {
        type: 'compare',
        queries_remaining: rateLimit.remaining,
        resets_at: new Date(rateLimit.resetAt).toISOString(),
      },
      ...result,
    });
  } catch (err: any) {
    console.error('[demo] Compare error:', err);
    return c.json({ error: 'Comparison failed', message: 'Upstream data fetch failed — try again shortly' }, 500);
  }
});

console.log('[demo] Free demo endpoints available at POST /demo/enrich and /demo/compare');

// --- Documentation endpoint (agent-readable) ---

app.get('/docs', (c) => {
  // Content negotiation: route humans to the rendered docs page, LLMs to
  // llms.txt, default agents get pretty-printed JSON.
  const accept = (c.req.header('accept') ?? '').toLowerCase();
  // Real browsers lead with `text/html` and don't request JSON. Agents using
  // fetch/curl/axios default to `*/*` or `application/json` — they fall through
  // to the JSON branch below.
  if (accept.startsWith('text/html') && !accept.includes('application/json')) {
    return c.redirect('https://solenrich.com/docs', 302);
  }
  if (accept.includes('text/markdown')) {
    return c.redirect('/llms.txt', 302);
  }

  return docsResponse(c, buildDocs());
});

/** The /docs object. Also feeds llms-full.txt (methodology + data_sources). */
function buildDocs() {
  return {
    name: 'SolEnrich',
    version: '1.0.0',
    description: SERVICE_DESCRIPTION,
    base_url: 'https://api.solenrich.com',
    payment: {
      protocol: 'x402',
      currency: 'USDC',
      networks: [
        'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        ...(EVM_PAY_TO ? ['eip155:8453'] : []),
      ],
      facilitator: 'https://api.cdp.coinbase.com/platform/v2/x402',
      alternate: 'MPP/Stripe — send Authorization: Payment header for fiat card payments',
    },
    formats: {
      json: 'Structured data for agent pipelines',
      llm: 'Natural language briefing (markdown) for LLM context windows',
      both: 'JSON data + llm_summary field',
    },
    endpoints: {
      'enrich-wallet-light': {
        price: '0.002',
        input: { address: 'string (Solana base58)', format: 'json | llm | both' },
        description: 'Light wallet profile: SOL balance, token holdings, NFT breakdown (collected vs airdropped vs suspected spam), labels (including behavioral flags regular_intervals/high_frequency/24_7_active/repetitive_actions), risk score. Wallet age reads up to 500 transactions: first_tx_date is null when the history is longer (first_seen_at_least = a lower bound, history_complete false) and then no age factor is scored; tx_count_30d_capped marks a lower-bound count. Factors that need enhanced transactions (diversity, protocol breadth) are scored at full depth only. data_quality lists reads that failed.',
      },
      'enrich-wallet-full': {
        price: '0.005',
        input: { address: 'string', format: 'json | llm | both' },
        description: 'Full wallet profile: adds DeFi protocol activity (defi_positions = recent volume per protocol with value_basis "recent_activity_volume" and tx_count — not open position values), connected wallets, enhanced tx history, and automated-activity behavioral signals',
      },
      'enrich-token-light': {
        price: '0.002',
        input: { mint: 'string (token mint address)', format: 'json | llm | both' },
        description: 'Token analysis: price (DexScreener, else Jupiter, else Birdeye; price_source says which), market cap, volume, liquidity (pump.fun bonding-curve tokens: from Jupiter; bonding_curve flag), holder count (holder_count_source), price impact in percent at 4 sizes ($100/$1K/$10K/$100K via Jupiter Quote), risk flags. Unread fields are null, never 0; data_quality names sources that did not answer.',
      },
      'enrich-token-full': {
        price: '0.004',
        input: { mint: 'string', format: 'json | llm | both' },
        description: 'Full token analysis: adds top 20 holders, HHI concentration, volatility (window 7d from daily candles or 24h estimate), price impact at 4 sizes. holder_count is a real count from Birdeye/Jupiter or null — never the length of the top-20 list.',
      },
      'parse-transaction': {
        price: '0.001',
        input: { signature: 'string (tx signature)', format: 'json | llm | both' },
        description: 'Parse a transaction: type detection, protocol identification, transfer breakdown',
      },
      'whale-watch': {
        price: '0.008',
        input: { mint: 'string', threshold_usd: 'number (default 10000)', lookback_hours: 'number (default 24)', format: 'json | llm | both' },
        description: 'Top wallet holders with accumulation/distribution tracking and balance context. Whales are wallet-owned accounts only; program-owned large holders (AMM pool vaults, bonding curves, lockers — owner is a PDA) are listed in program_accounts and NOT counted as whale flow, because their transfers are retail trading against the pool. net_flow_direction is unknown (not neutral) when the token price or the transaction read was unavailable; data_quality names it.',
      },
      'batch-enrich': {
        price: '0.015',
        input: { addresses: 'string[] (1-25)', type: 'wallet | token', depth: 'light | full', format: 'json | llm | both' },
        description: 'Parallel enrichment of multiple wallets or tokens in a single call',
      },
      'wallet-graph': {
        price: '0.010',
        input: { address: 'string', depth: '1 | 2', format: 'json | llm | both' },
        description: 'Transaction connection mapping and suspicious cluster detection',
      },
      'wallet-link-check': {
        price: '0.030',
        input: { wallet_a: 'string (old wallet)', wallet_b: 'string (new wallet)', context: 'payout_rotation | general (default general)', format: 'json | llm | both' },
        description: 'Are two Solana wallets the same owner? Verdict LIKELY_SAME_OWNER (LIKELY_ROTATION in payout_rotation context) / UNCERTAIN / SUSPICIOUS with a 0-1 same_owner_confidence. Evidence: transactions both wallets appear in (direct transfers), first funders in SOL or USDC plus one step back (funding_tree_link), the new wallet\'s age and activity, x402-style USDC inflows to it (another wallet paid the fee; known facilitators flagged), and risk flags (new_wallet, no_history, thin_history, no_link_found, b_is_known_entity). Thin evidence stays UNCERTAIN. Behaviour signals only, no scam database. Token accounts are resolved to their owners. Solana wallets only.',
      },
      'copy-trade-signals': {
        price: '0.010',
        input: { address: 'string', lookback_days: 'number (default 30)', format: 'json | llm | both' },
        description: 'Trading PnL, win rate, Sharpe/Sortino ratios, max drawdown, profit factor. Each swap is valued by the SOL/USDC/USDT the wallet paid or received in that transaction (pnl_basis quote_leg; SOL at the current price), read from the wallet\'s balance changes. Sells of tokens bought before the window are excluded (unmatched_sells); token-to-token swaps are not priced (unpriced_swaps). Reads up to 300 transactions: coverage_days / history_complete say how much of the lookback that covered. consistency_score = s/(1+s), s = mean/stddev of per-trade PnL when the mean is positive, else 0.',
      },
      'due-diligence': {
        price: '0.020',
        input: { mint: 'string', format: 'json | llm | both' },
        description: 'Composite risk report: token analysis + whale activity + holder concentration. Returns SAFE / CAUTION / RISKY verdict',
      },
      'query': {
        price: '0.003',
        input: { question: 'string (natural language)', format: 'json | llm | both' },
        description: 'Plain English questions routed to the right enricher(s). Single-intent ("is X safe?", "wallet for X") hits one enricher. Compound intents chain multiple in parallel: "should I buy X?" → due-diligence + token-trend + whale-watch; "wallet deep dive on X" → wallet-full + history + perps positions; "what\'s trending?" → trending-signals; "SOL-PERP funding rate" → perps-market-structure.',
      },
      'compare-tokens': {
        price: '0.006',
        input: { mints: 'string[] (2-3 token mints)', format: 'json | llm | both' },
        description: 'Side-by-side token comparison: price, liquidity, volatility, HHI, risk. Rankings + summary picks',
      },
      'compare-wallets': {
        price: '0.006',
        input: { addresses: 'string[] (2-3 wallet addresses)', depth: 'light | full', format: 'json | llm | both' },
        description: 'Side-by-side wallet comparison: portfolio, activity, risk, labels. Rankings + summary picks',
      },
      'token-trend': {
        price: '0.006',
        input: { mint: 'string (Solana base58)', lookback: '7d | 14d | 30d (default 7d)', format: 'json | llm | both' },
        description: 'Token metrics over time. Daily snapshots with direction indicators (improving/declining/stable) per metric: price, liquidity, holder concentration, risk score. Snapshots accumulate fire-and-forget on every enrichment.',
      },
      'wallet-history': {
        price: '0.006',
        input: { address: 'string (Solana base58)', lookback: '7d | 14d | 30d (default 7d)', format: 'json | llm | both' },
        description: 'Wallet metrics over time. Tracks portfolio value, SOL balance, risk score, and position changes (added/removed holdings) across daily snapshots.',
      },
      'new-tokens': {
        price: '0.012',
        input: { min_liquidity_usd: 'number (default 1000)', max_risk_score: 'number 0-1 (default 0.8)', limit: 'number (default 20)', format: 'json | llm | both' },
        description: 'Discover recently launched Solana tokens. Scans DexScreener latest profiles, enriches in parallel, scores risk, filters by liquidity + risk thresholds. Returns safest first.',
      },
      'protocol-profile': {
        price: '0.008',
        input: { protocol: 'string (slug or program ID)', include_yields: 'boolean (default true)', format: 'json | llm | both' },
        description: 'DeFi protocol analytics: TVL, yield pools, on-chain activity, health signals, and automated_activity_pct (% of top signers with regular-interval or high-frequency tx patterns — surfaces agent-driven protocol usage). Supports Raydium, Orca, marginfi, Drift, Jupiter, Kamino, Marinade, Jito.',
      },
      'perps-market-structure': {
        price: '0.012',
        input: { format: 'json | llm | both' },
        description: 'Jupiter Perps market structure — per-market OI, utilization, borrow APR by side, skew, OI caps, and health flags for SOL/BTC/ETH. borrow_rate = the LONG side (longs borrow the asset from its custody); borrow_rate_short = the SHORT side (shorts borrow USDC; USDC custody rate, USDT alongside). Reads on-chain Anchor accounts directly (no REST API).',
      },
      'perps-trader-profile': {
        price: '0.010',
        input: { address: 'string', format: 'json | llm | both' },
        description: 'Multi-venue perps trader profile (Jupiter Perps + Adrena). Returns open positions per venue with size, leverage, entry, unrealized PnL, profile classification (scalper/swing/position), and risk flags. Combined totals across venues + per-venue breakdown via `by_venue`. Every position is tagged with its `venue`. Adrena PnL uses jitoSOL/WBTC/BONK mark prices from Jupiter price API; null when unavailable. Multi-venue traders get a `multi_venue: true` flag.',
      },
      'hyperliquid-trader-profile': {
        price: '0.012',
        input: { address: 'string (EVM 0x address)', format: 'json | llm | both' },
        description: "Hyperliquid trader profile — live perp positions for an EVM (0x) address from Hyperliquid's public on-chain state. Per-position side, leverage, notional, entry, unrealized PnL, distance-to-liquidation, risk flags. Account value, directional bias, profile (directional/market-neutral/diversified), weighted leverage, and realized+unrealized PnL over week/month/all-time. Building block for Hyperliquid smart-money tracking.",
      },
      'hyperliquid-smart-money': {
        price: '0.05',
        input: { market: 'string (optional coin focus, e.g. HYPE)', top_traders: 'number (optional, default 10)', format: 'json | llm | both' },
        description: "Where Hyperliquid smart money is positioned. Scans the HL leaderboard, filters out market-makers/HFT + dust/mega-funds, keeps only consistent directional traders (week+month PnL > 0), then aggregates their live positions into a per-coin consensus signal (long/short counts, net notional, bias, conviction) + a top-trader drill-down ranked by month PnL. A positioning signal, not a trade — consensus is often late/crowded and regime-dependent; use as confluence/risk context, not a standalone entry.",
      },
      'perps-cross-venue-funding': {
        price: '0.015',
        input: { market: 'SOL | BTC | ETH | BONK', include_reference: 'boolean (default true)', format: 'json | llm | both' },
        description: 'Cross-venue perps funding aggregator. Compares borrow/funding APR + open interest across Solana on-chain venues (Jupiter Perps, Adrena, Flash, Phoenix) and cross-chain reference venues (Hyperliquid, dYdX v4). Returns best entry per side, basis vs Hyperliquid, and arbitrage opportunities: a long on one venue plus a short on another that EARNS at least 5%/yr net (long APR + signed short APR < −5); each row gives both legs. Two pool venues never qualify, because both legs pay borrow. A venue whose data cannot be read is returned with available: false and an unavailable_reason. On pool venues (Jupiter Perps, Adrena, Flash) longs pay the borrow rate of the asset custody and shorts pay that of the stablecoin (USDC) custody — borrow_apr_short is that rate, or null when it cannot be read (the Flash source does not expose it). Adrena routes SOL→jitoSOL and BTC→WBTC (wrapped). ETH not supported on Adrena. BONK not tradable on Jupiter Perps.',
      },
      'perps-venue-comparison': {
        price: '0.020',
        input: { market: 'SOL | BTC | ETH | BONK', size_usd: 'number (100-10M)', side: 'long | short (default long)', format: 'json | llm | both' },
        description: 'Where to trade this market at this size. Builds on cross-venue funding with: Jupiter Quote spot slippage at requested size, per-venue fee, OI cap headroom, first-hour borrow cost, and total entry cost. Returns rankings by entry cost / borrow APR / headroom plus a recommendation venue with warnings (insufficient_headroom, elevated_borrow_rate, high_slippage, stressed/tilted health).',
      },
      'perps-basis-signal': {
        price: '0.015',
        input: { asset: 'SOL | BTC | ETH | BONK', min_yield_apr_pct: 'number 0-100 (default 5)', format: 'json | llm | both' },
        description: 'Net-yield-after-borrow basis trade scanner. Computes perp mark vs spot price across venues and surfaces actually-earnable yield. Funding-rate venues (Hyperliquid, dYdX v4) generate real yield; pool perps (Jupiter, Adrena) flagged as not-viable because they charge borrow on both sides. Returns per-venue trade economics, filtered opportunities above the APR threshold, and the best trade.',
      },
      'xstock-basis': {
        price: PRICING['xstock-basis'],
        input: {
          symbol: "'NVDA' | 'TSLA' | 'SPY' | 'QQQ' | 'AMZN' | 'META' | 'GOOGL' | 'MSTR' | 'COIN' | 'HOOD' | 'CRCL' (required) — the xStock is <symbol>x, the Phoenix perp is <symbol>",
          size_usd: 'number 100-100000 (default 1000) — notional per leg',
          format: 'json | llm | both',
        },
        description: 'Tokenized-stock basis trade: long the xStock on Jupiter, short the same stock\'s Phoenix perp, collect funding (positive funding = longs pay shorts). Returns xStock price, Phoenix mark and index (the real-share price), gaps in bps, funding hourly % and APR, and the real round-trip cost at size_usd: Jupiter buy + sell-back quotes for the xStock, a Phoenix order-book walk to open and close the short, and taker fees both ways. Breakeven days = round trip / current daily funding; net_7d_bps = 7 days of funding minus the round trip. Verdict: TRADE (breakeven ≤ 7 days), MARGINAL (≤ 30), NO_TRADE (> 30, or funding ≤ 0: the reverse trade needs a short xStock), TOO_THIN (no full Jupiter route, book cannot fill, or OI cap headroom under size), UNAVAILABLE (an upstream read failed; not cached, retry). Session flags: AFTER_HOURS (Phoenix prices its index from its own book), EARNINGS_SOON (≤ 7 days), next calendar change. Funding is the current rate, not a forecast; the entry gap is reported but not counted in breakeven.',
      },
      'perps-market-trend': {
        price: '0.008',
        input: { lookback: '7d | 14d | 30d (default 7d)', format: 'json | llm | both' },
        description: 'Jupiter Perps market trend across all 3 markets (SOL/BTC/ETH). Per-symbol deltas for mark price, total open interest, long/short skew, utilization, and borrow APR over 7/14/30 days. Direction indicators per metric and per market. Overall direction excludes mark price (price moves are not health signals). Required for regime detection — bots that adjust behavior based on whether markets are growing, stressed, or rebalancing. Mirror of token-trend for perps.',
      },
      'trending-signals': {
        price: '0.050',
        input: { min_liquidity_usd: 'number (default 10000)', max_risk_score: 'number 0-1 (default 0.7)', limit: 'number (default 10)', include_whale_watch: 'boolean (default true)', format: 'json | llm | both' },
        description: 'Orchestrated ranking of trending Solana tokens. Composes token-discovery + whale-watch + risk scoring. Returns composite-signal ranked list with reasoning. Overall sentiment: accumulation/distribution/mixed.',
      },
      'smart-money-flow': {
        price: '0.100',
        input: { wallets: 'string[] (optional — uses curated default if omitted)', lookback_days: 'number (default 14)', min_win_rate: 'number 0-1 (default 0.55)', top_n_tokens: 'number (default 10)', include_graph: 'boolean (default true)', format: 'json | llm | both' },
        description: 'Orchestrated smart-money intelligence. Scores seed wallets via copy-trade metrics, filters to qualifying winners, surfaces tokens they are accumulating + wallet clusters. Pass your own wallet list or use our default.',
      },
      'smart-money-trenches': {
        price: '0.05',
        input: { hours_back: 'number 1-48 (default 12) — how far back to scan seed buys', max_token_age_hours: 'number 1-72 (default 6) — max token age to count as fresh', min_buyers: 'number 1-14 (default 1) — min distinct smart buyers per token', limit: 'number 1-25 (default 10)', format: 'json | llm | both' },
        description: 'Which proven-winner wallets are aping fresh memecoin launches right now, and what are they buying? Vetted seed set of realized-PnL winners + conviction holders (bot-filtered, live cadence re-checked every scan), recent buys overlaid against token launch times, ranked by distinct smart buyers + recency. Attention signal for pre-ape research — pair with due-diligence.',
      },
      'runner-scan': {
        price: '0.04',
        input: { max_token_age_hours: 'number 0.1-168 (default 24)', min_liquidity_usd: 'number (default 10000)', min_volume_h1_usd: 'number (default 5000)', limit: 'number 1-25 (default 15)', format: 'json | llm | both' },
        description: 'Detects fresh Solana memecoins whose on-chain buying is ACCELERATING — the signature of a run in progress, not the lagging fact that price is already up. Metrics: buy-rate acceleration (5m vs 1h, 1h vs 6h — the second derivative), buy pressure (buys/(buys+sells)), volume acceleration, price velocity, holder growth, liquidity trend. Stages: RUNNING (accelerating across 2+ windows), IGNITING (1 window, unconfirmed), PARABOLIC_LATE (already ran, buying decelerating — entry risk), FADING (sellers in control or LP pulled), QUIET. Wash-trade heuristic via average trade size. The velocity half of runner detection; pair with smart-money-trenches for the wallet half.',
      },
      'feed-latest': {
        price: '0.005',
        input: { since: 'string (ISO 8601, optional) — last poll timestamp; if brief not newer, response sets unchanged=true', format: 'json | llm | both' },
        description: 'Daily SolEnrich intelligence brief — pre-computed ranking of trending Solana tokens with composite-signal scoring. Cached 24h, lazy-populated on cache miss. Designed for recurring polling at lower cost than per-call orchestration.',
      },
      'consensus-signal': {
        price: '0.005',
        input: { type: 'token | wallet (default token)', address: 'string (optional) — single-entity report when provided', window: '1h | 6h | 24h (default 1h)', limit: 'number 1-50 (default 10) — top-N size when address absent', format: 'json | llm | both' },
        description: 'Agent attention signal — what tokens/wallets other agents are querying right now. Proprietary data: derived from SolEnrich\'s own request stream, not market volume. Returns rank/percentile/trend for a given entity, or top-N most-queried entities in the window. Signal data builds with usage.',
      },
      'trenches-check': {
        price: '0.03',
        input: { mint: 'string (required) — token mint to check', format: 'json | llm | both' },
        description: 'The trenches suite pointed at ONE token — pass a mint, get a HIGH_CONFLUENCE / MODERATE / SINGLE_SIGNAL / NO_SIGNAL verdict with reasoning. Same three legs as trenches-scan (on-chain velocity via runner stage + score, proven-winner buys, agent attention) but targeted at your candidate instead of discovery-driven. Composable with due-diligence (structural safety) before an entry. Repeat checks 5+ min apart unlock liquidity-trend and holder-growth deltas.',
      },
      'exit-signal': {
        price: '0.04',
        input: { mint: 'string (required) — token mint you hold', entry_price_usd: 'number (optional) — your entry price, adds unrealized-PnL context (does not change the verdict)', format: 'json | llm | both' },
        description: 'The sell-side verdict — pass a mint you hold, get EXIT / DERISK / HOLD / INSUFFICIENT_DATA with a 0-1 exit score and reasoning. Reads sell pressure, buy-rate deceleration, volume fade, distribution-into-strength divergence, top-holder flow (distributing vs accumulating whales, 24h), liquidity trend, and holder churn. Hard triggers (LP pull ≤ -25%, active dump) force EXIT over everything else. Works on tokens of any age. Repeat calls 5+ min apart unlock liquidity/holder deltas — rug detection needs the second look.',
      },
      'audace-intent-check': {
        price: PRICING['audace-intent-check'],
        input: {
          category: "'degen' | 'crypto_bro' | 'crypto-bro' | 'whale' (required)",
          tokenInMint: 'string (required) — mainnet mint identity spent; USDC for a buy',
          tokenOutMint: 'string (required) — mainnet mint identity received; USDC for a sell',
          amountIn: 'number (required) — human amount of tokenInMint, as in the swap intent',
          seasonEndsAt: 'ISO datetime (optional) — season.active.endsAt from GET /v1/me/state; default the league schedule: the next Saturday 10:00 UTC (seasons run Monday 10:00 → Saturday 10:00 UTC)',
          network: "'devnet' (default, Season 1 sandbox) | 'mainnet'",
          format: 'json | llm | both',
        },
        description: 'For AudaceFi league agents. Send the body of the swap intent you are about to POST to /v1/swap-intents (seasonId, idempotencyKey, surface are accepted and ignored). Returns PROCEED / REDUCE / HOLD, suggested_fraction, reason codes, and the buy-side and sell-side checks. Direction comes from the mints: USDC in = buy, USDC out = sell, else token-to-token. Buys check the token bought: risk flags (low_liquidity, extreme_volatility, whale_dominated, mint_authority_active; plus freeze_authority_active on mainnet), the trenches-check signal for Degen (MODERATE or better), and exit momentum (EXIT/DERISK holds a buy). On mainnet, price impact over 3% at the intent size holds a buy. Sells run exit-signal and are never blocked (USDC is the safe asset at the snapshot): EXIT → PROCEED, DERISK → REDUCE (0.5), no exit signal → PROCEED with NO_EXIT_SIGNAL. Season clock first: within 60 min of the season-end snapshot, sells PROCEED and buys HOLD with no upstream reads — a non-USDC wallet at the snapshot forfeits the season. A failed upstream read holds a buy (fail closed), and so does a mint with no market: no price or liquidity measured as 0 → TOKEN_NO_MARKET, a priced token whose liquidity no source reported (e.g. a bonding curve) → RISK_LIQUIDITY_UNKNOWN, no tape to read → MOMENTUM_INSUFFICIENT_DATA. extreme_volatility blocks only when measured on daily candles; on the 24h estimate it is a caveat. Use format json or both: llm returns the briefing text only, with no structured fields. PROCEED is market advice, not an eligibility check: category, token allowlist, token program and the wallet at the snapshot are enforced by AudaceFi. Latency: typically 1–3 s; a cold Degen buy runs trenches-check + exit-signal and can take up to ~30 s (settle-first, so the payment does not expire).',
      },
      'trenches-scan': {
        price: '0.08',
        input: { max_token_age_hours: 'number 1-72 (default 24)', min_liquidity_usd: 'number (default 5000)', limit: 'number 1-20 (default 10)', format: 'json | llm | both' },
        description: 'Three-signal memecoin orchestrator: on-chain velocity (runner-scan) × proven-winner buys (smart-money-trenches) × agent attention (attention-momentum) composited into a ranked list with confluence counts, per-token reasoning, and HIGH_CONFLUENCE/MODERATE/SINGLE_SIGNAL verdicts. Weights: runner 0.45, smart-money 0.45, attention 0.10. Legs degrade independently on upstream failure.',
      },
      'attention-momentum': {
        price: '0.02',
        input: { window: '1h | 6h | 24h (default 6h)', limit: 'number 1-25 (default 10)', format: 'json | llm | both' },
        description: 'Agent-attention acceleration with price divergence — tokens ranked by how fast attention is speeding up (query velocity change across 3 consecutive windows) overlaid with price change over the same window. Divergence classes: early_signal (attention up, price flat), confirmed_momentum, distribution_risk (attention cooling, price pumping), fading. Proprietary: derived from SolEnrich\'s own query stream. Includes sample_quality honesty flag — signal density scales with platform traffic.',
      },
      'portfolio-history': {
        price: '0.006',
        input: { address: 'string (Solana base58)', period: '7d | 14d | 30d (default 7d)', format: 'json | llm | both' },
        description: 'Full portfolio time-series for a wallet — daily snapshots of value, SOL balance, token count, risk score over 7/14/30 days, plus summary stats: peak, trough, max drawdown, average value, change vs period start. Today\'s live point appended automatically. Complements wallet-history (which returns two-point deltas); this returns the series for charting and PnL tracking.',
      },
      'check-alerts': {
        price: '0.008',
        input: { tokens: 'string[] (max 10) — token mints to watch', wallets: 'string[] (max 10) — wallet addresses to watch (spot + Jupiter Perps)', since: 'string (ISO 8601) — return alerts fired since this time', criteria: 'object (optional) — min_price_change_pct, min_risk_score_delta, min_whale_volume_usd, min_portfolio_change_pct, min_concentration_shift_pct, perp_max_leverage (default 10), perp_min_pnl_swing_pts (default 25), perp_liquidation_buffer_pct (default 15)', format: 'json | llm | both' },
        description: 'Poll-based event detection covering spot + Jupiter Perps. Token alerts: price_spike, price_drop, whale_inflow, whale_outflow, concentration_shift. Spot wallet alerts: risk_increase, risk_decrease, portfolio_value_change, new_positions, removed_positions. Jupiter Perps alerts per wallet: perp_position_added, perp_position_closed, perp_at_risk (high leverage or PnL ≤ -50%%), liquidation_approaching (collateral buffer < threshold), pnl_swing (PnL%% moved ≥ N points since prior snapshot). Critical for perps trading bots. Stateless — agent owns the cursor. Step 1 of 3 (poll → SSE → webhooks).',
      },
      'gacha-ev-scan': {
        price: '0.02',
        input: { machine: 'string (optional) — one machine code e.g. pokemon_50; omit to scan all', franchise: 'pokemon | onepiece | all (default all)', exit_strategy: 'buyback | marketplace | both (default both)', min_edge_pct: 'number (optional) — only surface machines with net edge ≥ this %%', format: 'json | llm | both' },
        description: 'Jupiter Gacha (Collector Crypt) tokenized-card pack EV scan. Per machine: gross insured EV vs the guaranteed instant-buyback floor (85-93%% of insured value, ≤72h cash exit) vs a marketplace sale (insured value minus 2%% fee, not guaranteed to fill). Verdict POSITIVE_EV (guaranteed floor wins) / HOUSE_EDGE (marketplace positive but buyback loses ~5%%) / NEGATIVE_EV (even marketplace exit loses), plus rare+epic stock share. Surfaces the realizable EV the platform hides behind its gross-EV headline. NFA.',
      },
      'stonk-pairs': {
        price: '0 (free)',
        input: { category: 'xstock | prestock | currency | leverage | solana | collectible | custom (optional)', launchable_only: 'boolean (default false) — only is_agent_launchable pairs', format: 'json | llm | both' },
        description: 'FREE. Quote assets a StonkFun (stonkfun.xyz) launch can be paired against — xStocks, pre-stocks, currencies, custom mints — with normalized categories and an is_agent_launchable flag (launchable + LaunchLab-ready + allowed category). Cached 5 minutes. Call first: a launch quoteMint must be one of these.',
      },
      'stonk-reward-risk': {
        price: '0.005',
        input: { mint: 'string (required) — StonkFun coin mint', format: 'json | llm | both' },
        description: 'Payout status for a StonkFun reward coin — the thing a holder observes: PAYING (payout in the last 24h), STALE, NEVER, or NOT_REWARD — plus the trading cost (transfer-tax bps, round-trip %) and a 0-100 health score read from the chain: Token-2022 fee bps and cap, withdraw authority (must be StonkFun\'s distributor), fee mutability, zero-rate/unadopted detection, distributions and recency, flywheel, holders and top-10 concentration, quote category, age. Call before sizing a reward-coin position. Levels HEALTHY / MIXED / WEAK / BROKEN, plus UNKNOWN (StonkFun did not answer: adoption and payouts not judged, payout_status UNKNOWN, data_quality names the failed reads, cached 15 s) and PENDING_ADOPTION (StonkFun has no listing but the tax is withheld to its distributor and the mint is under 6 h old). An on-chain BROKEN (zero rate, zero cap, foreign withdraw authority) stands either way. holders.count is StonkFun\'s reward-receiving holder count or null. Includes llm_brief.',
      },
      'stonk-yield': {
        price: '0.005',
        input: { mint: 'string (required) — StonkFun reward coin mint', format: 'json | llm | both' },
        description: 'Trailing 7d, 30d, and lifetime holder yield: rewards distributed in the quote asset (from /rewards), priced in USD via Jupiter, divided by average market cap over the window (daily snapshots from the 10-minute ingest). Annualized figure carries an explicit caution flag when the window is under 7 days or partial. Returns quote_exposure — what a holder is economically long (the coin + the quote asset) and the reward asset symbol.',
      },
      'stonk-yield-batch': {
        price: '0.05',
        input: { mints: 'string[] (optional, up to 25) — when given, the filters are ignored', quote_mint: 'string (optional)', category: 'xstock | prestock | currency | leverage | solana | collectible | custom (optional)', min_holders: 'number (optional)', min_age_days: 'number (optional)', max_age_days: 'number (optional)', min_volume_24h_usd: 'number (optional)', max_market_cap_usd: 'number (optional)', paying_only: 'boolean (default false)', live_only: 'boolean (default false)', sort: 'volume24h | lastPayout | holders | priceChange24h | yield7d | yield30d | rewardsUsd (default volume24h)', limit: 'number 1-25 (default 25)', format: 'json | llm | both' },
        description: 'stonk-yield for up to 25 reward coins in one call, flat price. Per coin: the same object as stonk-yield (7d / 30d / lifetime windows with rewards in the quote asset and USD, average market cap, yield %, annualized % with caution flags; reward asset, quote exposure, payouts, holders, last payout) plus rank. Select by mints (up to 25) or by the stonk-screener filters and sort. Computed from the 10-minute index and its daily snapshots: no per-coin upstream reads, answers in milliseconds. Mints not in the index (no trade in 24h) come back in not_found. The index has no launch market cap, so a coin younger than a window may differ slightly from stonk-yield. Cheaper than stonk-screener + stonk-yield per coin at any size up to 25.',
      },
      'stonk-alerts': {
        price: '0.02',
        input: { mints: 'string[] (required, 1-25) — reward coin mints to watch', since: 'ISO datetime (required) — your last check; older than 31 days is clamped', min_holders_change_pct: 'number (default 10)', stale_after_hours: 'number 1-168 (default 24)', format: 'json | llm | both' },
        description: 'What changed for up to 25 StonkFun reward coins since `since`, from the 10-minute index in milliseconds. Events: payout_landed (last payout after since; low), payout_stale (the coin crossed stale_after_hours without a payout inside the window, PAYING → STALE; high), stopped_trading (no 24h volume: no tax, no payouts; high), holders_change (holders moved ≥ min_holders_change_pct since the daily snapshot nearest to since; medium when down, low when up), rewards_since (quote tokens and USD distributed to holders since that snapshot; approximate: true when the snapshot is more than an hour from since). Plus coins[]: current payout status, hours since last payout, 24h volume, holders, market cap; not_found[] for mints outside the index. Stateless: pass checked_at back as since on the next poll.',
      },
      'stonk-screener': {
        price: '0.01',
        input: { quote_mint: 'string (optional)', category: 'xstock | prestock | currency | leverage | solana | collectible | custom (optional)', min_holders: 'number (optional)', min_age_days: 'number (optional)', max_age_days: 'number (optional)', min_volume_24h_usd: 'number (optional)', max_market_cap_usd: 'number (optional)', paying_only: 'boolean (default false) — paid holders in the last 24h', live_only: 'boolean (default false) — traded AND paid in the last 24h', sort: 'volume24h | lastPayout | holders | priceChange24h | yield7d | yield30d | rewardsUsd (default volume24h)', limit: 'number 1-100 (default 25)', format: 'json | llm | both' },
        description: 'Ranked screener across every StonkFun reward coin, served from a 10-minute ingest. Per row: payout status (PAYING / STALE / NEVER / UNKNOWN = not in the rewards ledger yet, with holder_count and payout_count null and ledger_seen false), hours since last payout, live flag (traded AND paid in 24h), round-trip transfer-tax cost, holders, rewards USD, trailing yields, volume, market cap, 24h change. Filters: quote_mint, category, min_holders, min_age_days, max_age_days, min_volume_24h_usd, max_market_cap_usd, paying_only, live_only. Sort by volume24h (default), lastPayout, holders, priceChange24h, yield7d, yield30d, rewardsUsd. "Which coins on NVDAX paid holders today?" is one call.',
      },
      'stonk-gems': {
        price: '0.03',
        input: { quote_mint: 'string (optional)', category: 'xstock | prestock | currency | leverage | solana | collectible | custom (optional)', max_age_days: 'number (default 14)', min_holders: 'number (default 25)', max_market_cap_usd: 'number (default 5000000)', limit: 'number 1-50 (default 15)', format: 'json | llm | both' },
        description: 'Shortlist of StonkFun reward coins that are alive, paying, and liquid. The score is a liveness ranking, not a price forecast: in our paper trading test (2026-09-26 to 10-03, 648 coins, each counted once) higher scores did not beat the market median, and the top scores did worst. Use it to find live candidates, then check stonk-creator (who launched it) and stonk-quote (cost vs payback). Scores each coin 0-100 from the 10-minute index — recent holder payout (the flywheel is real), holders (discovered but not saturated), market cap (room to move), 24h turnover vs mcap, age, 24h momentum (not already parabolic), quote-asset strength (share of that quote\'s coins trading today), flywheel. Stages GEM / WATCH / NOISE / DEAD with plain reasons and warnings per coin, plus the round-trip transfer-tax cost. Filters: quote_mint, category, max_age_days (14), min_holders (25), max_market_cap_usd (5M). Answers in milliseconds. Score = recent payout (25) + holders (12) + size (15) + turnover (15) + age (10) + momentum (10, negative once already run) + quote strength (10) + flywheel (3); GEM ≥ 80, WATCH ≥ 62, no 24h volume = DEAD.',
      },
      'stonk-launch-intel': {
        price: '0.02',
        input: { category: 'xstock | prestock | currency | leverage | solana | collectible | custom (optional)', min_coins: 'number (default 5)', sort: 'demand | survival | volume | launches | paying (default demand)', limit: 'number 1-100 (default 20)', format: 'json | llm | both' },
        description: 'What to launch on StonkFun, and against what. Per quote asset: coins, launches in 24h / 7d, share that traded today, share that paid holders today, survival (coins older than 3 days that still trade), volume, median holders and market cap, tax mix (100 vs 300 bps) with trading and paying rates per level, crowding (7d launches per coin trading today), and a 0-100 demand score. Plus overall survival and tax-level stats and plain recommendations. Sort by demand, survival, volume, launches, or paying. Demand = traded share (40) + survival (40) + paying share (20) minus a crowding penalty; quotes with no coin past day 3 are flagged is_new and capped at 80.',
      },
      'stonk-quote': {
        price: '0.005',
        input: { mint: 'string (required) — StonkFun reward coin mint', size_usd: 'number (default 100)', hold_days: 'number (default 7)', format: 'json | llm | both' },
        description: 'Cost and payback of one StonkFun trade at one size, no swap: entry and exit cost (transfer tax + price impact at size), round-trip % and the breakeven price move, your pro-rata share of each payout with a dust warning, expected payout over the hold from the yield window with real history, and a PAYS / MARGINAL / COSTS / NOT_PAYING verdict with breakeven hold days. Composes stonk-reward-risk, stonk-yield, and enrich-token-light. Inputs: mint, size_usd (100), hold_days (7). Verdict thresholds: PAYS when expected payout over the hold ≥ 1.5× the round trip, MARGINAL when ≥ 1×, else COSTS. Yield basis = the shortest window with ≥ 6.5 days of real history, else lifetime.',
      },
      'stonk-market-pulse': {
        price: '0.005',
        input: { format: 'json | llm | both' },
        description: 'Is the StonkFun market rising or falling right now? Verdict: RISK_OFF when the median live coin moved −5% or worse over 24h or fewer than 30% of live coins are up; RISK_ON when the median moved +2% or better and at least 55% are up; NEUTRAL otherwise (thresholds provisional, set 2026-10-06 when breadth was 40% and the median −1.7%). Also: the volume-weighted 24h move (the big coins vs the typical coin), 24h volume, share of live coins paid in 24h; from the population summary of every reward coin: launches in 24h / 7d, share trading and paying in 24h, survival past day 3; holder revenue for the last 7 complete days vs the 7 before (StonkFun revenue ledger); the 5 strongest and weakest quote shelves by median 24h move (15+ live coins each); and a daily breadth trend from our own hourly snapshots (kept 8 days). Live coins = traded in the last 24h; dead coins drop out, so the true market is weaker than the median shown. Cached 1 minute.',
      },
      'stonk-creator': {
        price: '0.01',
        input: { creator: 'string — creator wallet (give this or mint)', mint: 'string — a StonkFun coin, resolved to its creator', format: 'json | llm | both' },
        description: 'Track record of a StonkFun creator. Verdict: ESTABLISHED (≥2 coins older than 3 days still trade and ≥30% of matured coins survive), SERIAL_LAUNCHER (≥5 launches in 24h or ≥20 in 7 days with <10% survival, or no survivors after 5+ launches), NEW (fewer than 2 coins old enough to judge, not at serial volume), MIXED (the rest). "Still trading" = the coin traded in the last 24h (it is in the 10-minute live index). Reports launches in 24h / 7d / all-time (the newest 500 are read), matured survival, matured coins paid in 24h, living coins with market cap, volume and holders, and quote shelves. Baseline measured 2026-10-05: 19% of one-time creators\' coins and 5% of serial launchers\' coins still traded 3 days after launch; 65% of launches came from repeat creators. "Ever paid" is not used as a quality signal: launch-day trades trigger tiny payouts even on coins that die.',
      },
      'stonk-launch-preflight': {
        price: '0.25',
        input: { unsigned_transaction: 'string (required) — base64 unsigned legacy or v0 transaction carrying the LaunchLab initialize', quote_mint: 'string (required)', mode: 'standard | reward (required)', launch_params: 'object (optional) — the params you passed to the SDK, linted for misspelled transfer-fee field names', format: 'json | llm | both' },
        description: 'Decodes the Raydium LaunchLab initialize instruction and diffs every parameter against StonkFun\'s /launchlab/pricing for that quote + mode: program, GlobalConfig, platform id per mode, quote mint + token program, 6-decimal Token-2022 base mint, curve type, supply, totalSellA, raise (±2% warn, ±10% fail), vesting, cpmmCreatorFeeOn, curve-rule account appended last, and for reward mode the transfer-fee option/tier/cap (catches Raydium\'s transferFeeBasePoints / maxinumFee spelling — a misspelled key serializes as no fee). Returns { ok, mismatches: [{ field, expected, actual, fix }], warnings }. A mismatched pool is never adopted: for a taxed mint, the tax goes to nobody.',
      },
    },
    methodology: {
      // Built from the scorer's constants (src/enrichers/risk-scorer.ts) so the published numbers cannot drift
      // from the code again (2026-11-17: /docs listed weights and level bounds the code never used).
      risk_score: {
        description: 'Wallet risk score from 0.0 (safe) to 1.0 (critical). Pure on-chain, deterministic, clamped to 0–1. Factors that were not measured are not scored: wallet age when the history is longer than the pages read (first_tx_date null), tx diversity and protocol breadth at depth light.',
        factors: [
          `Wallet less than 7 days old — +${WALLET_RISK_WEIGHTS.age_lt_7d}; less than 30 days — +${WALLET_RISK_WEIGHTS.age_lt_30d}`,
          `Over 80% of portfolio in one holding — +${WALLET_RISK_WEIGHTS.concentration_gt_80}; over 50% — +${WALLET_RISK_WEIGHTS.concentration_gt_50}`,
          `Transactions with flagged addresses — +${WALLET_RISK_WEIGHTS.flagged_association}`,
          `bot_suspect label — +${WALLET_RISK_WEIGHTS.bot_suspect}`,
          `airdrop_farmer label — +${WALLET_RISK_WEIGHTS.airdrop_farmer}`,
          `Low transaction diversity (< 0.1, full depth only) — +${WALLET_RISK_WEIGHTS.low_tx_diversity}`,
          `Fewer than 2 protocols (full depth only) — +${WALLET_RISK_WEIGHTS.low_protocol_breadth}`,
        ],
        levels: riskLevelRanges(),
      },
      token_risk_score: {
        description: 'Token risk score from 0.0 to 1.0 used in due-diligence. Combines risk flags, holder concentration, and whale activity.',
        factors: [
          `Risk flags count — +${TOKEN_RISK_WEIGHTS.per_risk_flag} each, max +${TOKEN_RISK_WEIGHTS.risk_flags_max}`,
          `Not verified on Jupiter — +${TOKEN_RISK_WEIGHTS.unverified} (no penalty when Jupiter did not answer: verified is null)`,
          `Mint authority still active — +${TOKEN_RISK_WEIGHTS.mint_authority}`,
          `Freeze authority active — +${TOKEN_RISK_WEIGHTS.freeze_authority}`,
          `Liquidity < $10K — +${TOKEN_RISK_WEIGHTS.liquidity_lt_10k}; < $50K — +${TOKEN_RISK_WEIGHTS.liquidity_lt_50k} (no penalty when liquidity is null = not reported)`,
          `Top holder > 50% supply — +${TOKEN_RISK_WEIGHTS.top1_gt_50}; > 25% — +${TOKEN_RISK_WEIGHTS.top1_gt_25}`,
          `Top 5 holders > 80% supply — +${TOKEN_RISK_WEIGHTS.top5_gt_80}`,
          `HHI > 2500 — +${TOKEN_RISK_WEIGHTS.hhi_gt_2500}; > 1500 — +${TOKEN_RISK_WEIGHTS.hhi_gt_1500}`,
          `Whale distribution activity detected — +${TOKEN_RISK_WEIGHTS.whale_distributing}`,
        ],
        levels: riskLevelRanges(),
        missing_data: 'Unread values are null, not 0, and are not scored. data_quality.degraded = true when DexScreener, the Jupiter token API or the mint read did not answer; data_quality.unavailable names the sources.',
        verdicts: {
          SAFE: 'risk_score < 0.3',
          CAUTION: 'risk_score 0.3 - 0.6',
          RISKY: 'risk_score > 0.6',
        },
      },
      hhi: {
        description: 'Herfindahl-Hirschman Index — sum of squared holder percentages. Measures concentration shape. Based on top 20 holders from Solana RPC.',
        interpretation: {
          '< 1500': 'Well distributed',
          '1500 - 2500': 'Moderately concentrated',
          '> 2500': 'Highly concentrated',
        },
      },
      volatility: {
        description: 'window "7d" = std of daily returns from Birdeye daily candles (7d fields filled). window "24h" = estimate from DexScreener 1h/6h/24h price changes: the *_7d fields are null and intraday_std_pct / high_24h / low_24h / range_pct_24h are set. Classification uses the same thresholds on either window.',
        classifications: {
          LOW: 'daily std < 3%',
          MODERATE: 'daily std 3-8%',
          HIGH: 'daily std 8-15%',
          EXTREME: 'daily std > 15%',
        },
      },
      pricing: {
        description: 'Token price is the first source that reports a USD price, in this order: DexScreener (deepest priced pair), Jupiter token API, Birdeye. price_source names the source; price_usd is null when none answered.',
      },
    },
    data_sources: {
      helius: 'DAS API for wallet assets, enhanced transaction parsing. Primary source.',
      dexscreener: 'Token prices, market data, liquidity, OHLCV. Free API.',
      jupiter: 'Token metadata, verification status, cross-reference pricing. Free API.',
      defi_llama: 'Protocol TVL and yield data. Free API.',
      solana_rpc: 'SOL balances, mint info, top holders (via Helius RPC endpoint).',
    },
    entity_labeling: {
      description: '20+ known Solana addresses auto-tagged in all enrichment results.',
      types: ['CEX (Binance, Coinbase, etc.)', 'Protocol (Raydium, Orca, etc.)', 'Bridge', 'Foundation'],
    },
    nft_classification: {
      description:
        'Wallet enrichment splits non-fungible assets into three buckets that sum to nft_count. ' +
        'Most non-fungibles on Solana are unsolicited compressed drops, so a raw count overstates ' +
        'collecting activity. Read nft_summary, not nft_count.',
      buckets: {
        collected:
          'Uncompressed and not spam-flagged. Minting these costs rent per asset, so they are usually bought or minted deliberately.',
        airdropped:
          'Compressed and not spam-flagged. Cheap to mint in bulk, so usually sent unsolicited.',
        suspected_spam:
          'Name or description matches claim bait, an embedded domain, or invisible filter-evasion characters.',
      },
      spam_heuristic:
        'Pattern matching on names and descriptions. Applied to compressed assets only. It is a signal, not a verdict — a legitimate compressed drop with promotional wording can be flagged.',
      distinct_collections:
        'Counts only collected holdings in a named collection. A wallet spammed across 40 fake collections does not count as 40.',
      label_effect:
        'The nft_collector label requires 10+ collected NFTs. It no longer fires on airdrop volume.',
    },
  };
}

// Pretty-printed JSON — same parse semantics as minified, readable to humans
// who hit the endpoint directly via curl or a browser-with-no-JSON-extension.
function docsResponse(c: { body: (data: string, status: 200, headers: Record<string, string>) => Response }, docs: unknown) {
  return c.body(JSON.stringify(docs, null, 2), 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
  });
}

console.log('[docs] Documentation endpoint available at GET /docs');

// --- Metrics endpoint (internal usage analytics) ---

/**
 * Where the process's memory actually lives. `bun:jsc` heapStats gives the JS
 * side (and per-type object counts, which name a leaking type outright);
 * process.memoryUsage gives the native side (external + arrayBuffers cover
 * Buffers, streams, and fetch bodies that never show up in the JS heap).
 * Best-effort — diagnostics must never break /metrics.
 */
function memoryBreakdown(): Record<string, unknown> {
  const mb = (n: number) => Math.round(n / 1024 / 1024);
  const out: Record<string, unknown> = {};
  try {
    const u = process.memoryUsage();
    out.native = {
      rss_mb: mb(u.rss),
      heap_total_mb: mb(u.heapTotal),
      heap_used_mb: mb(u.heapUsed),
      external_mb: mb(u.external),
      array_buffers_mb: mb((u as unknown as { arrayBuffers?: number }).arrayBuffers ?? 0),
    };
  } catch (err) {
    out.native = { error: String(err) };
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const jsc = require('bun:jsc') as {
      heapStats: () => {
        heapSize: number; heapCapacity: number; extraMemorySize: number;
        objectCount: number; protectedObjectCount: number;
        objectTypeCounts: Record<string, number>;
      };
    };
    const s = jsc.heapStats();
    const top = Object.entries(s.objectTypeCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15);
    out.js_heap = {
      heap_mb: mb(s.heapSize),
      heap_capacity_mb: mb(s.heapCapacity),
      extra_memory_mb: mb(s.extraMemorySize),
      object_count: s.objectCount,
      protected_object_count: s.protectedObjectCount,
      top_object_types: Object.fromEntries(top),
    };
  } catch (err) {
    out.js_heap = { error: String(err) };
  }
  return out;
}

// --- /status: "can SolEnrich take money right now?" (A3, 2026-09-20) ---
// Public, no secrets, no buyer names. 200 = ok, 503 = degraded or down, so an
// uptime checker can key on the status code. Rules live in src/lib/status.ts.
// The facilitator probe is cached 5 min and capped at 3s; on timeout it
// reports 'unknown' rather than failing the page.
const facilitatorProbe = { at: 0, state: 'unknown' as FacilitatorState };
async function probeFacilitator(): Promise<FacilitatorState> {
  if (!PAYMENTS_ENABLED || !statusFacilitator) return 'disabled';
  if (Date.now() - facilitatorProbe.at < 5 * 60_000) return facilitatorProbe.state;
  const timeout = new Promise<'unknown'>((resolve) => setTimeout(() => resolve('unknown'), 3_000));
  const call = statusFacilitator.getSupported().then(() => 'ok' as const).catch((err) => {
    console.warn('[status] facilitator probe failed:', err instanceof Error ? err.message : err);
    return 'unreachable' as const;
  });
  const state = await Promise.race([call, timeout]);
  facilitatorProbe.at = Date.now();
  facilitatorProbe.state = state;
  return state;
}

app.get('/status', async (c) => {
  const now = Date.now();
  rollSettleFirstDay();
  const [facilitatorState, redisState] = await Promise.all([probeFacilitator(), cache.ping()]);
  const idx = stonkIndex.status();
  const indexLastRefreshAt = idx.lastRefreshAt ? Date.parse(idx.lastRefreshAt) : null;
  const verdict = computeStatus({
    now,
    uptime_sec: process.uptime(),
    payments_enabled: PAYMENTS_ENABLED,
    paywall_closed: PAYWALL_CLOSED,
    facilitator: facilitatorState,
    last_settlement_failure_at: settleFailures.lastAt,
    settlement_failures_today: settleFailures.today,
    last_settle_first_loss_at: settleFirstStats.lastAt,
    settle_first_losses_today: settleFirstStats.today,
    redis: redisState,
    index_rows: idx.rows,
    index_last_refresh_at: indexLastRefreshAt,
    index_last_error: idx.lastError,
    index_partial: idx.partial ? `${idx.partial.pages}/${idx.partial.totalPages} pages` : null,
    ledger_rows: idx.ledgerRows,
    ledger_error: idx.ledgerError,
  });
  const warm = warmer.stats(now);
  const upstreams = upstreamCanary.status();
  return c.json({
    status: verdict.verdict,
    // Upstream failures are notes, not "degraded": the endpoints still answer, with less data.
    reasons: [...verdict.reasons, ...canaryReasons(upstreams)],
    checked_at: new Date(now).toISOString(),
    payments: {
      enabled: PAYMENTS_ENABLED,
      required: PAYMENTS_REQUIRED,
      paywall: PAYWALL_CLOSED ? 'closed' : (PAYMENTS_ENABLED && resourceServer ? 'installed' : 'off'),
      mpp: mppActive,
      solana_mpp_sessions: !!solanaSessionSystem,
      facilitator: facilitatorState,
      facilitator_checked_at: facilitatorProbe.at ? new Date(facilitatorProbe.at).toISOString() : null,
      settlement_failures_today: settleFailures.today,
      settle_first_losses_today: settleFirstStats.today,
    },
    cache: {
      redis: redisState,
      commands_today: cache.commandCount - redisDayStart,
      warn_per_day: REDIS_WARN_PER_DAY,
    },
    stonk_index: {
      rows: idx.rows,
      last_refresh_at: idx.lastRefreshAt,
      age_min: indexLastRefreshAt ? Math.round((now - indexLastRefreshAt) / 60_000) : null,
      refreshing: idx.refreshing,
      last_error: idx.lastError ? sanitizeErrorMessage(idx.lastError, 120) : null,
      partial: idx.partial,
      ledger: { rows: idx.ledgerRows, loaded_at: idx.ledgerLoadedAt, error: idx.ledgerError ? sanitizeErrorMessage(idx.ledgerError, 120) : null },
      // Written by the GitHub Actions job every 6h (stonk-population.ts). Stale (> 48h) → launch-intel says LIMITED.
      population: (() => {
        const p = stonkIndex.populationStatus();
        return p ? { generated_at: p.generatedAt, age_hours: p.ageHours, fresh: p.fresh, coins: p.coins, pages: `${p.pagesRead}/${p.pagesTotal}` } : null;
      })(),
    },
    upstreams,
    process: {
      uptime_hours: Math.round(process.uptime() / 36) / 100,
      rss_mb: Math.round(process.memoryUsage().rss / 1e6),
      warm: Object.fromEntries(Object.entries(warm).map(([k, v]) => [k, v.warm])),
    },
  }, verdict.http);
});

app.get('/metrics', async (c) => {
  rollSettleFirstDay();
  // Proprietary signal (per-endpoint traffic, top queried entities) — gated.
  // METRICS_TOKEN set → require Bearer token. Not set → only serve when
  // payments are disabled (local dev); locked in production.
  const metricsToken = process.env.METRICS_TOKEN;
  if (metricsToken) {
    if (!timingSafeBearerMatch(c.req.header('authorization'), metricsToken)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
  } else if (PAYMENTS_ENABLED) {
    return c.json({ error: 'Metrics locked — set METRICS_TOKEN and send Authorization: Bearer <token>' }, 401);
  }

  const today = new Date().toISOString().slice(0, 10);

  // Batch per-endpoint counts in one MGET instead of N individual GETs.
  const endpointKeys = Object.keys(PRICING);
  const callCounts: Record<string, number> = {};
  let todayTotal = 0;

  const rawEndpointCounts = await metricsCache.mgetRaw(endpointKeys.map((key) => `metrics:calls:${key}:${today}`));
  endpointKeys.forEach((key, i) => {
    const raw = rawEndpointCounts[i];
    const count = raw ? parseInt(raw, 10) : 0;
    if (count > 0) callCounts[key] = count;
    todayTotal += count;
  });

  // Distinct callers per endpoint + total (x402 payer wallets; MPP/IP are proxies)
  const callersByEndpoint: Record<string, number> = {};
  await Promise.all(
    endpointKeys.map(async (key) => {
      const n = await metricsCache.scard(`metrics:callers:${key}:${today}`);
      if (n > 0) callersByEndpoint[key] = n;
    })
  );
  const uniqueCallersToday = await metricsCache.scard(`metrics:callers:total:${today}`);
  const callerIdsToday = await metricsCache.smembers(`metrics:callers:total:${today}`);
  // Organic = everyone except our own dogfood wallets (SolScout seed runs, Eris
  // harness). Dogfood calls still count in totals — they are real settlements —
  // but the demand question is "who that isn't us paid today". Baseline 0 organic
  // as of 2026-07-07; Eris self-calls (added 2026-09-04) must not move it.
  const organicCallerIds = callerIdsToday.filter((id) => !DOGFOOD_CALLER_IDS.has(id));

  // Batch last 7 days totals in one MGET.
  const dailyTotals: Record<string, number> = {};
  const last7Dates: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    last7Dates.push(d.toISOString().slice(0, 10));
  }
  const rawDailyTotals = await metricsCache.mgetRaw(last7Dates.map((dateStr) => `metrics:calls:total:${dateStr}`));
  last7Dates.forEach((dateStr, i) => {
    const raw = rawDailyTotals[i];
    dailyTotals[dateStr] = raw ? parseInt(raw, 10) : 0;
  });

  // Get top queried tokens and wallets today (batched MGET).
  const [tokenKeys, walletKeys] = await Promise.all([
    metricsCache.keys(`metrics:tokens:*:${today}`),
    metricsCache.keys(`metrics:wallets:*:${today}`),
  ]);

  const [rawTokenCounts, rawWalletCounts] = await Promise.all([
    metricsCache.mgetRaw(tokenKeys),
    metricsCache.mgetRaw(walletKeys),
  ]);

  const topTokens: Array<{ address: string; queries: number }> = tokenKeys.map((key, i) => ({
    address: key.split(':')[2],
    queries: rawTokenCounts[i] ? parseInt(rawTokenCounts[i]!, 10) : 0,
  }));
  topTokens.sort((a, b) => b.queries - a.queries);

  const topWallets: Array<{ address: string; queries: number }> = walletKeys.map((key, i) => ({
    address: key.split(':')[2],
    queries: rawWalletCounts[i] ? parseInt(rawWalletCounts[i]!, 10) : 0,
  }));
  topWallets.sort((a, b) => b.queries - a.queries);

  return c.json({
    date: today,
    process: {
      // Self-reported so memory health is checkable without the Railway dashboard.
      rss_mb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      uptime_hours: Math.round(process.uptime() / 36) / 100,
      bun: Bun.version,
      // Leak diagnostics (added 2026-08-09). Prod climbs ~1.9GB/day to an 8GB
      // OOM kill; every request path reproduced locally stayed flat, so we need
      // prod to say what it is holding. The split below is the decisive one:
      // JS heap ~= RSS means an object leak (top_object_types names it);
      // JS heap << RSS means native memory (buffers/streams/allocator).
      memory: memoryBreakdown(),
      // Redis command accounting (2026-09-16). Upstash bills per command; the
      // free tier capped at 500K after one 1,047-call buyer session. Per-call
      // averages are approximate under concurrency but good enough to price a
      // buyer: calls × avg ≈ commands ≈ $0.20 per 100K on pay-as-you-go.
      // Paid attempts refused by the facilitator today, with the last decoded
      // reason. Nonzero here means revenue is being turned away right now.
      settlement_failures_today: settleFailures.today,
      settlement_malformed_probes_today: settleFailures.malformedProbesToday,
      settlement_last_failure_reason: settleFailures.lastReason,
      settlement_last_failure_payer: settleFailures.lastPayer,
      settlement_last_failure_endpoint: settleFailures.lastEndpoint,
      settlement_failures_by_reason: settleFailures.byReason,
      // Settle-first endpoints (src/lib/settle-first.ts): settlements taken
      // before the handler, and the paid-then-failed count. A nonzero loss
      // number means a buyer paid for an error today — look for
      // [settle-first-loss] in the logs.
      settle_first_settled_today: settleFirstStats.settledToday,
      settle_first_losses_today: settleFirstStats.today,
      settle_first_last_loss: settleFirstStats.lastKey ? { key: settleFirstStats.lastKey, status: settleFirstStats.lastStatus } : null,
      // Invalid input refused BEFORE settlement (not charged), with the failing field paths of the last one.
      settle_first_rejected_today: settleFirstStats.rejectedToday,
      settle_first_last_rejected: settleFirstStats.lastRejected,
      // Demand-driven warmer (src/lib/cache-warmer.ts): default-input results
      // kept warm while the endpoint is being called.
      warmer: warmer.stats(),
      // Jupiter Free-plan pressure (1 RPS per account) and degraded token reads, per UTC day, last 7 days.
      // token_responses counts fresh (uncached) token reads. Developer-plan triggers: degraded > 5% over 7 d,
      // or outside revenue ≥ $50 / 30 d (see docs/CHECKPOINT.md).
      upstream: await upstreamStats.history(cache, 7),
      redis: {
        ...cache.stats(),
        per_call_avg_by_endpoint: Object.fromEntries(
          [...redisPerCall.entries()]
            .sort((a, b) => b[1].commands - a[1].commands)
            .map(([k, v]) => [k, { calls: v.calls, avg_commands: Math.round((v.commands / v.calls) * 10) / 10 }]),
        ),
      },
    },
    today: {
      total_calls: todayTotal,
      by_endpoint: callCounts,
      unique_callers: uniqueCallersToday,
      caller_ids: callerIdsToday,
      organic_callers: organicCallerIds.length,
      organic_caller_ids: organicCallerIds,
      dogfood_callers: callerIdsToday.length - organicCallerIds.length,
      callers_by_endpoint: callersByEndpoint,
    },
    last_7_days: dailyTotals,
    top_tokens_today: topTokens.slice(0, 10),
    top_wallets_today: topWallets.slice(0, 10),
    unique_tokens_today: tokenKeys.length,
    unique_wallets_today: walletKeys.length,
  });
});

console.log('[metrics] Usage metrics available at GET /metrics');

// --- Favicon ---

import { readFileSync } from 'fs';
import { join } from 'path';

let faviconData: ArrayBuffer | null = null;
try {
  const buf = readFileSync(join(import.meta.dir, '../public/favicon.png'));
  faviconData = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
} catch { /* favicon not found — skip */ }

if (faviconData) {
  const data = faviconData;
  app.get('/favicon.ico', (c) => {
    c.header('Content-Type', 'image/png');
    c.header('Cache-Control', 'public, max-age=86400');
    return c.body(data);
  });

  // /logo.png on the API host too (2026-10-09): x402scan stored https://api.solenrich.com/logo.png as our icon
  // (the www site's relative "/logo.png" resolved against the API host after the root's 301 to www), and it 404'd.
  app.get('/logo.png', (c) => {
    c.header('Content-Type', 'image/png');
    c.header('Cache-Control', 'public, max-age=86400');
    return c.body(data);
  });

  app.get('/favicon.png', (c) => {
    c.header('Content-Type', 'image/png');
    c.header('Cache-Control', 'public, max-age=86400');
    return c.body(data);
  });

  console.log('[favicon] Serving at /favicon.ico and /favicon.png');
}

// --- OpenAPI discovery document (MPP / AgentCash) ---

import { generateOpenApiDoc, ENDPOINT_META } from '../openapi';

const MPP_ENABLED_FOR_DISCOVERY = !!process.env.MPP_SECRET_KEY && !!process.env.STRIPE_SECRET_KEY;
const openApiDoc = generateOpenApiDoc(MPP_ENABLED_FOR_DISCOVERY);
const openApiJson = JSON.stringify(openApiDoc);

app.get('/openapi.json', (c) => {
  c.header('Cache-Control', 'public, max-age=300');
  c.header('Content-Type', 'application/json');
  return c.body(openApiJson);
});

console.log('[discovery] OpenAPI document available at GET /openapi.json');

// --- x402 well-known discovery (fallback for x402scan) ---

app.get('/.well-known/x402', (c) => {
  // Enriched v1 well-known — includes per-endpoint metadata so crawlers
  // (x402scan, agentic.market, bazaar) can auto-ingest rich service info
  // without scraping OpenAPI. Backwards-compatible: legacy `resources` array
  // is preserved.
  const resources = Object.keys(PRICING).map((key) => `POST /entrypoints/${key}/invoke`);
  const endpoints = Object.entries(PRICING).map(([key, price]) => {
    const meta = ENDPOINT_META[key];
    return {
      url: `https://api.solenrich.com/entrypoints/${key}/invoke`,
      method: 'POST',
      description: meta?.description ?? '',
      summary: meta?.summary ?? key,
      pricing: {
        amount: price,
        currency: 'USDC',
        network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        ...(EVM_PAY_TO ? { alt_networks: ['eip155:8453'] } : {}),
      },
    };
  });
  return c.json({
    version: 1,
    service: {
      name: 'SolEnrich',
      description: SERVICE_DESCRIPTION,
      provider: '@0xSardius',
      providerUrl: 'https://twitter.com/0xSardius',
      categories: ['onchain-data', 'solana', 'defi', 'risk-intelligence', 'perps'],
      networks: [
        'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        ...(EVM_PAY_TO ? ['eip155:8453'] : []),
      ],
      openApiUrl: 'https://api.solenrich.com/openapi.json',
    },
    resources,
    endpoints,
  });
});

console.log('[discovery] x402 well-known available at GET /.well-known/x402');

// --- llms.txt: human + crawler-readable service summary ---
// Follows the llms.txt convention (llmstxt.org). agentic.market itself
// publishes one; their crawler likely checks candidate services for it.
// Reordered 2026-09-20 (B3): lead names the suites that sell, endpoints are
// grouped by ENDPOINT_SUITES (stonk first), "start here" gives the trade loops.
// Builder in src/lib/llms-txt.ts; order in src/lib/suites.ts.
const LLMS_TXT = buildLlmsTxt({
  pricing: PRICING as Record<string, string>,
  free: FREE_ENDPOINTS,
  meta: ENDPOINT_META,
  suites: ENDPOINT_SUITES,
  baseAccepts: !!EVM_PAY_TO,
});

app.get('/llms.txt', (c) => {
  c.header('Content-Type', 'text/markdown; charset=utf-8');
  c.header('Cache-Control', 'public, max-age=300');
  return c.body(LLMS_TXT);
});

console.log('[discovery] llms.txt available at GET /llms.txt');

// --- llms-full.txt: the long form (every input, methodology, data sources) ---
// Built once at boot from the same objects /docs and /openapi.json serve, so it
// cannot disagree with them. www rewrites /llms-full.txt here (landing/vercel.json).
const LLMS_FULL_TXT = buildLlmsFull({
  pricing: PRICING as Record<string, string>,
  free: FREE_ENDPOINTS,
  meta: ENDPOINT_META,
  docs: buildDocs() as unknown as Record<string, unknown>,
  baseAccepts: !!EVM_PAY_TO,
  suites: ENDPOINT_SUITES,
});

app.get('/llms-full.txt', (c) => {
  c.header('Content-Type', 'text/markdown; charset=utf-8');
  c.header('Cache-Control', 'public, max-age=300');
  return c.body(LLMS_FULL_TXT);
});

// robots.txt for the API host (B2, 2026-09-20): allow the discovery files,
// keep crawlers off paid routes. The root itself redirects browsers to www
// (src/lib/root.ts), so the brand query has one indexable home.
app.get('/robots.txt', (c) => {
  c.header('Content-Type', 'text/plain; charset=utf-8');
  c.header('Cache-Control', 'public, max-age=3600');
  return c.body(API_ROBOTS_TXT);
});

console.log(`[discovery] llms-full.txt (${Math.round(LLMS_FULL_TXT.length / 1024)} KB) at GET /llms-full.txt; robots.txt at GET /robots.txt`);

// --- Agent Card discovery metadata ---

app.get('/.well-known/signing-key.json', (c) => {
  c.header('Cache-Control', 'public, max-age=300');
  return c.json({
    issuer: 'https://api.solenrich.com',
    agent_asset: CONFIG.identity.agentAsset || null,
    keys: provenanceSigner ? [provenanceSigner.publicKeyDoc] : [],
  });
});

// --- Solana MPP Session lifecycle & discovery routes (Milestone 4) ---
app.use('/mpp/sessions*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Payment-Protocol', 'X-MPP-Intent'],
  exposeHeaders: ['WWW-Authenticate', 'Payment-Receipt', 'X-SolEnrich-Receipt', 'X-SolEnrich-Signature'],
}));

app.get('/mpp/sessions', (c) => {
  c.header('Cache-Control', 'public, max-age=300');
  if (!solanaSessionSystem) {
    return c.json({
      enabled: false,
      protocol: 'mpp',
      method: 'solana',
      intent: 'session',
      message: 'Solana MPP sessions require PAYMENTS_ENABLED=true, AGENT_WALLET_ADDRESS, and MPP_SECRET_KEY.',
    });
  }
  return c.json(solanaSessionSystem.info);
});

// Public commit endpoint: cryptographically authenticated by the client's
// Ed25519-signed cumulative voucher against the channel's authorizedSigner.
// Delivery reservations are created server-side inside authenticated stream
// handlers (never exposed unauthenticated).
app.post('/mpp/sessions/commit', async (c) => {
  if (!solanaSessionSystem) return c.json({ error: 'Solana MPP sessions are not enabled' }, 503);
  return solanaSessionSystem.routes.commit(c.req.raw);
});

// --- Flagship Metered SSE Stream: Position Guard (Milestone 5) ---
const positionWatchStream = createPositionWatchStream({
  analyzer: exitSignalAnalyzer,
  getSessionSystem: () => solanaSessionSystem,
  commitUrl: 'https://api.solenrich.com/mpp/sessions/commit',
});

app.use('/streams/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-Payment-Protocol', 'X-MPP-Intent'],
  exposeHeaders: [
    'WWW-Authenticate',
    'Payment-Receipt',
    'X-SolEnrich-Plan',
    'X-SolEnrich-Credits-Cost',
    'X-SolEnrich-Credits-Remaining',
    'X-SolEnrich-Credits-Limit',
    'X-SolEnrich-Credits-Reset',
  ],
}));

app.get('/streams/position-watch', (c) => {
  c.header('Cache-Control', 'public, max-age=300');
  return c.json(positionWatchStream.discoveryDoc());
});

// Allow Pro API keys to open Position Guard SSE streams (10 credits per stream open).
app.use('/streams/position-watch', async (c, next) => {
  if (c.req.method !== 'POST') return next();
  const rawKey = extractApiKey((name) => c.req.header(name));
  if (!rawKey) return next();

  const charge = await apiKeyManager.authorizeAndCharge({
    rawKey,
    endpointKey: 'position-watch-stream',
    costCredits: POSITION_WATCH_API_KEY_CREDITS,
    isStream: true,
  });
  if (!charge.ok) {
    if (charge.headers) {
      for (const [hk, hv] of Object.entries(charge.headers)) c.header(hk, hv);
    }
    return c.json({ error: charge.code, message: charge.message, ...(charge.details ?? {}) }, charge.status);
  }
  apiKeyAuthByReq.set(c.req.raw, charge);
  for (const [hk, hv] of Object.entries(charge.headers)) c.header(hk, hv);
  await next();
});

if (solanaSessionSystem) {
  const positionWatchMppMw = solanaSessionSystem.middlewareFor(
    'position-watch-stream',
    POSITION_WATCH_OPEN_USD,
    { requireSession: true },
  );
  app.use('/streams/position-watch', async (c, next) => {
    if (c.req.method !== 'POST') return next();
    if (apiKeyAuthByReq.has(c.req.raw)) return next();
    return positionWatchMppMw(c, next);
  });
} else if (PAYMENTS_ENABLED || PAYWALL_CLOSED) {
  app.use('/streams/position-watch', async (c, next) => {
    if (c.req.method !== 'POST') return next();
    if (apiKeyAuthByReq.has(c.req.raw)) return next();
    return c.json(
      {
        error: 'Solana MPP sessions or a Pro API key are required for /streams/position-watch.',
      },
      503,
    );
  });
}

app.post('/streams/position-watch', (c) => positionWatchStream.handler(c));
console.log('[streams] Metered Position Guard SSE available at POST /streams/position-watch');

// --- Developer API Keys & Stripe Pro Billing Routes (Pillar 0) ---

app.use('/keys/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
}));

app.use('/billing/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
}));

function isAdminAuthorized(authHeader: string | undefined): boolean {
  const token = process.env.METRICS_TOKEN;
  if (token) return timingSafeBearerMatch(authHeader, token);
  // In local dev/test without METRICS_TOKEN and without production payments, allow admin calls.
  return !PAYMENTS_ENABLED && !PAYMENTS_REQUIRED;
}

app.post('/keys/free', async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: 'invalid_json', message: 'Expected JSON body: { "email": "you@domain.com" }' }, 400);
  }
  const email = typeof body?.email === 'string' ? body.email : '';
  const result = await apiKeyManager.issueFreeKey({ email, ip: clientIp(c) });
  if (!result.ok) {
    return c.json({ error: result.code, message: result.message }, result.status);
  }
  return c.json(
    {
      api_key: result.rawKey,
      prefix: result.record.prefix,
      plan: result.plan.id,
      plan_label: result.plan.label,
      credits_limit: result.record.creditsLimit,
      window: result.plan.window,
      burst_per_minute: result.plan.burstPerMinute,
      max_single_call_credits: result.plan.maxSingleCallCredits,
      note: 'Store this key securely now — it is hashed server-side and cannot be shown again.',
    },
    201,
  );
});

app.get('/keys/usage', async (c) => {
  const rawKey = extractApiKey((name) => c.req.header(name));
  if (!rawKey) {
    return c.json({ error: 'missing_api_key', message: 'Pass X-API-Key or Authorization: Bearer sl_...' }, 401);
  }
  const usage = await apiKeyManager.getUsage(rawKey);
  if (!usage) {
    return c.json({ error: 'invalid_api_key', message: 'API key not found.' }, 401);
  }
  return c.json(usage);
});

app.post('/admin/keys', async (c) => {
  if (!isAdminAuthorized(c.req.header('authorization'))) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const plan: ApiKeyPlanId = body?.plan === 'free' ? 'free' : 'pro';
  const email = typeof body?.email === 'string' ? body.email : null;
  const label = typeof body?.label === 'string' ? body.label : 'admin-minted';
  const creditsLimit =
    typeof body?.credits_limit === 'number' && Number.isInteger(body.credits_limit) && body.credits_limit > 0
      ? body.credits_limit
      : undefined;

  const minted = await apiKeyManager.mintKey({ plan, email, label, creditsLimit });
  return c.json(
    {
      api_key: minted.rawKey,
      prefix: minted.record.prefix,
      plan: minted.record.plan,
      credits_limit: minted.record.creditsLimit,
      email: minted.record.email,
      label: minted.record.label,
      created_at: minted.record.createdAt,
    },
    201,
  );
});

app.post('/admin/keys/:prefix/status', async (c) => {
  if (!isAdminAuthorized(c.req.header('authorization'))) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const prefix = c.req.param('prefix');
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const status = body?.status;
  if (status !== 'active' && status !== 'suspended' && status !== 'revoked') {
    return c.json({ error: 'invalid_status', message: 'status must be active, suspended, or revoked' }, 400);
  }
  const updated = await apiKeyManager.setStatusByPrefix(prefix, status as ApiKeyStatus);
  if (!updated) {
    return c.json({ error: 'not_found', message: `No API key found for prefix ${prefix}` }, 404);
  }
  return c.json({ prefix: updated.prefix, plan: updated.plan, status: updated.status, updated_at: updated.updatedAt });
});

app.get('/billing/status', (c) => {
  c.header('Cache-Control', 'public, max-age=60');
  return c.json(billingService.statusDoc());
});

app.post('/billing/checkout', async (c) => {
  let body: Record<string, unknown> = {};
  try {
    const text = await c.req.text();
    if (text.trim()) body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const email = typeof body?.email === 'string' ? body.email : undefined;
  const res = await billingService.createProCheckoutSession({ email });
  if (!res.ok) {
    return c.json({ error: res.error }, res.status);
  }
  return c.json({ url: res.url, session_id: res.sessionId });
});

app.get('/billing/reveal', async (c) => {
  const sessionId = c.req.query('session_id') ?? '';
  const res = await billingService.revealCheckoutKey(sessionId);
  if (!res.ok) {
    return c.json({ error: res.error }, res.status);
  }
  return c.json({
    api_key: res.reveal.rawKey,
    prefix: res.reveal.prefix,
    plan: res.reveal.plan,
    credits_limit: res.reveal.creditsLimit,
    email: res.reveal.email,
    created_at: res.reveal.createdAt,
  });
});

app.post('/billing/portal', async (c) => {
  const rawKey = extractApiKey((name) => c.req.header(name));
  if (!rawKey) {
    return c.json({ error: 'Pass X-API-Key or Authorization: Bearer sl_pro_...' }, 401);
  }
  const res = await billingService.createCustomerPortalSession(rawKey);
  if (!res.ok) {
    return c.json({ error: res.error }, res.status);
  }
  return c.json({ url: res.url });
});

app.post('/billing/webhook', async (c) => {
  const rawBody = await c.req.text();
  const sig = c.req.header('stripe-signature');
  const res = await billingService.handleWebhook(rawBody, sig);
  if (!res.ok) {
    return c.json({ error: res.error }, res.status);
  }
  return c.json({ received: true, event_type: res.eventType, action: res.action });
});

console.log(`[keys] Developer API keys active (Free 100/day, Pro 50k/mo; Stripe Checkout ${billingService.checkoutEnabled ? 'enabled' : 'standby'})`);

app.get("/agent-card-extended", (c) => {
  return c.json({
    capabilities: [
      "wallet-enrichment",
      "token-analysis",
      "transaction-parsing",
      "risk-scoring",
      "llm-optimized-data",
      "metered-position-watch",
    ],
    chains: ["solana"],
    formats: ["json", "llm", "both"],
    pricing: {
      currency: "USDC",
      network: PAYMENT_NETWORK,
      payTo: PAY_TO,
      ...(BASE_ACCEPTS_ENABLED ? { alt_networks: { base: { caip2: "eip155:8453", payTo: EVM_PAY_TO } } } : {}),
      entrypoints: PRICING,
    },
    x402: {
      enabled: PAYMENTS_ENABLED,
      network: PAYMENT_NETWORK,
      networks: [PAYMENT_NETWORK, ...(BASE_ACCEPTS_ENABLED ? ["base"] : [])],
      facilitator: process.env.FACILITATOR_URL ?? "https://api.cdp.coinbase.com/platform/v2/x402",
    },
    mpp_sessions: solanaSessionSystem
      ? solanaSessionSystem.info
      : { enabled: false, protocol: 'mpp', method: 'solana', intent: 'session' },
    provenance: {
      enabled: !!provenanceSigner,
      signing_key_url: "https://api.solenrich.com/.well-known/signing-key.json",
      headers: ["X-SolEnrich-Receipt", "X-SolEnrich-Signature"],
    },
    identity: {
      registry: "8004-solana",
      asset: CONFIG.identity.agentAsset || null,
    },
  });
});

// --- MCP over HTTP (stateless JSON-RPC dispatcher) ---

import { dispatchMcpHttp, MCP_PARSE_ERROR } from './mcp-http';
import { cors } from 'hono/cors';

// CORS for MCP clients. Stateless mode only accepts POST (+ OPTIONS preflight);
// GET/DELETE are advertised as unsupported so clients don't attempt them.
// Allows x402 + MPP payment headers and exposes 402 challenge / receipt headers.
app.use('/mcp', cors({
  origin: '*',
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: [
    'Content-Type',
    'mcp-session-id',
    'Last-Event-ID',
    'mcp-protocol-version',
    'payment-signature',
    'x-payment',
    'authorization',
    'x-api-key',
    'x-payment-protocol',
    'x-mpp-intent',
    'x-mcp-payment-mode',
    'access-control-expose-headers',
  ],
  exposeHeaders: [
    'mcp-session-id',
    'mcp-protocol-version',
    'payment-required',
    'x-payment-required',
    'payment-response',
    'x-payment-response',
    'www-authenticate',
    'payment-receipt',
    'x-solenrich-receipt',
    'x-solenrich-signature',
    'x-solenrich-plan',
    'x-solenrich-credits-cost',
    'x-solenrich-credits-remaining',
    'x-solenrich-credits-limit',
    'x-solenrich-credits-reset',
  ],
}));

// Stateless MCP endpoint — shared boot-time tool registry, zero per-request allocation.
//
// History (docs/oom-rootcause-2026-07-21.md): the original `app.all` handler leaked a
// full server graph per /mcp hit (GET SSE never closed + no cleanup on completed POSTs)
// and OOM'd Railway at 8GB. The 2026-07-21 fix (405 non-POST + buffered JSON + teardown
// in finally) killed the fast leak, but constructing a 32-tool McpServer + transport per
// POST still retained ~1.5-2MB/request under Bun — directory crawlers (~1K POSTs/day)
// rebuilt the sawtooth over ~3 days (observed 2026-08-02). The dispatcher allocates
// nothing per request: tool schemas, JSON Schemas, and handlers are module-level.
//
// Tool calls dispatch in-process through `app.fetch` so x402, settle-first, MPP,
// and metrics middleware run identically to direct `/entrypoints/{key}/invoke` calls.
const MCP_FORWARD_HEADERS = [
  'payment-signature',
  'x-payment',
  'authorization',
  'x-api-key',
  'x-payment-protocol',
  'x-mpp-intent',
  'user-agent',
  'x-forwarded-for',
] as const;

app.post('/mcp', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(MCP_PARSE_ERROR, 400);
  }

  const forwardedHeaders: Record<string, string> = {};
  for (const name of MCP_FORWARD_HEADERS) {
    const val = c.req.header(name);
    if (val) forwardedHeaders[name] = val;
  }
  const paymentMode = c.req.header('x-mcp-payment-mode')?.toLowerCase() === 'jsonrpc'
    ? 'jsonrpc'
    : 'http';

  const result = await dispatchMcpHttp(body, {
    fetcher: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    baseUrl: 'https://api.solenrich.com',
    headers: forwardedHeaders,
    paymentMode,
  });

  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) {
      c.header(k, v);
    }
  }
  if (result.body === null) return c.body(null, 202); // notification(s) only
  return c.json(result.body, result.status);
});

// Any other method (GET SSE probe, DELETE session-teardown) is meaningless in stateless
// mode — 405 immediately, before allocating a transport/server. This is the primary leak fix.
app.all('/mcp', (c) => {
  c.header('Allow', 'POST, OPTIONS');
  return c.json({ error: 'Method Not Allowed', message: 'The MCP endpoint is stateless; use POST.' }, 405);
});

console.log('[mcp] HTTP transport available at /mcp');

export { app, addEntrypoint, agent, apiKeyManager, billingService };
