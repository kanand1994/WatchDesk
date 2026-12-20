# Watch Desk — Enterprise Incident Monitoring Control System

Safety-critical, 24/7 incident monitoring platform designed to run on a Cloud Server / VM (or workstation) with the platform-independent **Watch Desk** Web Control Console (accessible from any computer).

---

## Server Installation & Testing (RHEL 9.x `x86_64`)

### Prerequisites on the Server
- Fresh or existing **RHEL 9.x (`x86_64`)** server with internet access and active `dnf` repositories.
- Open inbound TCP ports **`80`** (HTTP) and **`443`** (HTTPS) in your cloud/network firewall.

### Why a Dedicated Domain Is Needed (and When You Can Skip It)
- **Why a domain is needed for production:**
  1. **Trusted HTTPS (Let's Encrypt SSL)**: Let's Encrypt only issues free TLS certificates for real DNS domain names—not raw IP addresses.
  2. **Encrypted credentials & live browser streams**: Over `https://`, Duty Engineer logins, 2FA codes, JWT tokens, and remote Microsoft Outlook/Teams screencasts are encrypted across the internet.
  3. **Browser & email links**: Onboarding/reset emails (`APP_URL`) link to your console domain, and modern browsers apply standard HTTPS audio permissions (`Arm Sound`).
- **Currently don't have a domain?** Use **Case 1 (IP / HTTP)** below to install and test everything right now at `http://<server-ip>`. Once you purchase/assign a domain later, switch to **HTTPS** in one step without losing data.

---

### Step 1 — Download Watch Desk from GitHub Releases onto the Server

```bash
cd /tmp
# If the repository is Public:
curl -fLO https://github.com/kanand1994/WatchDesk/releases/download/v1.2/watch-desk-1.2.tar.gz
# (If Private, download watch-desk-1.2.tar.gz from GitHub Releases in a browser and scp it to /tmp/)
tar -xzf watch-desk-1.2.tar.gz
cd watch-desk-1.2
```

---

### Step 2 — Run the Installer (Pick Case 1 or Case 2)

#### Case 1: Domain Is NOT Available Yet (HTTP via Server IP)
Use this when no DNS domain exists yet (for example during initial testing):
```bash
sudo ./install.sh
```
1. When prompted **`Dedicated domain (...):`**, just press **Enter** to leave it blank.
2. Find your server IP (`hostname -I | awk '{print $1}'`) and open **`http://<server-ip>`** in any browser.

#### Case 2: Domain IS Available (Dedicated Website with HTTPS)
Before running, create a DNS **`A`** record pointing your domain (e.g., `watchdesk.yourdomain.com`) to the server's public IP, and confirm it resolves (`dig +short watchdesk.yourdomain.com`). Then run:
```bash
sudo ./install.sh --domain watchdesk.yourdomain.com --email admin@yourdomain.com --enable-https
```
Open **`https://watchdesk.yourdomain.com`** in any browser.

> **Already installed with Case 1 (IP) and got a domain later?**
> Point DNS `A` record to the server IP, then re-run `sudo ./install.sh --domain watchdesk.yourdomain.com --email admin@yourdomain.com --enable-https` (preserves `data/` and `.env`), or run:
> ```bash
> sudo sed -i 's/server_name .*/server_name watchdesk.yourdomain.com;/' /etc/nginx/conf.d/watch-desk.conf
> sudo certbot --nginx -d watchdesk.yourdomain.com --redirect
> sudo systemctl enable --now certbot-renew.timer
> ```

`install.sh` automatically installs **Node.js 22 LTS** (`node:sqlite`), **Nginx**, **Playwright Chromium** + OS dependencies, creates non-root user `watchdesk`, sets up `/opt/watch-desk/.env` with a generated `JWT_SECRET`, configures SELinux + `firewalld`, and starts `watch-desk.service` 24×7.

### Step 3 — Verify Server Health
```bash
sudo systemctl status watch-desk
curl -fsS http://127.0.0.1:3000/api/health
curl -s http://127.0.0.1 | grep -i title   # Expected: <title>Watch Desk — Control Center</title>
sudo journalctl -u watch-desk -f
```
*(To completely uninstall everything installed on the server later: `sudo /opt/watch-desk/uninstall.sh`, or pass `--keep-data` to keep `data/` and `.env`.)*

### Step 4 — Run & Test in a Browser (From Any Computer)

Open **`http://<server-ip>`** (Case 1) or **`https://watchdesk.yourdomain.com`** (Case 2).

#### Step A — Admin Setup (`admin` / `Admin@123`)
1. Log in as **`admin`** / **`Admin@123`** *(change the Admin password immediately)*.
2. Open **Settings → Two-Factor Authentication (2FA) → View** to enroll Microsoft Authenticator.
3. Open **Settings → Client Monitoring → View** and confirm default client **`MT`** is pre-populated (`status-monitor@assertion.cloud`, `poc_mt@assertion.cloud`, portal URLs, and check intervals).
4. *(Optional)* Open **Settings → Email Configuration → View** to configure SMTP or Microsoft Graph API credentials and verify via **Send Test Email**.
5. Open **Settings → User Management → View** to manage Duty Engineer accounts (or use seeded accounts `engineer1` / `Engineer@123`, `engineer2` / `Engineer@123`).

#### Step B — Duty Engineer Shift & Live Monitoring Test (`engineer1` / `Engineer@123`)
1. Open the same URL in another browser or incognito window and log in as **`engineer1`** / **`Engineer@123`**.
2. Complete mandatory prerequisites inside **Settings**:
   - **Two-Factor Authentication (2FA) → View**: Enroll Microsoft Authenticator (6-digit code).
   - **Microsoft Account → View → Connect Microsoft**: Sign into Outlook Web and Microsoft Teams in the remote interactive browser window, then click **Verify & Save Connection**.
   - *(Optional)* **OnCall Phone Setup → View**: with self-hosted voice (`ALERT_PHONE_PROVIDER=asterisk`), pick your phone platform and click **Place Test Call** (see [Self-hosted voice alerts](#self-hosted-voice-alerts-asterisk--linphone)); with `grafana`, save a Grafana Cloud OnCall webhook URL and click **Send Test Phone Alert**.
   - **Buzzer & Audio Calibration → View**: Set alarm volume (`15%–100%`) and click **Arm Sound**.
3. Return to **Dashboard** (left rail), select **`MT`** from the **Client(s)** dropdown, and click **Start 8h Shift**.
4. Verify live Outlook scans, Assertion Portal OTP login & incident checks, and hourly `:00` Teams reporting via **Live Activity Stream** (Dashboard) and **Live View** (left rail).

---

## Self-hosted voice alerts (Asterisk + Linphone)

Since v1.2 Watch Desk can phone engineers **without any third-party call service**:

```text
Watch Desk (Node) --ARI, 127.0.0.1--> Asterisk 22 LTS (same server) --SIP/RTP, office network/VPN--> Linphone on each engineer's phone
```

A call reads out the alert and asks to **press 1**. Pressing 1 (or **Acknowledge & Stop Calls** on the dashboard) stops the escalation. The chain is: **on-shift engineer → backup → Admins**. The backup is picked at Start Shift / Accept Handover, otherwise the next roster engineer. Admins are called only with `VOICE_CALL_ADMINS=true`, the default. Attempts, ring time, ack wait, rounds and cooldown are set in **Settings → Shift Defaults**. **Emergency Stop** cancels an open escalation.

### Requirements
- The phones must reach the server **on the office network or over VPN**: one IPv4 range, the `--voice-cidr`. SIP (5060 udp/tcp) and RTP (10000–10100 udp) are accepted only from that range. Nothing is exposed to the internet.
- The build needs outbound HTTPS once, to `downloads.asterisk.org` and `github.com`. At runtime nothing leaves the server.
- **Android** phones with Linphone. **iOS (Phase 1):** Linphone on iPhone cannot reliably ring in the background without Apple push through a third-party service, so iOS engineers rely on the browser buzzer in the console. Watch Desk shows this warning at Start Shift.

### Install
```bash
# New server:
sudo ./install.sh --with-voice --voice-cidr 10.20.0.0/16      # use YOUR office/VPN range
# Existing server (from the extracted release directory):
sudo bash ./asterisk/install-asterisk.sh --voice-cidr 10.20.0.0/16
```
`install-asterisk.sh` does the following:
1. Builds Asterisk 22 LTS from source. It refuses to build unless the tarball's OpenPGP signature verifies against the pinned Asterisk release key (see [Asterisk source verification](#asterisk-source-verification)). It also prints the SHA-256; after staging this is pinned as well (`--asterisk-sha256`).
2. Installs `espeak-ng` + `sox` for the spoken prompts.
3. Writes `/etc/asterisk`, the systemd unit, logrotate and the firewalld rules.
4. Generates the ARI password into `/opt/watch-desk/.env` and runs the health checks.
5. Installs the voice tools that run as root into a **root-owned** directory, `/usr/local/lib/watch-desk/voice/`. Root never executes code from `/opt/watch-desk`, which the service account can write to.

Run it from the extracted release directory; it refuses to run from `/opt/watch-desk`.

If `ALERT_PHONE_PROVIDER` is already set (for example `grafana`, pinned by `patch.sh` on upgraded servers), it is left alone. Switch it to `asterisk` in `/opt/watch-desk/.env` once the phones are tested, then `sudo systemctl restart watch-desk`.

### Give each engineer an extension
1. Admin → **Settings → User Management → Set Ext.**, e.g. `PJSIP/1001`.
2. On the server: `sudo node /usr/local/lib/watch-desk/voice/scripts/voice_provision.js`. It prints **new SIP passwords once**. Hand each engineer only their own line. Re-running keeps existing passwords. Use `--rotate <username>` (or `--rotate-all`) for new ones; deactivated users are removed.

### Linphone setup (Android)
1. Install **Linphone**. In the assistant choose **Use SIP account**: *Username* = extension (e.g. `1001`), *Password* = from step 2 above, *Domain* = the server's address on the voice network, *Transport* = **UDP**.
2. In the account settings, **turn off push notifications**. Push needs a third-party server and is not used; Linphone must keep its own registration alive.
3. In Linphone settings (Advanced), enable **keep-alive / run as a background service** and **start at boot**.
4. Android **Settings → Apps → Linphone → Battery → Unrestricted** (turn battery optimisation off; wording varies by vendor). Allow notifications and, ideally, *override Do Not Disturb*.
5. Stay on the office Wi-Fi or keep the VPN connected for the whole shift.
6. Test: call **600** from Linphone (echo test). Then in Watch Desk **Settings → OnCall Phone Setup → Place Test Call**, answer and press **1**: you should hear "thank you". User Management should show the extension **Online**.

### During a shift
- Start Shift / Accept Handover checks that your phone and your backup's phone are online. If not, it lists the problems and continues only after **I understand, continue**, which is written to the audit log.
- Your phone is checked every 60 s. Offline for more than 3 minutes raises your browser buzzer and a dashboard warning (`VOICE_ENDPOINT_OFFLINE` in the audit trail).
- If Asterisk itself is unreachable for more than 3 minutes, every dashboard (Admins included) shows **Voice system down**, because nobody can be phoned. This is audited as `VOICE_ASTERISK_UNREACHABLE`, and the on-shift engineer also gets the phone-offline buzzer. It clears automatically (`VOICE_ASTERISK_REACHABLE`).

### Security notes
- PJSIP ACL + firewalld rich rules restrict SIP/RTP to `--voice-cidr`. Rich rules are used instead of a dedicated source zone, because such a zone would also capture SSH/HTTPS from that range. There is no anonymous or guest access, no outbound dialling, and only one phone per extension.
- ARI and the phone-acknowledgement listener are bound to `127.0.0.1` and are not proxied by nginx. Every acknowledgement carries a per-call HMAC token.
- Failed registrations are logged to `/var/log/asterisk/security.log` and `messages.log`. **fail2ban (optional, EPEL):** `sudo dnf install fail2ban`, then enable the stock `asterisk` jail with `logpath = /var/log/asterisk/messages.log` in `/etc/fail2ban/jail.d/asterisk.local`.
- SELinux stays enforcing. The installer only relabels files and reports any denials; policy additions are reviewed from `audit2allow` output on staging (see `docs/voice-staging-test.md`).

### Asterisk source verification
The installer downloads `asterisk-<version>.tar.gz` and its `.asc` signature from `downloads.asterisk.org`. It fetches the release key from `keyserver.ubuntu.com` (fallback: `keys.openpgp.org`), or uses a file you pass with `--asterisk-gpg-key <file>` on offline hosts.

The keyserver is not trusted: the key must have the fingerprint pinned in `deploy/asterisk/install-asterisk.sh`, and the signature must be a valid `GOODSIG`/`VALIDSIG` from that key. Otherwise the install stops. An expired, revoked, missing or foreign signature also stops the install.

Pinned key: **Asterisk Development Team `<asteriskteam@digium.com>`**, fingerprint **`F2FC 93DB 7587 BD1F B49E 045A 5D98 4BE3 3719 1CE7`** (long ID `5D984BE337191CE7`). Asterisk does not publish this fingerprint on an official web page. It was cross-checked against:
- [Debian's asterisk changelog](http://metadata.ftp-master.debian.org/changelogs/main/a/asterisk/unstable_changelog): entry `1:16.12.0~dfsg-1` "Add new upstream signing key F2FC93DB7587BD1FB49E045A5D984BE337191CE7 Asterisk Development Team", and `1:22.1.0` "trust only upstream team signing key 5D984BE337191CE7".
- [Asterisk community forum](https://community.asterisk.org/t/gpg-key-for-downloads-asterisk-org/87164): `gpg --verify` of downloads.asterisk.org tarballs reports "Good signature from Asterisk Development Team", key `5D984BE337191CE7`.

If Asterisk ever rotates this key, the install fails closed; update the fingerprint in the script only after confirming the new key from these sources.

### Troubleshooting
```bash
sudo node /usr/local/lib/watch-desk/voice/scripts/voice_doctor.js      # modules, ARI, ack listener, sounds, TTS
sudo asterisk -rx "pjsip show contacts"                   # which phones are registered
sudo journalctl -u asterisk -n 50; sudo tail -f /var/log/asterisk/messages.log
```
Uninstall: `sudo /opt/watch-desk/uninstall.sh` also removes Asterisk and its firewall rules. With `--keep-data` it only disables Asterisk and keeps `/etc/asterisk`, so the SIP passwords survive a reinstall.

---

## Key Capabilities

1. **Centralized Cloud Server Execution & Multi-Target Live Screencast**:
   - Playwright browser automation runs continuously behind the Outlook Fluent + Assertion `#2a2ca1` **Watch Desk** Web Control Console (`Activity & Telemetry` and `Live Browser View`).
   - **Multi-Browser Screencast Grid**: Displays simultaneous, labeled live JPEG captures for every active Outlook monitored mailbox, Assertion Cloud portal account, and Microsoft Teams personal delivery.
   - **24×7 Stability & Immediate Emergency Stop**: Shift loops use a per-run `AbortController` (`signal`) so **Emergency Stop Shift** and handover immediately abort in-flight portal checks, retry loops, Outlook email checks, OTP polling, and Teams delivery while closing active browser contexts cleanly. Outlook Web tabs reload every 60 minutes to flush SPA memory, and `docker-compose.yml` mounts `./Logs:/app/Logs` and `./browser-sessions:/app/browser-sessions` with `json-file` log rotation (`20m` × `5`).

2. **Client-Based Monitoring Configuration (`MT` + Extensible Clients)**:
   - **Admin Client Management (`Settings → Client Monitoring`)**: Default active client **`MT`** is configured with its **Assertion Portal Check** (Portal Sign-in URL, Portal Login & OTP Email, Incident Viewer URL, check interval) and **Email Check** (Monitored Email, check interval). Admins can create additional client entries, which display **Coming Soon** until custom client portal workflows are implemented.
   - **Duty Engineer Client Dropdown**: Duty Engineers simply select one or more active clients (e.g., `MT`) from a multi-select dropdown when starting a shift or accepting a handover (Coming Soon clients are shown as disabled). Selection is locked while a shift is running or scheduled, and resets blank on incoming handovers.
   - **Automatic OTP Delivery & Isolated Portal Contexts**: Each portal login email retrieves its 6-character verification OTP from its own Outlook shared mailbox via a single multiplexed OTP polling tab (`requestOtpFromMailbox`), and portal checks run inside isolated Playwright `BrowserContext` sessions.

3. **Personal Microsoft Teams `(You)` Hourly Reporting**:
   - Automatically locates the signed-in Duty Engineer's personal self-chat matching `(You)` (supporting both `Name (You)` and `Name (CTR) (You)`).
   - **Always-Send Clock-Hour Summary (`:00`)**: Dispatches one message per active selected client in a single Teams visit:
     - `0` incidents: `01:00AM, 10 Oct 26 No Incident reported (MT)`
     - `n` incidents: `01:00AM, 10 Oct 26 2 Incidents reported (MT)`
   - **Deduplicated Incident Counting**: Counts distinct portal `Event ID`s (excluding duplicate GMT Timeline markers) and correlates that client's email alerts within ±5 minutes so each real incident counts strictly once. Transient check failures alert immediately via buzzer and Grafana Cloud OnCall without blocking end-of-hour reporting.

4. **Per-Engineer Browser Buzzer, Offline Guard & Grafana Cloud OnCall**:
   - **Per-Engineer Buzzer (`15%`–`100%`, default `45%`)**: Each Duty Engineer sets their own volume and clicks **Arm Sound** (unlocked automatically on click/Shift Start) to test and arm both `/alarm.wav` (served with HTTP `206 Partial Content` byte-range support for Safari/Chrome) and a local Web Audio API siren fallback. Audio buzzers ring **only on the active assigned Duty Engineer's session**.
   - **Laptop Disconnect Buzzer Guard**: If the active Duty Runner's laptop loses Wi-Fi/internet or drops SSE for >2.5–6 seconds while Watch Desk stays open, Watch Desk flags `OFFLINE (LAPTOP)` and sounds the local Web Audio buzzer offline until acknowledged or reconnected.
   - **Per-Engineer Grafana Cloud OnCall Routing**: Duty Engineers configure their own personal **OnCall Setup** Formatted Webhook URLs (Admins do not configure OnCall webhooks for engineers in the UI, and there is no Admin/system fallback). Alerts ring only the active Duty Engineer's phone over cellular/mobile data even when the laptop is offline or closed (with automatic `state: "ok"` resolution upon acknowledgment and a bounded 15-minute / 20-alert retry queue on network loss).

5. **Per-Engineer Microsoft Isolation, Mandatory Security Gates & Role-Based Control**:
   - **Per-Engineer Microsoft Sessions (`browser-sessions/<username>/`)**: Every Duty Engineer signs into their own personal Microsoft Outlook Web and Teams account right inside the Watch Desk **Connect Microsoft** modal. Email checks, portal OTP retrieval, and hourly Teams `(You)` messages run strictly under the active Duty Engineer's isolated browser profile — never a shared session.
   - **Mandatory Shift Prerequisites**: Duty Engineers **must** complete both **Microsoft Authenticator (2FA)** enrollment and **Connect Microsoft** (Outlook Web + Teams Web verified) before starting a shift or accepting a handover.
   - **Strict Password Policy & Credential Emails (SMTP + Microsoft Graph Fallback)**: Permanent passwords require at least 8 characters with 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special symbol. Admin-assigned temporary passwords (8–20 characters) on user creation or password reset are emailed via **SMTP** (with automatic fallback to **Microsoft Graph API** if SMTP fails or is unconfigured).
   - **Admin Console**: Manage users (**Serial No.** view, password resets, 2FA resets, activation), weekly shift rotation matrix, audit trail, System Email Delivery (SMTP + Microsoft Graph API + Test Email), and live **Assertion Portal Check** / **Email Check** / **Shift Defaults** settings under **Settings** without restarting the server. Admins cannot start shifts, receive handovers, or configure Duty Engineers' OnCall webhooks in the UI.
   - **Duty Engineer Console**: Connect personal Microsoft session, enroll 2FA, configure personal Grafana OnCall webhook, arm audio buzzer, select monitoring client(s), start standard **8h shifts** (`Start 8h Shift`), monitor live telemetry/activity stream/screencast/real-time `Alarms Detonated` count, and perform two-phase shift handovers (with 10-minute overlap window and missed-handover safety halt).
   - **30-Day Per-Engineer Shift Logs (`Logs/`)**: Automatically maintains `Logs/<Engineer Name (username)>/<YYYY-MM-DD>, <Start Time> to <End Time>.log` containing all shift events (excluding 5s countdown ticks) and automatically deletes `.log` files older than 30 days.

---

## Quick Start (Watch Desk Web App)

### 1. Install & Verify
```bash
npm ci
npx playwright install chromium
npm run doctor
npm test
```

### 2. Configure Server Environment (`.env`)
```bash
cp .env.example .env
```
Set `PORT` (default `3000`) and `JWT_SECRET` in `.env` (plus optional `APP_URL`, SMTP, or Microsoft Graph settings). All operational and mail settings can also be managed live inside Admin → **System Settings** and persisted in SQLite (`data/automation.db`).

### 3. Launch Watch Desk Control Server
```bash
npm start
```
Visit **http://localhost:3000** in any modern browser.
- **Admin** logs in to configure System Settings (SMTP / Microsoft Graph API for onboarding emails, monitored mailboxes, portal URLs) and Duty Engineer accounts.
- Each **Duty Engineer** logs in, changes their temporary password, sets up **2FA Setup** (Microsoft Authenticator), and clicks **Connect Microsoft** inside Watch Desk to sign into their personal Outlook Web & Teams session before starting or accepting a shift.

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
| `npm test` | Runs full verification suite (`node --test` integration checks + OTP extraction cases) |
| `npm run doctor` | Verifies India timezone, desktop audio dependencies, writable paths, and Chromium launch |
| `sudo node /usr/local/lib/watch-desk/voice/scripts/voice_doctor.js` | Verifies the self-hosted voice stack (Asterisk modules, ARI, ack listener, prompts, TTS) |
| `sudo node /usr/local/lib/watch-desk/voice/scripts/voice_provision.js` | Creates/updates Asterisk SIP extensions from User Management (`--rotate <user>`, `--dry-run`) |
| `npm run test:voice` | Runs the voice escalation tests against a mock Asterisk ARI |
| `npm run stop:alarm` | Externally cancels active local desktop alarms and resets volume to 25% |
| `npm run start:cli` | Runs legacy standalone CLI mode |

---

## Architecture Overview

```text
├── index.js                         # Legacy standalone CLI runner
├── browser-sessions/                # Per-Duty-Engineer isolated Chromium profiles (<username>/)
├── Logs/                            # Auto-created 30-day per-Duty-Engineer shift log folders
├── src/
│   ├── config.js                    # Live settings provider & paired selection normalization
│   ├── mailService.js               # Zero-dependency SMTP primary + Microsoft Graph API fallback emailer
│   ├── shiftLogStore.js             # 30-day per-engineer shift log writer & auto-pruner
│   ├── db/
│   │   └── database.js              # SQLite persistence, password policy, Microsoft flags, shifts & settings
│   ├── server/
│   │   ├── apiServer.js             # HTTP REST API, 206 byte-range audio server, SSE & crash handlers
│   │   ├── auth.js                  # HMAC-SHA256 JWT token generation & verification
│   │   ├── totp.js                  # RFC 6238 TOTP 2FA engine (issuer: Watch Desk)
│   │   ├── qrEncoder.js             # Zero-dependency ISO/IEC 18004 QR SVG generator
│   │   ├── broadcaster.js           # Server-Sent Events (SSE) logs, status & multi-target frames
│   │   ├── microsoftConnect.js      # Isolated headless Chromium manager for interactive Connect Microsoft UI
│   │   ├── handoverManager.js       # Single-runner mutex, mandatory 2FA/MS gates, 3 shift modes & handover
│   │   └── automationWorker.js      # Concurrent monitoring, AbortController shutdown & :00 Teams reports
│   ├── browserSession.js            # Per-engineer Chromium profile loader & isolated portal BrowserContexts
│   ├── emailMonitor.js              # Abort-safe multi-mailbox Outlook scanner, 60m tab refresh & OTP poller
│   ├── portalChecker.js             # Abort-safe multi-portal checker & Event ID / timeline parser
│   ├── teamsNotifier.js             # Abort-safe personal "(You)" Teams hourly status reporter
│   ├── alarmPlayer.js               # Per-engineer desktop audio buzzer & phone provider router (asterisk/grafana/none)
│   ├── voice/                       # Self-hosted voice: ARI client, escalation, TTS, readiness, provisioning, doctor
│   ├── desktopAudio.js              # Cross-platform desktop audio commands (macOS, Linux, Windows)
│   ├── networkMonitor.js            # Parallel TCP/DNS/HTTPS 3-stage connectivity probe
│   ├── preflight.js                 # Desktop audio, timezone & Chromium preflight validator
│   ├── setup.js                     # Optional CLI Outlook/Teams login helper (--user <username>)
│   ├── scheduler.js                 # CLI startup scheduling helper
│   ├── emailCoverage.js             # Minute-resolution email coverage ledger (used by legacy CLI)
│   └── logger.js                    # Formatted console logger with live SSE subscriber broadcast
├── public/
│   ├── index.html                   # Watch Desk Control Center UI (Fluent layout & Connect Microsoft modal)
│   ├── style.css                    # Outlook Fluent light theme with #2a2ca1 Assertion purple accents
│   └── app.js                       # Client state, target pickers, Web Audio fallback & disconnect buzzer guard
├── deploy/asterisk/                 # Asterisk 22 LTS installer, config templates, systemd unit (--with-voice)
└── scripts/
    ├── test_voice.js                # Voice escalation tests against a mock Asterisk ARI
    ├── voice_provision.js           # WatchDesk users -> Asterisk PJSIP extensions (root-owned copy runs it)
    ├── voice_doctor.js              # Voice stack health check (root-owned copy runs it)
    ├── test_enterprise.js           # RBAC, 2FA, Microsoft gates, mail fallback, handover & abort tests
    ├── test_parity.js               # Timezone, Teams (You) formatting & portal deduplication tests
    ├── test_reporting.js            # Legacy CLI gated reporting tests
    ├── test_otp_extraction.js       # Assertion Cloud OTP format regression tests
    ├── test_portal_incident_age.js  # Live portal incident age diagnostic utility
    ├── doctor.js                    # Environment sanity check script
    ├── stop_alarm.js                # External alarm kill utility
    └── generate_nuclear_alarm.py    # Script to regenerate sounds/alarm.wav
```
