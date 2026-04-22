#!/usr/bin/env node
import process from 'node:process';

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v20.0';
const BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

export function requireToken() {
  const t = process.env.META_ACCESS_TOKEN;
  if (!t) {
    throw new Error(
      [
        'META_ACCESS_TOKEN 환경변수가 없습니다.',
        '발급 방법: https://developers.facebook.com/tools/explorer/ 에서 Meta Business System User Token 생성 (ads_read, business_management 권한).',
        '설정: `export META_ACCESS_TOKEN="..."` 또는 프로젝트 루트 `.env`에 저장 후 `direnv allow` 또는 `export $(grep -v "^#" .env | xargs)` 사용.',
      ].join('\n')
    );
  }
  return t;
}

async function graphGet(pathAndQuery) {
  const token = requireToken();
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = `${BASE}/${pathAndQuery}${sep}access_token=${encodeURIComponent(token)}`;
  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok || body.error) {
    const msg = body?.error?.message || res.statusText;
    throw new Error(`Meta Graph 호출 실패: ${msg} (url=${pathAndQuery})`);
  }
  return body;
}

/**
 * Campaign/Ad/Adset/Account insights.
 * @param {string} objectId
 * @param {object} opts
 * @param {'campaign'|'ad'|'adset'|'account'} opts.level
 * @param {string|{since:string,until:string}} opts.timeRange preset or {since,until}
 * @param {number} [opts.timeIncrement] 1 for daily, 7 for weekly, etc.
 * @param {number} [opts.limit]
 * @param {string[]} [opts.attributionWindows] e.g. ['1d_click','7d_click','1d_view','7d_view']
 *   When set, `actions`/`action_values` include per-window entries (1d_view purchase 별도 추적 가능).
 */
export async function getInsights(objectId, opts) {
  const fields = [
    'ad_id',
    'ad_name',
    'adset_id',
    'campaign_id',
    'impressions',
    'clicks',
    'spend',
    'ctr',
    'cpm',
    'frequency',
    'reach',
    'actions',
    'action_values',
    'date_start',
    'date_stop',
  ].join(',');

  const params = [
    `level=${opts.level}`,
    `fields=${fields}`,
    `limit=${opts.limit || 500}`,
  ];
  if (typeof opts.timeRange === 'string') {
    params.push(`date_preset=${opts.timeRange}`);
  } else {
    params.push(`time_range=${encodeURIComponent(JSON.stringify(opts.timeRange))}`);
  }
  if (opts.timeIncrement) params.push(`time_increment=${opts.timeIncrement}`);
  if (opts.attributionWindows && opts.attributionWindows.length > 0) {
    params.push(`action_attribution_windows=${encodeURIComponent(JSON.stringify(opts.attributionWindows))}`);
  }

  const all = [];
  let url = `${objectId}/insights?${params.join('&')}`;
  for (let page = 0; page < 30; page += 1) {
    const body = await graphGet(url);
    all.push(...(body.data || []));
    const next = body?.paging?.next;
    if (!next) break;
    url = next.replace(/^https?:\/\/[^/]+\/[^/]+\//, '');
  }
  return all;
}

/** List ads (name, status, created_time, effective_status) for a campaign. */
export async function listAds(campaignId, { limit = 500 } = {}) {
  const fields = ['id', 'name', 'status', 'effective_status', 'created_time', 'adset_id'].join(',');
  const all = [];
  let url = `${campaignId}/ads?fields=${fields}&limit=${limit}`;
  for (let page = 0; page < 10; page += 1) {
    const body = await graphGet(url);
    all.push(...(body.data || []));
    const next = body?.paging?.next;
    if (!next) break;
    url = next.replace(/^https?:\/\/[^/]+\/[^/]+\//, '');
  }
  return all;
}

/**
 * Flatten actions[*] + action_values[*] into scalar fields.
 * action_attribution_windows가 요청된 경우, 각 action 객체에 `1d_view`, `7d_click` 같은 윈도우별 키가 포함된다.
 */
export function summarizeInsight(row) {
  const spend = Number(row.spend || 0);
  const clicks = Number(row.clicks || 0);
  const impressions = Number(row.impressions || 0);
  const frequency = Number(row.frequency || 0);
  const cpm = Number(row.cpm || 0);
  const ctr = Number(row.ctr || 0);

  let purchases = 0;
  let revenue = 0;
  let add_to_cart = 0;
  let view_content = 0;
  let initiate_checkout = 0;
  // View-through: 1d_view 창에만 잡힌 purchase (click 없이 본 것만으로 구매)
  let purchases_vt = 0;
  let revenue_vt = 0;
  // Click-through: 7d_click 창
  let purchases_ct = 0;
  let revenue_ct = 0;

  for (const a of row.actions || []) {
    const v = Number(a.value || 0);
    switch (a.action_type) {
      case 'purchase': purchases += v; break;
      case 'add_to_cart': add_to_cart += v; break;
      case 'view_content': view_content += v; break;
      case 'initiate_checkout': initiate_checkout += v; break;
    }
    // window-specific (요청된 경우에만 존재)
    if (a.action_type === 'purchase') {
      if (a['1d_view'] != null) purchases_vt += Number(a['1d_view']);
      if (a['7d_view'] != null) purchases_vt += Number(a['7d_view']);
      if (a['1d_click'] != null) purchases_ct += Number(a['1d_click']);
      if (a['7d_click'] != null) purchases_ct += Number(a['7d_click']);
    }
  }
  for (const a of row.action_values || []) {
    if (a.action_type !== 'purchase') continue;
    revenue += Number(a.value || 0);
    if (a['1d_view'] != null) revenue_vt += Number(a['1d_view']);
    if (a['7d_view'] != null) revenue_vt += Number(a['7d_view']);
    if (a['1d_click'] != null) revenue_ct += Number(a['1d_click']);
    if (a['7d_click'] != null) revenue_ct += Number(a['7d_click']);
  }

  const cpa = purchases > 0 ? spend / purchases : null;
  const roas = spend > 0 ? revenue / spend : 0;
  const roas_vt = spend > 0 ? revenue_vt / spend : 0;
  const roas_ct = spend > 0 ? revenue_ct / spend : 0;
  // VT/CT 비율: view-through가 click-through 대비 얼마나 큰지 (L8 brand-assist 판정에 사용)
  const view_through_ratio = roas_ct > 0 ? roas_vt / roas_ct : 0;

  return {
    ad_id: row.ad_id,
    ad_name: row.ad_name,
    date_start: row.date_start,
    date_stop: row.date_stop,
    spend,
    clicks,
    impressions,
    frequency,
    cpm,
    ctr,
    purchases,
    revenue,
    cpa,
    roas,
    // Funnel events
    add_to_cart,
    view_content,
    initiate_checkout,
    // View-through 분리 (attribution windows 요청 시에만 의미 있음)
    purchases_vt,
    purchases_ct,
    revenue_vt,
    revenue_ct,
    roas_vt,
    roas_ct,
    view_through_ratio,
  };
}

/**
 * 캠페인 전체 합계를 내어 개별 소재의 share(점유율)를 계산할 기준을 만든다.
 * @param {Array} summaries - summarizeInsight 결과 배열
 * @returns {{purchases, add_to_cart, view_content, initiate_checkout}}
 */
export function campaignTotals(summaries) {
  const totals = { purchases: 0, add_to_cart: 0, view_content: 0, initiate_checkout: 0 };
  for (const s of summaries) {
    totals.purchases += s.purchases;
    totals.add_to_cart += s.add_to_cart;
    totals.view_content += s.view_content;
    totals.initiate_checkout += s.initiate_checkout;
  }
  return totals;
}

/**
 * 소재별 share 부여. L8 classifyFunnelRole의 입력 포맷.
 * @param {object} summary - summarizeInsight 결과
 * @param {object} totals - campaignTotals 결과
 */
export function withShares(summary, totals) {
  const div = (a, b) => (b > 0 ? a / b : 0);
  return {
    purchase_share: div(summary.purchases, totals.purchases),
    atc_share: div(summary.add_to_cart, totals.add_to_cart),
    vc_share: div(summary.view_content, totals.view_content),
    ic_share: div(summary.initiate_checkout, totals.initiate_checkout),
    view_through_ratio: summary.view_through_ratio || 0,
  };
}
