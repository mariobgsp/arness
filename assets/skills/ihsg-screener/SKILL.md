---
name: ihsg-screener
description: Screen IDX/IHSG stocks with 4 quant screeners plus ATR entry/stop/take-profit plans, indicator cross panel, and a multi-horizon big-picture summary.
trigger: screen Indonesian stocks, pullbacks, breakouts, reversals, bandar accumulation, indicator crosses, multi-timeframe returns, rank IDX tickers to buy
---

# IHSG Screener

Stdlib-only Python tool. No installs. Keyless Yahoo Finance data for `*.JK` tickers.
Tool lives in the user's trading workspace (`ihsg-screener/ihsg_screener.py`).

## Commands (run from that directory)

```bash
mkdir -p .result
python3 ihsg_screener.py demo                                                   # self-check, no network — run first if tool was edited
python3 ihsg_screener.py sample-tickers -o .result/tickers.txt                # 20 liquid names
python3 ihsg_screener.py screen -t .result/tickers.txt --screen all --min-score 60 -o .result/results.csv
python3 ihsg_screener.py screen -t .result/tickers.txt --screen pullback --min-score 70 --range 1y
python3 ihsg_screener.py bigpic -t .result/tickers.txt --range 5y -o .result/bigpic.csv  # multi-horizon summary
```

All outputs go to `.result/` (gitignored).

`--screen`: `all` or comma list of `pullback,breakout,reversal,base`. `--range`: `6mo` default
(`1y` for 3m/6m base windows — they need 66/132 bars). Tickers file: one code per line,
`BBCA` or `BBCA.JK` (suffix auto-added). Full ~1000-stock IHSG: paste IDX list into the
tickers file; keep `--workers <= 8` (Yahoo throttles bursts; ~5–10 min per 1000).

## Agent workflow

1. Confirm scope: which screener(s), min score (default 60; 70+ strict, 80+ rare), ticker set.
2. Run `screen`. Hits are ranked by `best` (max of the 4 scores) in the CSV.
3. Report hits as a table: ticker, best score, firing screener(s), close, entry, stop,
   TP1 (1R), TP2 (2R), risk%. Summarize the `evidence` JSON per hit in one line
   (e.g. "pullback 80: trend ✓, depth 1.8 ATR, RSI 52, resume ✓").
4. Every screen row also carries a cross panel: `rsi_x`, `macd_x`, `stoch_x` (full detail in
   `crosses` inside the evidence JSON). Label shape is `golden@3_oversold` = bullish cross
   3 bars ago in the oversold zone; `death@5_neutral`; `none_neutral` = no cross in 60 bars
   ("not yet" — quote the current fast/signal values instead). Zones are read AT the cross:
   RSI oversold<30/overbought>70, Stochastic oversold<20/overbought>80, MACD below_zero/above_zero.
   A golden cross in oversold/below-zero = early turn; in overbought/above-zero = late momentum.
   Report the three labels alongside each hit — one phrase each, no chart needed.
5. For the bigger picture across timeframes, run `bigpic` (one 5y fetch per ticker, pure
   trailing-window slices, no extra cost). Horizons: 5d/10d/20d/30d/60d/90d/6mo/1y/3y/5y
   (12mo == 1y, not listed twice). Per horizon: `ret_%`, `pos_%` (100 = at window high),
   `dd_%` from window high, `cagr_%` on 3y/5y — plus row `summary` (best/worst horizon,
   `green` like 8/8 windows positive). Read it as alignment check: green across short AND
   long horizons = trend agreement; short green / long red = counter-trend bounce, size down.
6. Never present raw scores without the evidence line. Never recommend position size —
   report `risk_pct` (stop distance) and let the user size.
7. For single-stock verdicts with trailing performance, regime behavior, and 20d VWAP, use `ihsg-deepdive` instead.

## Cross + big-picture reading (also in every `screen` row)

- `rsi_x` / `macd_x` / `stoch_x`: `golden@N_zone` (bullish cross N bars ago), `death@N_zone`,
  or `none_zone` (no cross in 60 bars). Zones at the cross: RSI oversold<30/overbought>70;
  Stoch oversold<20/overbought>80; MACD below_zero/at_zero/above_zero.
- `bigpic` CSV (`-o .result/bigpic.csv`): per-horizon `ret_%`/`pos_%`/`dd_%` (+`cagr_%` on 3y/5y)
  and row `summary` (`best`/`worst`/`green`). Short+long horizons green = agreement; short green
  against long red = counter-trend bounce.

## Score reading

- `pullback_ev`: `trend` must be true; `depth_atr` 0.5–4; `rsi` 35–62; `resume` true = entry trigger active.
- `breakout_ev`: `level` = Donchian-20 line; needs `vol_x ≥ 1.3`, `atr_ratio > 1`; `extended: true` = chasing, skip.
- `reversal_ev`: needs `downtrend` + (`bull_div` or oversold+`macd_turn`); `candle` hammer/engulf adds confluence.
- `base_ev`: `window` = best of 1w/3w/1m/3m/6m; `box_atr ≤ 4` + `accumulation: true` (CMF>0 or OBV rising while flat) = institutional-style basing.

## Limits (tell the user when relevant)

- Screeners encode published rules (Turtle/Donchian, Wilder, Chaikin, Darvas), not a profit guarantee. Not financial advice.
- Yahoo mixes dividend-adjusted closes with unadjusted OHL — distrust ATR spikes around ex-div/split days.
- Needs ≥60 daily bars per ticker; fresh IPOs return an error row and are skipped.
