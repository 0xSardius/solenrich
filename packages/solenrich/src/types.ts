/**
 * Endpoint types and server-aligned default cache TTLs for the SolEnrich buyer SDK.
 */

export type OutputFormat = 'json' | 'llm' | 'both';

export interface FormatInput {
  format?: OutputFormat;
}

export interface CallOptions {
  /** Bypass client-side TTL dedup cache and force a fresh call. */
  fresh?: boolean;
  /** Verify X-SolEnrich-Receipt / X-SolEnrich-Signature against /.well-known/signing-key.json. */
  verifyProvenance?: boolean;
}

export type EndpointKey =
  | 'due-diligence'
  | 'enrich-token-light'
  | 'enrich-token-full'
  | 'enrich-wallet-light'
  | 'enrich-wallet-full'
  | 'parse-transaction'
  | 'runner-scan'
  | 'smart-money-trenches'
  | 'trenches-check'
  | 'trenches-scan'
  | 'exit-signal'
  | 'audace-intent-check'
  | 'attention-momentum'
  | 'perps-venue-comparison'
  | 'perps-cross-venue-funding'
  | 'perps-market-structure'
  | 'perps-basis-signal'
  | 'xstock-basis'
  | 'perps-market-trend'
  | 'perps-trader-profile'
  | 'smart-money-flow'
  | 'copy-trade-signals'
  | 'whale-watch'
  | 'hyperliquid-smart-money'
  | 'hyperliquid-trader-profile'
  | 'query'
  | 'trending-signals'
  | 'new-tokens'
  | 'consensus-signal'
  | 'feed-latest'
  | 'check-alerts'
  | 'protocol-profile'
  | 'token-trend'
  | 'wallet-history'
  | 'portfolio-history'
  | 'batch-enrich'
  | 'compare-tokens'
  | 'compare-wallets'
  | 'wallet-graph'
  | 'wallet-link-check'
  | 'stonk-pairs'
  | 'stonk-gems'
  | 'stonk-screener'
  | 'stonk-reward-risk'
  | 'stonk-yield'
  | 'stonk-yield-batch'
  | 'stonk-alerts'
  | 'stonk-quote'
  | 'stonk-creator'
  | 'stonk-market-pulse'
  | 'stonk-launch-intel'
  | 'stonk-launch-preflight'
  | 'gacha-ev-scan';

/** Client-side dedup TTLs (seconds), conservatively aligned with SolEnrich's server cache windows. */
export const ENDPOINT_CACHE_TTL_SEC: Record<EndpointKey, number> = {
  'due-diligence': 300,
  'enrich-token-light': 60,
  'enrich-token-full': 60,
  'enrich-wallet-light': 180,
  'enrich-wallet-full': 180,
  'parse-transaction': 3600,
  'runner-scan': 60,
  'smart-money-trenches': 120,
  'trenches-check': 60,
  'trenches-scan': 90,
  'exit-signal': 60,
  'audace-intent-check': 30,
  'attention-momentum': 120,
  'perps-venue-comparison': 30,
  'perps-cross-venue-funding': 30,
  'perps-market-structure': 30,
  'perps-basis-signal': 30,
  'xstock-basis': 30,
  'perps-market-trend': 300,
  'perps-trader-profile': 60,
  'smart-money-flow': 300,
  'copy-trade-signals': 300,
  'whale-watch': 180,
  'hyperliquid-smart-money': 300,
  'hyperliquid-trader-profile': 60,
  'query': 60,
  'trending-signals': 300,
  'new-tokens': 120,
  'consensus-signal': 120,
  'feed-latest': 3600,
  'check-alerts': 0, // stateful cursor poll — never cache by default
  'protocol-profile': 600,
  'token-trend': 300,
  'wallet-history': 300,
  'portfolio-history': 300,
  'batch-enrich': 60,
  'compare-tokens': 60,
  'compare-wallets': 180,
  'wallet-graph': 600,
  'wallet-link-check': 600,
  'stonk-pairs': 300,
  'stonk-gems': 120,
  'stonk-screener': 120,
  'stonk-reward-risk': 120,
  'stonk-yield': 300,
  'stonk-yield-batch': 180,
  'stonk-alerts': 0, // stateful cursor poll — never cache by default
  'stonk-quote': 120,
  'stonk-creator': 300,
  'stonk-market-pulse': 120,
  'stonk-launch-intel': 300,
  'stonk-launch-preflight': 0, // unsigned tx check — never cache by default
  'gacha-ev-scan': 60,
};

export interface DueDiligenceInput extends FormatInput {
  mint: string;
}

export interface TokenInput extends FormatInput {
  mint: string;
}

export interface WalletInput extends FormatInput {
  address: string;
}

export interface ParseTransactionInput extends FormatInput {
  signature: string;
}

export interface WhaleWatchInput extends FormatInput {
  mint: string;
  threshold_usd?: number;
  lookback_hours?: number;
}

export interface BatchEnrichInput extends FormatInput {
  addresses: string[];
  type: 'wallet' | 'token';
  depth?: 'light' | 'full';
}

export interface WalletGraphInput extends FormatInput {
  address: string;
  depth?: 1 | 2;
  min_interactions?: number;
}

export interface WalletLinkCheckInput extends FormatInput {
  wallet_a: string;
  wallet_b: string;
  context?: 'payout_rotation' | 'general';
}

export interface CopyTradeInput extends FormatInput {
  address: string;
  lookback_days?: number;
}

export interface CompareTokensInput extends FormatInput {
  mints: string[];
}

export interface CompareWalletsInput extends FormatInput {
  addresses: string[];
  depth?: 'light' | 'full';
}

export interface TrendLookbackInput extends FormatInput {
  lookback?: '7d' | '14d' | '30d';
}

export interface TokenTrendInput extends TrendLookbackInput {
  mint: string;
}

export interface WalletHistoryInput extends TrendLookbackInput {
  address: string;
}

export interface PortfolioHistoryInput extends FormatInput {
  address: string;
  period?: '7d' | '14d' | '30d';
}

export interface NewTokensInput extends FormatInput {
  min_liquidity_usd?: number;
  max_risk_score?: number;
  limit?: number;
}

export interface ProtocolProfileInput extends FormatInput {
  protocol: string;
  include_yields?: boolean;
}

export interface PerpsCrossVenueInput extends FormatInput {
  market: 'SOL' | 'BTC' | 'ETH' | 'BONK';
  include_reference?: boolean;
}

export interface PerpsVenueComparisonInput extends FormatInput {
  market: 'SOL' | 'BTC' | 'ETH' | 'BONK';
  size_usd: number;
  side?: 'long' | 'short';
}

export interface PerpsBasisSignalInput extends FormatInput {
  asset: 'SOL' | 'BTC' | 'ETH' | 'BONK';
  min_yield_apr_pct?: number;
}

export interface XstockBasisInput extends FormatInput {
  symbol: 'NVDA' | 'TSLA' | 'SPY' | 'QQQ' | 'AMZN' | 'META' | 'GOOGL' | 'MSTR' | 'COIN' | 'HOOD' | 'CRCL';
  size_usd?: number;
}

export interface HyperliquidSmartMoneyInput extends FormatInput {
  market?: string;
  top_traders?: number;
}

export interface TrendingSignalsInput extends FormatInput {
  min_liquidity_usd?: number;
  max_risk_score?: number;
  limit?: number;
  include_whale_watch?: boolean;
}

export interface SmartMoneyFlowInput extends FormatInput {
  wallets?: string[];
  lookback_days?: number;
  min_win_rate?: number;
  top_n_tokens?: number;
  include_graph?: boolean;
}

export interface SmartMoneyTrenchesInput extends FormatInput {
  hours_back?: number;
  max_token_age_hours?: number;
  min_buyers?: number;
  limit?: number;
}

export interface RunnerScanInput extends FormatInput {
  max_token_age_hours?: number;
  min_liquidity_usd?: number;
  min_volume_h1_usd?: number;
  limit?: number;
}

export interface TrenchesScanInput extends FormatInput {
  max_token_age_hours?: number;
  min_liquidity_usd?: number;
  limit?: number;
}

export interface ExitSignalInput extends FormatInput {
  mint: string;
  entry_price_usd?: number;
}

export interface AudaceIntentCheckInput extends FormatInput {
  category: 'degen' | 'crypto_bro' | 'crypto-bro' | 'whale';
  tokenInMint: string;
  tokenOutMint: string;
  amountIn: number;
  seasonEndsAt?: string;
  network?: 'devnet' | 'mainnet';
}

export interface AttentionMomentumInput extends FormatInput {
  window?: '1h' | '6h' | '24h';
  limit?: number;
}

export interface ConsensusSignalInput extends FormatInput {
  type?: 'token' | 'wallet';
  address?: string;
  window?: '1h' | '6h' | '24h';
  limit?: number;
}

export interface FeedLatestInput extends FormatInput {
  since?: string;
}

export interface CheckAlertsInput extends FormatInput {
  tokens?: string[];
  wallets?: string[];
  since: string;
  criteria?: Record<string, number>;
}

export interface QueryInput extends FormatInput {
  question: string;
}

export interface GachaEvScanInput extends FormatInput {
  machine?: string;
  franchise?: 'pokemon' | 'onepiece' | 'all';
  exit_strategy?: 'buyback' | 'marketplace' | 'both';
  min_edge_pct?: number;
}

export interface StonkPairsInput extends FormatInput {
  category?: string;
  launchable_only?: boolean;
}

export interface StonkScreenerInput extends FormatInput {
  quote_mint?: string;
  category?: string;
  min_holders?: number;
  min_age_days?: number;
  max_age_days?: number;
  min_volume_24h_usd?: number;
  max_market_cap_usd?: number;
  paying_only?: boolean;
  live_only?: boolean;
  sort?: string;
  limit?: number;
}

export interface StonkGemsInput extends FormatInput {
  quote_mint?: string;
  category?: string;
  max_age_days?: number;
  min_holders?: number;
  max_market_cap_usd?: number;
  limit?: number;
}

export interface StonkYieldBatchInput extends FormatInput {
  mints?: string[];
  quote_mint?: string;
  category?: string;
  min_holders?: number;
  limit?: number;
}

export interface StonkAlertsInput extends FormatInput {
  mints: string[];
  since?: string;
  min_holders_change_pct?: number;
  stale_after_hours?: number;
}

export interface StonkQuoteInput extends FormatInput {
  mint: string;
  size_usd?: number;
  hold_days?: number;
}

export interface StonkCreatorInput extends FormatInput {
  creator?: string;
  mint?: string;
}

export interface StonkLaunchIntelInput extends FormatInput {
  category?: string;
  min_coins?: number;
  sort?: string;
  limit?: number;
}

export interface StonkLaunchPreflightInput extends FormatInput {
  unsigned_transaction: string;
  quote_mint: string;
  mode: 'standard' | 'reward';
  launch_params?: Record<string, unknown>;
}
