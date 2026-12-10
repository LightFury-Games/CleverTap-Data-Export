# How the eCricket Realtime Report works

The generator reads saved Metabase questions, applies the report calculations, and creates a standalone HTML report. It can also print a PDF with every collapsible section expanded.

## Files in the template

| File | Purpose |
|---|---|
| `generate-realtime-report.mjs` | Accepts inputs, runs the queries, calculates metrics, and builds the HTML. |
| `ecricket-realtime-report-2026-11-19-to-26.html` | Supplies the stylesheet and cricket icons. The report body is built from fresh query results. |
| `export-report-pdf.mjs` | Prints a temporary copy with all collapsible sections open. |
| `README-realtime-report.md` | Covers setup, commands, and metric definitions. |

## 1. Inputs and output

Use Node.js 22 or later and set `METABASE_API_KEY` to an existing key with access to the source cards. The [README](README-realtime-report.md) includes a masked PowerShell prompt.

`main()` validates the inclusive date range, deduplicates app versions, and reads the report title. It can prompt for missing inputs when run interactively. This example creates one HTML and one expanded PDF for two app versions:

```powershell
node generate-realtime-report.mjs --start 2026-10-27 --end 2026-11-03 --version 9.12.0,9.12.1 --title "Closed Beta Batch 1 Performance" --out batch-1.html --pdf batch-1.pdf
```

Use fresh output filenames for each run.

## 2. Query collection

`collect()` reads the filter mappings from Realtime Dashboard 41 and executes the saved questions. It also queries Questions 157, 177, 188, and 291 directly. Query execution leaves the dashboard and questions intact.

All selected versions go to each source query that supports version filtering. The source then applies its own distinct-count rules. Scope varies by metric. Match activity, gameplay time, regular pack activity, highlights, and CCU apply to the date range across app versions. Session time, Welcome Packs, and Level Survival use the selected versions.

Query failures and truncated results appear in the partial-report banner. The generator stops if it receives no usable report data.

## 3. Metric calculations

| Section and source | How it works |
|---|---|
| User funnel · 145 | Main percentages use app launchers. Branch start rates use all match starters. The recorded-end rate in each branch uses starters in that mode. |
| Retention · 147, 185 | `weightedRetention()` weights each D1–D7 rate by eligible users and includes only cohorts with a fully observed checkpoint. Nov 19–26 can include Nov 19–25 cohorts for D1 and Nov 19–24 for D2. The first date’s cohort appears in a separate collapsible chart. A one-day report explains when D1 is observable. |
| Level Survival · 177 | Uses each user’s highest observed level-up during the report window. Shows cumulative counts at Levels 5, 10, 15, 20, 25, 30 and every higher five-level checkpoint covered by the result. Percentages use the Level 1 count. |
| Daily peak Multiplayer CCU · 157 | Queries each IST date directly and uses the largest `mp_ccu` in the returned 10-minute buckets. If buckets tie, it shows the latest time. Empty, invalid, or truncated results appear as unavailable. |
| Match activity and highlights · 139, 188 | Shows Overall, Multiplayer, and Single Player. The two total-time figures use whole hours. Both Gameplay Time and Playtime source labels are accepted. Highlights sum Single Player batting and bowling plus Multiplayer bowling. |
| Daily engagement · 221 | Two charts share one query. Session minutes per user use selected versions. Gameplay minutes per user use all versions. Daily figures are available in a collapsible table. |
| Pack activity · 184, 187, 291 | Regular pack charts show the top three and the remaining share. Welcome Pack shares divide each count by the sum of per-pack opener counts. A user can contribute to multiple packs. |
| Gameplay Health · 285–287 | Shows multiplayer match outcomes, matchmaking and network event counts, and unfinished sessions by mode and ruleset. Unfinished means no end was recorded by the cutoff. |

## 4. Rendering and export

`render()` builds the charts, tables, notes, and links using the query results and the design assets. It writes a self-contained HTML report with interactive details.

`exportPdf()` opens all `<details>` elements in a temporary HTML copy, then prints through a local Chromium browser. Reprinting an existing HTML file needs no Metabase connection:

```powershell
node export-report-pdf.mjs batch-1.html batch-1-expanded.pdf
```
