# Changelog

## v1.2 (Patch #1)

> ⚠️ **Rule change: Admins can now be phoned.** Until v1.1, phone alerts went only to the active Duty Engineer (no Admin fallback). From v1.2, self-hosted voice escalation calls **on-shift engineer → backup engineer → Admins** by default (`VOICE_CALL_ADMINS=true`). To keep the old rule, set `VOICE_CALL_ADMINS=false` in `.env` before first boot, or untick **Call Admins as the last tier** in **Settings → Shift Defaults**.

### Added
- **Self-hosted voice alerts (no third-party call service)**: WatchDesk phones engineers through Asterisk 22 LTS on the same server (ARI on `127.0.0.1` only) to Linphone softphones on the office network/VPN. The call reads out the alert; press **1** to acknowledge (Asterisk confirms with "thank you").
- **Escalation chain**: on-shift engineer → backup (picked at **Start Shift / Accept Handover**, else the next roster engineer) → Admins, with configurable attempts per person, ack wait, ring time and rounds (**Settings → Shift Defaults**). One escalation at a time; new alerts join it and the call says "multiple alerts". Acknowledged alert keys are quiet for 15 minutes (`VOICE_ACK_COOLDOWN_MIN`), even across restarts. An unanswered chain is logged loudly, audited (`VOICE_ESCALATION_UNACKED`) and re-raises the browser buzzer.
- **Voice Escalation card** on the engineer and Admin dashboards: live calls, joined alerts, an **Acknowledge & Stop Calls** button, the call log and a "nobody dialable" error (`VOICE_NO_DIALABLE_TARGET`).
- **Phone readiness**: User Management shows each extension online/offline. Start Shift / Accept Handover warns when the engineer's or backup's phone is offline (or the engineer uses iOS) and continues only after **I understand, continue** (audited as `VOICE_OFFLINE_ACKNOWLEDGED`). During a shift the on-shift phone is checked every 60 s; offline for more than 3 minutes raises the engineer's buzzer, a dashboard warning and `VOICE_ENDPOINT_OFFLINE` (cleared with `VOICE_ENDPOINT_ONLINE`).
- **Test calls** for engineers (themselves) and Admins (anyone), plus echo test extension `600` on every phone.
- **Installer**: `sudo ./install.sh --with-voice --voice-cidr <CIDR>` builds Asterisk 22 LTS from source, configures it, opens SIP/RTP only to that network, provisions extensions and runs health checks. `voice_provision.js` creates/rotates SIP accounts from User Management, and `voice_doctor.js` checks the whole voice stack. Both run as root from a root-owned copy in `/usr/local/lib/watch-desk/voice/`.
- **Voice system down**: if Asterisk is unreachable for more than 3 minutes, every dashboard (Admins included) shows a distinct **Voice system down** warning and `VOICE_ASTERISK_UNREACHABLE` is audited once. The on-shift engineer's phone also counts as offline. `VOICE_ASTERISK_REACHABLE` is audited when it recovers.

### Changed
- **Phone provider switch** `ALERT_PHONE_PROVIDER=asterisk|grafana|none` (unset = `asterisk`). The Grafana Cloud OnCall path is unchanged. **`patch.sh` pins `ALERT_PHONE_PROVIDER=grafana` on existing servers**, so upgrading never changes how phones ring until an Admin switches deliberately.
- **Emergency Stop** now also cancels an open voice escalation (status `CANCELLED`, audited as `VOICE_ESCALATION_CANCELLED`). Shift boundaries and internal alarm stops do not stop calling.
- The dashboard **Acknowledge** button and `/api/alarm/stop` also acknowledge the voice escalation.

### Security
- **Signed Asterisk source**: the build stops unless `asterisk-<version>.tar.gz.asc` verifies against the pinned Asterisk Development Team release key (`F2FC93DB7587BD1FB49E045A5D984BE337191CE7`; sources in the README). The tarball SHA-256 is pinned in addition after the staging run.
- **No root execution of service-writable code (voice parts)**: the voice tools root runs are installed root-owned (`root:root 0755`) in `/usr/local/lib/watch-desk/voice/` and use Node built-ins only. The voice install state lives in root-only `/var/lib/watch-desk-voice/` and is parsed, never sourced. `install-asterisk.sh` refuses to run from `/opt/watch-desk` and refuses to write through symlinks there.
- SIP and RTP are accepted only from `--voice-cidr`: firewalld rich rules in the default zone plus a PJSIP ACL on registrations and contacts. No anonymous/guest endpoint, no outbound dialling, one phone per extension, 24-character random SIP passwords.
- ARI listens on `127.0.0.1` only; its password is generated, kept in `.env` (mode 600) and stored as a SHA-512 crypt hash in `ari.conf`. Phone acknowledgements arrive on a separate loopback-only listener and are verified with a per-call HMAC token.
- Failed SIP registrations are written to `/var/log/asterisk/security.log` (fail2ban optional, see README).

### Known limitations (Phase 1)
- **iOS**: Linphone on iPhone cannot reliably ring in the background without Apple push through a third-party service. iOS engineers rely on the console/browser buzzer; this is shown in settings, User Management and the Start Shift check.
- Softphone extensions only; a SIP trunk to real phone numbers is a later configuration change (the dial target is already an abstract `PJSIP/...` string).

### Known issue / follow-up (pre-existing, not changed in this release)
- `/opt/watch-desk` is owned by the `watchdesk` service account, yet root still uses some of it. `install.sh`, `uninstall.sh` and `patch.sh` are copied there and may be run as root from that path. `uninstall.sh` and `install.sh` also `source` `/opt/watch-desk/.install-state`, and `chmod`/`chown` files there. A compromised service account could therefore get code executed as root. Until this is fixed, run these scripts only from a root-owned extracted release directory. Follow-up: root-owned install state and scripts, as already done for the voice parts above.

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
