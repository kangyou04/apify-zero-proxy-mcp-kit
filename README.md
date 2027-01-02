# Zero-Proxy MCP Servers & Ready-to-Import n8n Templates (`kangyou04`)

Ready-to-import **n8n workflow JSON templates** and **Streamable HTTP MCP server configs** for 5 lightweight, zero-proxy Apify Actors running in **256 MB containers** with daily automated live healthchecks.

## Choose a starting point

Open an Actor below and copy its small JSON example. The hosted run works without n8n or Slack. Connect the services used by your chosen workflow before enabling a schedule.

- [Track new federal bids and past awards](https://apify.com/kangyou04/apify-sam-tenders-mcp) · solicitationNumber, responseDate, awardBenchmarkSummary
- [Compare Shopify app prices and merchant complaints](https://apify.com/kangyou04/apify-shopify-apps-mcp) · handle, pricingSummary, extractedReviewCount
- [Find open jobs by company and department](https://apify.com/kangyou04/apify-ats-hiring-intent-mcp) · companyName, title, departmentCategory, jobUrl
- [Investigate iOS release complaints](https://apify.com/kangyou04/apify-appstore-intelligence-mcp) · appId, name, version, extractedReviewCount
- [Compare Android app installs and ratings](https://apify.com/kangyou04/apify-google-play-mcp) · appId, title, exactInstalls, reviewCountExtracted

> **Authentication:** All Apify REST API calls and remote MCP endpoints use standard **`Authorization: Bearer <YOUR_APIFY_TOKEN>`** headers (never URL query parameters). Free Apify accounts include sample caps and deduct Pay-Per-Event charges from Apify's monthly included credit. The start event costs `$0.00005` at 256 MB. Job fees are zero for empty job lists, but optional company summaries may still incur charges.

---

## 1. Live Hosted MCP Servers (Apify Store + Streamable HTTP `/mcp`)

| # | MCP Server | Apify Store Listing | Remote MCP Endpoint (`/mcp`) | Core Tools |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **US Federal Tenders & Awards MCP** | https://apify.com/kangyou04/apify-sam-tenders-mcp | `https://kangyou04--apify-sam-tenders-mcp.apify.actor/mcp` | `search_federal_tenders`, `get_tender_details`, `get_agency_award_benchmark` |
| 2 | **Shopify App Store Intelligence & Reviews MCP** | https://apify.com/kangyou04/apify-shopify-apps-mcp | `https://kangyou04--apify-shopify-apps-mcp.apify.actor/mcp` | `search_shopify_apps`, `get_shopify_app_details`, `get_shopify_app_reviews` |
| 3 | **AI & Tech Startup Hiring Intent MCP** | https://apify.com/kangyou04/apify-ats-hiring-intent-mcp | `https://kangyou04--apify-ats-hiring-intent-mcp.apify.actor/mcp` | `search_startup_jobs`, `get_company_hiring_intent`, `list_verified_company_presets` |
| 4 | **Apple App Store Intelligence, Charts & Reviews MCP** | https://apify.com/kangyou04/apify-appstore-intelligence-mcp | `https://kangyou04--apify-appstore-intelligence-mcp.apify.actor/mcp` | `search_app_store`, `get_top_charts`, `get_app_details`, `get_app_reviews` |
| 5 | **Google Play Store Intelligence, Charts & Reviews MCP** | https://apify.com/kangyou04/apify-google-play-mcp | `https://kangyou04--apify-google-play-mcp.apify.actor/mcp` | `search_play_apps`, `get_play_top_charts`, `get_play_app_details`, `get_play_app_reviews` |

---

## 2. Ready-to-Import n8n Workflow Templates (Header Auth · Zero Secrets in JSON)

1. Import any JSON file below via **n8n → Import from File**.
2. In n8n, create one **Header Auth** credential:
   - **Name**: `Authorization`
   - **Value**: `Bearer <YOUR_APIFY_TOKEN>`
3. Select that credential in each Apify HTTP Request node (no API keys or credential IDs are bundled in these JSON files).

- `n8n-templates/1-sam-federal-tenders-daily-alert.json` — Daily SAM.gov NAICS tenders + USASpending 12-month award benchmarks (formats Slack/Email-ready alert messages; attach your Slack or Email node downstream)
- `n8n-templates/2-shopify-1star-competitor-painpoints.json` — Weekly Shopify competitor pricing tiers & verified 1-star merchant churn triggers
- `n8n-templates/3-ai-startup-hiring-intent-clay-slack.json` — Daily Greenhouse + Ashby hiring velocity & department expansion feed *(note: `includeIntentSummary: true` bills `$0.005`/company with active openings and writes summaries to Apify `OUTPUT_SUMMARY` even if department/keyword filters match 0 rows; set `false` for filtered job rows only)*
- `n8n-templates/4-cross-platform-ios-android-1star-churn-radar.json` — Deduplicated, state-tracked parallel iOS + Android verified 1-star bug & churn radar (composite dedupe keys, legacy sheet compatibility, Google Sheets-persisted 6-state lifecycle `pending -> dispatching -> sent | alert_failed | alert_ambiguous | alert_config_error`, Sheet-cached AI summaries with zero reliance on `workflowStaticData`)
- `n8n-templates/5-daily-ios-android-top-charts-aso-tracker.json` — Daily iOS + Android Top Free charts, Android exact install counts & developer emails *(requests `maxApps: 20` on both stores; on Apify Free plans, sample caps are 15 iOS / 10 Android apps)*

> **Template #4 Concurrency, Cache Scope, Slack Error Policy & Sheet Schema (No External DB):**
> - **Deployment order** — Update both Apple and Google Play Actors before importing template 4. This template requests approved rows in OUTPUT_SUMMARY with includeReviewRowsInSummary enabled. Regular Actor inputs keep the existing output. Older Actors can return incomplete summaries, which this template treats as a collection warning.
> - **Run diagnostics** — Inspect Prepare Pending Alert Digest for collectionErrorCount and collectionErrors, including below the alert threshold. A transport failure is one unavailable source. A valid empty summary is zero warnings. Slack includes warnings only when a review alert is sent. Avoid overlapping schedule and manual runs.
> - **Verification scope.** Two isolated n8n 2.50.24 CLI executions used a test bridge to a private Google Sheet. One acquired the lock, one stopped before collection, and a replay of the same three synthetic reviews triggered no second alert. The bridge used a separate authenticated Sheets connection. This test used simulated store, AI and Slack responses. It does not verify production OAuth credentials or delivery. Check failed executions for stale locks.
> - **Also tested in sequential local simulations**: Verified `rating === 1` filtering, cross-run deduplication (including missing review IDs, legacy sheets, and duplicate-row status precedence `sent > dispatching > alert_ambiguous > unknown_status > alert_config_error > alert_failed > pending`), Sheet-persisted AI summary reuse **only when the exact set of pending keys is unchanged** (if new reviews arrive before retry, a fresh summary is intentionally generated), and duplicate-safe handling if post-Slack `sent` update fails.
> - **Slack error classification (`continueErrorOutput`, safe enum codes only — no raw error dumps)**:
>   - `alert_failed` (auto-retried next run): confirmed transient non-delivery without transport or configuration conflicts (`429` / `ratelimited` / `service_unavailable`).
>   - `alert_config_error` (paused until fixed): `invalid_auth`, `channel_not_found`, `missing_scope`, HTTP `401/403/404`.
>   - `alert_ambiguous` / `dispatching` (not auto-resent): `ETIMEDOUT`, `ECONNRESET`, raw `5xx`, or post-Slack Sheet update failure. Verify Slack once and flip status to `pending` only if delivery was missed.
>   - Unrecognized non-empty `alertStatus` values are quarantined as `unknown_status` (legacy blank `alertStatus` defaults to `sent`).
> - **One active run per spreadsheet.** Set `radarSpreadsheetId` to the raw spreadsheet ID and `lockAnchorSheetId` to the numeric `gid` of the `1-Star Radar` tab (often nonzero). Use one Google Sheets OAuth2 credential on both lock HTTP nodes and all five Sheets nodes. Retire older schedules and unguarded copies before enabling. Run only from the trigger, without pinned data.
> - **Before any collection**, Sheets creates the reserved named range `ChurnRadar_RunLock_v1` over A1 without writing the cell. A name collision stops the contender with HTTP 400. Other acquisition errors also stop processing. Check the specific error before diagnosing a collision. The owner deletes only the range ID returned by Sheets, once after a below-threshold run or a completed status write. A new run then reads fresh rows. Keep the tab and named range intact while running.
> - **Recovery after an interruption** (including a lost response or a failed status write): pause schedules and verify all copies are stopped. Check Slack by batch ID, reconcile the sheet and mark delivered rows `sent`. Keep uncertain deliveries on hold. Only if a stale lock remains, remove just `ChurnRadar_RunLock_v1` under Data → Named ranges, then restart from the trigger. Never resume a failed execution midway. No timed unlock or exactly-once guarantee across a Slack outage.
> - **Required header row for a new `1-Star Radar` Google Sheet tab**:
>   `snapshotDate,platform,appId,appName,developer,developerEmail,appRating,exactInstalls,reviewId,reviewStars,issueCategory,reviewTitle,painPointText,appVersion,reviewDate,storeUrl,alertStatus,alertBatchId,alertClaimedAt,alertSentAt,alertError,aiSummaryHash,aiSummary,savedAt,uniqueReviewKey`

Run automated template security & isolated-execution workflow state-machine tests locally:
```bash
node --test tests/n8n-workflow.test.mjs
```

---

## 3. Claude Desktop / Cursor MCP Configs

- All 5 servers at once: `mcp-configs/all-5-actors-mcp-config.json`
- iOS + Android mobile twin bundle only: `mcp-configs/ios-android-twin-mcp-config.json`

## License
MIT (templates & configuration examples).
