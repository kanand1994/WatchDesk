# Staging test checklist: self-hosted voice alerts (v1.2)

Run on a **staging** RHEL 9 server with SELinux **enforcing** and firewalld **running**, before any production rollout.
You need two Android phones with Linphone (A = on-shift engineer, B = backup) on the voice network, plus one Admin login.
Tick each box and note anything unexpected. Items marked **Send back** must be returned for review before release.

Placeholders: `<CIDR>` = office/VPN range the phones use, `<SERVER>` = the server's address on that network.

---

## 1. Install

- [ ] `getenforce` prints `Enforcing`; `systemctl is-active firewalld` prints `active`.
- [ ] Fresh install: `sudo ./install.sh --with-voice --voice-cidr <CIDR>`. For an existing install: `sudo bash ./asterisk/install-asterisk.sh --voice-cidr <CIDR>`.
- [ ] Without `--voice-cidr`, or with `0.0.0.0/0`, the installer refuses to run.
- [ ] Log shows `OpenPGP signature verified: asterisk-22.x.y.tar.gz signed by F2FC93DB7587BD1FB49E045A5D984BE337191CE7`, then `SHA-256 of the verified tarball: <hash>`.
      **Send back:** the version and hash, so they can be pinned (`ASTERISK_SHA256`).
- [ ] Negative test (it stops before building anything): export any other public key, e.g. `gpg --export -a <some-other-key> > /tmp/wrong.asc`, then run
      `sudo bash ./asterisk/install-asterisk.sh --voice-cidr <CIDR> --asterisk-version 22.11.0 --asterisk-gpg-key /tmp/wrong.asc`.
      The install must stop with "The imported key is not F2FC93DB…", and Asterisk is not rebuilt or reconfigured.
- [ ] Running `sudo bash /opt/watch-desk/asterisk/install-asterisk.sh ...` is impossible (the file is not there) and the installer refuses any copy under `/opt/watch-desk`.
- [ ] `ls -ld /usr/local/lib/watch-desk/voice /usr/local/lib/watch-desk/voice/scripts/*` shows `root root`, with no write bit for group/other. `ls -ld /var/lib/watch-desk-voice` shows `drwx------ root root`.
- [ ] `/usr/sbin/asterisk -V` prints `Asterisk 22.x.y`.
- [ ] `systemctl status asterisk watch-desk`: both `active (running)`.
- [ ] `sudo node /usr/local/lib/watch-desk/voice/scripts/voice_doctor.js` prints `Voice check: all good.`
      **Send back:** the full output if anything fails.
- [ ] `sudo asterisk -rx "module show like pjsip"` lists `res_pjsip_registrar.so`, `res_pjsip_authenticator_digest.so`, `res_pjsip_nat.so` and `res_pjsip_acl.so` as **Running**. `res_pjsip_endpoint_identifier_anonymous.so` is **not** loaded.
- [ ] `sudo firewall-cmd --list-rich-rules` shows exactly 3 rules for `<CIDR>`: 5060/udp, 5060/tcp, 10000-10100/udp.
- [ ] `sudo ss -lntup | grep -E ':(5060|8088|3001)\b'`: 8088 and 3001 are bound to `127.0.0.1` only; 5060 to `0.0.0.0`.
- [ ] Re-running the same install command finishes without rebuilding Asterisk and keeps existing SIP passwords.

## 2. Provision two extensions

- [ ] As Admin, open User Management → **Set Ext.**: engineer A = `PJSIP/1001`, engineer B = `PJSIP/1002`.
- [ ] `sudo node /usr/local/lib/watch-desk/voice/scripts/voice_provision.js` prints `new 2` and two credential lines.
- [ ] `ls -l /etc/asterisk/pjsip_watchdesk_users.conf` shows `-rw-r----- root asterisk`.
- [ ] Running it again prints `new 0, unchanged 2` and no passwords.
- [ ] User Management shows both extensions as **Offline** (no phone registered yet).

## 3. Register Linphone

- [ ] On both phones, set up Linphone as in the README (UDP, push off, battery unrestricted, keep-alive on).
- [ ] `sudo asterisk -rx "pjsip show contacts"` shows both contacts as `Avail`.
- [ ] User Management shows both as **Online**, within about 30 s.
- [ ] Calling **600** from phone A plays the echo test and you hear yourself.
- [ ] Calling any other number from phone A is rejected, i.e. there is no outbound dialling.
- [ ] A wrong password on a third device fails to register, and `/var/log/asterisk/security.log` logs the failed attempt.
- [ ] *(If possible)* Registering from an address outside `<CIDR>` (e.g. mobile data without VPN) is refused, with nothing reaching Asterisk or an ACL entry in security.log.

## 4. Test call

- [ ] Engineer A: Settings → OnCall Phone Setup → **Place Test Call**. Phone A rings with caller ID `Watch Desk`.
- [ ] You can understand the prompt. Pressing **1** plays "thank you" and the call ends.
- [ ] The call log on the Voice Escalation card shows the test call as acknowledged.

## 5. Real escalation (ignore the call: backup is called)

- [ ] Engineer A starts a shift and picks engineer B as Voice Backup. With both phones online, no readiness dialog appears.
- [ ] Trigger a real alert, e.g. block the portal from the server for one check: `sudo firewall-cmd --add-rich-rule='rule family=ipv4 destination address=<portal-ip> reject'`. Remove it afterwards.
- [ ] Phone A rings. Do not answer it. After the configured attempts, **phone B** rings.
- [ ] The dashboard card shows round/attempt and who is being called; the call log shows `no_answer` for A.
- [ ] *(Optional, Admin tier)* Ignore B too. The Admin's phone rings if the Admin has an extension and **Call Admins as the last tier** is on.

## 6. Press 1: acknowledged + thank-you

- [ ] On the next call, answer and press **1**. You hear "thank you" and the call ends.
- [ ] No further calls follow. The card shows the escalation acknowledged via phone, and the audit trail has the ack.
- [ ] Re-triggering the same alert within 15 minutes does **not** call again (the log says `SUPPRESSED`).

## 7. Emergency Stop cancels

- [ ] Start a new escalation (a different alert). While phone A is ringing, engineer A clicks **Emergency Stop**.
- [ ] The ringing call is hung up and no further calls are made.
- [ ] The audit trail has `VOICE_ESCALATION_CANCELLED ... via Emergency Stop`, and the escalation status is `CANCELLED`.

## 8. Phone offline warning

- [ ] Put phone A in airplane mode. Within about 1 minute User Management shows A **Offline**.
- [ ] Engineer A clicks Start Shift. The readiness dialog lists "Your phone is offline".
      **Cancel** does not start the shift; **I understand, continue** does, and the audit trail has `VOICE_OFFLINE_ACKNOWLEDGED`.
- [ ] Set engineer A's platform to iPhone in OnCall Phone Setup. Start Shift now shows the iOS warning. Set it back to Android.
- [ ] During a running shift, leave phone A offline. After 3 to 4 minutes A's browser buzzer sounds, the dashboard shows "PHONE OFFLINE", and `VOICE_ENDPOINT_OFFLINE` is audited.
- [ ] Turn phone A back on. The warning clears, the buzzer stops (if it was the phone-offline alarm), and `VOICE_ENDPOINT_ONLINE` is audited.

## 8b. Voice system down

- [ ] `sudo systemctl stop asterisk`. Within 3 to 4 minutes **both** the engineer and Admin dashboards show **Voice system down**, and `VOICE_ASTERISK_UNREACHABLE` is audited once. With a shift running, the on-shift engineer also gets the phone-offline buzzer.
- [ ] `sudo systemctl start asterisk`. Within about 1 minute the warning clears and `VOICE_ASTERISK_REACHABLE` is audited.

## 9. Restart mid-escalation

- [ ] Start an escalation, and while phone A is ringing run `sudo systemctl restart watch-desk`.
- [ ] After the restart the escalation resumes from round 1 (the log shows it resumed) and phone A rings again.
- [ ] Pressing 1 still acknowledges it. Tokens from before the restart are rejected; new calls work.
- [ ] `sudo systemctl restart asterisk` while idle: phones re-register within about 1 minute and the next test call works.

## 10. SELinux

- [ ] `sudo ausearch -m avc,user_avc -ts today` shows `<no matches>`.
- [ ] If there are matches:
      `sudo ausearch -m avc,user_avc -ts today | audit2allow -a -m watchdesk_voice > watchdesk_voice.te`
      **Send back:** `watchdesk_voice.te` together with the raw `ausearch` output. Do **not** load the module on production. It is reviewed and committed as a deliberate policy, never guessed.
- [ ] `ls -Z /usr/sbin/asterisk /etc/asterisk /var/lib/asterisk/sounds/watchdesk` shows the expected asterisk types (e.g. `asterisk_exec_t`, `asterisk_etc_t`, `asterisk_var_lib_t`).

## 11. Upgrade path and uninstall

- [ ] On a v1.1 server without voice, run `sudo ./patch.sh`. `.env` gains `ALERT_PHONE_PROVIDER=grafana`, and Grafana OnCall test alerts still work.
- [ ] `sudo /opt/watch-desk/uninstall.sh --keep-data` stops and disables Asterisk, removes the 3 rich rules, and keeps `/etc/asterisk`.
- [ ] A full `sudo /opt/watch-desk/uninstall.sh` removes Asterisk, `/etc/asterisk`, the rules and the `asterisk` user.

---

**Send back summary:** the Asterisk version + SHA-256, the `voice_doctor.js` output, any `audit2allow` output, and any unticked box with what you saw.
