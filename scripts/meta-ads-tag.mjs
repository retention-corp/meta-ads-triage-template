#!/usr/bin/env node
/**
 * meta-ads-tag.mjs
 *
 * 용도: 활성·최근 소재를 이름 규칙 기반으로 태깅하고 태그별 성과 피벗.
 * 실행: node scripts/meta-ads-tag.mjs --campaign <id> [--window 28d] [--out <path>]
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getInsights, summarizeInsight } from './lib/meta-graph.mjs';
import { loadTagMap, parseName, aggregateByTag } from './lib/tag-parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    campaign: process.env.CAMPAIGN_ID || '',
    window: '28d',
    out: null,
    csv: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--campaign') args.campaign = argv[++i];
    else if (a === '--window') args.window = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--no-csv') args.csv = false;
  }
  return args;
}

function fmtKRW(n) {
  return `₩${Math.round(Number(n) || 0).toLocaleString('ko-KR')}`;
}

function windowToPreset(w) {
  const m = { '3d': 'last_3d', '7d': 'last_7d', '14d': 'last_14d', '28d': 'last_28d', '30d': 'last_30d', '90d': 'last_90d' };
  return m[w] || 'last_28d';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const today = new Date().toISOString().slice(0, 10);

  const insights = await getInsights(args.campaign, { level: 'ad', timeRange: windowToPreset(args.window), limit: 500 });
  const tagMap = loadTagMap();

  const rows = insights
    .map(summarizeInsight)
    .filter((r) => r.spend > 0)
    .map((r) => ({ ...r, tags: parseName(r.ad_name, tagMap) }));

  const byAngle = aggregateByTag(rows, 'angle').sort((a, b) => b.spend - a.spend);
  const byCreator = aggregateByTag(rows, 'creator_type').sort((a, b) => b.spend - a.spend);
  const byFormat = aggregateByTag(rows, 'format').sort((a, b) => b.spend - a.spend);

  function renderTable(title, buckets) {
    const lines = [`## ${title}`, '', '| 태그 | 소재 수 | 지출 | 구매 | CPA | ROAS | CTR% | Win-rate% |', '|---|---|---|---|---|---|---|---|'];
    for (const b of buckets) {
      lines.push(
        `| \`${b.key}\` | ${b.count} | ${fmtKRW(b.spend)} | ${b.purchases} | ${b.cpa ? fmtKRW(b.cpa) : 'n/a'} | ${b.roas.toFixed(2)} | ${b.ctr.toFixed(2)} | ${(b.win_rate * 100).toFixed(0)} |`
      );
    }
    lines.push('');
    return lines;
  }

  const md = [
    `# Tag Digest — ${today}`,
    '',
    `- 캠페인: ${args.campaign}`,
    `- 윈도우: ${args.window}`,
    `- 대상 소재: ${rows.length}개`,
    '',
    ...renderTable('Angle 별', byAngle),
    ...renderTable('Creator Type 별', byCreator),
    ...renderTable('Format 별', byFormat),
    '## 소재별 태그 & 성과',
    '',
    '| 소재 | format | angle | creator_type | 지출 | ROAS |',
    '|---|---|---|---|---|---|',
  ];
  for (const r of rows.sort((a, b) => b.spend - a.spend)) {
    md.push(`| \`${r.ad_name}\` | ${r.tags.format} | ${r.tags.angle} | ${r.tags.creator_type} | ${fmtKRW(r.spend)} | ${r.roas.toFixed(2)} |`);
  }

  const out = args.out || path.join(ROOT, 'reports', `${today}-tag-digest.md`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, md.join('\n'));
  console.log(`wrote: ${out}`);

  if (args.csv) {
    const csvOut = out.replace(/\.md$/, '.csv');
    const header = ['ad_name', 'format', 'angle', 'creator_type', 'spend', 'purchases', 'revenue', 'cpa', 'roas', 'ctr', 'frequency'];
    const csvLines = [header.join(',')];
    for (const r of rows) {
      csvLines.push([
        JSON.stringify(r.ad_name),
        r.tags.format,
        r.tags.angle,
        r.tags.creator_type,
        r.spend,
        r.purchases,
        r.revenue,
        r.cpa ?? '',
        r.roas,
        r.ctr,
        r.frequency,
      ].join(','));
    }
    fs.writeFileSync(csvOut, csvLines.join('\n'));
    console.log(`wrote: ${csvOut}`);
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
