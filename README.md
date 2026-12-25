# Zero-Proxy MCP Servers & Ready-to-Import n8n Templates (`kangyou04`)

Ready-to-import **n8n workflow JSON templates** and **Streamable HTTP MCP server configs** for 5 lightweight, zero-proxy Apify Actors running under **40 MB RAM (256 MB containers)** with daily automated live healthchecks.

> **Authentication:** All remote MCP endpoints below use standard Apify API token authentication (`Authorization: Bearer <YOUR_APIFY_TOKEN>`). Every Actor includes a free sample tier and charges `$0` on empty results or upstream errors.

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

## 2. Ready-to-Import n8n Workflow Templates (with Canvas Sticky Notes)

Import any JSON file directly via **n8n → Import from File** and set your `APIFY_TOKEN` environment variable:

1. `n8n-templates/1-sam-federal-tenders-daily-alert.json` — Daily SAM.gov NAICS tenders + USASpending 12-month award benchmarks
2. `n8n-templates/2-shopify-1star-competitor-painpoints.json` — Weekly Shopify competitor pricing tiers & 1-star merchant churn triggers
3. `n8n-templates/3-ai-startup-hiring-intent-clay-slack.json` — Daily Greenhouse + Ashby hiring velocity & department expansion feed
4. `n8n-templates/4-cross-platform-ios-android-1star-churn-radar.json` — Parallel iOS + Android 1-star bug & churn monitor
5. `n8n-templates/5-daily-ios-android-top-charts-aso-tracker.json` — Daily iOS + Android Top Free charts, Android exact install counts & developer emails

---

## 3. Claude Desktop / Cursor MCP Configs

- All 5 servers at once: `mcp-configs/all-5-actors-mcp-config.json`
- iOS + Android mobile twin bundle only: `mcp-configs/ios-android-twin-mcp-config.json`

## License
MIT (templates & configuration examples).
