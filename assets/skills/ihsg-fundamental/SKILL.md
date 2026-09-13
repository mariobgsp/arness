---
name: ihsg-fundamental
description: Fundamental analysis of ONE specific IDX/IHSG stock from its official filings plus news overlay, with a stance of solid, mixed, or fragile.
trigger: stock fundamentals, financial health, earnings, fundamentally sound ticker
---

# IHSG Fundamental (single stock)

Uses the idx-disclosure tool in the user's trading workspace (`idx-disclosure/idx_fetch.py`,
official IDX filings, stdlib-only) and the news tool (`idx-news/stock_news.py`).
For the technical side of the same ticker, pair with `ihsg-deepdive`.

## Commands (run from those directories)

```bash
cd <idx-disclosure dir> && mkdir -p .result
python3 idx_fetch.py laporan -s BBCA --download .result/
python3 idx_fetch.py baca -f .result/BBCA_*_FinancialStatement-*.xlsx --rows 60
cd <idx-news dir> && python3 stock_news.py news -s BBCA --limit 15
```

`laporan` auto-resolves the latest report when `-y/-p` are omitted. If the output has an `error`
or no report is found (e.g. fresh IPO), report that and stop — no stance possible.

## Agent workflow

1. Confirm the ticker. Fetch the latest laporan, dump the xlsx, fetch news.
2. Report in this shape:
   - **Snapshot:** report period + the headline figures from the dump (labels are bilingual —
     `Laba Bersih`/`Net profit`, `Pendapatan`/`Revenue`, `Total Aset`/`Assets`, `Ekuitas`/`Equity`),
     current vs prior-period columns side by side. Note: date cells sometimes render as Excel
     serials (days since 1899-12-30; unix days = serial − 25569).
   - **Growth read:** compare current vs prior period (revenue trend, net-profit margin direction,
     equity growth). Never annualize an interim (TW1–TW3) period silently — compare TW-to-TW or
     say the comparison is partial.
   - **News overlay:** tilt from `stock_news` plus the 2–3 stories that actually touch fundamentals
     (earnings, dividends, corporate actions, regulatory hits). Ignore price-chatter stories.
   - **Exactly one stance:**
     - **Solid** — growing revenue + stable/expanding margin + growing equity, news neutral-to-positive.
     - **Mixed** — figures conflict (e.g. revenue up but margin compressing) or news overhang.
       State the single metric to watch next quarter.
     - **Fragile** — shrinking business, losses, or equity erosion. State the biggest risk plainly.
3. Never present figures without their period. Never recommend position size. Not financial advice.

## Limits (tell the user when relevant)

- One report = one snapshot; trend claims need ≥2 periods (pull the prior-year `audit` report for that).
- Bank/insurer statements (like BBCA) have industry-specific line items — read their labels literally,
  don't force a generic template onto them.
