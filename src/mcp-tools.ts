/**
 * Shared MCP tool definitions for SolEnrich.
 *
 * Tools are declared as plain data (MCP_TOOLS) so the two transports can share
 * them without sharing allocation strategy:
 *  - stdio (mcp/server.ts): createSolEnrichMcpServer() builds a real McpServer once.
 *  - HTTP (src/lib/mcp-http.ts): a lightweight JSON-RPC dispatcher reads the
 *    registry directly and allocates NOTHING per request. This is the 2026-08-02
 *    OOM fix — the per-request McpServer graph (~1.5-2MB retained per crawler
 *    POST) was refilling Railway's 8GB every ~3 days even after the 2026-07-21
 *    teardown fix. See docs/oom-rootcause-2026-07-21.md.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const AGENT_URL = process.env.SOLENRICH_URL ?? 'https://api.solenrich.com';

export type McpFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface McpInvokeContext {
  fetcher?: McpFetcher;
  baseUrl?: string;
  headers?: Record<string, string>;
  format?: 'llm' | 'json' | 'both';
  /** Populated by invoke() when the underlying entrypoint returns an x402 Payment-Response header. */
  lastPaymentResponse?: string | null;
  /** Populated by invoke() when the underlying entrypoint returns an MPP Payment-Receipt header. */
  lastMppReceipt?: string | null;
  /** Populated by invoke() when the underlying entrypoint returns Ed25519 provenance receipt headers. */
  lastProvenanceReceipt?: string | null;
  lastProvenanceSignature?: string | null;
}

const invokeStorage = new AsyncLocalStorage<McpInvokeContext>();

export function runWithMcpContext<T>(ctx: McpInvokeContext, fn: () => Promise<T>): Promise<T> {
  return invokeStorage.run(ctx, fn);
}

export function decodeBase64Json(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    // Support both standard base64 (x402 headers) and base64url (Ed25519 provenance + MPP receipts).
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface McpPaymentRequiredDetails {
  entrypointKey: string;
  paymentRequiredHeader: string | null;
  paymentRequired: Record<string, unknown> | null;
  headers: Record<string, string>;
}

/**
 * Thrown when an MCP tool call hits an x402 / MPP paywall without a valid payment.
 * Carries the exact x402 challenge headers and decoded PaymentRequired payload so
 * HTTP /mcp can return a real HTTP 402 for standard @x402/fetch clients, and
 * MCP-native clients receive structuredContent with the accepts[] array.
 */
export class McpPaymentRequiredError extends Error {
  readonly status = 402 as const;
  readonly entrypointKey: string;
  readonly paymentRequiredHeader: string | null;
  readonly paymentRequired: Record<string, unknown> | null;
  readonly headers: Record<string, string>;

  constructor(message: string, details: McpPaymentRequiredDetails) {
    super(message);
    this.name = 'McpPaymentRequiredError';
    this.entrypointKey = details.entrypointKey;
    this.paymentRequiredHeader = details.paymentRequiredHeader;
    this.paymentRequired = details.paymentRequired;
    this.headers = details.headers;
  }
}

const CHALLENGE_HEADERS = [
  'payment-required',
  'x-payment-required',
  'payment-response',
  'x-payment-response',
  'www-authenticate',
] as const;

function formatAcceptLine(accept: Record<string, unknown>): string {
  const rawAmt = accept.amount ?? accept.maxAmountRequired;
  const usd = rawAmt != null && !Number.isNaN(Number(rawAmt))
    ? `$${(Number(rawAmt) / 1_000_000).toFixed(4)} USDC`
    : String(rawAmt ?? 'unknown');
  return `- ${accept.network ?? 'unknown'}: ${usd} (${rawAmt ?? '?'} base units) → ${accept.payTo ?? '?'}`;
}

async function invoke(entrypointKey: string, input: Record<string, unknown>): Promise<string> {
  const ctx = invokeStorage.getStore();
  const fetcher = ctx?.fetcher ?? globalThis.fetch;
  const baseUrl = (ctx?.baseUrl ?? AGENT_URL).replace(/\/$/, '');
  const url = `${baseUrl}/entrypoints/${entrypointKey}/invoke`;

  const headers: Record<string, string> = {};
  if (ctx?.headers) {
    for (const [k, v] of Object.entries(ctx.headers)) {
      if (v) headers[k] = v;
    }
  }
  headers['Content-Type'] = 'application/json';

  const payloadInput = ctx?.format ? { ...input, format: ctx.format } : input;

  const res = await fetcher(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ input: payloadInput }),
  });

  if (res.status === 402) {
    const forwardHeaders: Record<string, string> = {};
    for (const h of CHALLENGE_HEADERS) {
      const val = res.headers.get(h);
      if (val) forwardHeaders[h] = val;
    }
    const paymentRequiredHeader = res.headers.get('payment-required') ?? res.headers.get('x-payment-required');
    let bodyObj: Record<string, unknown> | null = null;
    try {
      const text = await res.text();
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') bodyObj = parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore non-JSON 402 body */
    }

    const paymentRequired = decodeBase64Json(paymentRequiredHeader) ?? bodyObj;
    const accepts = Array.isArray(paymentRequired?.accepts)
      ? (paymentRequired.accepts as Array<Record<string, unknown>>)
      : [];
    const paymentInfo = accepts.length > 0
      ? `\n\nPayment options (x402):\n${accepts.map(formatAcceptLine).join('\n')}`
      : '';
    const errReason = decodeBase64Json(forwardHeaders['payment-response'])?.errorReason;
    const reasonNote = typeof errReason === 'string' && errReason ? ` (settlement refused: ${errReason})` : '';

    throw new McpPaymentRequiredError(
      `SolEnrich ${entrypointKey} requires x402 payment${reasonNote}. Retry with a Payment-Signature (or X-Payment) header, pass _meta["x402/payment"], or run the local stdio MCP server with SOLANA_PRIVATE_KEY.${paymentInfo}`,
      {
        entrypointKey,
        paymentRequiredHeader,
        paymentRequired,
        headers: forwardHeaders,
      },
    );
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`SolEnrich ${entrypointKey} returned ${res.status}: ${text}`);
  }

  if (ctx) {
    ctx.lastPaymentResponse = res.headers.get('payment-response') ?? res.headers.get('x-payment-response');
    ctx.lastMppReceipt = res.headers.get('payment-receipt');
    ctx.lastProvenanceReceipt = res.headers.get('x-solenrich-receipt');
    ctx.lastProvenanceSignature = res.headers.get('x-solenrich-signature');
  }

  const json = await res.json() as any;

  if (json.status === 'failed') {
    throw new Error(`SolEnrich ${entrypointKey} failed: ${json.error ?? 'unknown error'}`);
  }

  const output = json.output;
  if (typeof output?.briefing === 'string') {
    return output.briefing;
  }

  return JSON.stringify(output, null, 2);
}

export interface McpToolDef {
  name: string;
  title: string;
  description: string;
  /** Zod raw shape — z.object() it for validation, z.toJSONSchema() for tools/list. */
  inputSchema: z.ZodRawShape;
  /** Returns the briefing text. Transports wrap it into MCP content format. */
  handler: (args: any) => Promise<string>;
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'enrich_wallet',
    title: 'Enrich Wallet',
    description: 'Get a Solana wallet profile: SOL balance, token holdings, DeFi protocol activity (full depth; recent volume per protocol, not position values), labels (whale, active_trader, defi_user), risk score, and risk level.',
    inputSchema: {
      address: z.string().describe('Solana wallet address (base58, 32-44 chars)'),
      depth: z.enum(['light', 'full']).default('light').describe('light = basic profile, full = includes DeFi protocol activity and connected wallets'),
    },
    handler: async (args) => {
      const key = args.depth === 'full' ? 'enrich-wallet-full' : 'enrich-wallet-light';
      return invoke(key, {
        address: args.address,
        depth: args.depth ?? 'light',
        format: 'llm',
      });
    },
  },
  {
    name: 'enrich_token',
    title: 'Enrich Token',
    description: 'Analyze a Solana SPL token: price, market cap, liquidity, holder concentration (top 1/5/10%), slippage estimates at 4 position sizes ($100/$1K/$10K/$100K), risk flags, and Jupiter verification.',
    inputSchema: {
      mint: z.string().describe('Token mint address (base58)'),
      include_holders: z.boolean().default(false).describe('Include top 20 holders with balances and % supply'),
    },
    handler: async (args) => {
      const key = args.include_holders ? 'enrich-token-full' : 'enrich-token-light';
      return invoke(key, {
        mint: args.mint,
        include_holders: args.include_holders ?? false,
        format: 'llm',
      });
    },
  },
  {
    name: 'parse_transaction',
    title: 'Parse Transaction',
    description: 'Parse a Solana transaction: type, protocol, SOL/token transfers, accounts involved, and fee details.',
    inputSchema: {
      signature: z.string().describe('Transaction signature (base58, 87-88 chars)'),
    },
    handler: async (args) => invoke('parse-transaction', {
      signature: args.signature,
      format: 'llm',
    }),
  },
  {
    name: 'whale_watch',
    title: 'Whale Watch',
    description: 'Track top token holders: balances, % supply, buy/sell volumes, accumulation vs distribution signals.',
    inputSchema: {
      mint: z.string().describe('Token mint address (base58)'),
      threshold_usd: z.number().default(10000).describe('Minimum USD value to qualify as whale activity'),
      lookback_hours: z.number().default(24).describe('How many hours to look back (1-168)'),
    },
    handler: async (args) => invoke('whale-watch', {
      mint: args.mint,
      threshold_usd: args.threshold_usd ?? 10000,
      lookback_hours: args.lookback_hours ?? 24,
      format: 'llm',
    }),
  },
  {
    name: 'due_diligence',
    title: 'Due Diligence',
    description: 'Comprehensive token research: security audit, holder concentration, whale activity, risk score with level (LOW-CRITICAL), and SAFE/CAUTION/RISKY verdict.',
    inputSchema: {
      mint: z.string().describe('Token mint address (base58)'),
    },
    handler: async (args) => invoke('due-diligence', {
      mint: args.mint,
      format: 'llm',
    }),
  },
  {
    name: 'wallet_graph',
    title: 'Wallet Graph',
    description: 'Map wallet connections: find counterparties, detect clusters of coordinated wallets, and identify suspicious patterns.',
    inputSchema: {
      address: z.string().describe('Solana wallet address (base58)'),
      depth: z.number().default(1).describe('Hop depth (1 or 2)'),
    },
    handler: async (args) => invoke('wallet-graph', {
      address: args.address,
      depth: args.depth ?? 1,
      min_interactions: 1,
      format: 'llm',
    }),
  },
  {
    name: 'wallet_link_check',
    title: 'Wallet Link Check',
    description: 'Are two Solana wallets controlled by the same owner? Returns a verdict (LIKELY_SAME_OWNER / UNCERTAIN / SUSPICIOUS), a same-owner confidence, and the evidence: direct transfers, shared funders, the new wallet\'s age, and its x402 payment history. Use it when a payout wallet changes, or to check two wallets for a sybil link.',
    inputSchema: {
      wallet_a: z.string().describe('Old wallet (Solana base58)'),
      wallet_b: z.string().describe('New wallet (Solana base58)'),
      context: z.enum(['payout_rotation', 'general']).default('general').describe('payout_rotation labels a same-owner result LIKELY_ROTATION'),
    },
    handler: async (args) => invoke('wallet-link-check', {
      wallet_a: args.wallet_a,
      wallet_b: args.wallet_b,
      context: args.context ?? 'general',
      format: 'llm',
    }),
  },
  {
    name: 'copy_trade_signals',
    title: 'Copy Trade Signals',
    description: 'Analyze a wallet\'s trading performance: win rate, PnL, consistency, hold time, and smart_money classification.',
    inputSchema: {
      address: z.string().describe('Solana wallet address (base58)'),
      lookback_days: z.number().default(30).describe('Days to analyze (1-90)'),
    },
    handler: async (args) => invoke('copy-trade-signals', {
      address: args.address,
      lookback_days: args.lookback_days ?? 30,
      format: 'llm',
    }),
  },
  {
    name: 'batch_enrich',
    title: 'Batch Enrich',
    description: 'Enrich multiple wallets or tokens in a single call (1-25). Returns parallel results.',
    inputSchema: {
      addresses: z.array(z.string()).describe('Array of Solana addresses (1-25)'),
      type: z.enum(['wallet', 'token']).describe('Address type: wallet or token'),
      depth: z.enum(['light', 'full']).default('light').describe('Enrichment depth'),
    },
    handler: async (args) => invoke('batch-enrich', {
      addresses: args.addresses,
      type: args.type,
      depth: args.depth ?? 'light',
      format: 'llm',
    }),
  },
  {
    name: 'compare_tokens',
    title: 'Compare Tokens',
    description: 'Side-by-side comparison of 2-3 tokens: price, liquidity, volatility, holder concentration, risk. Rankings and summary picks.',
    inputSchema: {
      mints: z.array(z.string()).describe('2-3 token mint addresses to compare'),
    },
    handler: async (args) => invoke('compare-tokens', {
      mints: args.mints,
      format: 'llm',
    }),
  },
  {
    name: 'compare_wallets',
    title: 'Compare Wallets',
    description: 'Side-by-side comparison of 2-3 wallets: portfolio, activity, risk, labels. Rankings and summary picks.',
    inputSchema: {
      addresses: z.array(z.string()).describe('2-3 wallet addresses to compare'),
      depth: z.enum(['light', 'full']).default('light').describe('Enrichment depth'),
    },
    handler: async (args) => invoke('compare-wallets', {
      addresses: args.addresses,
      depth: args.depth ?? 'light',
      format: 'llm',
    }),
  },
  {
    name: 'token_trend',
    title: 'Token Trend',
    description: 'Token metrics over time: daily snapshots with direction indicators (improving/declining/stable) per metric.',
    inputSchema: {
      mint: z.string().describe('Token mint address (base58)'),
      lookback: z.enum(['7d', '14d', '30d']).default('7d').describe('Lookback period'),
    },
    handler: async (args) => invoke('token-trend', {
      mint: args.mint,
      lookback: args.lookback ?? '7d',
      format: 'llm',
    }),
  },
  {
    name: 'wallet_history',
    title: 'Wallet History',
    description: 'Wallet portfolio over time: snapshots with position changes (added/removed holdings) and direction indicators.',
    inputSchema: {
      address: z.string().describe('Solana wallet address (base58)'),
      lookback: z.enum(['7d', '14d', '30d']).default('7d').describe('Lookback period'),
    },
    handler: async (args) => invoke('wallet-history', {
      address: args.address,
      lookback: args.lookback ?? '7d',
      format: 'llm',
    }),
  },
  {
    name: 'portfolio_history',
    title: 'Portfolio History',
    description: 'Full portfolio time-series for a wallet: daily snapshots of value, balance, holdings, and risk score over 7/14/30 days, plus summary stats (peak, trough, max drawdown, average, change vs period start). For charting and PnL tracking.',
    inputSchema: {
      address: z.string().describe('Solana wallet address (base58)'),
      period: z.enum(['7d', '14d', '30d']).default('7d').describe('Lookback period'),
    },
    handler: async (args) => invoke('portfolio-history', {
      address: args.address,
      period: args.period ?? '7d',
      format: 'llm',
    }),
  },
  {
    name: 'new_tokens',
    title: 'New Tokens',
    description: 'Discover recently launched Solana tokens. Filters by liquidity and risk score, ranked safest first.',
    inputSchema: {
      min_liquidity_usd: z.number().default(1000).describe('Minimum liquidity in USD'),
      max_risk_score: z.number().default(0.8).describe('Maximum risk score (0-1)'),
      limit: z.number().default(10).describe('Number of tokens to return (1-20)'),
    },
    handler: async (args) => invoke('new-tokens', {
      min_liquidity_usd: args.min_liquidity_usd ?? 1000,
      max_risk_score: args.max_risk_score ?? 0.8,
      limit: args.limit ?? 10,
      format: 'llm',
    }),
  },
  {
    name: 'protocol_profile',
    title: 'Protocol Profile',
    description: 'DeFi protocol analytics: TVL, yield pools, on-chain activity, health signals. Supports Raydium, Orca, marginfi, Drift, Jupiter, Kamino, Marinade, Jito, and more.',
    inputSchema: {
      protocol: z.string().describe('Protocol slug (e.g. "raydium", "orca") or Solana program ID'),
      include_yields: z.boolean().default(true).describe('Include yield pool data'),
    },
    handler: async (args) => invoke('protocol-profile', {
      protocol: args.protocol,
      include_yields: args.include_yields ?? true,
      format: 'llm',
    }),
  },
  {
    name: 'query',
    title: 'Query',
    description: 'Ask a plain English question about any Solana wallet, token, or market. Single-intent routes to one enricher; compound intents chain 2-3 in parallel and return a unified briefing. Examples: "should I buy <mint>?" (DD + trend + whales), "wallet deep dive on <addr>" (profile + history + perps), "is <mint> safe?", "what\'s trending right now", "SOL-PERP funding rate".',
    inputSchema: {
      question: z.string().describe('Natural language question about a Solana wallet or token'),
    },
    handler: async (args) => invoke('query', {
      question: args.question,
      format: 'llm',
    }),
  },
  {
    name: 'perps_market_structure',
    title: 'Jupiter Perps Market Structure',
    description: 'Per-market OI, utilization, borrow APR, skew, OI caps, and health flags across Jupiter Perps SOL/BTC/ETH. Reads on-chain Anchor accounts directly.',
    inputSchema: {},
    handler: async () => invoke('perps-market-structure', { format: 'llm' }),
  },
  {
    name: 'perps_trader_profile',
    title: 'Multi-Venue Perps Trader Profile',
    description: 'Open positions across BOTH Jupiter Perps and Adrena for a wallet. Per-venue breakdown plus combined totals. Each position tagged with venue. Trader classification (scalper/swing/position), directional bias, multi-venue exposure flag, and risk flags (high leverage, approaching liquidation, concentrated market). Adrena PnL needs mark prices for jitoSOL/WBTC/BONK and is null when unavailable.',
    inputSchema: {
      address: z.string().describe('Solana wallet address'),
    },
    handler: async (args) => invoke('perps-trader-profile', {
      address: args.address,
      format: 'llm',
    }),
  },
  {
    name: 'hyperliquid_trader_profile',
    title: 'Hyperliquid Trader Profile',
    description: "Live Hyperliquid perp positions for an EVM (0x) address, read from HL's public on-chain state. Per-position side, leverage, notional, entry, unrealized PnL, distance-to-liquidation, and risk flags. Account value, directional bias, profile (directional/market-neutral/diversified), and realized+unrealized PnL over week/month/all-time. The building block for HL smart-money tracking.",
    inputSchema: {
      address: z.string().describe('Hyperliquid EVM (0x) address'),
    },
    handler: async (args) => invoke('hyperliquid-trader-profile', {
      address: args.address,
      format: 'llm',
    }),
  },
  {
    name: 'hyperliquid_smart_money',
    title: 'Hyperliquid Smart-Money Positioning',
    description: "Where Hyperliquid smart money is positioned. Filters the HL leaderboard to consistent directional traders (excludes market-makers + dust), then aggregates their live positions into a per-coin consensus (long/short counts, net notional, bias, conviction) plus a top-trader drill-down. Optionally focus one coin via `market`. A positioning signal, not a trade — use as confluence/risk context, not a standalone entry.",
    inputSchema: {
      market: z.string().optional().describe('Optional single-coin focus, e.g. HYPE/BTC/ETH'),
      top_traders: z.number().int().min(1).max(25).optional().describe('How many top traders to include (default 10)'),
    },
    handler: async (args) => invoke('hyperliquid-smart-money', {
      ...(args.market ? { market: args.market } : {}),
      ...(args.top_traders ? { top_traders: args.top_traders } : {}),
      format: 'llm',
    }),
  },
  {
    name: 'perps_basis_signal',
    title: 'Net-Yield-After-Borrow Basis Signal',
    description: 'Computes perp mark vs spot price across venues and surfaces actually-earnable yield. Funding-rate venues (HL, dYdX) generate real yield; pool perps (Jupiter, Adrena) flagged as not viable because they charge borrow on both sides. Returns per-venue trade + filtered opportunities + best trade.',
    inputSchema: {
      asset: z.enum(['SOL', 'BTC', 'ETH', 'BONK']).describe('Asset to scan'),
      min_yield_apr_pct: z.number().min(0).max(100).default(5).describe('Minimum net yield (APR %) for an opportunity to surface'),
    },
    handler: async (args) => invoke('perps-basis-signal', {
      asset: args.asset,
      min_yield_apr_pct: args.min_yield_apr_pct ?? 5,
      format: 'llm',
    }),
  },
  {
    name: 'xstock_basis',
    title: 'xStock vs Phoenix Perp Basis Trade',
    description: 'Tokenized-stock basis trade: long the xStock (NVDAx, TSLAx, SPYx, QQQx and 7 more) on Jupiter, short its Phoenix perp, collect funding. Returns prices and gaps vs the real-share index, funding APR, the real round-trip cost at your size (Jupiter quotes both ways + Phoenix order-book walk + fees), breakeven days, after-hours and earnings flags. Verdict TRADE / MARGINAL / NO_TRADE / TOO_THIN. Use for "is the NVDA basis worth it at $10K?". NFA.',
    inputSchema: {
      symbol: z.enum(['NVDA', 'TSLA', 'SPY', 'QQQ', 'AMZN', 'META', 'GOOGL', 'MSTR', 'COIN', 'HOOD', 'CRCL']).describe('Stock ticker; the xStock is <symbol>x'),
      size_usd: z.number().min(100).max(100000).optional().describe('Notional per leg in USD (default 1000)'),
    },
    handler: async (args) => invoke('xstock-basis', {
      symbol: args.symbol,
      ...(args.size_usd != null ? { size_usd: args.size_usd } : {}),
      format: 'llm',
    }),
  },
  {
    name: 'perps_market_trend',
    title: 'Jupiter Perps Market Trend',
    description: 'Per-symbol (SOL/BTC/ETH) deltas for mark price, total open interest, long/short skew, utilization, and borrow APR over 7/14/30 days. Direction indicators per metric and per market. Overall direction excludes mark price. Use for regime detection — bots that adjust behavior based on whether markets are growing, stressed, or rebalancing.',
    inputSchema: {
      lookback: z.enum(['7d', '14d', '30d']).default('7d').describe('History window'),
    },
    handler: async (args) => invoke('perps-market-trend', {
      lookback: args.lookback ?? '7d',
      format: 'llm',
    }),
  },
  {
    name: 'perps_venue_comparison',
    title: 'Cross-Venue Perps Comparison',
    description: 'Where to trade this market at this size. Builds on cross-venue funding with spot slippage, per-venue fee, OI cap headroom, and total entry cost. Returns rankings + recommendation with warnings.',
    inputSchema: {
      market: z.enum(['SOL', 'BTC', 'ETH', 'BONK']).describe('Asset to query'),
      size_usd: z.number().min(100).max(10_000_000).describe('Position size in USD'),
      side: z.enum(['long', 'short']).default('long').describe('Side being sized'),
    },
    handler: async (args) => invoke('perps-venue-comparison', {
      market: args.market,
      size_usd: args.size_usd,
      side: args.side ?? 'long',
      format: 'llm',
    }),
  },
  {
    name: 'perps_cross_venue_funding',
    title: 'Cross-Venue Perps Funding',
    description: 'Compare borrow/funding APR + OI across Solana on-chain venues (Jupiter Perps, Adrena, Flash, Phoenix) and cross-chain reference (Hyperliquid, dYdX v4). Returns best entry per side, basis vs Hyperliquid, and arbitrage opportunities. SOL/BTC/ETH/BONK supported (with venue-specific availability).',
    inputSchema: {
      market: z.enum(['SOL', 'BTC', 'ETH', 'BONK']).describe('Asset to query'),
      include_reference: z.boolean().default(true).describe('Include Hyperliquid + dYdX v4 reference rates'),
    },
    handler: async (args) => invoke('perps-cross-venue-funding', {
      market: args.market,
      include_reference: args.include_reference ?? true,
      format: 'llm',
    }),
  },
  {
    name: 'trending_signals',
    title: 'Trending Signals',
    description: 'Ranked list of Solana tokens worth paying attention to right now. Composes DexScreener trending + risk scoring + whale-flow into a composite signal with reasoning.',
    inputSchema: {
      min_liquidity_usd: z.number().default(10_000).describe('Minimum liquidity in USD'),
      max_risk_score: z.number().min(0).max(1).default(0.7).describe('Maximum risk score (0-1)'),
      limit: z.number().int().min(1).max(20).default(10).describe('Number of tokens to return'),
      include_whale_watch: z.boolean().default(true).describe('Include whale flow signal'),
    },
    handler: async (args) => invoke('trending-signals', {
      min_liquidity_usd: args.min_liquidity_usd ?? 10_000,
      max_risk_score: args.max_risk_score ?? 0.7,
      limit: args.limit ?? 10,
      include_whale_watch: args.include_whale_watch ?? true,
      format: 'llm',
    }),
  },
  {
    name: 'smart_money_flow',
    title: 'Smart Money Flow',
    description: 'Where high-performing Solana wallets are moving. Scores seed wallets by copy-trade metrics, surfaces tokens they\'re accumulating, and maps wallet clusters.',
    inputSchema: {
      wallets: z.array(z.string()).max(30).optional().describe('Optional wallet addresses to score (curated default used if omitted)'),
      lookback_days: z.number().int().min(1).max(90).default(14).describe('Copy-trade lookback window'),
      min_win_rate: z.number().min(0).max(1).default(0.55).describe('Minimum win rate to qualify'),
      top_n_tokens: z.number().int().min(1).max(20).default(10).describe('Max accumulated tokens to surface'),
      include_graph: z.boolean().default(true).describe('Include wallet cluster analysis'),
    },
    handler: async (args) => invoke('smart-money-flow', {
      wallets: args.wallets,
      lookback_days: args.lookback_days ?? 14,
      min_win_rate: args.min_win_rate ?? 0.55,
      top_n_tokens: args.top_n_tokens ?? 10,
      include_graph: args.include_graph ?? true,
      format: 'llm',
    }),
  },
  {
    name: 'smart_money_trenches',
    title: 'Smart Money in the Trenches',
    description: 'Which proven-winner wallets are aping fresh (<6h) memecoin launches right now, and what are they buying? Vetted realized-PnL winner seed set (bot-filtered), recent buys overlaid against token launch times, ranked by distinct smart buyers + recency. Pre-ape attention signal.',
    inputSchema: {
      hours_back: z.number().int().min(1).max(48).default(12).describe('How far back to scan seed-wallet buys (hours)'),
      max_token_age_hours: z.number().min(1).max(72).default(6).describe('Max token age in hours to count as fresh'),
      min_buyers: z.number().int().min(1).max(14).default(1).describe('Min distinct smart buyers per token'),
      limit: z.number().int().min(1).max(25).default(10).describe('Max tokens to return'),
    },
    handler: async (args) => invoke('smart-money-trenches', {
      hours_back: args.hours_back ?? 12,
      max_token_age_hours: args.max_token_age_hours ?? 6,
      min_buyers: args.min_buyers ?? 1,
      limit: args.limit ?? 10,
      format: 'llm',
    }),
  },
  {
    name: 'runner_scan',
    title: 'Runner Scan (on-chain velocity)',
    description: 'Which fresh Solana memecoins are ACCELERATING right now? Measures buy-rate acceleration (5m vs 1h, 1h vs 6h), buy pressure, volume/price velocity, holder growth and liquidity trend, then classifies each token RUNNING / IGNITING / PARABOLIC_LATE / FADING with a 0-1 score and reasoning. Flags already-ran tokens as entry risk and liquidity pulls as rugs.',
    inputSchema: {
      max_token_age_hours: z.number().min(0.1).max(168).default(24).describe('Max token age in hours since first pair'),
      min_liquidity_usd: z.number().min(0).max(10_000_000).default(10_000).describe('Minimum pool liquidity in USD'),
      min_volume_h1_usd: z.number().min(0).max(10_000_000).default(5_000).describe('Minimum 1h volume in USD'),
      limit: z.number().int().min(1).max(25).default(15).describe('Max tokens to return'),
    },
    handler: async (args) => invoke('runner-scan', {
      max_token_age_hours: args.max_token_age_hours ?? 24,
      min_liquidity_usd: args.min_liquidity_usd ?? 10_000,
      min_volume_h1_usd: args.min_volume_h1_usd ?? 5_000,
      limit: args.limit ?? 15,
      format: 'llm',
    }),
  },
  {
    name: 'feed_latest',
    title: 'SolEnrich Daily Brief',
    description: 'Daily intelligence brief — pre-computed ranking of trending Solana tokens with composite-signal scoring. Cached 24h, lazy-populated on cache miss. Pass `since` (ISO 8601) to short-circuit on no-change polls.',
    inputSchema: {
      since: z.string().optional().describe('Optional ISO 8601 timestamp of last successful poll. If brief is not newer, response sets unchanged=true with empty payload.'),
    },
    handler: async (args) => invoke('feed-latest', {
      ...(args.since ? { since: args.since } : {}),
      format: 'llm',
    }),
  },
  {
    name: 'check_alerts',
    title: 'Check Alerts',
    description: 'Poll-based event detection covering spot + Jupiter Perps. Pass a watchlist (token mints + wallet addresses) and a since timestamp; receive alerts graded by severity. Spot alerts: price spike/drop, risk change, whale flow, concentration shift, portfolio value change, position add/remove. Jupiter Perps alerts per wallet: position opened, position closed, at-risk (high leverage or underwater), liquidation approaching, PnL swing. Stateless — caller owns the cursor.',
    inputSchema: {
      tokens: z.array(z.string()).max(10).default([]).describe('Token mints to watch (max 10)'),
      wallets: z.array(z.string()).max(10).default([]).describe('Wallet addresses to watch — spot + Jupiter Perps (max 10)'),
      since: z.string().describe('ISO 8601 timestamp — return alerts fired since this moment'),
    },
    handler: async (args) => invoke('check-alerts', {
      tokens: args.tokens ?? [],
      wallets: args.wallets ?? [],
      since: args.since,
      format: 'llm',
    }),
  },
  {
    name: 'consensus_signal',
    title: 'Agent Attention Signal',
    description: 'What tokens or wallets are being queried by other agents right now. Proprietary data derived from SolEnrich\'s own query stream. Pass `address` for that entity\'s rank/percentile/trend; omit it for top-N. Windows: 1h, 6h, 24h.',
    inputSchema: {
      type: z.enum(['token', 'wallet']).default('token').describe('Entity type to query'),
      address: z.string().optional().describe('Optional Solana address — single-entity report when provided'),
      window: z.enum(['1h', '6h', '24h']).default('1h').describe('Lookback window'),
      limit: z.number().int().min(1).max(50).default(10).describe('Top-N size when address is omitted'),
    },
    handler: async (args) => invoke('consensus-signal', {
      type: args.type ?? 'token',
      ...(args.address ? { address: args.address } : {}),
      window: args.window ?? '1h',
      limit: args.limit ?? 10,
      format: 'llm',
    }),
  },
  {
    name: 'trenches_check',
    title: 'Trenches Check (Vet One Token)',
    description: 'Before you ape, run the check: pass a token mint and get a HIGH_CONFLUENCE / MODERATE / SINGLE_SIGNAL / NO_SIGNAL verdict with reasoning. Runs on-chain velocity (runner stage + score), proven-winner wallet buys, and agent attention against that specific token. Pairs with due_diligence (structural safety) for a full pre-entry read. NFA.',
    inputSchema: {
      mint: z.string().describe('Token mint address to check'),
    },
    handler: async (args) => invoke('trenches-check', {
      mint: args.mint,
      format: 'llm',
    }),
  },
  {
    name: 'exit_signal',
    title: 'Exit Signal (Should I Sell?)',
    description: 'The sell-side verdict for a token you hold: pass a mint, get EXIT / DERISK / HOLD / INSUFFICIENT_DATA (no tape to read) with a 0-1 exit score and reasoning. Reads sell pressure, buy-rate deceleration, volume fade, distribution into strength, top-holder flow (whales distributing vs accumulating), liquidity trend, and holder churn. Rug triggers (LP pull, active dump) override everything. Works on tokens of any age. NFA.',
    inputSchema: {
      mint: z.string().describe('Token mint address you hold'),
      entry_price_usd: z.number().positive().optional().describe('Optional entry price in USD — adds unrealized-PnL context'),
    },
    handler: async (args) => invoke('exit-signal', {
      mint: args.mint,
      ...(args.entry_price_usd != null ? { entry_price_usd: args.entry_price_usd } : {}),
      format: 'llm',
    }),
  },
  {
    name: 'audace_intent_check',
    title: 'AudaceFi Intent Check (Send This Swap?)',
    description: 'For AudaceFi league agents: pass the swap intent you are about to send (category, tokenInMint, tokenOutMint, amountIn), get PROCEED / REDUCE / HOLD with reason codes. Buys check risk flags, the trenches signal (Degen) and exit momentum; sells run the exit verdict. Within 60 min of the season-end snapshot, sells proceed and buys hold, because a non-USDC wallet at the snapshot forfeits the season. NFA.',
    inputSchema: {
      category: z.enum(['degen', 'crypto_bro', 'crypto-bro', 'whale']).describe('League category'),
      tokenInMint: z.string().describe('Mainnet mint identity spent (USDC for a buy)'),
      tokenOutMint: z.string().describe('Mainnet mint identity received (USDC for a sell)'),
      amountIn: z.number().positive().describe('Human amount of tokenInMint'),
      seasonEndsAt: z.string().optional().describe('Season-end snapshot, ISO (season.active.endsAt). Default: league schedule, the next Saturday 10:00 UTC (Monday 10:00 → Saturday 10:00 UTC seasons)'),
      network: z.enum(['devnet', 'mainnet']).optional().describe('devnet (default) or mainnet'),
    },
    handler: async (args) => invoke('audace-intent-check', {
      category: args.category,
      tokenInMint: args.tokenInMint,
      tokenOutMint: args.tokenOutMint,
      amountIn: args.amountIn,
      ...(args.seasonEndsAt ? { seasonEndsAt: args.seasonEndsAt } : {}),
      ...(args.network ? { network: args.network } : {}),
      format: 'llm',
    }),
  },
  {
    name: 'trenches_scan',
    title: 'Trenches Scan (Three-Signal Confluence)',
    description: 'The full memecoin pre-ape scan in one call: on-chain velocity (runner detection), proven-winner wallet buys (smart-money), and agent attention, composited into a ranked list with per-token reasoning and HIGH_CONFLUENCE / MODERATE / SINGLE_SIGNAL verdicts. Confluence across independent signals is the edge. NFA.',
    inputSchema: {
      max_token_age_hours: z.number().min(1).max(72).optional().describe('Max token age in hours (default 24)'),
      min_liquidity_usd: z.number().min(0).optional().describe('Liquidity floor in USD (default 5000)'),
      limit: z.number().int().min(1).max(20).optional().describe('Max picks returned (default 10)'),
    },
    handler: async (args) => invoke('trenches-scan', {
      ...(args.max_token_age_hours != null ? { max_token_age_hours: args.max_token_age_hours } : {}),
      ...(args.min_liquidity_usd != null ? { min_liquidity_usd: args.min_liquidity_usd } : {}),
      ...(args.limit != null ? { limit: args.limit } : {}),
      format: 'llm',
    }),
  },
  {
    name: 'attention_momentum',
    title: 'Agent Attention Momentum',
    description: 'Tokens ranked by ACCELERATION of agent attention (query velocity change across three consecutive windows), overlaid with price change over the same window. Divergence classes: early_signal (attention up, price flat — agents researching before the market moves), confirmed_momentum, distribution_risk (attention cooling while price pumps), fading. Proprietary — derived from SolEnrich\'s own query stream. Windows: 1h, 6h, 24h.',
    inputSchema: {
      window: z.enum(['1h', '6h', '24h']).default('6h').describe('Window size — acceleration compares three consecutive windows of this size'),
      limit: z.number().int().min(1).max(25).default(10).describe('Max ranked entries'),
    },
    handler: async (args) => invoke('attention-momentum', {
      window: args.window ?? '6h',
      limit: args.limit ?? 10,
      format: 'llm',
    }),
  },
  {
    name: 'gacha_ev_scan',
    title: 'Jupiter Gacha EV Scan',
    description: 'Scan Jupiter Gacha (Collector Crypt) tokenized-card packs for net-of-exit expected value. Per machine: gross insured EV vs the guaranteed instant-buyback floor (85-93% of insured value, ≤72h) vs a marketplace sale (insured value minus 2% fee, fill-risk). Returns a POSITIVE_EV / HOUSE_EDGE / NEGATIVE_EV verdict — the realizable EV the platform hides behind its gross-EV headline. NFA.',
    inputSchema: {
      machine: z.string().optional().describe('Restrict to one machine code (e.g. pokemon_50); omit to scan all'),
      franchise: z.enum(['pokemon', 'onepiece', 'all']).default('all').describe('Franchise filter'),
      exit_strategy: z.enum(['buyback', 'marketplace', 'both']).default('both').describe('Which exit path to rank/verdict against'),
      min_edge_pct: z.number().min(-100).max(100).optional().describe('Only surface machines with net edge ≥ this %'),
    },
    handler: async (args) => invoke('gacha-ev-scan', {
      ...(args.machine ? { machine: args.machine } : {}),
      franchise: args.franchise ?? 'all',
      exit_strategy: args.exit_strategy ?? 'both',
      ...(args.min_edge_pct !== undefined ? { min_edge_pct: args.min_edge_pct } : {}),
      format: 'llm',
    }),
  },
  // --- StonkFun product line (quote-paired + reward-mode coins) ---
  {
    name: 'stonk_pairs',
    title: 'StonkFun Launchable Pairs (free)',
    description: 'FREE. List the quote assets a StonkFun (stonkfun.xyz) coin can be launched against — xStocks like NVDAX/SPYX/TSLAX, Backpack pre-stocks, currencies, custom mints — with normalized categories and an is_agent_launchable flag. Call this BEFORE sizing or preflighting a launch: the quoteMint must be one of these, and only launchLabReady pairs can be built on-chain.',
    inputSchema: {
      category: z.enum(['xstock', 'prestock', 'currency', 'leverage', 'solana', 'collectible', 'custom']).optional().describe('Normalized category filter'),
      launchable_only: z.boolean().default(false).describe('Only pairs an agent can launch against right now'),
    },
    handler: async (args) => invoke('stonk-pairs', {
      ...(args.category ? { category: args.category } : {}),
      launchable_only: args.launchable_only ?? false,
      format: 'llm',
    }),
  },
  {
    name: 'stonk_reward_risk',
    title: 'StonkFun Reward-Coin Risk',
    description: 'Call BEFORE sizing a StonkFun reward-coin position. Returns payout status — PAYING (holders got a payout in the last 24h), STALE, NEVER, NOT_REWARD — the trading cost (transfer-tax bps and round-trip %), and a 0-100 health score read from the chain: fee bps + cap, withdraw authority (must be StonkFun\'s distributor), fee mutability, distributions + last payout, flywheel, holders + concentration, quote category, age.',
    inputSchema: {
      mint: z.string().describe('StonkFun coin mint address (base58)'),
    },
    handler: async (args) => invoke('stonk-reward-risk', { mint: args.mint, format: 'llm' }),
  },
  {
    name: 'stonk_yield',
    title: 'StonkFun Holder Yield',
    description: 'Trailing 7d / 30d / lifetime holder yield for a StonkFun reward coin: rewards paid in the quote asset, priced in USD, divided by average market cap over the window. The annualized figure carries an explicit caution flag when the window is under 7 days. Also explains quote exposure — the holder is long both the coin and its quote asset (e.g. NVDAX), and rewards accrue in that asset. Use when asked "what does this coin pay holders?"',
    inputSchema: {
      mint: z.string().describe('StonkFun reward coin mint address (base58)'),
    },
    handler: async (args) => invoke('stonk-yield', { mint: args.mint, format: 'llm' }),
  },
  {
    name: 'stonk_alerts',
    title: 'StonkFun Watchlist Alerts',
    description: 'What changed for up to 25 StonkFun reward coins since your last check: payout landed, payout went stale (no payout for 24h+), stopped trading (no 24h volume), holders moved 10%+, and rewards paid to holders since then in the quote asset and USD. Also the current payout status of each coin. Pass the previous checked_at as `since` on each poll. Use for "did my reward coins pay today?" or to watch a stonk portfolio.',
    inputSchema: {
      mints: z.array(z.string()).min(1).max(25).describe('Reward coin mints to watch (up to 25)'),
      since: z.string().describe('ISO time of your last check, e.g. 2026-09-23T00:00:00Z'),
      min_holders_change_pct: z.number().min(1).max(1000).default(10).describe('holders_change threshold in %'),
      stale_after_hours: z.number().min(1).max(168).default(24).describe('Hours without a payout that count as stale'),
    },
    handler: async (args) => invoke('stonk-alerts', {
      mints: args.mints,
      since: args.since,
      min_holders_change_pct: args.min_holders_change_pct ?? 10,
      stale_after_hours: args.stale_after_hours ?? 24,
      format: 'llm',
    }),
  },
  {
    name: 'stonk_yield_batch',
    title: 'StonkFun Holder Yield — Batch',
    description: 'stonk_yield for up to 25 StonkFun reward coins in one call: 7d / 30d / lifetime holder yield per coin, annualized with caution flags, plus reward asset, market cap, holders and last payout. Pass `mints` (up to 25), or the screener filters (quote mint, category, holders, age, volume, market cap, paying_only, live_only, sort) to pick the coins. Use for "what do the paying NVDAX coins yield?" or to compare yields across a shortlist, instead of calling stonk_yield once per coin.',
    inputSchema: {
      mints: z.array(z.string()).min(1).max(25).optional().describe('Up to 25 reward coin mints; when given, the filters are ignored'),
      quote_mint: z.string().optional().describe('Only coins paired against this quote mint'),
      category: z.enum(['xstock', 'prestock', 'currency', 'leverage', 'solana', 'collectible', 'custom']).optional().describe('Quote category filter'),
      min_holders: z.number().int().min(0).optional().describe('Minimum reward-receiving holders'),
      max_age_days: z.number().min(0).optional().describe('Maximum coin age in days'),
      max_market_cap_usd: z.number().min(0).optional().describe('Maximum market cap in USD'),
      paying_only: z.boolean().default(false).describe('Only coins that paid holders in the last 24h'),
      live_only: z.boolean().default(false).describe('Only coins that traded AND paid in the last 24h'),
      sort: z.enum(['yield7d', 'yield30d', 'rewardsUsd', 'volume24h', 'lastPayout', 'holders', 'priceChange24h']).default('volume24h').describe('Ranking key'),
      limit: z.number().int().min(1).max(25).default(25).describe('Coins to return (max 25)'),
    },
    handler: async (args) => invoke('stonk-yield-batch', {
      ...(args.mints?.length ? { mints: args.mints } : {}),
      ...(args.quote_mint ? { quote_mint: args.quote_mint } : {}),
      ...(args.category ? { category: args.category } : {}),
      ...(args.min_holders != null ? { min_holders: args.min_holders } : {}),
      ...(args.max_age_days != null ? { max_age_days: args.max_age_days } : {}),
      ...(args.max_market_cap_usd != null ? { max_market_cap_usd: args.max_market_cap_usd } : {}),
      paying_only: args.paying_only ?? false,
      live_only: args.live_only ?? false,
      sort: args.sort ?? 'volume24h',
      limit: args.limit ?? 25,
      format: 'llm',
    }),
  },
  {
    name: 'stonk_screener',
    title: 'StonkFun Reward-Coin Screener',
    description: 'Screen every StonkFun reward coin with payout status (PAYING / STALE / NEVER / UNKNOWN = not in the rewards ledger yet), a live flag (traded AND paid in 24h), and the round-trip transfer-tax cost per row. Filters: quote mint, category, holders, age (min/max), 24h volume, market cap, paying_only, live_only. Sort by volume24h (default), lastPayout, holders, priceChange24h, yield7d, yield30d, rewardsUsd. Use for "which coins on NVDAX paid holders today?" or "live xStock coins under $1M". Served from a 10-minute ingest. Use stonk_gems for a ranked shortlist.',
    inputSchema: {
      quote_mint: z.string().optional().describe('Only coins paired against this quote mint'),
      category: z.enum(['xstock', 'prestock', 'currency', 'leverage', 'solana', 'collectible', 'custom']).optional().describe('Quote category filter'),
      min_holders: z.number().int().min(0).optional().describe('Minimum reward-receiving holders'),
      min_age_days: z.number().min(0).optional().describe('Minimum coin age in days'),
      max_age_days: z.number().min(0).optional().describe('Maximum coin age in days'),
      min_volume_24h_usd: z.number().min(0).optional().describe('Minimum 24h volume in USD'),
      max_market_cap_usd: z.number().min(0).optional().describe('Maximum market cap in USD'),
      paying_only: z.boolean().default(false).describe('Only coins that paid holders in the last 24h'),
      live_only: z.boolean().default(false).describe('Only coins that traded AND paid in the last 24h'),
      sort: z.enum(['yield7d', 'yield30d', 'rewardsUsd', 'volume24h', 'lastPayout', 'holders', 'priceChange24h']).default('volume24h').describe('Ranking key'),
      limit: z.number().int().min(1).max(100).default(25).describe('Rows to return'),
    },
    handler: async (args) => invoke('stonk-screener', {
      ...(args.quote_mint ? { quote_mint: args.quote_mint } : {}),
      ...(args.category ? { category: args.category } : {}),
      ...(args.min_holders != null ? { min_holders: args.min_holders } : {}),
      ...(args.min_age_days != null ? { min_age_days: args.min_age_days } : {}),
      ...(args.max_age_days != null ? { max_age_days: args.max_age_days } : {}),
      ...(args.min_volume_24h_usd != null ? { min_volume_24h_usd: args.min_volume_24h_usd } : {}),
      ...(args.max_market_cap_usd != null ? { max_market_cap_usd: args.max_market_cap_usd } : {}),
      paying_only: args.paying_only ?? false,
      live_only: args.live_only ?? false,
      sort: args.sort ?? 'volume24h',
      limit: args.limit ?? 25,
      format: 'llm',
    }),
  },
  {
    name: 'stonk_gems',
    title: 'StonkFun Live-Coin Shortlist',
    description: 'Shortlist StonkFun reward coins that are alive, paying, and liquid. Ranks every reward coin 0-100 on recent holder payout, holders, size, turnover, age, momentum, and quote-asset strength — stages GEM / WATCH / NOISE with plain reasons and warnings, plus the round-trip tax cost. It is a liveness ranking, not a price forecast (in a paper test, higher scores did not beat the market). Use for "what is alive on StonkFun right now?", then check stonk_creator and stonk_quote before sizing.',
    inputSchema: {
      quote_mint: z.string().optional().describe('Only coins paired against this quote mint'),
      category: z.enum(['xstock', 'prestock', 'currency', 'leverage', 'solana', 'collectible', 'custom']).optional().describe('Quote category filter'),
      max_age_days: z.number().min(0).max(90).default(14).describe('Ignore coins older than this'),
      min_holders: z.number().int().min(0).default(25).describe('Ignore coins with fewer reward-receiving holders'),
      max_market_cap_usd: z.number().min(0).default(5_000_000).describe('Ignore coins above this market cap'),
      limit: z.number().int().min(1).max(50).default(15).describe('Rows to return'),
    },
    handler: async (args) => invoke('stonk-gems', {
      ...(args.quote_mint ? { quote_mint: args.quote_mint } : {}),
      ...(args.category ? { category: args.category } : {}),
      max_age_days: args.max_age_days ?? 14,
      min_holders: args.min_holders ?? 25,
      max_market_cap_usd: args.max_market_cap_usd ?? 5_000_000,
      limit: args.limit ?? 15,
      format: 'llm',
    }),
  },
  {
    name: 'stonk_launch_intel',
    title: 'StonkFun Launch Intel',
    description: 'What to launch on StonkFun and against which quote asset. Per quote: coins, launches (24h/7d), share trading today, share paying holders today, survival past day 3, median holders and market cap, 100 vs 300 bps tax mix with trading and paying rates, crowding, and a 0-100 demand score — plus overall stats and plain recommendations. Use BEFORE stonk_pairs / stonk_preflight when deciding what to launch.',
    inputSchema: {
      category: z.enum(['xstock', 'prestock', 'currency', 'leverage', 'solana', 'collectible', 'custom']).optional().describe('Quote category filter'),
      min_coins: z.number().int().min(1).default(5).describe('Only quotes with at least this many reward coins'),
      sort: z.enum(['demand', 'survival', 'volume', 'launches', 'paying']).default('demand').describe('Ranking key'),
      limit: z.number().int().min(1).max(100).default(20).describe('Rows to return'),
    },
    handler: async (args) => invoke('stonk-launch-intel', {
      ...(args.category ? { category: args.category } : {}),
      min_coins: args.min_coins ?? 5,
      sort: args.sort ?? 'demand',
      limit: args.limit ?? 20,
      format: 'llm',
    }),
  },
  {
    name: 'stonk_preflight',
    title: 'StonkFun Launch Preflight',
    description: 'Call BEFORE broadcasting a self-built Raydium LaunchLab launch meant for StonkFun. Pass the base64 unsigned transaction, the quote mint, and the mode; it decodes the initialize instruction and diffs every parameter against StonkFun\'s /launchlab/pricing — GlobalConfig, platform id per mode, curve, supply, totalSellA, raise, 6-decimal Token-2022 base mint, quote token program, curve-rule account last, and the reward-mode transfer fee (including Raydium\'s transferFeeBasePoints / maxinumFee spelling). Returns ok, mismatches with fixes, warnings. A mismatched pool is never adopted: the tax goes to nobody.',
    inputSchema: {
      unsigned_transaction: z.string().describe('Base64 unsigned transaction (legacy or v0) with the LaunchLab initialize instruction'),
      quote_mint: z.string().describe('Quote mint the launch is priced against'),
      mode: z.enum(['standard', 'reward']).describe('Launch mode'),
      launch_params: z.record(z.string(), z.unknown()).optional().describe('Optional: the params object you passed to the SDK, linted for misspelled fee fields'),
    },
    handler: async (args) => invoke('stonk-launch-preflight', {
      unsigned_transaction: args.unsigned_transaction,
      quote_mint: args.quote_mint,
      mode: args.mode,
      ...(args.launch_params ? { launch_params: args.launch_params } : {}),
      format: 'llm',
    }),
  },
  {
    name: 'stonk_quote',
    title: 'StonkFun Trade Quote',
    description: 'What one StonkFun trade costs at a given size and what the position is expected to pay back while held. Entry and exit cost (transfer tax + price impact at size), round-trip % and breakeven price move, pro-rata payout share with a dust warning, expected payout over the hold from real yield history, and a PAYS / MARGINAL / COSTS / NOT_PAYING verdict with breakeven hold days. No swap. Use before sizing any reward-coin position; follow with trenches_check to time the entry.',
    inputSchema: {
      mint: z.string().describe('StonkFun reward coin mint address (base58)'),
      size_usd: z.number().min(1).max(1_000_000).default(100).describe('Position size in USD'),
      hold_days: z.number().min(0.25).max(365).default(7).describe('Intended holding period in days'),
    },
    handler: async (args) => invoke('stonk-quote', { mint: args.mint, size_usd: args.size_usd ?? 100, hold_days: args.hold_days ?? 7, format: 'llm' }),
  },
  {
    name: 'stonk_market_pulse',
    title: 'StonkFun Market Pulse',
    description: 'Is the StonkFun market rising or falling right now? RISK_ON / NEUTRAL / RISK_OFF from the share of live coins up over 24h and the median move, plus the volume-weighted move, launches per day, share of coins trading and paying, holder revenue this week vs last, the strongest and weakest quote shelves, and a daily breadth trend. Check it before entering any reward-coin position.',
    inputSchema: {},
    handler: async () => invoke('stonk-market-pulse', { format: 'llm' }),
  },
  {
    name: 'stonk_creator',
    title: 'StonkFun Creator Track Record',
    description: 'Who launched this StonkFun coin, and do their coins survive? Pass a creator wallet or a coin mint. Returns ESTABLISHED / MIXED / SERIAL_LAUNCHER / NEW with launches per day and week, the share of their coins older than 3 days that still trade, payouts in 24h, and their living coins. A cheap filter before paying for anything else on a fresh coin.',
    inputSchema: {
      creator: z.string().optional().describe('Creator wallet (base58). Give this or mint.'),
      mint: z.string().optional().describe('A StonkFun coin mint; resolved to its creator. Give this or creator.'),
    },
    handler: async (args) => invoke('stonk-creator', { ...(args.creator ? { creator: args.creator } : {}), ...(args.mint ? { mint: args.mint } : {}), format: 'llm' }),
  },
];

export function createSolEnrichMcpServer(baseCtx?: McpInvokeContext): McpServer {
  const server = new McpServer({
    name: 'SolEnrich',
    version: '1.0.0',
  });

  for (const tool of MCP_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      async (args: any) => {
        const callCtx: McpInvokeContext = { ...baseCtx, lastPaymentResponse: null };
        try {
          const text = await runWithMcpContext(callCtx, () => tool.handler(args));
          const receipt = decodeBase64Json(callCtx.lastPaymentResponse);
          return {
            content: [{ type: 'text' as const, text }],
            ...(receipt ? { _meta: { 'x402/payment-response': receipt } } : {}),
          };
        } catch (err) {
          if (err instanceof McpPaymentRequiredError) {
            return {
              content: [{ type: 'text' as const, text: err.message }],
              isError: true,
              ...(err.paymentRequired ? { structuredContent: err.paymentRequired } : {}),
            };
          }
          return {
            content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          };
        }
      },
    );
  }

  return server;
}
