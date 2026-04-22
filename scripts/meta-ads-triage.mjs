#!/usr/bin/env node
/**
 * meta-ads-triage.mjs
 *
 * 용도: 활성 소재를 L1~L10 규칙에 태워 일일 triage 리포트 생성.
 *       최종 출력은 Kill / Trim / Protect / Promote / Keep 5-state 라이프사이클.
 *       Blast Radius (하루 활성의 20% 상한)로 Kill 수 제한.
 * 실행: CAMPAIGN_ID=<id> node scripts/meta-ads-triage.mjs [--dry-run]
 * 권한: META_ACCESS_TOKEN 환경변수 필요.
 *
 * v1.3 (2026): L10 Kill/Trim/Protect/Promote 라이프사이클 + Learning Phase 보호 + Blended Health.
 *                     근거: docs/manus-upper-funnel-heuristic.md
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getInsights, listAds, summarizeInsight, campaignTotals, withShares } from './lib/meta-graph.mjs';
import {
  applyL1,
  applyL2,
  applyL3,
  applyL4,
  applyL9,
  classifyFunnelRole,
  classifyState,
  computeBlendedHealth,
  detectLearningPhase,
  enforceBlastRadius,
  ECONOMICS,
} from './lib/rules.mjs';
import { loadTagMap, parseName } from './lib/tag-parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ATTRIBUTION_WINDOWS = ['1d_click', '7d_click', '1d_view', '7d_view'];
const BLAST_RADIUS_PCT = 0.20;

function parseArgs(argv) {
  const args = {
    campaign: process.env.CAMPAIGN_ID || '',
    dryRun: false,
    out: null,
    recentOffs: 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--campaign') args.campaign = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--recent-offs') args.recentOffs = Number(argv[++i]) || 0;
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node scripts/meta-ads-triage.mjs --campaign <id> [--dry-run] [--out <path>] [--recent-offs <n>]'
      );
      console.log('  --recent-offs: 지난 3일 내 이미 OFF한 소재 수 (Blast Radius 잔여 계산)');
      process.exit(0);
    }
  }
  return args;
}

function daysBetween(fromIso, toDate) {
  const a = new Date(fromIso).getTime();
  const b = toDate.getTime();
  return Math.max(0, Math.floor((b - a) / 86400000));
}

function fmtKRW(n) {
  return `₩${Math.round(Number(n) || 0).toLocaleString('ko-KR')}`;
}

function roleIcon(role) {
  return { 'upper-funnel': '🛡', 'brand-assist': '🤝', 'direct-response': '🎯', unknown: '❓' }[role] || '❓';
}

function stateIcon(state) {
  return { Kill: '🔴', Trim: '🟠', Protect: '🛡', Promote: '🚀', Keep: '🟢' }[state] || '⚪';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  const insightsOpts = {
    level: 'ad',
    limit: 500,
    attributionWindows: ATTRIBUTION_WINDOWS,
  };
  const campaignOpts = {
    level: 'campaign',
    limit: 10,
    attributionWindows: ATTRIBUTION_WINDOWS,
  };
  const [ads, w3d, w7d, w14d, w28d, campW7d, campW14d] = await Promise.all([
    listAds(args.campaign, { limit: 500 }),
    getInsights(args.campaign, { ...insightsOpts, timeRange: 'last_3d' }),
    getInsights(args.campaign, { ...insightsOpts, timeRange: 'last_7d' }),
    getInsights(args.campaign, { ...insightsOpts, timeRange: 'last_14d' }),
    getInsights(args.campaign, { ...insightsOpts, timeRange: 'last_28d' }),
    getInsights(args.campaign, { ...campaignOpts, timeRange: 'last_7d' }),
    getInsights(args.campaign, { ...campaignOpts, timeRange: 'last_14d' }),
  ]);

  // Blended Health: 최근 7일 vs 직전 7일 (= 14d − 7d) 캠페인 전체 ROAS 비교
  const cNow = campW7d[0] ? summarizeInsight(campW7d[0]) : { spend: 0, revenue: 0 };
  const cWide = campW14d[0] ? summarizeInsight(campW14d[0]) : { spend: 0, revenue: 0 };
  const cPrev = {
    spend: Math.max(0, cWide.spend - cNow.spend),
    revenue: Math.max(0, cWide.revenue - cNow.revenue),
  };
  const blended = computeBlendedHealth(cNow, cPrev);

  const byAd = new Map();
  for (const ad of ads) byAd.set(ad.id, { ad, w3d: null, w7d: null, w14d: null, w28d: null });
  for (const r of w3d) byAd.get(r.ad_id) && (byAd.get(r.ad_id).w3d = summarizeInsight(r));
  for (const r of w7d) byAd.get(r.ad_id) && (byAd.get(r.ad_id).w7d = summarizeInsight(r));
  for (const r of w14d) byAd.get(r.ad_id) && (byAd.get(r.ad_id).w14d = summarizeInsight(r));
  for (const r of w28d) byAd.get(r.ad_id) && (byAd.get(r.ad_id).w28d = summarizeInsight(r));

  const activeSummaries28 = [];
  for (const [, bundle] of byAd) {
    if (bundle.ad.effective_status === 'ACTIVE' && bundle.w28d) activeSummaries28.push(bundle.w28d);
  }
  const totals = campaignTotals(activeSummaries28);

  const tagMap = loadTagMap();
  const rows = [];
  for (const [id, bundle] of byAd) {
    const ad = bundle.ad;
    if (ad.effective_status !== 'ACTIVE' && ad.effective_status !== 'LEARNING' && ad.effective_status !== 'LEARNING_LIMITED') continue;
    const i28 = bundle.w28d || { spend: 0, purchases: 0, revenue: 0, frequency: 0, add_to_cart: 0, view_content: 0, initiate_checkout: 0, view_through_ratio: 0 };
    const i7 = bundle.w7d || { spend: 0, purchases: 0, revenue: 0, ctr: 0, cpm: 0, frequency: 0 };
    const i3 = bundle.w3d || { spend: 0, purchases: 0, revenue: 0, ctr: 0, cpm: 0, frequency: 0 };

    const age = daysBetween(ad.created_time, now);
    const l1 = applyL1({ cum_spend: i28.spend, cum_purchases: i28.purchases, cum_revenue: i28.revenue, age_days: age });
    const l2 = applyL2({ cum_spend: i28.spend, cum_purchases: i28.purchases, cum_revenue: i28.revenue });
    const l3 = applyL3(
      { ctr: i7.ctr, cpm: i7.cpm, freq: i7.frequency },
      { ctr: i3.ctr, cpm: i3.cpm, freq: i3.frequency },
      i28.frequency,
      Math.max(0, i3.frequency - i7.frequency)
    );

    const shares = withShares(i28, totals);
    const funnel_role = classifyFunnelRole(shares);

    const spend_first3d = Math.max(0, i28.spend - i7.spend);
    const rev_first3d = Math.max(0, i28.revenue - i7.revenue);
    const l9 = applyL9({
      spend_3d: i3.spend,
      spend_7d: i7.spend,
      spend_first3d,
      roas_3d: i3.spend > 0 ? i3.revenue / i3.spend : 0,
      roas_7d: i7.spend > 0 ? i7.revenue / i7.spend : 0,
      roas_first3d: spend_first3d > 0 ? rev_first3d / spend_first3d : 0,
    });

    const learning = detectLearningPhase(ad, i7);
    const lifecycle = classifyState({ l1, l2, funnel_role, learning, blended_health: blended });

    rows.push({
      id, name: ad.name, created: ad.created_time?.slice(0, 10), age,
      tags: parseName(ad.name, tagMap),
      spend28: i28.spend, spend7: i7.spend, spend3: i3.spend,
      purch28: i28.purchases,
      roas28: i28.spend > 0 ? i28.revenue / i28.spend : 0,
      cpa28: i28.purchases > 0 ? i28.spend / i28.purchases : null,
      atc_share: shares.atc_share, vc_share: shares.vc_share, view_through_ratio: shares.view_through_ratio,
      funnel_role, l1, l2, l3, l9, learning, lifecycle,
    });
  }

  rows.sort((a, b) => b.spend28 - a.spend28);
  const portfolio = applyL4(rows.map((r) => ({ cum_spend: r.spend28, roas: r.roas28, active: true })));

  // 5-state grouping
  const states = { Kill: [], Trim: [], Protect: [], Promote: [], Keep: [] };
  for (const r of rows) states[r.lifecycle.state].push(r);

  // Blast Radius: 오직 state='Kill' 소재에만 적용
  const killCands = states.Kill.map((r) => ({
    ad_id: r.id, name: r.name, funnel_role: r.funnel_role, cum_spend: r.spend28, row: r,
  }));
  const blast = enforceBlastRadius(killCands, rows.length, args.recentOffs, BLAST_RADIUS_PCT);

  const refresh = rows.filter((r) => r.l3.refresh);
  const l9Flagged = rows.filter((r) => r.l9.flags.length > 0);

  // Compose markdown
  const lines = [];
  lines.push(`# Triage Report — ${today}`);
  lines.push('');
  lines.push(`- 캠페인: ${args.campaign}`);
  lines.push(`- 활성 소재: ${rows.length}`);
  lines.push(`- Target CPA: ${fmtKRW(ECONOMICS.TARGET_CPA)} / BEP ROAS: ${ECONOMICS.TARGET_ROAS.toFixed(2)}`);
  lines.push(`- **Blast Radius**: 오늘 Kill 한도 **${blast.cap}건** (활성의 ${(BLAST_RADIUS_PCT * 100).toFixed(0)}%), 지난 3일 이미 ${args.recentOffs}건 OFF → **오늘 잔여 ${Math.max(0, blast.cap - args.recentOffs)}건**`);
  lines.push('');

  // Blended Health Snapshot (최상단 안전장치)
  lines.push('## 🩺 Blended Health (캠페인 전체)');
  const arrow = blended.declining ? '⚠ 하락' : '✅ 안정';
  lines.push(`- ${arrow} — ${blended.reason}`);
  if (blended.declining) {
    lines.push('- **경고**: 캠페인 전체 ROAS가 하락 중. Kill 후보가 자동으로 Protect로 다운그레이드됩니다. 원인 분석 전까지 신규 Kill 중단 권장.');
  }
  lines.push('');

  lines.push('## L4 — 포트폴리오 상태');
  if (portfolio.length === 0) lines.push('- 이슈 없음');
  for (const f of portfolio) lines.push(`- ⚠ ${f}`);
  lines.push('');

  // Funnel Role 분포
  const roleCounts = rows.reduce((m, r) => ((m[r.funnel_role] = (m[r.funnel_role] || 0) + 1), m), {});
  lines.push('## 🧭 L8 Funnel Role 분포');
  lines.push('| Role | 개수 | 의미 |');
  lines.push('|---|---|---|');
  for (const role of ['direct-response', 'upper-funnel', 'brand-assist', 'unknown']) {
    const n = roleCounts[role] || 0;
    const note = role === 'upper-funnel' ? 'Kill 후순위, Trim 우선' : role === 'brand-assist' ? 'VT ROAS ≥2× CT' : role === 'unknown' ? '데이터 부족' : 'Kill 1순위';
    lines.push(`| ${roleIcon(role)} ${role} | ${n} | ${note} |`);
  }
  lines.push('');

  // State 요약 헤더
  lines.push('## 🎯 Lifecycle 상태 분포');
  lines.push('| State | 개수 | 액션 |');
  lines.push('|---|---|---|');
  lines.push(`| 🔴 Kill | ${states.Kill.length} | 지금 OFF (Blast Radius 내에서) |`);
  lines.push(`| 🟠 Trim | ${states.Trim.length} | 예산 감액 또는 exploration으로 이관 |`);
  lines.push(`| 🛡 Protect | ${states.Protect.length} | 판정 유예 (Learning / 인큐베이션 / blended 하락) |`);
  lines.push(`| 🚀 Promote | ${states.Promote.length} | 예산 증액 검토 |`);
  lines.push(`| 🟢 Keep | ${states.Keep.length} | 현재 상태 유지 |`);
  lines.push('');

  // 오늘 실행할 Kill (Blast Radius 적용)
  lines.push('## 🔴 오늘 실행할 Kill (Blast Radius 적용)');
  if (blast.off.length === 0) {
    lines.push('- 없음 (Kill 후보 없거나 Blast Radius 소진)');
  } else {
    lines.push('| 순서 | 소재 | Role | 28d 지출 | ROAS | 근거 |');
    lines.push('|---|---|---|---|---|---|');
    blast.off.forEach((c, idx) => {
      const r = c.row;
      lines.push(`| ${idx + 1} | \`${r.name}\` | ${roleIcon(r.funnel_role)} ${r.funnel_role} | ${fmtKRW(r.spend28)} | ${r.roas28.toFixed(2)} | ${r.lifecycle.reason} |`);
    });
  }
  lines.push('');

  lines.push('## ⏸ Deferred Kills — 오늘 미실행 (내일 재평가)');
  if (blast.deferred.length === 0) lines.push('- 없음');
  else {
    lines.push('| 소재 | Role | 28d 지출 | 근거 |');
    lines.push('|---|---|---|---|');
    for (const c of blast.deferred) {
      const r = c.row;
      lines.push(`| \`${r.name}\` | ${roleIcon(r.funnel_role)} ${r.funnel_role} | ${fmtKRW(r.spend28)} | Blast Radius 한도 초과 |`);
    }
  }
  lines.push('');

  // Trim / Protect / Promote / Keep 섹션
  function renderState(title, arr, icon) {
    lines.push(`## ${icon} ${title} (${arr.length}건)`);
    if (arr.length === 0) {
      lines.push('- 없음');
      lines.push('');
      return;
    }
    lines.push('| 소재 | Role | 28d 지출 | ROAS | 근거 | 다음 리뷰 |');
    lines.push('|---|---|---|---|---|---|');
    for (const r of arr) {
      lines.push(`| \`${r.name}\` | ${roleIcon(r.funnel_role)} | ${fmtKRW(r.spend28)} | ${r.roas28.toFixed(2)} | ${r.lifecycle.reason} | ${r.lifecycle.next_check_days}일 후 |`);
    }
    lines.push('');
  }
  renderState('Trim — 예산 감액 / exploration 분리', states.Trim, '🟠');
  renderState('Protect — 판정 유예', states.Protect, '🛡');
  renderState('Promote — 예산 증액 검토', states.Promote, '🚀');
  renderState('Keep — 현 상태 유지', states.Keep, '🟢');

  // L9 플래그
  lines.push('## ⚠ L9 알고리즘 오할당 플래그');
  if (l9Flagged.length === 0) lines.push('- 없음');
  else {
    lines.push('| 소재 | 신호 | 권고 |');
    lines.push('|---|---|---|');
    for (const r of l9Flagged) lines.push(`| \`${r.name}\` | ${r.l9.flags.join(' / ')} | ${r.l9.mitigation || '-'} |`);
  }
  lines.push('');

  // Fatigue Refresh
  lines.push('## 🔄 Fatigue Refresh 필요 (L3)');
  if (refresh.length === 0) lines.push('- 없음');
  else {
    lines.push('| 소재 | 신호 |');
    lines.push('|---|---|');
    for (const r of refresh) lines.push(`| \`${r.name}\` | ${r.l3.flags.join(', ')} |`);
  }
  lines.push('');

  // Restart 후보 (L7)
  lines.push('## ♻ Restart 재검토 후보 (4주 전 OFF된 소재)');
  const restartCandidates = [...byAd.values()].filter((b) => {
    if (b.ad.effective_status === 'ACTIVE') return false;
    if (!b.ad.created_time) return false;
    const updated = b.ad.updated_time || b.ad.created_time;
    const ageSinceOff = daysBetween(updated, now);
    return ageSinceOff >= 28;
  });
  if (restartCandidates.length === 0) lines.push('- 없음');
  else {
    lines.push('| 소재 | 상태 | 생성일 |');
    lines.push('|---|---|---|');
    for (const c of restartCandidates.slice(0, 15)) {
      lines.push(`| \`${c.ad.name}\` | ${c.ad.effective_status} | ${c.ad.created_time?.slice(0, 10)} |`);
    }
  }
  lines.push('');

  // Guard Mode 안내
  lines.push('## 🛡 Guard Mode — Kill 후 7일 모니터링');
  lines.push('- 오늘 Kill한 소재가 있다면, 내일부터 7일간 활성 소재 가중평균 CTR + Blended ROAS를 확인.');
  lines.push('- 가중평균 CTR이 baseline 대비 **−15% 이상 하락**, 또는 blended ROAS가 **−10% 이상 하락** 시 rollback 검토.');
  lines.push('- baseline 기록: `reports/guard-baseline.csv` (다음 스프린트 `meta-ads-guard.mjs`에서 자동화).');
  lines.push('');

  // Manus 6-step 결정 트리 체크리스트 (사람이 직접 따라 읽음)
  lines.push('## 📋 수동 검증 — 6-step 결정 트리 (Manus 휴리스틱)');
  lines.push('Kill 결정 전 박지호/성민 이사가 체크. 하나라도 "Yes"면 상위 state로 이동.');
  lines.push('');
  lines.push('1. ☐ 최근 7일 내 significant edit / 신규 ad 추가 / 큰 budget 변경이 있었는가? → **Protect (학습 안정 후 재평가)**');
  lines.push('2. ☐ 유사 ad set/유사 audience가 많아 구조가 분산되어 있는가? → **구조 단순화 후 재평가**');
  lines.push('3. ☐ 이 소재를 껐을 때 blended CPA / total purchases / retargeting pool / new customer rate가 나빠질 징후가 있는가? → **Protect 또는 Trim**');
  lines.push('4. ☐ 최종 CPA/ROAS는 나쁜데, secondary metric (CTR, Hook Rate, ThruPlay)만 좋은가? → Kill 후보 확정, 다음 단계로');
  lines.push('5. ☐ 대체 가능한 winner 또는 비슷한 angle이 있는가? → **Kill 또는 강한 Trim**. 없으면 **제한 예산으로 Explore 유지**');
  lines.push('6. ☐ 실험용 풀에서 downstream 보조 신호와 scale 가능성이 확인되는가? → **Promote**. 아니면 Explore 유지 또는 종료');
  lines.push('');
  lines.push('> 근거: [docs/manus-upper-funnel-heuristic.md](../docs/manus-upper-funnel-heuristic.md)');
  lines.push('');

  lines.push('---');
  lines.push(`_생성: ${now.toISOString()} — rules v1.3 (L10 Kill/Trim/Protect/Promote + Learning Phase + Blended Health)_`);

  const out = args.out || path.join(ROOT, 'reports', `${today}-triage.md`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (args.dryRun) {
    console.log(lines.join('\n'));
  } else {
    fs.writeFileSync(out, lines.join('\n'));
    console.log(`wrote: ${out}`);
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
