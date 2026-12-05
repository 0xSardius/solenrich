/**
 * Milestone 1 hardening tests: client IP extraction (anti-XFF-spoofing),
 * timing-safe bearer auth, error secret redaction, bounded Cache memory, and mgetRaw.
 */
import { describe, test, expect } from 'bun:test';
import { extractClientIp, timingSafeBearerMatch, sanitizeErrorMessage } from '../src/lib/security';
import { Cache } from '../src/cache';

function headersOf(obj: Record<string, string>) {
  const lower = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
  return (name: string) => lower[name.toLowerCase()];
}

describe('extractClientIp', () => {
  test('uses rightmost X-Forwarded-For hop so client-spoofed leftmost IP cannot bypass rate limits', () => {
    const ip = extractClientIp(headersOf({ 'x-forwarded-for': '1.2.3.4, 9.9.9.9, 203.0.113.55' }));
    expect(ip).toBe('203.0.113.55');
  });

  test('prefers cf-connecting-ip and x-real-ip over x-forwarded-for', () => {
    expect(extractClientIp(headersOf({ 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4' }))).toBe('198.51.100.7');
    expect(extractClientIp(headersOf({ 'x-real-ip': '198.51.100.8', 'x-forwarded-for': '1.2.3.4' }))).toBe('198.51.100.8');
  });

  test('falls back to socket remoteAddress, then unknown', () => {
    expect(extractClientIp(headersOf({}), '10.0.0.1')).toBe('10.0.0.1');
    expect(extractClientIp(headersOf({}))).toBe('unknown');
  });
});

describe('timingSafeBearerMatch', () => {
  test('matches exact Bearer token and rejects mismatches / missing prefix / empty values', () => {
    expect(timingSafeBearerMatch('Bearer super-secret-token', 'super-secret-token')).toBe(true);
    expect(timingSafeBearerMatch('Bearer super-secret-toke', 'super-secret-token')).toBe(false);
    expect(timingSafeBearerMatch('Bearer super-secret-token-extra', 'super-secret-token')).toBe(false);
    expect(timingSafeBearerMatch('super-secret-token', 'super-secret-token')).toBe(false);
    expect(timingSafeBearerMatch(undefined, 'super-secret-token')).toBe(false);
    expect(timingSafeBearerMatch('Bearer ', '')).toBe(false);
  });
});

describe('sanitizeErrorMessage', () => {
  test('redacts query API keys, tokens, Bearer headers, and URL basic-auth credentials while preserving status info', () => {
    expect(
      sanitizeErrorMessage(new Error('Helius RPC failed at https://mainnet.helius-rpc.com/?api-key=abcd-1234&foo=1 (429)')),
    ).toBe('Helius RPC failed at https://mainnet.helius-rpc.com/?api-key=[redacted]&foo=1 (429)');

    expect(
      sanitizeErrorMessage('Upstream 401: Authorization Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig rejected'),
    ).toBe('Upstream 401: Authorization Bearer [redacted] rejected');

    expect(
      sanitizeErrorMessage('connect https://admin:s3cr3tPass@redis.example.com/db?token=xyz999'),
    ).toBe('connect https://[redacted]@redis.example.com/db?token=[redacted]');

    // Useful non-secret errors stay intact
    expect(sanitizeErrorMessage(new Error('Helius HTTP 404: Not Found'))).toBe('Helius HTTP 404: Not Found');
  });
});

describe('Cache memory bounds and mgetRaw', () => {
  test('caps in-memory fallback map size by evicting oldest entries', async () => {
    const cache = new Cache({ memoryOnly: true, maxMemoryEntries: 3 });
    await cache.set('k1', 'v1', 60);
    await cache.set('k2', 'v2', 60);
    await cache.set('k3', 'v3', 60);
    await cache.set('k4', 'v4', 60);

    expect(await cache.get('k1')).toBeNull(); // evicted
    expect(await cache.get('k2')).toBe('v2');
    expect(await cache.get('k3')).toBe('v3');
    expect(await cache.get('k4')).toBe('v4');
  });

  test('mgetRaw reads raw counter values in one batch and returns null for missing keys', async () => {
    const cache = new Cache({ memoryOnly: true });
    await cache.incr('metrics:calls:due-diligence:2026-12-05', 60);
    await cache.incr('metrics:calls:due-diligence:2026-12-05', 60);
    await cache.incr('metrics:calls:exit-signal:2026-12-05', 60);

    const vals = await cache.mgetRaw([
      'metrics:calls:due-diligence:2026-12-05',
      'metrics:calls:missing:2026-12-05',
      'metrics:calls:exit-signal:2026-12-05',
    ]);
    expect(vals).toEqual(['2', null, '1']);
  });
});
