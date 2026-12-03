/**
 * llms.txt (llmstxt.org): the short, crawler- and LLM-readable index.
 * Reordered 2026-09-20 (B3): lead names the suites that sell, endpoints are
 * grouped by suite with the stonk suite first, and a "start here" block gives
 * the two trade loops with total prices. Pure; built once at boot.
 */
import type { EndpointSuite } from './suites';
import { SERVICE_TAGLINE } from './service-description';

export interface LlmsTxtInput {
  pricing: Record<string, string>;
  free: readonly string[];
  meta: Record<string, { summary: string; description: string }>;
  suites: EndpointSuite[];
  baseAccepts: boolean;
}

const BASE = 'https://api.solenrich.com';

export function buildLlmsTxt(i: LlmsTxtInput): string {
  const paid = Object.keys(i.pricing).length;
  const price = (k: string) => (i.pricing[k] != null ? `$${i.pricing[k]} USDC` : 'free');
  const sum = (keys: string[]) => keys.reduce((s, k) => s + Number(i.pricing[k] ?? 0), 0);
  const money = (n: number) => `$${n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}`;
  const line = (k: string) => `- [${k}](${BASE}/entrypoints/${k}/invoke) — ${i.meta[k]?.description ?? i.meta[k]?.summary ?? k} (${price(k)})`;

  const stonkLoop = ['stonk-gems', 'stonk-quote', 'exit-signal'];
  // Entry calls only: exit-signal is quoted separately as a per-check cost (it was summed in twice until 2026-11-03).
  const trenchEntry = ['runner-scan', 'trenches-check', 'due-diligence'];

  const suites = i.suites.map((s) => [`## ${s.title}`, '', s.blurb, '', ...s.keys.map(line), ''].join('\n')).join('\n');

  return `# SolEnrich

> ${SERVICE_TAGLINE} Before your agent trades, ask SolEnrich: is this token a rug, is the momentum real, is smart money in it, what will this size cost, is it time to sell. ${paid} paid endpoints and ${i.free.length} free, pay per call with USDC over x402 (Solana${i.baseAccepts ? ' or Base' : ''}) or by card via MPP/Stripe, no API key. Suites: core pre-trade token and wallet vetting (due-diligence, slippage, risk flags), the memecoin trenches lifecycle (runner-scan → trenches-check → exit-signal), cross-venue perps (Jupiter, Adrena, Flash, Phoenix, Hyperliquid, dYdX), smart-money and whale tracking on Solana and Hyperliquid, and StonkFun reward-coin intelligence. Every score is deterministic — no LLM runs inside SolEnrich, so a briefing costs the same as JSON and never hallucinates.

- Base URL: ${BASE}
- Call: POST /entrypoints/{key}/invoke with a JSON body; \`format\`: json (default) | llm (briefing) | both
- Payment: x402 (USDC on Solana${i.baseAccepts ? ' or Base' : ''}) or MPP/Stripe (fiat cards). A 402 lists price, networks, and every endpoint.
- Discovery: GET /.well-known/x402, GET /openapi.json, GET /docs, GET /llms-full.txt (every input + methodology), GET /status (live health)
- MCP (paid over x402 / MPP): ${BASE}/mcp — unpaid tool calls return HTTP 402 with \`Payment-Required\` (standard \`@x402/fetch\` clients auto-pay), or pass \`params._meta["x402/payment"]\`. Local stdio (\`bun run mcp\`) auto-pays with spend caps.
- Agent skill (Claude Code, Cursor, Codex): \`npx skills add 0xSardius/solenrich --skill solenrich\` — https://skills.sh/0xsardius/solenrich/solenrich
- Provider: @0xSardius (https://x.com/0xSardius)

## Start here

- **Pre-trade token check (${price('due-diligence')} or ${price('enrich-token-light')} light):** \`due-diligence\` (${price('due-diligence')}, SAFE/CAUTION/RISKY verdict, holders, whales, risk flags) or \`enrich-token-light\` (${price('enrich-token-light')}, price, liquidity, slippage at 4 sizes).
- **Fresh memecoin, ${money(sum(trenchEntry))} to enter, then ${price('exit-signal')} per exit check:** \`runner-scan\` (${price('runner-scan')}) → \`trenches-check\` on one mint (${price('trenches-check')}) → \`due-diligence\` (${price('due-diligence')}) → \`exit-signal\` (${price('exit-signal')}).
- **Best perps venue at my size:** \`perps-venue-comparison\` (${price('perps-venue-comparison')}) or \`xstock-basis\` (${price('xstock-basis')}).
- **AudaceFi league swap check:** \`audace-intent-check\` (${price('audace-intent-check')}, PROCEED/REDUCE/HOLD with reason codes).
- **StonkFun trade, ${money(sum(stonkLoop))} end to end:** \`stonk-pairs\` (free) → \`stonk-gems\` (${price('stonk-gems')}) → \`stonk-quote\` (${price('stonk-quote')}) → \`exit-signal\` (${price('exit-signal')}); watch holdings with \`stonk-alerts\` (${price('stonk-alerts')}).
- **A question in plain English:** \`query\` (${price('query')}) routes it to the right enrichers.

Responses include \`caveats\` (or \`data_quality\`) naming any upstream leg that degraded; StonkFun responses also include \`next_steps\`.

${suites}
## Networks

- Solana Mainnet (CAIP-2: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)
- USDC: EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v${i.baseAccepts ? `
- Base Mainnet (CAIP-2: eip155:8453) — same USDC price per call, payer picks the network
- USDC (Base): 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` : ''}

## Integration

First call returns 402 with payment requirements; second call includes the signed payment and receives the data. Clients: \`@x402/fetch\` with \`@x402/svm\` (Solana) or \`@x402/evm\` (Base), or the Solana Foundation \`pay\` CLI (\`pay curl ...\`). Results are cached 30 seconds to 10 minutes by data type; re-polling inside the window pays for the same answer.

## Settlement History

- x402scan: https://www.x402scan.com/server/d9814c54-6fa6-4fa7-8b01-43a0ffbc7641 — lifetime on-chain settlement history.
`;
}
