# Meta Ads Triage Template

> Kill / Trim / Protect / Promote creative lifecycle for Meta Ads campaigns. Open-source reference implementation.

<p>
  <a href="https://github.com/retention-corp/meta-ads-triage-template/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node >= 20">
</p>

Node.js scripts that run daily triage, tag-based performance digests, and walk-forward backtests on Meta Ads campaigns using the Graph API. Implements a 5-state creative lifecycle (Kill / Trim / Protect / Promote / Keep) with Blast Radius limits, Learning Phase auto-protection, and Blended Health safety net.

**Full framework writeup**: [Retention Blog — 메타 광고 소재 교체 의사결정 프레임워크](https://retn.kr/meta-ads-creative-decision-framework/) (publishes 2026-04-23)

---

## Why this exists

Most Meta Ads teams use one of three shutdown heuristics:

1. "No conversions in the last 3 days → OFF"
2. "Spent >5% of daily budget, ROAS < 40% → OFF"
3. "Frequency > 4 → OFF"

All three are statistically flawed because:

- **Time is not a statistical unit** — the same "3 days zero conversions" means different things depending on how much the creative has spent
- **"5% of budget"** is campaign-size dependent — the same ratio has different statistical weight in a 3M/day vs 10M/day campaign
- **OFF is not a binary decision** — killing an upper-funnel feeder creative based on direct CPA can collapse the entire funnel

This template replaces the above with:

- **Capital-exposure thresholds** keyed to your `TARGET_CPA`
- **A 5-state lifecycle** (Kill / Trim / Protect / Promote / Keep) that differentiates actions based on funnel role
- **Blast Radius** — no more than 20% of active creatives killed per day
- **Learning Phase detection** — auto-Protect during the 1-week learning window
- **Blended Health** — auto-downgrade kills when campaign-level ROAS is declining
- **A 6-step decision tree** for manual verification before any kill is executed

---

## Setup

```bash
git clone https://github.com/retention-corp/meta-ads-triage-template.git
cd meta-ads-triage-template
npm install    # no dependencies — just to create package-lock.json

# Configure environment
cp env.template .env
# edit .env to set META_ACCESS_TOKEN and CAMPAIGN_ID

# Load env (bash/zsh)
export $(grep -v '^#' .env | xargs)

# Daily triage report
npm run triage

# Weekly tag-based performance digest
npm run tag-digest

# Walk-forward backtest on historical data
npm run backtest -- --since 2026-01-01 --until 2026-04-21
```

### Getting a Meta Access Token

1. Go to <https://developers.facebook.com/tools/explorer/>
2. Select your app (create one under Business Manager if needed)
3. Add permissions: `ads_read`, `business_management`
4. Generate a long-lived System User token for production use (Graph API Explorer tokens expire in 1 hour)
5. Paste into `.env` as `META_ACCESS_TOKEN`

---

## The Framework (L0 – L10)

### L0. Target Economics — the only numbers you hardcode

```js
// scripts/lib/rules.mjs
export const ECONOMICS = {
  TARGET_CPA: 20000,       // your break-even CPA (from product economics)
  LTV_CAP_CPA: 25000,      // LTV ceiling
  SCALE_CPA: 16000,        // 20% headroom for scale candidates
  TARGET_ROAS: 1.0,
  SCALE_ROAS: 1.25,
};
```

Edit this for your product. Every threshold downstream is derived from `TARGET_CPA`.

### L1. Kill Switch — capital-exposure based, not time-based

| Condition (all AND) | Action |
|---|---|
| cum_spend ≥ 3×TARGET_CPA AND purchases = 0 | OFF |
| cum_spend ≥ 5×TARGET_CPA AND actual_CPA > 2×TARGET_CPA | OFF |
| cum_spend ≥ 5×TARGET_CPA AND ROAS < 0.40 | OFF |

**Incubation exemption**: ads with age &lt; 14 days OR cum_spend &lt; 5×TARGET_CPA bypass L1-2 and L1-3 (but still subject to L1-1 on pure zero-conversion waste).

### L2. Lookup Table — weekly review

```
                 Purchases
Spend          | 0    1    2    3-4  5+
---------------|-------------------------
< 40k          | P    P    P    O    O
40k - 60k      | P    O    K    K    K
60k - 100k     | OFF  O    K    K    S
100k - 200k    | OFF  OFF  O    K    S
200k - 400k    | OFF  OFF  OFF  O    K
400k+          | OFF  OFF  OFF  OFF  (CPA>2x→OFF)

P = Pending, O = Observe, K = Keep, S = Scale candidate
```

### L3. Fatigue Detection

Four signals tracked per individual ad (not campaign-level):

| Signal | Threshold |
|---|---|
| Recent 3-day CTR vs first 3-day CTR | −25% or worse |
| Weekly Frequency delta | +0.5 per week or more |
| CPM | +30% or more |
| Individual ad Frequency | > 3.0 |

2+ signals triggered → Refresh flag (not immediate OFF — schedule for the next creative briefing cycle).

### L4. Portfolio Rules

- Top-1 ad spend share > 50% → concentration risk flag
- ≥15 active ads AND ≥70% have ROAS < 0.8 → tail cleanup (kill bottom 5–8)
- < 8 active ads → creative supply shortage, trigger briefing

### L5. Incubation Window

- Age < 14 days OR spend < 5×TARGET_CPA → L1-2/L1-3 exempt
- Meta's Learning Phase takes ~7 days / 50 results to stabilize; killing during this window blocks learning paths

### L6. PA (Partnership Ads) Handling

Tag `creator_type = pa` for visibility. Don't split into separate ad sets without evidence — wait for 2 consecutive weeks where PA vs non-PA shows:
- ROAS gap ≥ 0.20, or
- Frequency growth 1.5× faster, or
- CPM gap ≥ 20%

### L7. Restart Rule

OFF'd ads re-enter a "review candidate" list 28 days after kill. Creative managers may re-promote up to 2 per week during the next brief.

### L8. Funnel Role Classification + Blast Radius

**Role classification:**
- 🎯 `direct-response`: purchase share ≥ 1%
- 🛡 `upper-funnel`: purchase share &lt; 1% AND (ATC share ≥ 15% OR VC share ≥ 15%)
- 🤝 `brand-assist`: view-through ROAS ≥ 2× click-through ROAS
- ❓ `unknown`: insufficient data

**Blast Radius:**
- Daily kill cap = 20% of active ads
- Kill priority: direct-response → unknown → brand-assist → upper-funnel
- Within same role: highest cum_spend first (biggest bleeders)
- Over-cap candidates → Deferred section (re-evaluate tomorrow)

**Guard Mode** (after any kill, monitor for 7 days):
- Weighted-avg CTR drop ≥ 15% vs baseline → rollback review
- Blended ROAS drop ≥ 10% → rollback review

### L9. Algorithm Mis-allocation Detection

Two patterns detected per ad:

(a) **Spend acceleration vs ROAS deceleration**
- spend_3d / (spend_7d × 3/7) > 1.5 AND roas_3d / roas_7d < 0.7
- Meaning: "Meta AI is dumping budget into a declining creative"

(b) **Day-1 decay with continued spend**
- roas_first3d / roas_3d ≥ 2.0 AND spend_3d > spend_first3d
- Meaning: "Day-1 peak has decayed but Meta AI still allocates based on old signal"

### L10. Lifecycle State Machine

Final output per ad:

| State | Trigger | Action |
|---|---|---|
| 🔴 Kill | (L1 OR L2=OFF) AND direct-response/unknown AND blended stable | OFF now, re-review in 28d |
| 🟠 Trim | (L1 OR L2=OFF) AND upper-funnel/brand-assist | Cut budget, move to exploration pool |
| 🛡 Protect | Learning / incubation / blended declining | Hold, review in 2-3d |
| 🚀 Promote | L2=Scale AND direct-response | Increase budget, review in 3d |
| 🟢 Keep | None of the above | Hold, review in 7d |

---

## Verification — 3-Gate Stack Before Production Rollout

Don't switch rules cold. Use these three gates:

### Gate A — Poisson False-Positive Check (30 min)

For each rule, compute the probability that a healthy creative (`CPA = TARGET_CPA`) is mistakenly killed.

Example: `spend ≥ 60k AND purchases = 0` rule with `TARGET_CPA = 20k`:
- Expected purchases = 60k / 20k = 3
- P(0 observations | λ=3) = exp(−3) ≈ 5% — safe

**Pass criteria**: average false-positive rate < 10%, 2×-underperforming detection rate > 60% over 8-week repeated application.

### Gate B — Walk-Forward Backtest (1 day)

Run `npm run backtest` with a `--since` date covering your campaign history. The script:

1. Pulls weekly ad-level insights via Meta Graph API
2. For each week t, applies L1/L2 rules to cumulative metrics through t−1
3. Logs OFF decisions, then compares to actual post-OFF performance
4. Estimates savings (conservatively assumes no budget reallocation)
5. Counts false positives (ads OFF'd that later recovered to ROAS ≥ 1.0)

**Pass criteria**: meaningful savings (15%+ of campaign spend recovered) AND false positives ≤ 2.

### Gate C — Shadow-Mode Pilot (2 weeks live)

Run `npm run triage` daily. Operators keep making decisions the old way. Compare agreement rate.

- ≥ 80% → full rollout
- 60–80% → analyze 5 divergent cases, tune, re-pilot for 1 week
- &lt; 60% → framework redesign

**Safety check**: if campaign weekly ROAS drops ≥ 10% below baseline during pilot, abort immediately.

---

## Repository Structure

```
.
├── scripts/
│   ├── lib/
│   │   ├── meta-graph.mjs    # Meta Graph API client (getInsights, listAds, etc.)
│   │   ├── rules.mjs         # L0–L10 rules (all pure functions)
│   │   └── tag-parser.mjs    # Creative naming → tag map
│   ├── meta-ads-triage.mjs   # Daily triage (npm run triage)
│   ├── meta-ads-tag.mjs      # Tag digest (npm run tag-digest)
│   └── meta-ads-backtest.mjs # Walk-forward simulation (npm run backtest)
├── examples/
│   └── creative-tag-map.example.json   # Prefix → tag mapping
├── reports/                  # Generated markdown + CSV outputs
├── env.template              # Copy to .env
├── package.json
├── LICENSE                   # MIT
└── README.md
```

---

## Customizing for Your Campaigns

1. **Update `scripts/lib/rules.mjs` constant `ECONOMICS`** with your Target CPA and LTV
2. **Copy `examples/creative-tag-map.example.json`** to `.claude/creative-tag-map.json` (or edit path in `scripts/lib/tag-parser.mjs`)
3. **Map your naming convention** — e.g. `YYMMDD-angle-creator` — into `prefix_to_tags` and `handle_overrides` in the tag map
4. **Run `npm run backtest`** on 4–6 months of history to tune thresholds before production use

---

## References

- [Meta: About the Learning Phase](https://www.facebook.com/business/help/112167992830700)
- [Meta: Significant Edits and Learning Phase](https://www.facebook.com/business/help/316478108955072)
- [Meta: Best Practices for Ads Delivery](https://www.facebook.com/business/help/950694752295474)
- [Meta: Incrementality Tests](https://www.facebook.com/business/help/974558639546165)
- [RevenueCat: High-Velocity Creative Testing Framework](https://www.revenuecat.com/blog/growth/high-velocity-creative-testing-framework-apps-meta/) — BAU vs Testing pool inspiration
- [RevenueCat: Meta Ads in 2025](https://www.revenuecat.com/blog/growth/meta-ads-in-2025-tips-for-apps/) — AEM, big-swing testing, placement matching
- [Jon Loomer: Effective Meta Advertising Metrics](https://www.jonloomer.com/effective-meta-advertising-key-metrics-simplified/)

---

## License

MIT © [Retention Corp.](https://retn.kr)

## Contact

- Web: [retn.kr](https://retn.kr)
- 30-min consultation: [tidycal.com/simgyusup/30m](https://tidycal.com/simgyusup/30m)
