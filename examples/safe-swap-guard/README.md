# Safe-Swap Pre-Trade Guard Example

A minimal (~60-line) runnable TypeScript guardrail built on [`solenrich@1.0.0`](https://www.npmjs.com/package/solenrich):

1. Calls `sol.dueDiligence({ mint })` (`$0.02` USDC over x402, with built-in `SpendGuard` caps and default-on TTL dedup caching).
2. Cryptographically verifies the response's **Ed25519 provenance receipt** against `https://api.solenrich.com/.well-known/signing-key.json` and prints a shareable `https://www.solenrich.com/verify#...` proof URL.
3. Hard-blocks execution if the verdict is `RISKY` or the signature fails.
4. Optionally runs `sol.exitSignal()` (`CHECK_EXIT=1`) for post-entry position monitoring.

## Run

```bash
cd examples/safe-swap-guard
npm install

# Dry-run first (inspects exact x402 quote without spending USDC)
SOLANA_PRIVATE_KEY=<base58-or-64-byte-json> SOLENRICH_DRY_RUN=true npm run guard -- DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263

# Real pre-trade check ($0.02 USDC on Solana mainnet; Helius RPC recommended)
SOLANA_PRIVATE_KEY=<base58-or-64-byte-json> SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=<key> npm run guard -- DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
```
