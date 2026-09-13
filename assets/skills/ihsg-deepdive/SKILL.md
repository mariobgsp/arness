---
name: ihsg-deepdive
description: Deep-dive technical analysis of ONE specific IDX/IHSG stock with entry, stop, and take-profit levels.
trigger: analyze a single Indonesian stock in depth, buy or avoid one ticker
---

# IHSG Deepdive (single stock)

Reuses the ihsg-screener tool in the user's trading workspace (`ihsg-screener/ihsg_screener.py`)
(stdlib-only, keyless Yahoo Finance `*.JK` data). For lists of tickers use `ihsg-screener` instead —
this skill is strictly one ticker at a time.

## Commands (run from that directory)

```bash
mkdir -p .result
python3 ihsg_screener.py deepdive -s BBCA > .result/deep_BBCA.json
```

One command returns everything: all 4 screener scores + `evidence`, the entry/stop/TP plan,
a `crosses` block (RSI/MACD/Stochastic golden/death cross + zone at the cross — same reading
rules as `ihsg-screener`), and a `perf` block (trailing returns, drawdown position, regime
occupancy). For the multi-horizon summary (5d→5y ret/pos/CAGR per window) run `bigpic` on a
one-ticker file instead. Default `--range 1y`
so the 3m/6m base windows (66/132 bars) and 6m returns resolve; pass `--range 6mo` only if 1y
fetch fails. Ticker may be `BBCA` or `BBCA.JK` (suffix auto-added). If the output has an `error`
(e.g. fresh IPO, <60 bars), report it and stop — no verdict possible.

## Agent workflow

1. Confirm the ticker. Run both commands. Read the `evidence` JSON from each CSV
   (6mo is primary; 1y only upgrades/downgrades the `base` read).
2. Report in this shape:
   - **Snapshot:** close, entry, stop, TP1 (1R), TP2 (2R), risk% (stop distance — never size the position).
   - **Last performance** (from `perf`, as %): 1w / 1m / 3m / 6m returns, distance to 120d high/low,
     `atr_pct` (daily wiggle), `vol_5_20x` (>1.3 = attention building). Read it as momentum context:
     6m negative but 1m/3m positive = recovery; positive but far below 120d high = overhead supply.
   - **Regime behavior** — which state the stock is in now and how it acts there:
     - *Pullback state:* `pullback_ev` — `trend` true + `depth_atr` = how deep this dip is (shallow <1.5,
       deep >2.5 ATR); `resume` true = buyers already stepping back in, false = still falling, wait.
     - *Sideways state:* `base_ev` — `window` = how long it has based; `box_atr ≤ 4` + `accumulation`
       = institutional-style basing (constructive), without `accumulation` = dead money, don't wait in it.
     - *Breakout state:* `breakout_ev` — fresh break (`extended` false, `vol_x ≥ 1.3`) = momentum intact;
       `extended` true = chasing, expect a pullback first — say so and point at the pullback trigger instead.
     - *VWAP check* (`vwap20`, `vwap20_dist_pct`): above 20d VWAP = buyers paying up, bid intact;
       below = distribution, expect rallies to stall at VWAP. Distance beyond ~2× `atr_pct` = extended,
       prefer waiting for a VWAP retest over chasing.
     - Back it with `above_ema50_60d` (e.g. 51/60 = lives above trend vs 10/60 = chronic laggard).
   - **One evidence line per screener**, same reading rules as `ihsg-screener`.
3. Give exactly one verdict:
   - **Actionable setup** — a screener scores ≥60 AND its trigger is live (`resume` true /
     fresh break not `extended` / reversal confluence / base `accumulation`). Name the trigger, the
     entry, and the invalidation (stop).
   - **Watchlist** — score 40–59 or gates partially met. State precisely which trigger is missing
     and what price/action would complete it.
   - **No setup** — score <40 or gates failed. State the single biggest reason (e.g. "no trend",
     "breakout extended 3.1 ATR — chasing").
4. Never present scores without the evidence lines. Never recommend position size. Not financial advice.

## Limits (tell the user when relevant)

- Same data ceilings as `ihsg-screener`: Yahoo mixes adjusted closes with unadjusted OHL —
  distrust ATR spikes around ex-div/split days. Daily bars only, no intraday.
- Screeners encode published rules (Turtle/Donchian, Wilder, Chaikin, Darvas), not a profit guarantee.
