/**
 * Request security helpers (Milestone 1 hardening).
 * Pure functions — zero external dependencies, fully unit-tested.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Extracts a client IP for rate limiting without trusting client-spoofable
 * leftmost X-Forwarded-For values.
 *
 * Behind Railway / Cloudflare proxies, the edge proxy appends the real client
 * IP at the right end of X-Forwarded-For (or sets cf-connecting-ip / x-real-ip).
 * Reading split(',')[0] lets any caller bypass rate limits by sending a fake
 * X-Forwarded-For header.
 */
export function extractClientIp(
  getHeader: (name: string) => string | undefined,
  remoteAddress?: string | null,
): string {
  const cf = getHeader('cf-connecting-ip')?.trim();
  if (cf) return cf;

  const realIp = getHeader('x-real-ip')?.trim();
  if (realIp) return realIp;

  const xff = getHeader('x-forwarded-for');
  if (xff) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  const remote = remoteAddress?.trim();
  if (remote) return remote;

  return 'unknown';
}

/**
 * Constant-time comparison for `Authorization: Bearer <token>`.
 * Compares SHA-256 digests so lengths never leak and timingSafeEqual never throws.
 */
export function timingSafeBearerMatch(
  authHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!authHeader || !expectedToken) return false;
  const expected = `Bearer ${expectedToken}`;
  const a = createHash('sha256').update(authHeader, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Redacts API keys, bearer tokens, and URL credentials from upstream error
 * strings before exposing them in public diagnostics like GET /status.
 */
export function sanitizeErrorMessage(raw: unknown, maxLen = 160): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '');
  return text
    // Query-string secrets: ?api-key=..., &token=..., &api_key=..., &secret=...
    .replace(/([?&](?:api[-_]?key|apikey|token|secret|key|auth)=)[^&\s"'`]+/gi, '$1[redacted]')
    // Bearer / Basic auth headers accidentally echoed in errors
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    // Embedded URL credentials: https://user:pass@host
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}
