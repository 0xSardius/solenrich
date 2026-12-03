/**
 * B3 (2026-09-20): suite map covers every endpoint exactly once; llms.txt and
 * llms-full.txt lead with what sells and group by suite, stonk first.
 */
import { describe, test, expect } from 'bun:test';
import { ENDPOINT_SUITES, SUITE_ORDER } from '../src/lib/suites';
import { buildLlmsTxt } from '../src/lib/llms-txt';
import { buildLlmsFull } from '../src/lib/llms-full';
import { PRICING, FREE_ENDPOINTS } from '../src/config';
import { ENDPOINT_META } from '../src/openapi';

const ALL = [...Object.keys(PRICING), ...FREE_ENDPOINTS];

describe('endpoint suites', () => {
  test('every priced or free endpoint is in exactly one suite, and every suite key exists', () => {
    const counts = new Map<string, number>();
    for (const k of SUITE_ORDER) counts.set(k, (counts.get(k) ?? 0) + 1);
    expect(ALL.filter((k) => !counts.has(k))).toEqual([]);
    expect([...counts].filter(([, n]) => n > 1).map(([k]) => k)).toEqual([]);
    expect(SUITE_ORDER.filter((k) => !ALL.includes(k))).toEqual([]);
  });

  test('core pre-trade vetting is first (due-diligence), trenches is second, perps is third', () => {
    expect(ENDPOINT_SUITES[0].id).toBe('core');
    expect(ENDPOINT_SUITES[0].keys[0]).toBe('due-diligence');
    expect(ENDPOINT_SUITES[1].id).toBe('trenches');
    expect(ENDPOINT_SUITES[2].id).toBe('perps');
  });
});

describe('llms.txt order', () => {
  const txt = buildLlmsTxt({ pricing: PRICING as Record<string, string>, free: FREE_ENDPOINTS, meta: ENDPOINT_META, suites: ENDPOINT_SUITES, baseAccepts: true });

  test('lead paragraph names core vetting, trenches, smart money, perps, and StonkFun, with the real counts', () => {
    const lead = txt.split('\n').find((l) => l.startsWith('> '))!;
    for (const w of ['due-diligence', 'trenches', 'smart-money', 'perps', 'StonkFun', `${Object.keys(PRICING).length} paid endpoints`]) expect(lead).toContain(w);
  });

  test('"Start here" precedes the first suite, and the first suite is Core followed by Trenches', () => {
    const start = txt.indexOf('## Start here');
    const core = txt.indexOf('## Core wallet, token, and transaction intelligence');
    const trench = txt.indexOf('## Trenches');
    const stonk = txt.indexOf('## StonkFun reward coins');
    expect(start).toBeGreaterThan(0);
    expect(core).toBeGreaterThan(start);
    expect(trench).toBeGreaterThan(core);
    expect(stonk).toBeGreaterThan(trench);
    // The first endpoint link in the file is the pre-trade due-diligence call.
    const firstLink = txt.match(/^- \[([a-z0-9-]+)\]\(/m)![1];
    expect(firstLink).toBe('due-diligence');
  });

  test('every endpoint is listed once with its price, and loop totals are computed from PRICING', () => {
    for (const k of ALL) {
      const occurrences = txt.split(`- [${k}](`).length - 1;
      expect(occurrences).toBe(1);
    }
    const loop = Number(PRICING['stonk-gems']) + Number(PRICING['stonk-quote']) + Number(PRICING['exit-signal']);
    expect(txt).toContain(`StonkFun trade, $${loop.toFixed(3).replace(/0+$/, '')} end to end`);
  });
});

describe('llms-full.txt order', () => {
  const full = buildLlmsFull({ pricing: PRICING as Record<string, string>, free: FREE_ENDPOINTS, meta: ENDPOINT_META, docs: {}, baseAccepts: true, suites: ENDPOINT_SUITES });

  test('grouped by suite in the same order, no "Other" bucket', () => {
    const headers = [...full.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    const suiteTitles = ENDPOINT_SUITES.map((s) => s.title);
    expect(headers.filter((h) => suiteTitles.includes(h))).toEqual(suiteTitles);
    expect(full).not.toContain('## Other');
    const firstSection = full.match(/^### ([a-z0-9-]+) — /m)![1];
    expect(firstSection).toBe('due-diligence');
  });
});
