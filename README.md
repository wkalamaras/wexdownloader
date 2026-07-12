# WexDownloader

WexDownloader receives a Missive webhook, opens the WEX `getJobFile` link in a minimal Playwright browser, validates the resulting PDF or CSV, and forwards it to the appropriate processing webhook.

The browser is deliberate: ordinary HTTP clients are rejected by WEX's Imperva JavaScript challenge. This version installs only Playwright's Chromium **headless shell**, starts it on the first job, reuses it briefly, and closes it after an idle timeout. It does not keep a browser profile or downloaded reports on disk.

## Why this build is lightweight

- Playwright is pinned to `1.54.2`, whose Chromium headless shell 139 was verified against the live WEX links and uses materially less RAM than Playwright 1.61/Chromium 149.
- The image is based on `node:22-bookworm-slim` with an explicit minimal runtime-library set.
- `playwright install --only-shell chromium` omits full Chromium and GUI/X11 tooling.
- One browser is launched lazily; each report gets an isolated temporary context.
- The default queue runs one report at a time and closes Chromium after 30 seconds idle.
- Browser downloads are streamed into a bounded in-memory buffer and validated before forwarding.

The verified image ingredients measured about 199 MiB compressed. An active live download measured about 284 MiB combined proportional memory on the test host; actual deployment figures vary by platform. The Compose example caps the service at 512 MiB and bounds queued work.

## Setup

Requirements: Node.js 22.13 or newer.

```powershell
npm install
npx playwright install --only-shell chromium
Copy-Item .env.example .env
npm test
npm start
```

Configure `.env` before starting. `MISSIVE_API_KEY`, `FUELREPORTWEBHOOK`, and `EFSREPORTWEBHOOK` are required for real report processing.

## API

### `POST /processreport`

Send the original Missive webhook JSON exactly as with the previous deployment. The service validates the request, places it in the bounded queue, and immediately acknowledges it. Downloading and webhook delivery continue asynchronously. A full queue returns `429` with `Retry-After`.

Example body:

```json
{
  "body": {
    "latest_message": { "id": "475cde7c-6d2a-e9b8-0e5c-e07ab16fa677" },
    "conversation": { "id": "a04efb81-5235-42c3-b760-a2e242d1e775" }
  }
}
```

### `GET /health`

Returns process uptime, queue occupancy, configuration presence, and browser state. `stopped` is healthy: the browser launches lazily on the next accepted report.

### `POST /restart-browser`

Returns `409` while jobs are active or queued. A manual restart is normally unnecessary because a disconnected browser is discarded and relaunched automatically.

## Report routing

| Downloaded filename | Type field | Destination |
| --- | --- | --- |
| Contains `GrandTotalReport` | `FuelReport` | `FUELREPORTWEBHOOK` |
| Starts with `TransactionReport` | `FuelReport` | `FUELREPORTWEBHOOK` |
| Exactly `EnhancedTransactionReport.csv` | `ItemizedFuelReport` | `FUELREPORTWEBHOOK` |
| Anything else validated as PDF/CSV | `EFSReport` | `EFSREPORTWEBHOOK` |

PDFs are sent as `application/pdf`; CSV files are sent as `text/csv`. HTML challenge/error bodies disguised as reports are rejected.

## Configuration

| Variable | Default | Purpose |
| --- | ---: | --- |
| `PORT` | `3053` | HTTP listen port; the existing Coolify app overrides this to `3035` |
| `MISSIVE_API_KEY` | none | Fetches the full email from Missive |
| `FUELREPORTWEBHOOK` | none | Fuel and itemized-fuel destination |
| `EFSREPORTWEBHOOK` | none | EFS report destination |
| `SMTP_HOST` | none | SMTP server used for terminal report-failure alerts |
| `SMTP_PORT` | `465` | SMTP server port |
| `SMTP_SECURE` | `true` | Use implicit TLS (`false` for STARTTLS) |
| `SMTP_USER` | none | SMTP username |
| `SMTP_PASS` | none | SMTP password |
| `SMTP_FROM` | none | Failure-alert sender address |
| `SMTP_ALERT_TO` | none | Failure-alert recipient address |
| `SMTP_TIMEOUT_MS` | `15000` | SMTP connection and send timeout |
| `MAX_RETRIES` | `3` | Retries after the initial download/webhook attempt, range 0-10 |
| `RETRY_DELAY_MS` | `2000` | Delay between retries |
| `MAX_CONCURRENT_DOWNLOADS` | `1` | Simultaneous report jobs, range 1-8 |
| `MAX_QUEUED_DOWNLOADS` | `20` | Waiting jobs before returning 429 |
| `BROWSER_IDLE_MS` | `30000` | Close the browser after this idle period; 0 closes immediately |
| `DOWNLOAD_TIMEOUT_MS` | `60000` | Per-attempt download timeout |
| `MAX_FILE_BYTES` | `52428800` | Maximum accepted report size |
| `MISSIVE_TIMEOUT_MS` | `10000` | Missive request timeout |
| `WEBHOOK_TIMEOUT_MS` | `30000` | Destination webhook timeout |
| `SHUTDOWN_TIMEOUT_MS` | `120000` | Maximum graceful-drain period |

There is no `HEADLESS=false` mode in this production image. Visible debugging requires a separate full-Chromium development install and is intentionally excluded here.

## Test a live WEX link

The verification command downloads only validated files, chooses collision-safe filenames, prints byte counts and SHA-256 hashes, and redacts query values from its output:

```powershell
npm run verify:live -- --output "$HOME\Downloads\WEX Minimal Browser Proof" `
  "https://manage.fleetone.com/cards/CardsJob.action?getJobFile&fileId=..."
```

Pass multiple URLs to test them in one browser session. Treat these links as secrets: possession of a fresh link may grant access to its report.

## Container deployment

```powershell
docker build -t wexdownloader .
docker run --init --rm -p 3053:3053 --env-file .env wexdownloader
```

Or run `docker compose up --build -d`. The Compose service uses an init process, drops Linux capabilities, prevents privilege escalation, and applies a 512 MiB memory limit, PID limit, and bounded shared-memory allocation. No persistent volume is required.

For the existing Coolify application, retain its current `PORT=3035`, exposed port 3035, and three webhook/API variables. Keep the `/health` check. The container runs as the unprivileged `node` user.

## Long-running behavior

The browser instance has no persistent cookies or profile. Every report uses a fresh context, each retry uses a fresh page within that context, and all contexts close in `finally` paths. Browser launch is protected by a single shared promise, browser disconnects clear the singleton, queues and file buffers are bounded, network operations have timeouts, and SIGINT/SIGTERM drain accepted jobs before closing Chromium.

Those controls make the service suitable for continuous operation, but it should still be monitored like any network service. Keep Playwright pinned until newer browser versions are retested against WEX, and alert on repeated job failures or container restarts.

## Google Apps Script

`googleappscripts/` contains the separate Google Sheets helper used to aggregate WEX charges. It is not part of the downloader container.
