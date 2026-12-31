# Watch Desk — Enterprise Incident & Tickets Monitoring Control System

Safety-critical, 24/7 incident and Zoho ticket monitoring platform designed to run on a RHEL 9 server / VM (or Docker / workstation) with the platform-independent **Watch Desk** Web Control Console.

---

## Server Installation & Patching (RHEL 9.x `x86_64`)

### Prerequisites on the Server
- Fresh or existing **RHEL 9.x (`x86_64`)** (or Rocky/Alma 9) server with internet access and active `dnf` repositories.
- Open inbound TCP ports **`80`** (HTTP) and **`443`** (HTTPS) in your cloud/network firewall.

### Why a Dedicated Domain Is Needed (and When You Can Skip It)
- **Why a domain is needed for production:**
  1. **Trusted HTTPS (Let's Encrypt SSL)**: Let's Encrypt only issues free TLS certificates for real DNS domain names — not raw IP addresses.
  2. **Encrypted credentials & live browser streams**: Over `https://`, operator logins, 2FA codes, JWT tokens, and remote Microsoft Outlook/Teams screencasts are encrypted in transit.
  3. **Browser & email links**: Onboarding/reset emails (`APP_URL`) link to your console domain, and modern browsers apply standard HTTPS audio permissions.
- **Currently don't have a domain?** Use **Case 1 (IP / HTTP)** below to install and test right now at `http://<server-ip>`. Once you assign a domain later, switch to **HTTPS** without losing data.

---

### Step 1 — Download Watch Desk Release onto the Server

```bash
cd /tmp
# If the repository is Public:
curl -fLO https://github.com/kanand1994/WatchDesk/releases/download/v2.4/watch-desk-2.4.tar.gz
# (If Private, download watch-desk-2.4.tar.gz from GitHub Releases in a browser and scp it to /tmp/)
tar -xzf watch-desk-2.4.tar.gz
cd watch-desk-2.4
```

---

### Step 2 — Run the Installer (Pick Case 1 or Case 2)

#### Case 1: Domain Is NOT Available Yet (HTTP via Server IP)
```bash
sudo ./install.sh
```
1. When prompted **`Dedicated domain (...):`**, press **Enter** to leave it blank.
2. Find your server IP (`hostname -I | awk '{print $1}'`) and open **`http://<server-ip>`** in a browser.

#### Case 2: Domain IS Available (Dedicated Website with HTTPS)
Create a DNS **`A`** record pointing your domain (e.g., `watchdesk.yourdomain.com`) to the server's public IP, verify resolution (`dig +short watchdesk.yourdomain.com`), and run:
```bash
sudo ./install.sh --domain watchdesk.yourdomain.com --email admin@yourdomain.com --enable-https
```
Open **`https://watchdesk.yourdomain.com`** in a browser.

> **Upgrading from Case 1 (IP) to HTTPS later:**
> Point the DNS `A` record to the server IP, then re-run `sudo ./install.sh --domain watchdesk.yourdomain.com --email admin@yourdomain.com --enable-https` (preserves `data/` and `.env`), or run:
> ```bash
> sudo sed -i 's/server_name .*/server_name watchdesk.yourdomain.com;/' /etc/nginx/conf.d/watch-desk.conf
> sudo certbot --nginx -d watchdesk.yourdomain.com --redirect
> sudo systemctl enable --now certbot-renew.timer
> ```

`install.sh` verifies `integrity.sha256` (when present), installs **Node.js 22 LTS** (`node:sqlite`), **Nginx**, **Playwright Chromium** + OS dependencies, creates system user `watchdesk`, generates `/opt/watch-desk/.env` with a random `JWT_SECRET`, configures SELinux + `firewalld`, and starts `watch-desk.service` 24×7.

### In-Place Patch Updates (`patch.sh`)
To upgrade an existing `/opt/watch-desk` installation while preserving `data/`, `browser-sessions/`, `Logs/`, and `.env`:
```bash
sudo ./patch.sh
```
- Displays the currently installed version vs. the package version and requires typing `yes` to proceed.
- Backs up `data/`, `.env`, and `/etc/nginx/conf.d/watch-desk.conf` to `/opt/watch-desk-backup/<timestamp>/`.
- Drops a one-shot `.patch-resume` marker so an active `RUNNING` shift automatically resumes after restart and appends to its existing `(ACTIVE).log` file.
- Runs 13 post-patch health, ownership, permission, and Nginx checks.

### Step 3 — Verify Server Health
```bash
sudo systemctl status watch-desk
curl -fsS http://127.0.0.1:3000/api/health
curl -s http://127.0.0.1 | grep -i title   # Expected: <title>Watch Desk — 24/7 Incident &amp; Tickets Monitoring</title>
sudo journalctl -u watch-desk -f
```
*(To uninstall from the server via root SSH CLI: `sudo /opt/watch-desk/uninstall.sh`, pass `--keep-data` to retain `data/`, `browser-sessions/`, `Logs/`, and `.env`, or pass `--purge-backups` to also delete `/opt/watch-desk-backup/`.)*

### Step 4 — First-Time Console Setup

Open **`http://<server-ip>`** (Case 1) or **`https://watchdesk.yourdomain.com`** (Case 2).

#### Step A — Admin Setup (`admin` / `Admin@123`)
1. Log in as **`admin`** / **`Admin@123`** *(change the Admin password immediately)*.
2. Open **Settings → Two-Factor Authentication (2FA) → View** to enroll Microsoft Authenticator.
3. Open **Settings → Client Monitoring → View** and confirm default client **`MT`** (`status-monitor@assertion.cloud`, `poc_mt@assertion.cloud`, portal URLs, and check intervals).
4. *(Optional)* Configure **Settings → Email Configuration**, **Settings → AI Roster Configuration** (OpenRouter API key), and **Settings → Zoho Tickets Configuration**.
5. Open **Settings → User Management → View** to manage Duty Engineers and Backup Engineers (or use seeded accounts `engineer1` / `Engineer@123`, `engineer2` / `Engineer@123`), then assign shifts in **Schedule**.

#### Step B — Duty / Backup Engineer Setup (`engineer1` / `Engineer@123`)
1. Log in as **`engineer1`** / **`Engineer@123`** (or your assigned account).
2. Complete mandatory prerequisites inside **Settings**:
   - **Two-Factor Authentication (2FA) → View**: Enroll Microsoft Authenticator (6-digit code).
   - **Microsoft Account → View → Connect Microsoft**: Sign into Outlook Web and Microsoft Teams in the remote interactive browser window, then click **Verify & Save Connection**.
   - *(Optional)* **OnCall Phone Setup → View**: Save a personal Grafana Cloud OnCall webhook URL and click **Send Test Phone Alert**.
   - **Buzzer & Audio Calibration → View**: Set personal alarm volume (`15%–100%`) and click **Arm Sound** (or click the topbar **Buzzer** chip).
3. On **Dashboard**, select **`MT`** from the **Client(s)** dropdown and click **Start Shift** during your rostered shift start window (`:00–:05` IST).
4. Monitor Outlook scans, Assertion Portal checks, Incident Outbound Call Analysis, and hourly `:00` Teams reporting via **Dashboard** and **Live View**, check assigned tickets under **Tickets** (and the top-right notification bell), and review team procedures under **SOP**.

---

## Key Capabilities

1. **Centralized Server Execution & Multi-Target Live Screencast**:
   - Playwright browser automation runs 24×7 behind the Watch Desk Web Control Console (**Dashboard** and **Live View**).
   - **Multi-Browser Screencast Grid**: Displays simultaneous labeled JPEG captures for active Outlook monitored mailboxes, Assertion Cloud portals, and personal Microsoft Teams delivery.
   - **Abort-Safe Shutdown & Tab Refresh**: Uses per-run `AbortController` (`signal`) cancellation so **Emergency Stop Shift**, handover, and admin slot reassignment abort in-flight Outlook, OTP, portal, and Teams operations cleanly. Outlook Web tabs reload every 60 minutes to flush SPA memory.

2. **Client-Based Monitoring & Email Table Extraction (`MT` + Extensible Clients)**:
   - **Admin Client Management (`Settings → Client Monitoring`)**: Default active client **`MT`** holds its **Assertion Portal Check** (Sign-in URL, Portal Login & OTP Email, Incident Viewer URL, check interval) and **Email Check** (Monitored Email, check interval). Additional client entries can be created as **Coming Soon** placeholders.
   - **Duty/Backup Engineer Client Dropdown**: Engineers select active client(s) when starting a shift or accepting handover (locked while running).
   - **Automatic OTP Delivery & Isolated Portal Contexts**: Each portal login retrieves its 6-character OTP from its own Outlook shared mailbox through a multiplexed single-tab OTP poller (`requestOtpFromMailbox`) that tracks recently used OTPs for 60 minutes to prevent stale code reuse. Portal checks run in isolated Playwright `BrowserContext`s.

3. **Incident Outbound Call Analysis (24-Hour Persistence)**:
   - When an `Active Security Incident Detected` email arrives, Watch Desk parses `Event ID`, `Extension`, and `Incident Created At` from the email's HTML table.
   - Verifies the `Event ID` in Portal Incident Viewer (if `Extension` is blank in the email, opens the row's `(i)` modal to confirm before skipping with `0` calls).
   - When `Extension` is present, navigates Dashboard → `Calls Screened` → `OUTBOUND` → `Filter` (`Calling number` = extension, `Start time` = `Incident Created At` in IST − 1 minute, `End time` = `23:59` IST, spanning `Yesterday → Today` across midnight), paginates all rows, and counts `Called number` entries with `>= 10` digits excluding `+230...`, `020230...`, and `<= 8`-digit numbers.
   - Persists reports in SQLite (`incident_call_reports`) for 24 hours across shifts and restarts, displaying them in **Incident Outbound Call Analysis** with `Created At (IST)`.

4. **Portal Incident Lifecycle, Soft Reminders & Personal Teams `(You)` Reporting**:
   - **Persistent Portal Tracking (`portal_incidents`)**: Initial detection triggers the full emergency siren and one Grafana Cloud OnCall alert (`oncall_alerted = 1`). Subsequent 5-minute scans for unresolved incidents emit a lighter reminder tone/banner (`alarmType: 'reminder'`) without re-triggering OnCall. Once an incident reaches `ACTION_COMPLETE` (or `RESOLVED`), Watch Desk rings a distinct completion chime (`alarmType: 'resolved'`) once and returns to normal.
   - **Personal Teams `(You)` Hourly Reporting (`:00`)**: Uses a persistent Teams tab (`getTeamsPage()`) to locate the signed-in engineer's `(You)` self-chat (`Name (You)` or `Name (CTR) (You)`), sends one deduplicated summary per active client (`01:00AM, 10 Oct 26 No Incident reported (MT)` or `... N Incident(s) reported (MT)`), and verifies server delivery (detecting failed or stuck `Sending` / empty-circle states).

5. **Roles, Fixed Roster Boundaries, Reassignment & AI Roster Planner**:
   - **Three Roles (`ADMIN`, `DUTY_ENGINEER`, `BACKUP_ENGINEER`)**: Duty Engineers can also be flagged as `+ Backup` (`users.is_backup`). Standalone Backup Engineers are excluded from recurring templates, Auto-Rotate, and AI pools, and appear at the top of replacement lists in **Edit Shift Assignment**.
   - **Fixed 8-Hour Roster Slots & 5-Minute Windows**: Shifts run on fixed IST boundaries (`12:00–20:00`, `20:00–04:00`, `04:00–12:00` IST). Engineers must start within 5 minutes (`:00–:05` IST); past `:05`, Shift Start is blocked unless an Admin reassigns the slot or the server restarted mid-shift.
   - **Two-Phase & Self-Claimed Handovers (`:55–:00` IST)**: During the 5-minute handover window, outgoing engineers request handover and incoming engineers accept; if the outgoing engineer fails to initiate it, the next rostered engineer can self-claim handover directly (`HANDOVER_NOT_GIVEN` / `HANDOVER_SELF_CLAIMED` in Audit Trail). If no handover occurs by `:00`, the shift auto-stops cleanly and schedules a `+5` minute missed-start alarm for the next rostered engineer.
   - **Mandatory-Reason Reassignment & Mid-Shift Takeover**: Replacing a scheduled engineer requires a reason; reassigning a currently `RUNNING` slot stops the outgoing shift and clears missed-start alarms so the replacement engineer can start immediately.
   - **AI Roster Planner (`✨ Create with AI`)**: Configured via a single **OpenRouter API Key** (`openrouter/free`) in **Settings → AI Roster Configuration**. Extracts compact constraints and runs a deterministic fair 2-week (42-slot) scheduler (`solveTwoWeekRoster`) with consecutive-shift protection, fairness breakdown, and **Stored Prompts** (`ai_roster_prompts`).

6. **Zoho Tickets Monitoring, Bell Notifications & SOP Viewer**:
   - **Zoho Tickets (`Tickets` tab & `Settings → Zoho Tickets Configuration`)**: Receives Zoho Desk tickets via inbound webhook (`POST /api/tickets/zoho-webhook`, optional secret verification) and OAuth background polling sync (`1–60` min). Matches assignee emails to `users.email` / `users.microsoft_email`, shows unseen assigned tickets in a top-right bell notification dropdown for Duty/Backup Engineers, supports **Closed** filtering, and allows assigned engineers to **Mark as Closed** (syncing `Closed` status and optional resolution note back to Zoho Desk).
   - **SOP Document (`SOP` tab)**: Admins can upload/replace `.pdf` or `.docx` files (up to 2 MB, stored under `data/sop/`), edit title/description/HTML content, or delete the SOP; Duty and Backup Engineers have read-only inline PDF / DOCX viewing and download.

7. **Security, Alerting, Self-Service Audio & Logging**:
   - **Per-Engineer Microsoft Isolation & Mandatory Gates**: Profiles live under `browser-sessions/<username>/`; both **2FA (Microsoft Authenticator)** and **Connect Microsoft** are required before starting or accepting a shift.
   - **Buzzer, Offline Guard & Per-Engineer Grafana OnCall**: Personal buzzer volume (`15%–100%`, default `45%`), `/alarm.wav` with HTTP `206` byte-range support + Web Audio fallback, laptop SSE/network disconnect guard (`OFFLINE (LAPTOP)`), and per-engineer Grafana Cloud OnCall webhooks with `state: "ok"` auto-resolution and a bounded 15-minute / 20-alert retry queue.
   - **Admin Dashboard Auto-Refresh & Info (`i`) Popup**: Admin Dashboard refreshes every 5 seconds with a live `Updated HH:MM:SS (Asia/Calcutta) | Next in 0:0X` pill; all users can view the Watch Desk version via the left-rail **Info** (`i`) button.
   - **Email Delivery & 30-Day Shift Logs**: Onboarding/reset credentials send via **SMTP** with automatic **Microsoft Graph API** fallback. Shift logs persist under `Logs/<Engineer Name (username)>/` for 30 days; DB audit/execution/call-report records prune at 24 hours.

---

## Quick Start (Local / Development)

### 1. Install & Verify
```bash
npm ci
npx playwright install chromium
npm run doctor
npm test
```

### 2. Configure `.env`
```bash
cp .env.example .env
```
Set `PORT` (default `3000`) and `JWT_SECRET` in `.env` (plus optional `APP_URL`, SMTP, or Microsoft Graph values). Operational, AI, and Zoho settings can be managed live from Admin **Settings** and stored in SQLite (`data/automation.db`).

### 3. Launch Watch Desk Control Server
```bash
npm start
```
Open **http://localhost:3000** in any modern browser.

### 4. Default Seed Credentials
- **Admin**: `admin` / `Admin@123`
- **Duty Engineer 1**: `engineer1` / `Engineer@123`
- **Duty Engineer 2**: `engineer2` / `Engineer@123`

*(Change default passwords, enroll 2FA, and connect Microsoft inside the Web Console.)*

---

## Command Reference

| Command | Purpose |
|---|---|
| `npm start` | Starts the Watch Desk Web Control Center & REST API server (port `3000`) |
| `npm run start:server` | Alias to start the Watch Desk server |
| `npm run setup -- --user <username>` | Optional local CLI helper to log into an engineer's Microsoft profile on desktop |
| `npm test` | Runs full verification suite (`node --test` parity/reporting/enterprise suites + OTP extraction tests) |
| `npm run doctor` | Verifies India timezone, desktop audio dependencies, writable paths, and Chromium launch |
| `npm run stop:alarm` | Externally cancels active local desktop alarms and resets volume to 25% |
| `npm run test:portal-age` | Live diagnostic script to inspect Assertion Portal incident timestamps |
| `npm run start:cli` | Runs legacy standalone CLI mode (`--now` via `npm run start:now`) |

---

## Architecture Overview

```text
├── index.js                         # Legacy standalone CLI runner
├── VERSION / CHANGELOG.md           # Release metadata & version history
├── Dockerfile / docker-compose.yml  # Containerized Playwright runtime with rotating logs
├── browser-sessions/                # Per-engineer isolated Chromium profiles (<username>/)
├── Logs/                            # 30-day per-engineer shift log folders
├── deploy/
│   ├── install.sh                   # RHEL 9 installer (Node 22, Nginx, Playwright, systemd, Certbot)
│   ├── patch.sh                     # In-place RHEL updater with backups, .patch-resume & 13 checks
│   ├── uninstall.sh                 # Root CLI uninstaller (--keep-data, --purge-backups)
│   ├── watch-desk.service           # systemd unit definition
│   └── nginx-watch-desk.conf.template # Nginx reverse proxy + unbuffered /api/stream SSE config
├── src/
│   ├── config.js                    # Live settings provider & client selection normalization
│   ├── mailService.js               # Zero-dependency SMTP primary + Microsoft Graph API fallback emailer
│   ├── shiftLogStore.js             # 30-day per-engineer shift log writer, patch pause/resume & pruner
│   ├── db/
│   │   └── database.js              # SQLite persistence (users, shifts, roster, incidents, tickets, SOP)
│   ├── server/
│   │   ├── apiServer.js             # HTTP REST API, 206 byte-range audio, SSE & Zoho background poller
│   │   ├── auth.js                  # HMAC-SHA256 JWT token generation & verification
│   │   ├── totp.js                  # RFC 6238 TOTP 2FA engine (issuer: Watch Desk)
│   │   ├── qrEncoder.js             # Zero-dependency ISO/IEC 18004 QR SVG generator
│   │   ├── broadcaster.js           # Server-Sent Events (SSE) logs, status & multi-target frames
│   │   ├── microsoftConnect.js      # Isolated headless Chromium manager for Connect Microsoft UI
│   │   ├── handoverManager.js       # Single-runner mutex, roster boundary/lockout, handover & patch resume
│   │   ├── automationWorker.js      # Concurrent monitoring, call analysis, portal lifecycle & :00 Teams
│   │   ├── aiRoster.js              # OpenRouter AI constraint extraction & fair 2-week roster solver
│   │   ├── sopHelper.js             # SOP PDF/DOCX validation, ZIP XML-to-HTML converter & sanitizer
│   │   └── zohoTickets.js           # Zoho Desk OAuth token cache, webhook parser, sync & ticket closure
│   ├── browserSession.js            # Per-engineer Chromium profile loader, persistent Teams tab & portal contexts
│   ├── emailMonitor.js            # Abort-safe Outlook scanner, incident table extractor & OTP poller
│   ├── portalChecker.js             # Abort-safe portal checker, Incident Viewer & Outbound call counter
│   ├── teamsNotifier.js             # Abort-safe personal "(You)" Teams reporter with delivery verification
│   ├── alarmPlayer.js               # Per-engineer desktop audio buzzer & bounded Grafana OnCall router
│   ├── desktopAudio.js              # Cross-platform desktop audio commands (macOS, Linux, Windows)
│   ├── networkMonitor.js            # Parallel TCP/DNS/HTTPS 3-stage connectivity probe
│   ├── preflight.js                 # Desktop audio, timezone & Chromium preflight validator
│   ├── setup.js                     # Optional CLI Outlook/Teams login helper (--user <username>)
│   ├── scheduler.js                 # CLI startup scheduling helper
│   ├── emailCoverage.js             # Minute-resolution email coverage ledger (used by legacy CLI)
│   └── logger.js                    # Formatted console logger with live SSE subscriber broadcast
├── public/
│   ├── index.html                   # Watch Desk Control Console UI
│   ├── style.css                    # Outlook Fluent light theme with #2a2ca1 Assertion purple accents
│   └── app.js                       # Client state, roster, SOP, Tickets, Web Audio & disconnect guard
└── scripts/
    ├── package-release.sh           # Builds dist/watch-desk-<version>.tar.gz with integrity.sha256
    ├── test_enterprise.js           # Integration tests (RBAC, 2FA, roster, AI, SOP, Zoho, calls, UI)
    ├── test_parity.js               # Timezone, Teams (You) formatting & portal deduplication tests
    ├── test_reporting.js            # Legacy CLI gated reporting tests
    ├── test_otp_extraction.js       # Assertion Cloud OTP format regression tests
    ├── test_portal_incident_age.js  # Live portal incident age diagnostic utility
    ├── doctor.js                    # Environment sanity check script
    ├── stop_alarm.js                # External alarm kill utility
    └── generate_nuclear_alarm.py    # Script to regenerate sounds/alarm.wav
