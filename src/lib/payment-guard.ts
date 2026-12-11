// Fail-closed paywall (2026-10-31). Since 2026-04-19 the x402 middleware is the
// only thing that returns a 402 to an unpaid request (1e05bbc made facilitator
// init non-fatal; a87d543 gated MPP behind its credential). If the x402
// middleware is not installed (PAYMENTS_ENABLED missing, empty pay-to wallet,
// CDP init failure), Lucid's invoke handlers serve paid data free. In
// production that state now returns 503 on every non-free entrypoint instead.
import type { MiddlewareHandler } from 'hono';

/** True on Railway, or when REQUIRE_PAYMENTS=true. Local dev keeps the free fallback. */
export function paymentsRequired(env: Record<string, string | undefined>): boolean {
  if (env.REQUIRE_PAYMENTS?.toLowerCase() === 'true') return true;
  if (env.REQUIRE_PAYMENTS?.toLowerCase() === 'false') return false;
  return !!(env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT);
}

/**
 * x402 steps aside for an MPP credential only when MPP is installed. Without
 * this, any `Authorization: Payment …` header skipped x402 and, with MPP off,
 * nothing charged.
 */
export function skipX402ForMpp(authorization: string | undefined, mppActive: boolean): boolean {
  return mppActive && !!authorization?.startsWith('Payment ');
}

/**
 * True when a 402 response carried a structurally valid payer identity
 * (a parsed Solana/EVM x402 wallet or an MPP Payment credential), as opposed
 * to a malformed/garbage `X-Payment` probe (`x402:unknown`).
 */
export function isRealPaymentAttempt(payer: string): boolean {
  if (payer.startsWith('mpp:')) return true;
  return payer.startsWith('x402:') && payer !== 'x402:unknown';
}

function decodeBase64JsonField(raw: string | null, keys: readonly string[]): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as Record<string, unknown>;
    for (const k of keys) {
      const val = parsed?.[k];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim().slice(0, 200);
      }
    }
  } catch { /* ignore malformed header */ }
  return null;
}

/**
 * Extracts a human-readable failure reason from a 402 response's headers
 * across x402 v2 (`payment-response`, `payment-required`), x402 v1
 * (`x-payment-response`, `x-payment-required`), and MPP (`www-authenticate`).
 */
export function decodePaymentFailureReason(headers: Pick<Headers, 'get'>): string {
  // 1. Settlement failure header (x402 v2 / v1)
  const fromResp =
    decodeBase64JsonField(headers.get('payment-response'), ['errorReason', 'error', 'message']) ??
    decodeBase64JsonField(headers.get('x-payment-response'), ['errorReason', 'error', 'message']);
  if (fromResp) return fromResp;

  // 2. Pre-settlement verification failure attached to 402 challenge (x402 v2 / v1)
  const fromReq =
    decodeBase64JsonField(headers.get('payment-required'), ['error', 'errorReason', 'message']) ??
    decodeBase64JsonField(headers.get('x-payment-required'), ['error', 'errorReason', 'message']);
  if (fromReq) return fromReq;

  // 3. MPP WWW-Authenticate error / error_description
  const wwwAuth = headers.get('www-authenticate');
  if (wwwAuth) {
    const descMatch = wwwAuth.match(/error_description="([^"]+)"/i);
    if (descMatch?.[1]) return descMatch[1].slice(0, 200);
    const errMatch = wwwAuth.match(/error="([^"]+)"/i);
    if (errMatch?.[1]) return errMatch[1].slice(0, 200);
  }

  return 'unknown';
}

/**
 * 503 on every `/entrypoints/{key}/invoke` and `/stream` route except the free
 * keys. Blocks by default: a key that is not on the free list never runs. The
 * `/entrypoints` list stays open. Register before the entrypoints are added so
 * it runs ahead of Lucid's handlers.
 */
export function paywallClosedMiddleware(
  freeKeys: readonly string[],
  isBypassed?: (req: Request) => boolean,
): MiddlewareHandler {
  const free = new Set(freeKeys);
  return async (c, next) => {
    const [, , key = '', action = ''] = c.req.path.split('/');
    if (!key || free.has(key) || (action !== 'invoke' && action !== 'stream')) return next();
    if (isBypassed?.(c.req.raw)) return next();
    return c.json(
      {
        error: 'payments_unavailable',
        message: 'Payments cannot be verified right now, so paid endpoints are closed. Retry shortly; see /status.',
        status: '/status',
      },
      503,
      { 'Retry-After': '60' },
    );
  };
}
