# eCricket Realtime Report generator

Keep these three files together:

- `generate-realtime-report.mjs` runs the saved Metabase cards and builds the HTML.
- `export-report-pdf.mjs` prints HTML with every collapsible section expanded.
- `ecricket-realtime-report-2026-11-19-to-26.html` provides the design and cricket icons. Its example numbers are not carried into generated reports.

## Run

Use Node.js 22 or later. Set `METABASE_API_KEY` in your environment using an existing Metabase API key with permission to run Dashboard 41 and saved questions 157, 177, 188 and 291. In PowerShell 7, you can enter it without displaying the key:

```powershell
$env:METABASE_API_KEY = Read-Host 'Metabase API key' -MaskInput
```

From the folder containing the files:

```powershell
node generate-realtime-report.mjs --start 2026-11-05 --end 2026-11-12 --version 9.13.3 --title "Closed Beta Batch 2 Performance"
```

For one report combining multiple app versions, pass a comma-separated list or repeat `--version`:

```powershell
node generate-realtime-report.mjs --start 2026-10-27 --end 2026-11-03 --version 9.12.0 --version 9.12.1
```

Run `node generate-realtime-report.mjs` to enter the dates, app versions, and report title interactively. Press Enter at the title prompt to use “Realtime performance report”, which is also the default for unattended runs. The title appears in the report and its document metadata. Use `--out report.html` to choose an output filename and `--pdf report.pdf` to also print an expanded PDF. Pick new output names when rerunning the same date range. The default Metabase server is LightFury’s instance. Set `METABASE_URL` only if you intend to use another compatible HTTPS instance with its own key.

## Export existing HTML

```powershell
node export-report-pdf.mjs ecricket-realtime-report-2026-11-19-to-26.html my-expanded-report.pdf
```

PDF output requires Chrome, Edge, or Chromium. If the script cannot find it, set `REPORT_CHROMIUM` to the full path to the executable. The HTML file stays collapsible and unchanged.

## Scope and calculations

Queries run against Dashboard 41 and saved questions 157, 177, 188 and 291. The script applies the saved filter mappings without saving changes to Metabase. Card Pack Activity (184 and 187) and Match Highlights (188) apply to the selected dates across app versions. Level Survival Curve (177) and Welcome Pack (291) receive the date and app-version parameters. Weighted retention uses the dashboard’s rounded percentages and cohort sizes and drops incomplete checkpoint days. The two daily time charts share one query, and the ruleset tables use the combined match completion card grouped by game mode. Failed cards appear in the partial report banner. The terminal identifies the query and distinguishes a Metabase timeout when the response provides that detail.

Daily peak Multiplayer CCU queries saved Question 157 once per IST date with its `ccu_date` filter. The report uses the largest `mp_ccu` across all returned 10-minute buckets and shows that bucket’s IST time. If several buckets tie, the chart shows the latest one. Question 157 counts distinct multiplayer players observed in match events across all app versions. Empty, truncated, or invalid results are marked unavailable for the affected date.

Level survival reports users who reached at least each checkpoint from Level 5 through Level 30 and every five levels above 30 covered by the results. Percentages use the Level 1 total. Question 177 deduplicates active users by email and uses each user’s highest level-up observed within the selected dates and versions. Users without an observed level-up are counted at Level 1.

Match Stats cards 139 and 221 apply the version filter to app session metrics. Match counts, completion rates, and gameplay time from those two cards use the date range across versions. Version-filtered match outcomes come from Gameplay Health. For combined reports, the script sends all selected versions to each applicable query before Metabase counts users, events, or player sessions. Date-only cards run once per applicable date range or day.
