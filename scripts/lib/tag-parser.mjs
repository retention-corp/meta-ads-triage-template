#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MAP = path.resolve(__dirname, '..', '..', '.claude', 'creative-tag-map.json');

export function loadTagMap(file = DEFAULT_MAP) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * 소재 이름 → 태그. 매칭 우선순위:
 * 1. 'Test - ' 접두 → stage=launch
 * 2. handle_overrides (이름 내 부분 문자열)
 * 3. prefix_to_tags (첫 번째 하이픈 뒤 토큰)
 * 4. format_hints (이름 내 부분 문자열)
 * 5. default
 */
export function parseName(name, map) {
  const tags = { ...map.default };
  const raw = String(name || '');
  let rest = raw;
  if (rest.startsWith('Test - ')) {
    tags.stage = 'launch';
    rest = rest.slice('Test - '.length);
  }

  // YYMMDD prefix 제거
  const m = rest.match(/^(\d{6})-(.*)$/);
  const remainder = m ? m[2] : rest;

  // prefix token (첫 토큰 소문자, 숫자 제거한 알파 루트도 시도)
  const firstToken = remainder.split(/[-_.]/)[0]?.toLowerCase() || '';
  const alphaRoot = firstToken.replace(/\d+$/, '');
  if (map.prefix_to_tags[firstToken]) Object.assign(tags, map.prefix_to_tags[firstToken]);
  else if (map.prefix_to_tags[alphaRoot]) Object.assign(tags, map.prefix_to_tags[alphaRoot]);

  // format hints — first match wins (map의 선언 순서가 우선순위)
  const lowered = raw.toLowerCase();
  for (const [k, v] of Object.entries(map.format_hints || {})) {
    if (lowered.includes(k)) { tags.format = v; break; }
  }

  // handle overrides
  for (const [h, t] of Object.entries(map.handle_overrides || {})) {
    if (lowered.includes(h.toLowerCase())) Object.assign(tags, t);
  }

  return tags;
}

export function aggregateByTag(rows, tagKey) {
  const buckets = new Map();
  for (const r of rows) {
    const key = r.tags[tagKey] || 'unknown';
    const b = buckets.get(key) || { key, spend: 0, purchases: 0, revenue: 0, clicks: 0, impressions: 0, winners: 0, count: 0 };
    b.spend += r.spend;
    b.purchases += r.purchases;
    b.revenue += r.revenue;
    b.clicks += r.clicks;
    b.impressions += r.impressions;
    if (r.spend > 0 && r.revenue / r.spend >= 1.0) b.winners += 1;
    b.count += 1;
    buckets.set(key, b);
  }
  return [...buckets.values()].map((b) => ({
    ...b,
    cpa: b.purchases > 0 ? b.spend / b.purchases : null,
    roas: b.spend > 0 ? b.revenue / b.spend : 0,
    ctr: b.impressions > 0 ? (b.clicks / b.impressions) * 100 : 0,
    win_rate: b.count > 0 ? b.winners / b.count : 0,
  }));
}
