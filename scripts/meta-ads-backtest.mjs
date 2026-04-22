#!/usr/bin/env node
/**
 * meta-ads-backtest.mjs
 *
 * 용도: 과거 N주 데이터를 walk-forward로 돌려 L1/L2 규칙의 의사결정 품질 시뮬.
 * 출력: reports/backtest-YYYYMMDD.md (절약액 / false positive / OFF 타임라인).
 * 실행: node scripts/meta-ads-backtest.mjs --campaign <id> --since 2025-12-18 --until 2026-04-19
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getInsights, summarizeInsight } from './lib/meta-graph.mjs';
import { applyL1, applyL2, ECONOMICS } from './lib/rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    campaign: process.env.CAMPAIGN_ID || '',
    since: null,
    until: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--campaign') args.campaign = argv[++i];
    else if (a === '--since') args.since = argv[++i];
    else if (a === '--until') args.until = argv[++i];
    else if (a === '--out') args.out = argv[++i];
  }
  if (!args.since || !args.until) throw new Error('--since YYYY-MM-DD AND --until YYYY-MM-DD are required');
  return args;
}

function fmtKRW(n) {
  return `₩${Math.round(Number(n) || 0).toLocaleString('ko-KR')}`;
}

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Generate 7-day windows between since and until (inclusive). Last window may be <7 days. */
function weekWindows(since, until) {
  const out = [];
  let cur = since;
  while (cur <= until) {
    const endCandidate = addDays(cur, 6);
    const end = endCandidate > until ? until : endCandidate;
    out.push({ since: cur, until: end });
    cur = addDays(end, 1);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const today = new Date().toISOString().slice(0, 10);

  // Pull weekly windows, aggregated per ad.
  const weeks = weekWindows(args.since, args.until);
  console.log(`fetching ${weeks.length} weeks...`);
  const perWeek = [];
  for (const w of weeks) {
    const data = await getInsights(args.campaign, { level: 'ad', timeRange: w, limit: 500 });
    perWeek.push({ week: w, rows: data.map(summarizeInsight) });
  }

  // Build ad_id → week → metric
  const ads = new Map();
  for (const { week, rows } of perWeek) {
    for (const r of rows) {
      if (!ads.has(r.ad_id)) ads.set(r.ad_id, { name: r.ad_name, weeks: new Map(), firstWeekIdx: null });
      ads.get(r.ad_id).weeks.set(week.until, r);
    }
  }

  const weekKeys = weeks.map((w) => w.until);
  const events = [];
  const offByAd = new Map();

  for (const [adId, info] of ads) {
    let cumSpend = 0, cumPurch = 0, cumRev = 0;
    let firstActiveIdx = null;
    for (let i = 0; i < weekKeys.length; i += 1) {
      const wk = weekKeys[i];
      const r = info.weeks.get(wk);
      if (!r || r.spend <= 0) continue;
      if (firstActiveIdx === null) firstActiveIdx = i;
      cumSpend += r.spend;
      cumPurch += r.purchases;
      cumRev += r.revenue;
      if (offByAd.has(adId)) continue;

      const ageDays = (i - firstActiveIdx + 1) * 7;
      const l1 = applyL1({ cum_spend: cumSpend, cum_purchases: cumPurch, cum_revenue: cumRev, age_days: ageDays });
      const l2 = applyL2({ cum_spend: cumSpend, cum_purchases: cumPurch, cum_revenue: cumRev });
      const offRule = l1.decision === 'OFF' ? l1.rule : l2 === 'OFF' ? 'L2' : null;
      if (offRule) {
        offByAd.set(adId, { i, cumSpend, cumPurch, cumRev });
        events.push({ weekIdx: i, weekUntil: wk, adId, name: info.name, rule: offRule, cumSpend, cumPurch, cumRev, roas: cumSpend > 0 ? cumRev / cumSpend : 0 });
      }
    }
  }

  // Savings = shortfall after OFF event (conservative: creative keeps bleeding at its own ROAS)
  let totalSaved = 0;
  const falsePositives = [];
  for (const ev of events) {
    const info = ads.get(ev.adId);
    let postSpend = 0, postPurch = 0, postRev = 0;
    for (let j = ev.weekIdx + 1; j < weekKeys.length; j += 1) {
      const r = info.weeks.get(weekKeys[j]);
      if (r) { postSpend += r.spend; postPurch += r.purchases; postRev += r.revenue; }
    }
    ev.postSpend = postSpend; ev.postRev = postRev; ev.postRoas = postSpend > 0 ? postRev / postSpend : 0;
    if (postSpend > 100000 && ev.postRoas >= 1.0) falsePositives.push(ev);
    const shortfall = postRoasUnder1(ev.postRoas) ? postSpend * (1 - ev.postRoas) : 0;
    ev.shortfall = shortfall;
    totalSaved += shortfall;
  }

  // Render
  const lines = [];
  lines.push(`# Backtest Report — ${today}`);
  lines.push('');
  lines.push(`- 캠페인: ${args.campaign}`);
  lines.push(`- 기간: ${args.since} ~ ${args.until} (${weeks.length}주)`);
  lines.push(`- 대상 소재: ${ads.size}개`);
  lines.push('');
  lines.push('## 요약');
  lines.push(`- OFF 이벤트: **${events.length}건**`);
  lines.push(`- 추정 절약액: **${fmtKRW(totalSaved)}**`);
  lines.push(`- False positive (OFF 후 ROAS≥1.0 회복): **${falsePositives.length}건**`);
  lines.push('');
  lines.push('## OFF 이벤트 타임라인');
  lines.push('| 주차 종료 | 소재 | 규칙 | OFF 시점 누적 | 이후 지출 | 이후 ROAS | shortfall |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const ev of events.sort((a, b) => a.weekIdx - b.weekIdx)) {
    lines.push(`| ${ev.weekUntil} | \`${ev.name}\` | ${ev.rule} | ${fmtKRW(ev.cumSpend)} / ${ev.cumPurch}구매 | ${fmtKRW(ev.postSpend)} | ${ev.postRoas.toFixed(2)} | ${fmtKRW(ev.shortfall)} |`);
  }
  lines.push('');
  lines.push('## False Positive (설계 피드백)');
  if (falsePositives.length === 0) lines.push('- 없음');
  else {
    lines.push('| 주차 | 소재 | OFF 시점 누적 | 이후 지출 | 이후 ROAS |');
    lines.push('|---|---|---|---|---|');
    for (const ev of falsePositives) {
      lines.push(`| ${ev.weekUntil} | \`${ev.name}\` | ${fmtKRW(ev.cumSpend)} / ${ev.cumPurch}구매 | ${fmtKRW(ev.postSpend)} | ${ev.postRoas.toFixed(2)} |`);
    }
  }
  lines.push('');
  lines.push('---');
  lines.push(`_rules v1.1 (TARGET_CPA ${fmtKRW(ECONOMICS.TARGET_CPA)}) / walk-forward weekly cadence_`);

  const out = args.out || path.join(ROOT, 'reports', `backtest-${today}.md`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'));
  console.log(`wrote: ${out}`);
}

function postRoasUnder1(roas) { return roas < 1.0; }

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
