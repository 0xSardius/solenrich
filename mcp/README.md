# SolEnrich MCP Server

MCP (Model Context Protocol) interface for SolEnrich. Exposes Solana onchain intelligence tools (token due diligence, wallet risk, trenches entry/exit, smart money, cross-venue perps, AudaceFi intent check, and StonkFun) to Claude Desktop, Claude Code, Cursor, and autonomous MCP agents.

Every paid tool settles per call in USDC via **x402** (Solana or Base) or **MPP/Stripe** — no API keys, no subscriptions. `stonk_pairs` is free.

---

## Option 1: Zero-Clone Paid MCP via npm (Recommended for Claude Desktop / Claude Code / Cursor)

No git clone and no Bun install needed — run the published [`solenrich`](https://www.npmjs.com/package/solenrich) npm CLI directly via `npx` so your MCP client pays x402 micropayments locally, protected by hard per-call and hourly USDC spend caps.

### Claude Code / Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "solenrich": {
      "command": "npx",
      "args": ["-y", "solenrich", "mcp"],
      "env": {
        "SOLANA_PRIVATE_KEY": "<base58-secret-or-64-byte-json-array>",
        "SOLANA_RPC_URL": "https://mainnet.helius-rpc.com/?api-key=<your-key>",
        "SOLENRICH_MAX_USD_PER_CALL": "0.25",
        "SOLENRICH_MAX_USD_PER_HOUR": "1.00"
      }
    }
  }
}
```

*(Prefer running from a local git clone with Bun? Use `"command": "bun", "args": ["run", "mcp/server.ts"], "cwd": "/path/to/solenrich"` with the same `env` block.)*

- **Spend caps are enforced before signing:** If a tool costs more than `SOLENRICH_MAX_USD_PER_CALL` or would exceed `SOLENRICH_MAX_USD_PER_HOUR`, the server refuses to sign and returns a clear error.
- **Dry-run mode:** Set `"SOLENRICH_DRY_RUN": "true"` to inspect exact USDC prices without signing any transaction.
- **Base USDC:** Set `EVM_PRIVATE_KEY` (`0x...`) instead of (or alongside) `SOLANA_PRIVATE_KEY` to pay on Base.
- **Read-only mode:** Omit private keys to browse tools, call free tools (`stonk_pairs`), and inspect live x402 pricing on paid calls.

---

## Option 2: Remote Streamable HTTP (`https://api.solenrich.com/mcp`)

Connect directly with zero install — works with standard x402 HTTP clients and MCP-native x402 clients.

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

### How Remote Payment Works

1. **Standard x402 HTTP clients (`@x402/fetch`, `pay curl`):**
   - `initialize`, `ping`, `tools/list`, and free tools always return HTTP `200`.
   - Calling a paid tool without payment returns **HTTP `402`** with the exact `Payment-Required` header (Solana + Base USDC `accepts[]`) and a JSON-RPC body carrying `structuredContent`.
   - Repeating `POST /mcp` with `Payment-Signature` (v2) or `X-Payment` (v1) settles the call and returns **HTTP `200`** with the tool output, a `Payment-Response` header, and `result._meta["x402/payment-response"]`.
2. **MCP-native x402 clients (`params._meta`):**
   - Pass `X-MCP-Payment-Mode: jsonrpc` to receive HTTP `200` with `isError: true` and `structuredContent` instead of HTTP `402`.
   - Pass the signed payment payload in `params._meta["x402/payment"]` (JSON object or base64 string).
3. **MPP (Solana sessions & Stripe fiat):**
   - Send `X-Payment-Protocol: mpp-session` + `Authorization: Payment <credential>` on `POST /mcp`; the `Payment-Receipt` header and `result._meta["mpp/payment-receipt"]` are forwarded on HTTP `200`.
4. **Ed25519 Provenance Receipts:**
   - Every HTTP `200` tool response forwards `X-SolEnrich-Receipt` and `X-SolEnrich-Signature` headers and includes `result._meta["solenrich/provenance"]` with the decoded receipt and a 1-click `verify_url` (`https://www.solenrich.com/verify#receipt=...&sig=...`).
5. **Structured JSON output:**
   - Pass `params._meta["solenrich/format"]: "json"` (or set `SOLENRICH_MCP_FORMAT=json` in stdio mode) to receive raw JSON instead of the default LLM markdown briefing.

---

## Environment Variables (stdio mode)

| Variable | Default | Description |
|---|---|---|
| `SOLENRICH_URL` | `https://api.solenrich.com` | SolEnrich API base URL |
| `SOLANA_PRIVATE_KEY` | — | Base58 secret key or 64-byte JSON array for Solana USDC payments |
| `SOLANA_RPC_URL` | public mainnet-beta | Custom Solana RPC URL (strongly recommended for reliability) |
| `HELIUS_API_KEY` | — | Used as Helius mainnet RPC if `SOLANA_RPC_URL` is unset |
| `EVM_PRIVATE_KEY` | — | Optional `0x...` private key for Base USDC payments |
| `SOLENRICH_MAX_USD_PER_CALL` | `0.25` | Hard per-call USDC spend limit |
| `SOLENRICH_MAX_USD_PER_HOUR` | `1.00` | Hard rolling 1-hour USDC spend limit |
| `SOLENRICH_DRY_RUN` | `false` | If `"true"`, reports prices without signing transactions |
| `SOLENRICH_MCP_FORMAT` | `llm` | Override response format: `llm`, `json`, or `both` |

---

## Architecture Notes

- **Remote `/mcp`** is a zero-allocation stateless JSON-RPC dispatcher ([src/lib/mcp-http.ts](../src/lib/mcp-http.ts)) that routes tool invocations in-process through SolEnrich's Hono app (x402, settle-first, MPP, and metrics middleware run identically to `/entrypoints/{key}/invoke`). Only `POST` is accepted (`GET`/`DELETE` return `405`). JSON-RPC batches are capped at 20 messages.
- **Full tool catalog:** See `GET https://api.solenrich.com/docs`, `GET https://api.solenrich.com/llms.txt`, or call `tools/list` on `/mcp`.
