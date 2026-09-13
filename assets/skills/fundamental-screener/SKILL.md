---
name: fundamental-screener
description: Screen IDX/IHSG stocks for healthy-but-underappreciated value setups with Graham re-rating upside (P/E, PBV, ROE, DER, growth, margins).
trigger: undervalued stocks, fundamental screens, profitable companies in a downtrend, multi-horizon value holds, AI-theme-tagged value names
---

# Fundamental Screener (value + neglect)

Stdlib-only Python tool. No installs. Yahoo `quoteSummary` (cookie+crumb handshake) for
fundamentals + Yahoo chart API for price history, `*.JK` tickers.
Tool lives in the user's trading workspace (`ihsg-screener/funda_screener.py`).

## Commands (run from that directory)

```bash
mkdir -p .result
python3 funda_screener.py demo                                              # self-check, no network — run first if tool was edited
python3 funda_screener.py funda -t .result/tickers.txt --min-score 60 -o .result/funda.csv
python3 funda_screener.py funda -t .result/tickers.txt --theme 'AI:GOTO,TLKM' --min-score 50
```

All outputs go to `.result/` (gitignored). `--range` default `1y` (neglect needs 60+ bars).
`--workers` default 4 — funda calls throttle harder than chart calls, do not raise it.
`--theme 'TAG:T1,T2;TAG2:T3'` is a MANUAL catalyst tag (+5, recorded in `theme`): the tool
cannot see sentiment or product futures, so the tag is your thesis, not its finding.

## Agent workflow

1. Confirm scope: min score (default 60), ticker set, any manual `--theme` tags + why.
2. Run `funda`. Hits ranked by `funda` score in the CSV.
3. Report hits as a table: ticker, funda score, price, P/E, PBV, `upside_pct` (Graham),
   `horizon`, theme. One evidence line per hit (e.g. "funda 72: upside +68% Graham,
   ROE 21%, DER 0.4, PEG 1.7, -23% off 1y high + accumulating").
4. Cross-check with `ihsg-screener`: a funda hit WITH a technical trigger (pullback
   `resume`, fresh non-extended breakout, base `accumulation`) is the real setup —
   funda alone is a watchlist, say so.
5. Never present scores without the evidence line. Never recommend position size.
   Suggested `horizon` is holding-period fit (`3m-6m`/`6m-1y`/`1y-3y`), not a promise.

## Score reading

- `value` (35): Graham-number upside (`sqrt(22.5·EPS·BVPS)` vs price). Gate: upside <30%
  caps total at 40 — no re-rating case, no high score, regardless of quality.
- `quality` (25): positive margins + ROE tiers (≥15% full) + DER<1. Banks skip DER
  (`bank: true` from sector) — leverage is their business.
- `growth` (20): earnings + revenue momentum; `peg` prefers Yahoo's own ratio.
- `neglect` (20): drawdown off 1y high (≥20% full) + CMF>0 or rising OBV while down
  = small/early accumulation, the "underappreciated" leg.
- `upside_pct: null` = negative/missing EPS or book → Graham undefined, gated at 40.

## Limits (tell the user when relevant)

- Fundamentals are point-in-time trailing prints, not forward estimates — no analyst
  targets, no quarter timing, no sentiment. Theme tags are manual for this reason.
- Yahoo fields vary per ticker (DER often missing for banks — that's why the bank
  branch exists). On 401/429 the tool backoffs and writes `error` rows: retry later
  with `--workers 4`, don't force it.
- Needs ≥60 daily bars; fresh IPOs return error rows and are skipped.
- Screens encode value/quality rules (Graham, Piotroski-lite, GARP), not a profit
  guarantee. Not financial advice.
