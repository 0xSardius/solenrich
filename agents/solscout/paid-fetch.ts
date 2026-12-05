/**
 * Wraps fetch with x402 payment via the public `solenrich` SDK (customer-zero dogfooding).
 *
 * Inherits:
 *  - @x402/svm rpcUrl workaround (Helius mainnet RPC, avoiding public mainnet-beta socket drops)
 *  - Pre-sign SpendGuard safety cap (default $2.00/hr for full 52-endpoint stress runs)
 *  - Safe 1× fresh-blockhash retry on transient facilitator 5xx / simulation expiry
 */
import { createSolEnrichClient } from '../../packages/solenrich/src/index';

export async function createPaidFetch(): Promise<typeof fetch> {
  const privateKeyStr = process.env.SOLSCOUT_PRIVATE_KEY;
  if (!privateKeyStr) {
    throw new Error('SOLSCOUT_PRIVATE_KEY not set. Run: bun run agents/solscout/generate-wallet.ts');
  }

  const heliusKey = process.env.HELIUS_API_KEY;
  if (!heliusKey) {
    console.log('  RPC:     public mainnet-beta (set HELIUS_API_KEY for paid Helius RPC)');
  } else {
    console.log('  RPC:     Helius (mainnet, paid)');
  }

  const maxPerHour = Number(process.env.SOLSCOUT_MAX_USD_PER_HOUR ?? '2.50');
  const sol = await createSolEnrichClient({
    solanaPrivateKey: privateKeyStr,
    heliusApiKey: heliusKey,
    maxUsdPerCall: 0.30,
    maxUsdPerHour: Number.isFinite(maxPerHour) ? maxPerHour : 2.5,
    cache: false, // stress runner intentionally tests live server calls
    userAgent: 'solscout/1.0.0',
  });

  console.log(`  Wallet:  ${sol.wallets.solana ?? 'unknown'}`);
  console.log(`  Cap:     $${sol.guard.summary().maxPerHourUsd.toFixed(2)}/hr (via solenrich SDK)`);
  console.log('  Payment: x402 enabled (USDC on Solana)\n');

  return sol.fetch as typeof fetch;
}
