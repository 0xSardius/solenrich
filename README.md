# SolEnrich

Onchain intelligence for Solana agents. An agent sends one request, pays a small amount of USDC per call over x402 (on Solana or Base, no API key, no account), and gets back a verdict with its evidence — structured JSON, or a short plain-language briefing for an LLM.

Verdicts instead of raw data: SAFE / CAUTION / RISKY for a token, EXIT / DERISK / HOLD for a position, PAYING / STALE / NEVER for a StonkFun reward coin, ESTABLISHED / SERIAL_LAUNCHER for a coin's creator, RISK_ON / NEUTRAL / RISK_OFF for a market. Scoring is deterministic (no LLM in the pipeline), so the same input gives the same answer. Suites cover wallets and tokens, memecoin trenches (entry and exit), smart money, perps across six venues, and StonkFun reward coins. Every endpoint is also a tool on the MCP server.

**Live API:** https://api.solenrich.com/
**Landing Page:** https://www.solenrich.com
**npm SDK & Paid MCP CLI:** https://www.npmjs.com/package/solenrich
**Docs (agent-readable):** https://api.solenrich.com/docs

## Quick Start

### 1. Official npm SDK & Zero-Clone Paid MCP (`solenrich@1.0.0`)

```bash
# Typed TypeScript/Node SDK (SpendGuard caps, TTL dedup cache, Ed25519 receipt verify)
npm install solenrich

# Zero-clone Paid MCP server for Claude Desktop, Claude Code, or Cursor (51 tools)
SOLANA_PRIVATE_KEY=<key> SOLENRICH_MAX_USD_PER_HOUR=1.00 npx -y solenrich mcp

# Instant terminal safety check ($0.02 paid, or free demo without a key)
npx -y solenrich check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
```

```typescript
import { createSolEnrichClient } from 'solenrich';

const sol = await createSolEnrichClient({
  solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY,
  solanaRpcUrl: process.env.SOLANA_RPC_URL,
  maxUsdPerHour: 1.0,
  verifyProvenance: true,
});

const dd = await sol.dueDiligence({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' });
console.log(dd.output.verdict, dd.provenance?.valid);
```

### 2. Direct HTTP / cURL

```bash
# Health check
curl https://api.solenrich.com/health

# Agent card (A2A discovery) & Ed25519 signing key
curl https://api.solenrich.com/.well-known/agent.json
curl https://api.solenrich.com/.well-known/signing-key.json

# List all 53 endpoints (52 paid + 1 free)
curl https://api.solenrich.com/entrypoints

# Full API documentation (agent-readable JSON)
curl https://api.solenrich.com/docs

# Free demo (no payment required, 10 queries/hr)
curl -X POST https://api.solenrich.com/demo/enrich \
  -H "Content-Type: application/json" \
  -d '{"address":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"}'
```

## How payment, sessions & provenance work

1. **x402 (default, per-call):** Call any paid endpoint without payment → SolEnrich answers `402 Payment Required` with `Payment-Required` (price, Solana & Base USDC pay-to addresses, schema). Sign a USDC transfer and retry; Coinbase CDP settles on-chain and returns the answer. Visible on [x402scan](https://www.x402scan.com/server/d9814c54-6fa6-4fa7-8b01-43a0ffbc7641).
2. **Solana MPP Session Channels (continuous / high-volume):** Send `X-Payment-Protocol: mpp-session` on any paid route (or inspect `GET https://api.solenrich.com/mpp/sessions`) to open a reusable Solana payment channel and pay per call with off-chain cumulative vouchers. Also powers the flagship metered **Position Guard SSE stream** (`POST /streams/position-watch`) monitoring 1–10 held mints for LP pulls, whale exodus, and exit-signal flips.
3. **Ed25519 Signed Provenance Receipts:** Every HTTP 200 response emits `X-SolEnrich-Receipt` and `X-SolEnrich-Signature` headers signed by a dedicated zero-funds attestation key published at `GET /.well-known/signing-key.json`.
4. **Settle-first protection:** Endpoints that can run longer than ~20 seconds settle before work starts so slow runs never drop payment.

## Endpoints

All paid endpoints accept POST requests to `/entrypoints/{key}/invoke` with a JSON body containing an `input` object. Without a valid x402 payment header, endpoints return HTTP 402 with payment instructions.

### Core (5 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `enrich-wallet-light` | $0.002 | `address`, `format` | SOL balance, token holdings, NFT breakdown, labels, risk score |
| `enrich-wallet-full` | $0.005 | `address`, `format` | + DeFi protocol activity (recent volume per protocol, not position values), connected wallets, enhanced tx history |
| `enrich-token-light` | $0.002 | `mint`, `format` | Price (DexScreener, then Jupiter, then Birdeye; `price_source` names it), market cap, volume, liquidity, risk flags |
| `enrich-token-full` | $0.004 | `mint`, `format` | + Top 20 holders, HHI concentration, volatility metrics |
| `parse-transaction` | $0.001 | `signature`, `format` | Type detection, protocol identification, transfer breakdown |

### Premium (5 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `whale-watch` | $0.008 | `mint`, `format` | Top holders with accumulation/distribution tracking |
| `batch-enrich` | $0.015 | `addresses[]`, `type`, `depth`, `format` | Parallel enrichment of up to 25 wallets or tokens |
| `wallet-graph` | $0.010 | `address`, `depth`, `format` | Transaction connection mapping and cluster detection |
| `wallet-link-check` | $0.030 | `wallet_a`, `wallet_b`, `context`, `format` | Are two wallets the same owner? Verdict + confidence from direct transfers, first funders, new-wallet age and x402 history (payout-wallet rotation vs hijack) |
| `copy-trade-signals` | $0.010 | `address`, `format` | PnL, win rate, Sharpe/Sortino ratios, max drawdown |
| `due-diligence` | $0.020 | `mint`, `format` | Composite risk report with SAFE / CAUTION / RISKY verdict |

### Comparison (2 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `compare-tokens` | $0.006 | `mints[]` (2-3), `format` | Side-by-side: price, liquidity, volatility, HHI, risk. Rankings + summary |
| `compare-wallets` | $0.006 | `addresses[]` (2-3), `depth`, `format` | Side-by-side: portfolio, activity, risk, labels. Rankings + summary |

### Temporal (3 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `token-trend` | $0.006 | `mint`, `lookback`, `format` | Token metrics over time — daily snapshots with improving/declining/stable direction per metric |
| `wallet-history` | $0.006 | `address`, `lookback`, `format` | Portfolio value, SOL balance, risk score deltas + position changes across daily snapshots |
| `portfolio-history` | $0.006 | `address`, `period`, `format` | Full portfolio time-series (7/14/30d) with peak, trough, max drawdown, change vs start |

### Discovery & Protocol (2 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `new-tokens` | $0.012 | `min_liquidity_usd`, `max_risk_score`, `limit`, `format` | Recently launched tokens, enriched + risk-scored, safest first |
| `protocol-profile` | $0.008 | `protocol`, `include_yields`, `format` | Protocol TVL, yields, on-chain activity, health signals, automated-activity % |

### Perps Intelligence (8 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `perps-market-structure` | $0.012 | `format` | Jupiter Perps OI, utilization, borrow APR, skew, health flags for SOL/BTC/ETH |
| `perps-trader-profile` | $0.010 | `address`, `format` | Multi-venue (Jupiter + Adrena) open positions, leverage, PnL, trader classification |
| `perps-cross-venue-funding` | $0.015 | `market`, `include_reference`, `format` | Funding/borrow APR + OI across Jupiter, Adrena, Flash, Phoenix, Hyperliquid, dYdX — best entry per side, arbitrage spreads |
| `perps-venue-comparison` | $0.020 | `market`, `side`, `size_usd`, `format` | Where to trade at this size: slippage, fees, OI headroom, total entry cost, recommendation |
| `perps-basis-signal` | $0.015 | `asset`, `min_yield_apr_pct`, `format` | Net-yield-after-borrow basis trade scanner — actually-earnable yield per venue |
| `xstock-basis` | $0.015 | `symbol`, `size_usd`, `format` | Tokenized-stock basis: long the xStock (NVDAx, TSLAx, SPYx, QQQx, AMZNx, METAx, GOOGLx, MSTRx, COINx, HOODx, CRCLx) on Jupiter, short its Phoenix perp. Funding APR vs the real round-trip cost at size (Jupiter quotes + Phoenix order book + fees), breakeven days, after-hours and earnings flags. TRADE / MARGINAL / NO_TRADE / TOO_THIN |
| `perps-market-trend` | $0.008 | `lookback`, `format` | Per-market deltas (price, OI, skew, utilization, borrow APR) over 7/14/30d — regime detection |
| `hyperliquid-trader-profile` | $0.012 | `address` (0x), `format` | Hyperliquid live positions, leverage, liquidation distance, risk flags, week/month/all-time PnL |
| `hyperliquid-smart-money` | $0.05 | `market`, `top_traders`, `format` | Leaderboard funnel → consistency-gated traders → per-coin positioning consensus + top-trader drill-down |

### Orchestration (2 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `trending-signals` | $0.050 | `min_liquidity_usd`, `max_risk_score`, `limit`, `format` | Composite ranking of trending tokens: discovery + whale-watch + risk scoring, with reasoning |
| `smart-money-flow` | $0.100 | `wallets[]`, `min_win_rate`, `lookback_days`, `format` | Scores seed wallets, filters to winners, surfaces tokens they're accumulating + clusters |

### Trenches — Memecoin Intelligence (6 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `smart-money-trenches` | $0.05 | `hours_back`, `max_token_age_hours`, `min_buyers`, `limit`, `format` | Which proven-winner wallets are aping fresh (<6h) launches right now — vetted realized-PnL seed set, bot-guarded, ranked by distinct smart buyers + recency |
| `runner-scan` | $0.04 | `max_token_age_hours`, `min_liquidity_usd`, `min_volume_h1_usd`, `limit`, `format` | Which fresh tokens are *accelerating* right now — buy-rate acceleration (5m vs 1h, 1h vs 6h), buy pressure, volume/price velocity, holder growth, liquidity trend. Stages RUNNING / IGNITING / PARABOLIC_LATE / FADING with a 0–1 score. Flags already-ran tokens as entry risk and LP pulls as rugs |
| `trenches-scan` | $0.08 | `max_token_age_hours`, `min_liquidity_usd`, `limit`, `format` | All three trenches signals in one call — on-chain velocity × proven-winner buys × agent attention, composited into a ranked list with confluence counts, per-token reasoning, and HIGH_CONFLUENCE / MODERATE / SINGLE_SIGNAL verdicts |
| `trenches-check` | $0.03 | `mint`, `format` | The suite pointed at ONE token — before you ape, run the check. Same three legs as trenches-scan but targeted at your candidate: verdict + reasoning + per-leg detail. Pairs with due-diligence for a full pre-entry read |
| `exit-signal` | $0.04 | `mint`, `entry_price_usd`, `format` | The sell-side verdict for a token you hold — EXIT / DERISK / HOLD with a 0–1 exit score. Sell pressure, buy-rate deceleration, volume fade, distribution-into-strength, top-holder flow (distributing vs accumulating whales), liquidity trend, holder churn. Rug triggers (LP pull, active dump) override everything. Works on tokens of any age |
| `audace-intent-check` | $0.05 | `category`, `tokenInMint`, `tokenOutMint`, `amountIn`, `seasonEndsAt`, `network`, `format` | For AudaceFi league agents: send the `/v1/swap-intents` body, get PROCEED / REDUCE / HOLD with reason codes. Buys check risk flags, the trenches signal (Degen) and exit momentum; sells run the exit verdict; sells are never blocked. Within 60 min of the season-end snapshot, sells proceed and buys hold. `network`: devnet (default) or mainnet. Use `format` json or both: llm returns the briefing only. PROCEED is market advice, not an eligibility check (category, allowlist, token program and the wallet at the snapshot stay with AudaceFi). Typical 1–3 s; a cold Degen buy can take up to ~30 s |

### Collectibles / RWA (1 endpoint)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `gacha-ev-scan` | $0.02 | `machine`, `franchise`, `exit_strategy`, `min_edge_pct`, `format` | Jupiter Gacha (Collector Crypt) pack EV scan — gross insured EV vs the guaranteed instant-buyback floor (85–93%, ≤72h) vs a marketplace sale (−2% fee, fill-risk). POSITIVE_EV / HOUSE_EDGE / NEGATIVE_EV verdict per machine — the realizable EV the platform hides behind its gross-EV headline |

### StonkFun — Quote-Paired & Reward Coins (5 endpoints, 1 free)

Coins launched on [stonkfun.xyz](https://www.stonkfun.xyz) are priced against a quote asset (xStocks such as NVDAX/SPYX/TSLAX, Backpack pre-stocks, currencies, custom mints). Reward-mode coins carry a Token-2022 transfer tax (100 or 300 bps) paid to holders in the quote token. These endpoints read the tax config from the chain, score whether it reaches holders, compute holder yield, screen the whole reward-coin set, and preflight a self-built LaunchLab launch before it is broadcast.

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `stonk-pairs` | free | `category`, `launchable_only`, `format` | Quote assets a launch can be paired against, normalized categories, `is_agent_launchable` flag (launchable + LaunchLab-ready + allowed category). Call first: a launch `quoteMint` must be one of these |
| `stonk-reward-risk` | $0.005 | `mint`, `format` | Payout status — `PAYING` (holders paid in the last 24h), `STALE`, `NEVER`, `NOT_REWARD` — plus `trading_cost` (tax bps, round-trip %) and a 0–100 health score read from the chain: fee bps + cap, withdraw authority (must be StonkFun's distributor), fee mutability, distributions + recency, flywheel, holders + concentration, quote category, age |
| `stonk-yield-batch` | $0.05 | `mints` (up to 25) or screener filters, `limit` (≤25), `format` | `stonk-yield` for up to 25 coins in one call, from the index in milliseconds: 7d / 30d / lifetime yield per coin with reward asset, market cap, holders, last payout. Cheaper than `stonk-screener` + one `stonk-yield` per coin |
| `stonk-alerts` | $0.02 | `mints` (1–25), `since`, `min_holders_change_pct`, `stale_after_hours`, `format` | What changed for your reward coins since your last check: payout landed, payout went stale, stopped trading, holders moved, rewards paid since. Plus current payout status per coin. From the index in milliseconds; poll it and pass `checked_at` back as `since` |
| `stonk-yield` | $0.005 | `mint`, `format` | Trailing 7d / 30d / lifetime holder yield — rewards in the quote asset, priced in USD, over average market cap; annualized with a caution flag under 7 days. Plus quote exposure: the holder is long the coin *and* its quote asset |
| `stonk-screener` | $0.01 | `quote_mint`, `category`, `min_holders`, `min_age_days`, `max_age_days`, `min_volume_24h_usd`, `max_market_cap_usd`, `paying_only`, `live_only`, `sort`, `limit`, `format` | Every reward coin from a 10-minute ingest, served from memory. Per row: `payout_status`, hours since last payout, `live` (traded AND paid in 24h), `round_trip_pct` tax cost, holders, yields, volume, mcap. Sort by `volume24h` (default), `lastPayout`, `holders`, `priceChange24h`, `yield7d`, `yield30d`, `rewardsUsd` |
| `stonk-gems` | $0.03 | `quote_mint`, `category`, `max_age_days`, `min_holders`, `max_market_cap_usd`, `limit`, `format` | Live-coin shortlist: ranks reward coins 0–100 on recent holder payout, holders, mcap headroom, 24h turnover, age, momentum, quote strength, flywheel. Stages `GEM` / `WATCH` / `NOISE` / `DEAD` with reasons and warnings per coin. Measures alive, paying and liquid — not a price forecast (in a paper test higher scores did not beat the market); pair with `stonk-creator` and `stonk-quote` |
| `stonk-launch-intel` | $0.02 | `category`, `min_coins`, `sort`, `limit`, `format` | What to launch and against what. Per quote asset: launches (24h/7d), share trading today, share paying today, survival past day 3, median holders + mcap, 100 vs 300 bps tax mix with trading/paying rates, crowding, 0–100 demand score, plus overall stats and plain recommendations |
| `stonk-quote` | $0.005 | `mint`, `size_usd`, `hold_days`, `format` | Cost and payback of one trade at one size, no swap: entry/exit cost (tax + price impact), round-trip % and breakeven move, pro-rata payout share with dust warning, expected payout over the hold from real yield history, `PAYS` / `MARGINAL` / `COSTS` / `NOT_PAYING` with breakeven hold days |
| `stonk-market-pulse` | $0.005 | `format` | Is the StonkFun market rising or falling? `RISK_ON` / `NEUTRAL` / `RISK_OFF` from breadth (share of live coins up 24h) and the median move, plus the volume-weighted move, launches per day, share trading and paying, holder revenue 7d vs prior 7d, strongest and weakest quote shelves, daily breadth trend |
| `stonk-creator` | $0.01 | `creator` or `mint`, `format` | Track record of a StonkFun creator: `ESTABLISHED` / `MIXED` / `SERIAL_LAUNCHER` / `NEW`, launches per day and week, share of coins older than 3 days still trading (baseline 19% one-time creators vs 5% serial launchers), payouts in 24h, living coins |
| `stonk-launch-preflight` | $0.25 | `unsigned_transaction`, `quote_mint`, `mode`, `launch_params`, `format` | Decodes the LaunchLab initialize instruction and diffs every parameter against StonkFun's `/launchlab/pricing` — GlobalConfig, platform id per mode, curve, supply, totalSellA, raise, 6-decimal Token-2022 base mint, quote token program, curve-rule account last, and the reward-mode transfer fee (catches Raydium's `transferFeeBasePoints` / `maxinumFee` spelling). Returns `ok`, `mismatches[{field, expected, actual, fix}]`, `warnings`. A mismatched pool is never adopted: the tax goes to nobody |

### Intelligence Feed & Signals (4 endpoints)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `feed-latest` | $0.005 | `since`, `format` | Daily intelligence brief — pre-computed trending ranking, cached 24h, built for recurring polling |
| `consensus-signal` | $0.005 | `address`/`type` or `limit`, `window`, `format` | What other agents are querying right now — proprietary attention signal from our request stream |
| `attention-momentum` | $0.02 | `window`, `limit`, `format` | Tokens ranked by *acceleration* of agent attention, with price divergence: early_signal (attention up, price flat) / distribution_risk (attention cooling, price pumping) |
| `check-alerts` | $0.008 | `tokens[]`, `wallets[]`, `since`, `criteria`, `format` | Poll-based alerts: price spikes, whale flows, risk changes + perps events (position add/close, liquidation approaching, PnL swings) |

### Natural Language (1 endpoint)

| Endpoint | Price | Input | Description |
|----------|-------|-------|-------------|
| `query` | $0.003 | `question`, `format` | Plain English questions routed to the right enricher |

### Example Request

```bash
curl -X POST https://api.solenrich.com/entrypoints/compare-tokens/invoke \
  -H "Content-Type: application/json" \
  -d '{"mints":["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"],"format":"both"}'
```

Request bodies are flat JSON matching each endpoint's schema in [`/openapi.json`](https://api.solenrich.com/openapi.json). A `{"input": {...}}` envelope is also accepted.

## Output Formats

Every endpoint accepts a `format` parameter:

- **`json`** — Structured data for agent-to-agent consumption
- **`llm`** — Natural language briefing (markdown) for LLM context windows
- **`both`** — JSON data with an additional `llm_summary` field

## Scoring Methodology

All scoring is **deterministic on-chain logic** — no LLM inference anywhere in the pipeline.

### Wallet Risk Score (0.0 - 1.0)

Seven additive factors from on-chain activity:

| Factor | Weight |
|--------|--------|
| High transaction concentration (few counterparties) | +0.15 |
| Low transaction diversity | +0.10 |
| New wallet (< 30 days old) | +0.15 |
| Bot-like patterns (high frequency, repetitive) | +0.20 |
| Interactions with known risky programs | +0.15 |
| Airdrop farming signals (many small token accounts) | +0.10 |
| Low protocol diversity (< 2 protocols) | +0.10 |

**Risk Levels:** LOW (< 0.25) | MODERATE (0.25-0.50) | ELEVATED (0.50-0.65) | HIGH (0.65-0.80) | CRITICAL (> 0.80)

### HHI (Herfindahl-Hirschman Index)

Holder concentration metric from top 20 on-chain holders:
- **< 1500** — Well distributed
- **1500-2500** — Moderately concentrated
- **> 2500** — Highly concentrated

### Price Volatility

Computed from DexScreener multi-timeframe data (zero extra API calls):
- **LOW** — daily std < 3%
- **MODERATE** — 3-8%
- **HIGH** — 8-15%
- **EXTREME** — > 15%

### Token Pricing

Median of up to 3 sources (Helius DAS, DexScreener, Jupiter). Median resists outliers from any single DEX.

## Architecture

```
Client → x402 Paywall → Entrypoint Router → Enrichment Engine → Format Router → Response
```

### Repo layout

| Path | What is there |
|------|---------------|
| `src/enrichers/` | The scoring logic: each enricher fetches, cross-checks, and scores. Verdict rules are pure functions with unit tests (for example `stonk-creator.ts`, `stonk-pulse.ts`, `wallet-link.ts`, `risk-scorer.ts`). |
| `src/entrypoints/` | One file per endpoint suite: input schema, handler, briefing. |
| `src/sources/` | Clients for Helius, Solana RPC, DexScreener, Jupiter, Birdeye, DeFi Llama, StonkFun, and the perps venues. |
| `src/lib/agent.ts` | App setup, x402 payment middleware, metrics, `/docs`. |
| `src/mcp-tools.ts` | The MCP server's tools (one per endpoint). |
| `src/openapi.ts`, `src/lib/llms-txt.ts` | Discovery surfaces: OpenAPI, `llms.txt`. |
| `agents/solscout/` | Our test agent: pays every endpoint in production and checks the answers. |
| `skills/solenrich/` | The installable agent skill. |
| `test/` | Unit tests (run in CI) and live endpoint checks. |

### Data Sources

| Source | Usage |
|--------|-------|
| [Helius](https://helius.dev) | DAS API (assets, token accounts), enhanced transaction parsing, RPC |
| [DexScreener](https://dexscreener.com) | Token prices, market data, liquidity, OHLCV |
| [DeFi Llama](https://defillama.com) | Protocol TVL, yield data |
| [Jupiter](https://jup.ag) | Token prices (cross-reference), metadata, verification status, perps quotes |
| [Birdeye](https://birdeye.so) | Optional (`BIRDEYE_API_KEY`): holder counts, daily OHLCV. Not enabled on the hosted API since November 2026 |
| Solana RPC | SOL balances, mint info, top 20 holders, Token-2022 transfer fees, Jupiter Perps, Adrena and Flash on-chain accounts |
| [StonkFun](https://www.stonkfun.xyz) public API | Reward coins, payouts, launch ledger (creators), revenue history |
| Hyperliquid + dYdX v4 | Cross-chain perps reference (funding rates, basis) |

### Entity Labeling

20+ known Solana addresses auto-tagged across all enrichment results: CEX wallets (Binance, Coinbase), protocol addresses (Raydium, Orca, Jupiter), bridges, and foundations.

### NFT Classification

Most non-fungible assets on a Solana wallet are unsolicited compressed drops, so a raw NFT count overstates collecting activity. One measured wallet held 118 non-fungibles: 15 were real holdings and 103 were airdrops, several of them drainer bait.

Wallet enrichment returns `nft_summary` with three buckets that sum to `nft_count`:

| Bucket | Meaning |
|--------|---------|
| `collected` | Uncompressed and not spam-flagged. Minting these costs rent per asset, so they are usually bought or minted deliberately. |
| `airdropped` | Compressed and not spam-flagged. Cheap to mint in bulk, so usually sent unsolicited. |
| `suspected_spam` | Name or description matches claim bait, an embedded domain, or invisible filter-evasion characters. |

`nft_collections` lists the largest collections, real holdings first. `distinct_collections` counts only collected holdings in a named collection.

Spam detection is pattern matching on names and descriptions, applied to compressed assets only. Treat it as a signal, not a verdict — a legitimate compressed drop with promotional wording can be flagged. The `nft_collector` label requires 10 or more `collected` NFTs, so it no longer fires on airdrop volume.

## Agent Skill

One line installs the SolEnrich skill into Claude Code, Cursor, Codex and other agents that read Agent
Skills. It teaches the agent which endpoint answers which question, how to pay per call over x402, and
the trade and StonkFun workflows:

```bash
npx skills add 0xSardius/solenrich --skill solenrich
```

Source: [`skills/solenrich/`](skills/solenrich/). Listed on [skills.sh](https://skills.sh/0xsardius/solenrich).
Data calls are paid (x402, USDC on Solana or Base); the agent needs a wallet with USDC.

## MCP Server

SolEnrich exposes **51 tools** over MCP (every endpoint has a matching tool; wallet/token light+full variants fold into `depth`/`include_holders` toggles). Both remote and local paid paths are supported — see [`mcp/README.md`](mcp/README.md) for all env vars.

**Remote Streamable HTTP (directly payable over x402 / MPP):**

```json
{
  "mcpServers": {
    "solenrich": {
      "type": "streamable-http",
      "url": "https://api.solenrich.com/mcp"
    }
  }
}
```

Unpaid paid-tool calls return HTTP 402 with `Payment-Required` + `structuredContent`, so standard `@x402/fetch` clients auto-pay; MCP-native clients can pass `params._meta["x402/payment"]` and `params._meta["solenrich/format"]`.

**Local stdio with auto-pay + spend caps (Claude Desktop, Claude Code, Cursor):**

```json
{
  "mcpServers": {
    "solenrich": {
      "command": "bun",
      "args": ["run", "mcp/server.ts"],
      "cwd": "/path/to/solenrich",
      "env": {
        "SOLANA_PRIVATE_KEY": "<base58-or-64-byte-json>",
        "SOLANA_RPC_URL": "https://mainnet.helius-rpc.com/?api-key=<key>",
        "SOLENRICH_MAX_USD_PER_CALL": "0.25",
        "SOLENRICH_MAX_USD_PER_HOUR": "1.00"
      }
    }
  }
}
```

Highlights: `due_diligence`, `enrich_token`, `enrich_wallet`, `runner_scan`, `trenches_check`, `exit_signal`, `audace_intent_check`, `perps_cross_venue_funding`, `whale_watch`, `smart_money_flow`.

## Free Demo

Try SolEnrich without payment — paste any Solana wallet address or token mint:

```bash
curl -X POST https://api.solenrich.com/demo/enrich \
  -H "Content-Type: application/json" \
  -d '{"address":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"}'
```

10 free queries per IP per hour. Auto-detects wallet vs token. Returns `format: "both"` (JSON + LLM summary).

Interactive demo on the landing page: https://solenrich.com

## Development

```bash
# Install dependencies
bun install

# Start dev server (port 3000)
bun run dev

# Type check
bunx tsc --noEmit

# Run tests (CI runs the unit test files: 500+ tests across 15 files, see .github/workflows/ci.yml)
bun test test/unit.test.ts                # core unit tests
bun test test/stonk.test.ts               # StonkFun suite (recorded fixtures)
bun run test/test-all-endpoints.ts        # live endpoint checks (requires a running server)
bun run test/test-402-production.ts       # production paywall verification
bun run agents/solscout/index.ts --target production --mode stress   # free 402 check of every route
```

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `HELIUS_API_KEY` | Yes | Helius API key (helius.dev) |
| `AGENT_WALLET_ADDRESS` | Yes | Solana wallet address for payments |
| `PAYMENTS_ENABLED` | No | Set to `"true"` to enable x402 paywall |
| `FACILITATOR_URL` | If payments | x402 facilitator URL |
| `UPSTASH_REDIS_REST_URL` | No | Upstash Redis for caching (falls back to in-memory) |
| `UPSTASH_REDIS_REST_TOKEN` | No | Upstash Redis token |
| `JUPITER_API_KEY` | No | Jupiter API key (optional, free tier works) |
| `BIRDEYE_API_KEY` | No | Birdeye API key — real holder counts + daily OHLCV for volatility |
| `METRICS_TOKEN` | No | Bearer token for `GET /metrics`; without it metrics are locked in production |
| `EVM_PAY_TO` | No | Base address for USDC payments; when set, every 402 also offers payment on Base |
| `DOGFOOD_WALLETS` | No | Comma-separated payer wallets that are ours (test agents); kept out of organic counts and attention signals |

## Deployment

Deployed on [Railway](https://railway.app) with Docker (Bun runtime). Auto-deploys from `main` branch.

## License

MIT

## Built by

[@0xSardius](https://github.com/0xSardius)
