# solenrich

Typed x402 buyer SDK and zero-clone Paid MCP CLI for [SolEnrich](https://www.solenrich.com) — deterministic Solana onchain intelligence paid per call in USDC (Solana or Base).

## Install

```bash
npm install solenrich
```

## Quick Start (3 lines)

```typescript
import { createSolEnrichClient } from 'solenrich';

const sol = await createSolEnrichClient({
  solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY,
  solanaRpcUrl: process.env.SOLANA_RPC_URL, // recommended (e.g. Helius)
  maxUsdPerHour: 2.0,
});

const dd = await sol.dueDiligence({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' });
console.log(dd.output.verdict, dd.costUsd, dd.receipt);
```

### Built-in protections
- **Pre-sign SpendGuard:** Enforces `maxUsdPerCall` (default `$0.25`) and `maxUsdPerHour` (default `$1.00`) *before* signing any transaction. Set `dryRun: true` to inspect exact prices without paying.
- **Client-side TTL dedup cache (on by default):** Prevents tight agent loops from double-paying within server cache windows. Pass `{ fresh: true }` per call to force a live fetch.
- **Safe fresh-blockhash retry:** Retries once on transient RPC socket drops, facilitator 5xx, or expired blockhash simulation failures — never retrying an already-settled call.
- **Ed25519 provenance verification:** Pass `{ verifyProvenance: true }` (or call `sol.verifyResponse(res)`) to cryptographically verify `X-SolEnrich-Receipt` / `X-SolEnrich-Signature` against `https://api.solenrich.com/.well-known/signing-key.json`.
- **Dual-rail x402:** Supports Solana USDC (`solanaPrivateKey`, with the `@x402/svm` `rpcUrl` fix baked in) and optional Base USDC (`evmPrivateKey`).

## Zero-Clone Paid MCP (Claude Desktop / Claude Code / Cursor)

No git clone, no Bun required:

```json
{
  "mcpServers": {
    "solenrich": {
      "command": "npx",
      "args": ["-y", "solenrich", "mcp"],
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

All 51 tools stay automatically synced with `https://api.solenrich.com/mcp`.

## Terminal Quick Check

```bash
npx -y solenrich check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
```

## Solana MPP Sessions & Metered Position Guard Stream

For high-volume loops or live position monitoring, SolEnrich supports native Solana MPP Session Channels (`@solana/mpp`) and a metered SSE Position Guard stream (`POST /streams/position-watch`):

```typescript
const sessionInfo = await sol.getMppSessionInfo();
console.log(sessionInfo.operator, sessionInfo.routes?.commit);

for await (const ev of sol.watchPositions(
  { mints: ['DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'], poll_interval_sec: 30 },
  { fetch: mySolanaSessionFetch }, // e.g. createSessionFetch() from @solana/mpp/client
)) {
  if (ev.event === 'lp_pull' || ev.event === 'verdict_flip' || ev.event === 'whale_exodus') {
    console.warn('[POSITION ALERT]', ev.event, ev.data.summary);
  }
}
```
