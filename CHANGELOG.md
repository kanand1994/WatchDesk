# Changelog

## v2.0

### Added
- **Incident Email Table Extraction & Outbound International Call Counting (`emailMonitor.js`, `portalChecker.js`, `automationWorker.js`, Watch Desk Web UI)**:
  - Automatically opens newly detected `Active Security Incident Detected` emails in Outlook Web and extracts `Event ID`, `Extension` (strictly from the `Extension` table column), and `Incident Created At`.
  - Immediately verifies the `Event ID` in Assertion Portal Incident Viewer (alerting Duty Engineer with normal Web UI buzzer and skipping if not found), and when `Extension` is blank, opens the row's `(i)` modal to confirm `Extension` is blank before skipping with `0 calls made`.
  - When `Extension` is present, navigates Dashboard → `Calls Screened` circle → `OUTBOUND` → `Filter` (`Calling number` = extension, `Start time` = `Incident Created At` converted to IST − 1 minute, `End time` = EOD `23:59`, `Yesterday`–`Today` range when crossing midnight), paginates all rows, counts `Called number` entries with ≥ 10 digits excluding `+230...`, `020230...`, and ≤ 8-digit numbers (including duplicates, ignoring dispositions), and displays the call count and full called-numbers list in the new **Incident Outbound Call Analysis** table and alarm banner on Watch Desk Web UI (leaving Grafana OnCall and hourly Teams messages unchanged).

### Fixed
- **Visible `react-date-range` Calendar Selection (`portalChecker.js`)**: Targeted `.rdrCalendarWrapper:visible` with Playwright clicks in `clickRdrDay` so `Yesterday` → `Today` range selection reliably updates React state across midnight.
- **Dead Code Cleanup (`emailMonitor.js`)**: Removed unused `clearUsedOtpCache` helper.

## v1.5

### Fixed
- **Stale Portal OTP Reuse & Thread Extraction (`emailMonitor.js`)**: Removed the blind row-0 fallback that could immediately grab an older verification code whenever Outlook delivery took longer than ~8 seconds, tightened the timestamp window to the OTP request minute, added per-mailbox tracking of already-used OTPs (60-minute TTL), and scanned all reading-pane message bodies so grouped Outlook threads skip used codes and extract only fresh OTPs.
- **Headless Server Audio Log Noise (`alarmPlayer.js`)**: Handled missing local Linux audio utilities (`pactl`, `paplay`, `espeak-ng`) quietly on headless servers so alarms do not emit repeated `ENOENT` errors while Web Console buzzers and Grafana OnCall continue operating normally.

## v1.4

### Changed
- **Portal Incident Completion State (`ACTION_COMPLETE`)**: Updated portal incident lifecycle tracking to complete and trigger the distinct completion chime once when an incident's `Incident State` becomes `ACTION_COMPLETE` (while still treating `RESOLVED` as finished and ringing once only if an incident skipped `ACTION_COMPLETE`), then returning monitoring to normal without re-ringing.
- **Soft 5-Minute Reminder Buzzer**: Kept the full emergency siren and Grafana OnCall alert on initial portal incident detection, while switching subsequent 5-minute reminder checks for already-open incidents to a lighter, softer Web Audio reminder tone with an amber reminder banner until acknowledged or `ACTION_COMPLETE`.

## v1.3

### Changed
- **Update Confirmation Prompt & Post-Patch Checks**: `patch.sh` displays the currently installed server version, requires typing `yes` (defaulting to `No`) to proceed, and prints a post-update summary (`Watch Desk`, previous version, release commit ID, and 13 server/permission checks).

## v1.2

### Changed
- **Simplified Versioning (`v1.2`)**: Removed separate patch numbers (`PATCH` / `patchNumber`) so Watch Desk uses a single clean version (`v1.2`, incrementing to `v1.3` for minor changes or `v2.1` for major releases).
- **Left-Rail Info (`i`) Version Popup**: Moved version display out of Settings into a dedicated `Info` (`i`) button just above `Settings` on the left rail for all users, opening a popup showing `Watch Desk` and the installed version (`v1.2`).
- **Admin Dashboard Auto-Refresh Pill**: Replaced the previous auto-refresh controls across Settings sub-pages with a clean live pill (`Updated HH:MM:SS (Asia/Calcutta) | Next in 0:05`) strictly on the Admin Dashboard, refreshing every 5 seconds.

## v1.1 (Patch #1)

### Added
- **5-Minute Shift Start Lockout**: Assigned Duty Engineers must start or take handover within 5 minutes (`12:05 PM`, `8:05 PM`, `4:05 AM` IST); past `:05`, Shift Start is blocked unless an Admin reassigns the slot or the server restarted mid-shift.
- **Explicit Audit Trail for Self-Claimed Handovers**: Incoming Duty Engineers can self-claim handover during the 5-minute handover window (`11:55–12:00`, `19:55–20:00`, `03:55–04:00` IST) when the outgoing engineer fails to initiate it, recording `HANDOVER_NOT_GIVEN` and `HANDOVER_SELF_CLAIMED` in the Admin Audit Trail.
- **Persistent Portal Incident Lifecycle & Resolved Sound**: Tracks portal `Event ID`s across 5-minute checks, handovers, and restarts; repeats emergency buzzer every 5 minutes until `RESOLVED` (with Grafana OnCall fired once on first detection), then rings a distinct Resolved chime once and stops.
- **Admin Dashboard 5-Second Auto-Refresh**: Auto-refreshes Admin Dashboard, User Management, and Audit Trail every 5 seconds with a Pause/Resume toggle and last-updated timestamp.
- **Settings Version & Patch Display**: Displays `v1.1 (Patch #1)` in the top-right corner of Settings for all users, plus `/api/health` and `/api/status` version metadata.
- **One-Command Server Patcher**: Added `deploy/patch.sh` to apply release patches cleanly without erasing existing users, settings, logs, browser sessions, or SSL configuration.

### Fixed
- **Portal Midnight `readonly` Date Picker Crash**: Fixed Assertion Portal `Yesterday -> Today` date selection at `00:00–00:10 IST` by clicking `react-date-range` calendar cells instead of calling `.fill()` on `readonly` inputs.
- **Cross-Browser Buzzer Reliability (Chrome & Safari)**: Fixed un-unlocked login/reloaded tabs, Safari `interrupted` `AudioContext` state, async `resume()` race, and stalled `<audio>` detection; added clickable topbar Buzzer arm indicator.
- **Handover & Alarm Scoping**: Restricted handover notifications to participating engineers, alarm banner/stop permissions to the target active Duty Engineer, Weekly Roster enforcement across Start Shift & Handover, and fixed false `"Reassigned"` labels on fresh/auto-rotated weeks.
- **Teams Delivery Verification & Nginx SSE**: Verified Teams compose box clearance and chat pane rendering without duplicate retries, and updated Nginx SSE proxy route from `/api/events` to `/api/stream`.
