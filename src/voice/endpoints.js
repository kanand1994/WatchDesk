'use strict';

/**
 * Softphone registration state (via ARI GET /endpoints/{tech}/{resource}),
 * Start Shift / Accept Handover voice readiness, and the in-shift offline monitor.
 *
 * States: online | offline | unknown (as reported by Asterisk)
 *         not_provisioned (Asterisk has no such endpoint) | error (ARI unreachable)
 *         none (no extension configured) | unsupported (dial string other than PJSIP/<ext>, e.g. a trunk)
 */

const ONLINE = 'online';

function parsePjsipEndpoint(dial) {
  const m = /^PJSIP\/([A-Za-z0-9_.-]{1,80})$/i.exec(String(dial || '').trim());
  return m ? { tech: 'PJSIP', resource: m[1] } : null;
}

async function getEndpointState(ari, dial) {
  if (!String(dial || '').trim()) return 'none';
  const parsed = parsePjsipEndpoint(dial);
  if (!parsed) return 'unsupported';
  try {
    const ep = await ari.getEndpoint(parsed.tech, parsed.resource);
    if (!ep) return 'not_provisioned';
    return ['online', 'offline', 'unknown'].includes(ep.state) ? ep.state : 'unknown';
  } catch (_) {
    return 'error';
  }
}

function describeState(state) {
  switch (state) {
    case 'online': return 'online';
    case 'offline': return 'offline (Linphone not registered)';
    case 'unknown': return 'unknown (Asterisk has not confirmed registration yet)';
    case 'not_provisioned': return 'not provisioned in Asterisk (run voice_provision.js)';
    case 'error': return 'unknown (Asterisk ARI unreachable)';
    case 'none': return 'no voice extension configured';
    case 'unsupported': return 'not a softphone extension (state not checked)';
    default: return state;
  }
}

const IOS_WARNING = 'iOS: in Phase 1 Linphone on iPhone cannot reliably ring while it is in the background (no push service). '
  + 'Keep the WatchDesk console open: the browser buzzer is your primary alert.';

/**
 * Checks the on-shift engineer and the backup that would be dialed.
 * Returns { ok, items, warnings }. ok=false means the UI must show the warnings and
 * get an explicit "I understand, continue" before the shift starts. Never hard-blocks.
 */
async function checkVoiceReadiness({ db, ari, primaryUserId, backupUserId = null, autoBackupUserId = null }) {
  const items = [];
  const warnings = [];
  let ariDown = false;

  const inspect = async (userId, role, auto) => {
    const u = userId ? db.getUserById(userId) : null;
    if (!u || !u.active) return null;
    const state = await getEndpointState(ari, u.voice_endpoint);
    if (state === 'error') ariDown = true;
    const item = { role, auto, userId: u.id, name: u.name, state, device: u.voice_device || '' };
    items.push(item);
    return item;
  };

  const primary = await inspect(primaryUserId, 'primary', false);
  if (primary) {
    if (primary.state === 'none') warnings.push('You have no voice extension: calls will skip you and go straight to your backup/admins.');
    else if (primary.state !== ONLINE && primary.state !== 'unsupported' && primary.state !== 'error') {
      warnings.push(`Your phone is ${describeState(primary.state)}. You will NOT be reached by phone until it shows online.`);
    }
    if (primary.device === 'ios') warnings.push(IOS_WARNING);
  }

  const chosen = backupUserId !== null && backupUserId !== undefined && backupUserId !== '';
  const bId = chosen ? parseInt(backupUserId, 10) : autoBackupUserId;
  const backup = bId && bId !== primaryUserId ? await inspect(bId, 'backup', !chosen) : null;
  if (!backup) {
    warnings.push('No backup engineer is available: if you miss the call, only admins (if enabled) will be called.');
  } else if (backup.state !== ONLINE && backup.state !== 'unsupported' && backup.state !== 'error') {
    warnings.push(`${chosen ? 'Your chosen' : 'The automatic'} backup ${backup.name}'s phone is ${describeState(backup.state)}.`);
  }

  if (ariDown) warnings.unshift('Asterisk is not reachable: NO voice calls can be placed right now. Tell an admin.');
  return { ok: warnings.length === 0, items, warnings };
}

/**
 * Every intervalMs:
 * - Asterisk itself: ARI unreachable for longer than offlineAfterMs means NOBODY can be
 *   called -> "Voice system down" warning for everyone (Admins included) + one
 *   VOICE_ASTERISK_UNREACHABLE audit; VOICE_ASTERISK_REACHABLE when it is back. Checked
 *   whether or not a shift is running.
 * - The on-shift engineer's softphone (ARI down counts as offline too). Offline for longer
 *   than offlineAfterMs -> dashboard warning + their browser buzzer + VOICE_ENDPOINT_OFFLINE.
 *   Cleared (VOICE_ENDPOINT_ONLINE) when it comes back or the shift changes.
 */
class EndpointMonitor {
  constructor({ db, ari, getOnShiftUser, broadcaster, logger, now = () => Date.now(), intervalMs = 60000, offlineAfterMs = 180000 }) {
    Object.assign(this, { db, ari, getOnShiftUser, broadcaster, logger, now, intervalMs, offlineAfterMs });
    this.tracked = null; // { userId, name, offlineSince, alerted, alarmReason }
    this.system = null; // { downSince, alerted } while ARI is unreachable
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    this._trackSystem(await this.ari.ping());
    const onShift = this.getOnShiftUser();
    if (!onShift) return this._clear(null);
    if (this.tracked && this.tracked.userId !== onShift.id) this._clear(null);
    const u = this.db.getUserById(onShift.id);
    const state = await getEndpointState(this.ari, u && u.voice_endpoint);
    // Re-check after the await: the shift may have changed hands meanwhile.
    const still = this.getOnShiftUser();
    if (!still || still.id !== onShift.id) return undefined;

    if (state === ONLINE || state === 'none' || state === 'unsupported') return this._clear(state);
    const nowMs = this.now();
    if (!this.tracked) this.tracked = { userId: onShift.id, name: onShift.name, offlineSince: nowMs, alerted: false, alarmReason: null };
    if (!this.tracked.alerted && nowMs - this.tracked.offlineSince >= this.offlineAfterMs) this._alert(state, nowMs);
    return undefined;
  }

  _trackSystem(up) {
    const nowMs = this.now();
    if (up) {
      const s = this.system;
      this.system = null;
      if (!s || !s.alerted) return;
      const mins = Math.round((nowMs - s.downSince) / 60000);
      this.logger.success(`📞 Asterisk is reachable again (voice system was down ~${mins} min).`);
      try { this.db.logAudit(null, 'VOICE_ASTERISK_REACHABLE', `Asterisk reachable again after ~${mins} min; voice calls possible`); } catch (_) {}
      this.broadcaster.updateStatus({ voiceSystemDown: null });
      return;
    }
    if (!this.system) this.system = { downSince: nowMs, alerted: false };
    if (this.system.alerted || nowMs - this.system.downSince < this.offlineAfterMs) return;
    this.system.alerted = true;
    const mins = Math.round((nowMs - this.system.downSince) / 60000);
    const message = `VOICE SYSTEM DOWN: Asterisk has been unreachable for ${mins} min. Nobody can be phoned; watch the console and buzzer, and restart Asterisk (systemctl status asterisk).`;
    this.logger.alarm(`📵 ${message}`);
    try { this.db.logAudit(null, 'VOICE_ASTERISK_UNREACHABLE', message); } catch (_) {}
    this.broadcaster.updateStatus({ voiceSystemDown: { since: new Date(this.system.downSince).toISOString(), message } });
  }

  _alert(state, nowMs) {
    const t = this.tracked;
    const mins = Math.round((nowMs - t.offlineSince) / 60000);
    const reason = `PHONE OFFLINE: ${t.name}'s voice extension is ${describeState(state)} for ${mins} min. Voice alerts cannot reach them.`;
    t.alerted = true;
    t.alarmReason = reason;
    this.logger.alarm(`📵 ${reason}`);
    try { this.db.logAudit(t.userId, 'VOICE_ENDPOINT_OFFLINE', reason); } catch (_) {}
    const st = this.broadcaster.getStatus();
    const patch = { voiceEndpointWarning: { userId: t.userId, name: t.name, state, since: new Date(t.offlineSince).toISOString(), message: reason } };
    if (!st.alarmActive) {
      Object.assign(patch, {
        alarmActive: true,
        alarmType: 'incident',
        alarmSequence: (st.alarmSequence || 0) + 1,
        alarmReason: reason,
        alarmTargetUserId: t.userId,
      });
    } else {
      t.alarmReason = null; // another alarm owns the buzzer; don't silence it later
    }
    this.broadcaster.updateStatus(patch);
  }

  _clear(state) {
    const t = this.tracked;
    this.tracked = null;
    if (!t || !t.alerted) return;
    const back = state === ONLINE;
    const mins = Math.round((this.now() - t.offlineSince) / 60000);
    if (back) {
      this.logger.success(`📞 ${t.name}'s phone is back online (was offline ~${mins} min).`);
      try { this.db.logAudit(t.userId, 'VOICE_ENDPOINT_ONLINE', `${t.name}'s voice extension back online after ~${mins} min`); } catch (_) {}
    }
    const st = this.broadcaster.getStatus();
    const patch = { voiceEndpointWarning: null };
    if (t.alarmReason && st.alarmActive && st.alarmReason === t.alarmReason) {
      Object.assign(patch, { alarmActive: false, alarmType: null, alarmReason: null, alarmTargetUserId: null });
    }
    this.broadcaster.updateStatus(patch);
  }
}

module.exports = {
  parsePjsipEndpoint,
  getEndpointState,
  describeState,
  checkVoiceReadiness,
  EndpointMonitor,
  IOS_WARNING,
};
