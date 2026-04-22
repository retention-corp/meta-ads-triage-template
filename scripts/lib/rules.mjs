#!/usr/bin/env node
/**
 * Creative 의사결정 프레임워크 규칙 (L0~L9).
 * 단위: KRW, 날짜: 일(day).
 * 모든 함수는 pure — 입력이 같으면 결과가 같다.
 *
 * v1.2 (2026): L8 (Funnel Role & Blast Radius), L9 (Algorithm Mis-allocation) 추가.
 * v1.3 (2026): L10 Kill/Trim/Protect/Promote 라이프사이클 + Learning Phase 보호.
 *                     근거: docs/manus-upper-funnel-heuristic.md
 */

export const ECONOMICS = Object.freeze({
  TARGET_CPA: 20000,
  LTV_CAP_CPA: 25000,
  SCALE_CPA: 16000,
  TARGET_ROAS: 1.0,
  SCALE_ROAS: 1.25,
});

const INCUBATION_DAYS = 14;
const INCUBATION_SPEND = 100000;

/**
 * L1 Kill Switch — 누적 지표 기반. 한 시점 단일 판정.
 * @param {object} m - {cum_spend, cum_purchases, cum_revenue, age_days}
 * @returns {{decision: 'OFF'|'KEEP'|'INCUBATING', rule: string|null, detail: string}}
 */
export function applyL1(m) {
  const { cum_spend, cum_purchases, cum_revenue, age_days } = m;
  const cpa = cum_purchases > 0 ? cum_spend / cum_purchases : null;
  const roas = cum_spend > 0 ? cum_revenue / cum_spend : 0;

  // L1-1: 자본 태웠는데 0구매. 인큐베이션에도 적용.
  if (cum_spend >= ECONOMICS.TARGET_CPA * 3 && cum_purchases === 0) {
    return { decision: 'OFF', rule: 'L1-1', detail: `지출 ₩${Math.round(cum_spend).toLocaleString()} & 0구매` };
  }

  // 인큐베이션 확대 (백테스트 반영): 14일 OR ₩100k 미만 중 하나라도 만족
  const inIncubation = age_days < INCUBATION_DAYS || cum_spend < INCUBATION_SPEND;
  if (inIncubation) {
    return { decision: 'INCUBATING', rule: null, detail: `인큐베이션 (age ${age_days}d / ₩${Math.round(cum_spend).toLocaleString()})` };
  }

  // L1-2: CPA 2배 초과
  if (cpa && cpa > ECONOMICS.TARGET_CPA * 2) {
    return { decision: 'OFF', rule: 'L1-2', detail: `CPA ₩${Math.round(cpa).toLocaleString()} > ₩${ECONOMICS.TARGET_CPA * 2}` };
  }

  // L1-3: ROAS 0.40 미만
  if (roas < 0.4) {
    return { decision: 'OFF', rule: 'L1-3', detail: `ROAS ${roas.toFixed(2)} < 0.40` };
  }

  return { decision: 'KEEP', rule: null, detail: `CPA ${cpa ? `₩${Math.round(cpa).toLocaleString()}` : 'n/a'} / ROAS ${roas.toFixed(2)}` };
}

/**
 * L2 룩업표 — (누적 지출, 누적 구매) → 판정. L1 통과 소재에 한해 적용.
 * @returns {'OFF'|'관찰'|'유지'|'Pending'|'스케일 후보'}
 */
export function applyL2(m) {
  const { cum_spend, cum_purchases, cum_revenue } = m;
  const cpa = cum_purchases > 0 ? cum_spend / cum_purchases : Infinity;

  if (cum_spend < 40000) return 'Pending';
  if (cum_spend < 60000) {
    if (cum_purchases === 0) return 'Pending';
    if (cum_purchases === 1) return '관찰';
    return '유지';
  }
  if (cum_spend < 100000) {
    if (cum_purchases === 0) return 'OFF';
    if (cum_purchases === 1) return '관찰';
    if (cum_purchases >= 5) return '스케일 후보';
    return '유지';
  }
  if (cum_spend < 200000) {
    if (cum_purchases <= 1) return 'OFF';
    if (cum_purchases === 2) return '관찰';
    if (cum_purchases >= 5) return '스케일 후보';
    return '유지';
  }
  if (cum_spend < 400000) {
    if (cum_purchases <= 2) return 'OFF';
    if (cum_purchases <= 4) return '관찰';
    return '유지';
  }
  // >= 400k
  if (cum_purchases <= 3) return 'OFF';
  if (cpa > ECONOMICS.TARGET_CPA * 2) return 'OFF';
  if (cpa <= ECONOMICS.SCALE_CPA && (cum_revenue / cum_spend) >= ECONOMICS.SCALE_ROAS) return '스케일 후보';
  return '유지';
}

/**
 * L3 Fatigue — 초기 3일 vs 최근 3일 지표 비교.
 * @param {object} init - {ctr, cpm, freq} 초기 3일
 * @param {object} recent - {ctr, cpm, freq} 최근 3일
 * @param {number} adFrequency - 소재 개별 frequency
 * @param {number} weekly_freq_delta - 주간 frequency 증가 속도
 * @returns {{flags: string[], refresh: boolean}}
 */
export function applyL3(init, recent, adFrequency, weekly_freq_delta) {
  const flags = [];
  if (init && recent) {
    if (init.ctr > 0 && (recent.ctr - init.ctr) / init.ctr <= -0.25) flags.push('CTR -25%↓');
    if (init.cpm > 0 && (recent.cpm - init.cpm) / init.cpm >= 0.30) flags.push('CPM +30%↑');
  }
  if (weekly_freq_delta > 0.5) flags.push('주간 Freq +0.5↑');
  if (adFrequency > 3.0) flags.push('개별 Freq >3');
  return { flags, refresh: flags.length >= 2 };
}

/** L4 Portfolio — 전체 활성 소재 관점 플래그. */
export function applyL4(ads) {
  const active = ads.filter((a) => a.active);
  const total = active.reduce((s, a) => s + a.cum_spend, 0);
  const byPct = active.map((a) => ({ ...a, pct: total > 0 ? a.cum_spend / total : 0 }));
  const top1 = byPct.sort((a, b) => b.pct - a.pct)[0];
  const flags = [];
  if (top1 && top1.pct > 0.5) flags.push(`Top1 집중 ${(top1.pct * 100).toFixed(0)}% > 50%`);
  const belowThreshold = active.filter((a) => a.roas < 0.8).length;
  if (active.length >= 15 && belowThreshold / active.length >= 0.7) flags.push(`꼬리 소재 과다 (${belowThreshold}/${active.length} ROAS<0.8)`);
  if (active.length < 8) flags.push(`활성 소재 부족 (${active.length}<8) — 제작 브리프 필요`);
  return flags;
}

/**
 * L8. Funnel Role 분류 — 개별 소재가 upper-funnel(브랜드/어시스트)인지 direct-response인지 판별.
 * 현 ROAS만으로 판정하면 리타겟팅 풀에 기여하는 소재를 죽이고 퍼널 전체가 무너질 수 있음.
 *
 * @param {object} m
 *   - purchase_share: 이 소재의 구매 / 전체 캠페인 구매 (0~1)
 *   - atc_share: 이 소재의 ATC / 전체 캠페인 ATC (0~1)
 *   - vc_share: 이 소재의 ViewContent / 전체 캠페인 ViewContent (0~1)
 *   - view_through_ratio: view-through ROAS / click-through ROAS (예: 2.0 = VT가 CT의 2배)
 * @returns {'upper-funnel' | 'brand-assist' | 'direct-response' | 'unknown'}
 */
export function classifyFunnelRole(m) {
  const { purchase_share = 0, atc_share = 0, vc_share = 0, view_through_ratio = 1 } = m || {};

  // Upper funnel: 직접 구매 기여는 낮지만(<1%) ATC/VC 기여가 현저히 높음(≥15%)
  if (purchase_share < 0.01 && (atc_share >= 0.15 || vc_share >= 0.15)) {
    return 'upper-funnel';
  }
  // Brand-assist: view-through ROAS가 click-through ROAS보다 2배 이상 → 브랜드 어시스트 가치
  if (view_through_ratio >= 2.0) {
    return 'brand-assist';
  }
  // 그 외는 직접 반응. 데이터 부족 시 unknown.
  if (purchase_share === 0 && atc_share === 0 && vc_share === 0) return 'unknown';
  return 'direct-response';
}

/**
 * L8. Blast Radius — 하루에 활성 소재의 20%를 넘게 OFF하지 않는다.
 * upper-funnel/brand-assist로 분류된 소재는 OFF 큐의 맨 뒤로 후순위화(defer).
 *
 * @param {Array} offCandidates - [{ad_id, name, funnel_role, cum_spend, roas, priority_hint}]
 * @param {number} activeCount - 현재 활성 소재 수
 * @param {number} recentOffs - 최근 3일 내 이미 OFF한 수
 * @param {number} [maxDailyPct=0.20] - 하루 최대 OFF 비율
 * @returns {{off: Array, deferred: Array, cap: number}}
 */
export function enforceBlastRadius(offCandidates, activeCount, recentOffs, maxDailyPct = 0.20) {
  const cap = Math.max(1, Math.floor(activeCount * maxDailyPct));
  const remaining = Math.max(0, cap - recentOffs);

  // Sort: direct-response (unknown 포함) 먼저, upper-funnel/brand-assist 후순위
  const scoreRole = (r) => {
    if (r === 'upper-funnel') return 2;
    if (r === 'brand-assist') return 1;
    return 0;
  };
  const sorted = [...offCandidates].sort((a, b) => {
    const roleDiff = scoreRole(a.funnel_role) - scoreRole(b.funnel_role);
    if (roleDiff !== 0) return roleDiff;
    // 같은 그룹 내에서는 cum_spend 큰 것 먼저 (=출혈 큰 것)
    return (b.cum_spend || 0) - (a.cum_spend || 0);
  });

  return {
    off: sorted.slice(0, remaining),
    deferred: sorted.slice(remaining),
    cap,
  };
}

/**
 * L9. Algorithm Mis-allocation Detection — Meta AI가 잘못 배정하는 케이스 탐지.
 *   (a) 지출 가속도 vs ROAS 가속도 괴리: 최근 3일 지출이 7일 평균보다 빠른데 ROAS는 하락
 *   (b) Day-1 decay: 첫 3일 ROAS 대비 최근 3일 ROAS가 절반 이하인데 지출은 오히려 증가
 *
 * @param {object} m
 *   - spend_3d, spend_7d, spend_first3d
 *   - roas_3d, roas_7d, roas_first3d
 * @returns {{flags: string[], mitigation: string|null}}
 */
export function applyL9(m) {
  const { spend_3d = 0, spend_7d = 0, spend_first3d = 0, roas_3d = 0, roas_7d = 0, roas_first3d = 0 } = m || {};
  const flags = [];

  // (a) 지출/ROAS 가속도 괴리
  // 3일 지출 / (7일 지출 × 3/7) = 최근 페이스 / 평균 페이스. 1.5 넘으면 가속 중.
  if (spend_7d > 0 && roas_7d > 0) {
    const spendAccel = spend_3d / ((spend_7d * 3) / 7);
    const roasAccel = roas_3d / roas_7d;
    if (spendAccel > 1.5 && roasAccel < 0.7) {
      flags.push(`오할당 (지출가속 ${spendAccel.toFixed(2)}× AND ROAS ${(roasAccel * 100).toFixed(0)}%로 감소)`);
    }
  }

  // (b) Day-1 decay + 지출 증가
  if (roas_first3d > 0 && roas_3d > 0) {
    const decayRatio = roas_first3d / roas_3d; // 2.0 이상이면 반토막 이상 하락
    if (decayRatio >= 2.0 && spend_3d > spend_first3d) {
      flags.push(`Day-1 decay (첫3일 ROAS ${roas_first3d.toFixed(2)} → 최근 ${roas_3d.toFixed(2)}, 지출은 증가)`);
    }
  }

  return {
    flags,
    mitigation: flags.length > 0 ? '해당 adset 예산 캡 설정 또는 L1/L2 기준 강제 재적용' : null,
  };
}

/**
 * L8 Guard Mode — 최근 OFF 후 남은 소재들의 CTR 변화 감시.
 * 남은 소재의 가중평균 CTR이 baseline 대비 ≥15% 하락하면 rollback 경고.
 *
 * @param {number} baselineCtr - OFF 직전 남은 소재 가중평균 CTR
 * @param {number} currentCtr - 현재 남은 소재 가중평균 CTR
 * @param {number} [threshold=-0.15] - 하락률 임계
 * @returns {{alert: boolean, delta: number, detail: string}}
 */
export function guardRollback(baselineCtr, currentCtr, threshold = -0.15) {
  if (baselineCtr <= 0) return { alert: false, delta: 0, detail: 'baseline 없음' };
  const delta = (currentCtr - baselineCtr) / baselineCtr;
  return {
    alert: delta <= threshold,
    delta,
    detail: `baseline CTR ${baselineCtr.toFixed(2)}% → 현재 ${currentCtr.toFixed(2)}% (${(delta * 100).toFixed(1)}%)`,
  };
}

/**
 * Learning Phase 감지.
 * Meta 공식 문서에 따른 "significant edit" 이후 재학습 재진입 요건을 근사.
 * - 소재 생성/수정 후 7일 이내 AND 해당 기간 구매 < 50 이면 learning 간주
 * - ad.effective_status === 'LEARNING' 또는 'LEARNING_LIMITED' 이면 즉시 learning 간주
 *
 * 근거: https://www.facebook.com/business/help/112167992830700
 *       https://www.facebook.com/business/help/316478108955072
 *
 * @param {object} ad - {effective_status, created_time, updated_time}
 * @param {object} recent7d - {purchases}
 * @returns {{learning: boolean, reason: string}}
 */
export function detectLearningPhase(ad, recent7d) {
  const status = ad?.effective_status || '';
  if (status === 'LEARNING' || status === 'LEARNING_LIMITED') {
    return { learning: true, reason: `effective_status=${status}` };
  }
  const ref = ad?.updated_time || ad?.created_time;
  if (ref) {
    const ageMs = Date.now() - new Date(ref).getTime();
    const ageDays = ageMs / 86400000;
    const purchases7d = recent7d?.purchases || 0;
    if (ageDays < 7 && purchases7d < 50) {
      return {
        learning: true,
        reason: `최근 edit/생성 후 ${ageDays.toFixed(1)}일, 7일 구매 ${purchases7d} (< 50)`,
      };
    }
  }
  return { learning: false, reason: '학습 안정' };
}

/**
 * L10. Kill/Trim/Protect/Promote — 소재 라이프사이클 상태 분류.
 *
 * 근거: Manus 휴리스틱 (docs/manus-upper-funnel-heuristic.md §추천 휴리스틱)
 * + Meta Learning Phase 공식 문서.
 *
 * Decision order:
 *   1. Learning 중 또는 INCUBATING → Protect
 *   2. L1=OFF 이면서 funnel_role=upper-funnel/brand-assist → Trim (완전 kill 대신 예산 감액)
 *   3. L1=OFF 이면서 direct-response/unknown → Kill
 *   4. L2='스케일 후보' 이면서 direct-response → Promote
 *   5. 그 외 → Keep
 *
 * blended_health.declining 이 true이면(퍼널 전체 지표 하락) Kill은 자동으로 Protect로 다운그레이드.
 *
 * @param {object} ctx
 *   - l1: applyL1 결과 {decision, rule, detail}
 *   - l2: applyL2 결과 (문자열)
 *   - funnel_role: 'direct-response'|'upper-funnel'|'brand-assist'|'unknown'
 *   - learning: {learning, reason} from detectLearningPhase
 *   - blended_health: {declining: boolean, reason?: string} (optional)
 * @returns {{state: 'Kill'|'Trim'|'Protect'|'Promote'|'Keep', reason: string, next_check_days: number}}
 */
export function classifyState(ctx) {
  const { l1, l2, funnel_role, learning, blended_health } = ctx;
  const role = funnel_role || 'unknown';
  const isUpperOrAssist = role === 'upper-funnel' || role === 'brand-assist';

  // 1. Protect: Learning 중 또는 인큐베이션 (판정 유예)
  if (learning?.learning) {
    return { state: 'Protect', reason: `Learning 중 — ${learning.reason}`, next_check_days: 3 };
  }
  if (l1.decision === 'INCUBATING') {
    return { state: 'Protect', reason: `인큐베이션 — ${l1.detail}`, next_check_days: 3 };
  }

  // Blended health가 악화 중이면 모든 Kill을 Protect로 다운그레이드
  const blendedDown = blended_health?.declining === true;

  // 2. L1 OFF → role에 따라 Kill 또는 Trim
  if (l1.decision === 'OFF') {
    if (blendedDown) {
      return {
        state: 'Protect',
        reason: `L1=${l1.rule}이지만 blended health 하락 중 — ${blended_health.reason || ''}`,
        next_check_days: 2,
      };
    }
    if (isUpperOrAssist) {
      return {
        state: 'Trim',
        reason: `L1=${l1.rule} + funnel_role=${role} — 완전 kill 대신 예산 감액/exploration 분리`,
        next_check_days: 5,
      };
    }
    return {
      state: 'Kill',
      reason: `L1=${l1.rule}: ${l1.detail}`,
      next_check_days: 28, // L7 Restart 후보로 이동
    };
  }

  // 3. L2=OFF 이지만 L1 통과한 경우 → Trim (작은 부진, 완전 kill은 과함)
  if (l2 === 'OFF') {
    if (isUpperOrAssist) {
      return { state: 'Trim', reason: `L2=OFF + funnel_role=${role} — 예산 감액`, next_check_days: 5 };
    }
    if (blendedDown) {
      return { state: 'Protect', reason: 'L2=OFF 이지만 blended 하락 — 판정 유예', next_check_days: 2 };
    }
    return { state: 'Kill', reason: 'L2 룩업표 OFF', next_check_days: 28 };
  }

  // 4. Promote: L2=스케일 후보 + direct-response + 7일 이상 지출
  if (l2 === '스케일 후보' && role === 'direct-response') {
    return { state: 'Promote', reason: `L2=스케일 후보 + direct-response — 예산 증액 검토`, next_check_days: 3 };
  }

  // 5. 그 외 유지
  return {
    state: 'Keep',
    reason: l1.detail,
    next_check_days: 7,
  };
}

/**
 * Blended Health — 캠페인 전체 지표의 7일 추세. Kill 결정 전 safety check.
 *
 * @param {object} now - 현재 7일 {spend, purchases, revenue}
 * @param {object} prev - 직전 7일 {spend, purchases, revenue}
 * @param {number} [roasDropThreshold=-0.10] - 10% 이상 하락 시 declining
 * @returns {{declining: boolean, reason: string, roas_delta: number}}
 */
export function computeBlendedHealth(now, prev, roasDropThreshold = -0.10) {
  const nowRoas = now.spend > 0 ? now.revenue / now.spend : 0;
  const prevRoas = prev.spend > 0 ? prev.revenue / prev.spend : 0;
  if (prevRoas <= 0) return { declining: false, reason: '비교 baseline 없음', roas_delta: 0 };
  const delta = (nowRoas - prevRoas) / prevRoas;
  const declining = delta <= roasDropThreshold;
  return {
    declining,
    roas_delta: delta,
    reason: declining
      ? `캠페인 7일 ROAS ${prevRoas.toFixed(2)} → ${nowRoas.toFixed(2)} (${(delta * 100).toFixed(1)}%)`
      : `캠페인 7일 ROAS 안정 (${(delta * 100).toFixed(1)}%)`,
  };
}
