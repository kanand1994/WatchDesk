'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { speechTextFor, prepareSound: defaultPrepareSound } = require('./tts');

const POLL_MS = 2000;

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(0, ms));
    if (t.unref) t.unref();
  });
}

/** Stable dedupe key for callers that don't pass one (legacy paths). */
function deriveAlertKey(reason = '') {
  const lower = String(reason).toLowerCase();
  if (lower.includes('missed shift start')) return 'missed-start';
  if (lower.includes('internet')) return 'internet';
  if (lower.includes('incident found on portal')) return 'portal-incident';
  if (lower.includes('incident email')) return 'email-incident';
  if (lower.includes('email') || lower.includes('outlook')) return 'email-failure';
  if (lower.includes('portal')) return 'portal-failure';
  if (lower.includes('teams')) return 'teams-failure';
  return `reason:${crypto.createHash('sha1').update(String(reason)).digest('hex').slice(0, 12)}`;
}

function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * Self-hosted phone escalation: on-shift engineer -> backup -> admins, N attempts each,
 * R rounds, stops on the first phone (DTMF 1) or console acknowledgement.
 * Only one escalation is open at a time; new alert keys join it (one ack covers all).
 */
class VoiceEscalationManager {
  constructor({
    db,
    ari,
    getConfig,
    resolveChain,
    prepareSound = defaultPrepareSound,
    logger,
    broadcaster = null,
    sleep = defaultSleep,
    now = () => Date.now(),
    onUnacked = null,
  }) {
    this.db = db;
    this.ari = ari;
    this.getConfig = getConfig;
    this.resolveChain = resolveChain;
    this.prepareSound = prepareSound;
    this.logger = logger;
    this.broadcaster = broadcaster;
    this.sleep = sleep;
    this.now = now;
    this.onUnacked = onUnacked;
    // Per-process key: tokens are only ever verified by the process that issued them.
    this.secret = crypto.randomBytes(32);
    this.open = null;
    this.testWaiters = new Map();
    this.runPromise = null;
    this.callsVersion = 0;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  start(reason, { alertKey } = {}) {
    const key = alertKey || deriveAlertKey(reason);
    const nowMs = this.now();
    const coolUntil = this._cooldownUntil(key, nowMs);
    if (coolUntil && nowMs < coolUntil) {
      const mins = Math.ceil((coolUntil - nowMs) / 60000);
      this.logger.warn(`📞 Voice escalation SUPPRESSED for "${key}" (acknowledged recently; cooldown ${mins} min left): ${reason}`);
      return { action: 'suppressed', alertKey: key };
    }

    if (this.open) {
      const esc = this.open;
      if (esc.alertKeys.includes(key)) {
        this.logger.info(`📞 Voice escalation #${esc.id} already open for "${key}" — not starting a second chain.`);
        return { action: 'duplicate', escalationId: esc.id, alertKey: key };
      }
      esc.alertKeys.push(key);
      esc.reasons.push(reason);
      this.db.updateVoiceEscalation(esc.id, { alertKeys: esc.alertKeys, reasons: esc.reasons });
      this.logger.warn(`📞 Alert "${key}" JOINED open voice escalation #${esc.id} (${esc.alertKeys.length} alerts; one ack covers all).`);
      this._publish();
      return { action: 'joined', escalationId: esc.id, alertKey: key };
    }

    const id = this.db.createVoiceEscalation({ alertKey: key, reason });
    this._open({ id, alertKeys: [key], reasons: [reason], round: 0 });
    this.logger.alarm(`📞 VOICE ESCALATION #${id} STARTED for "${key}": ${reason}`);
    return { action: 'started', escalationId: id, alertKey: key };
  }

  /** Console or phone acknowledgement of the open escalation. */
  acknowledge({ userId = null, userName = '', via = 'console', callId = null, escalationId = null } = {}) {
    const esc = this.open;
    if (!esc || (escalationId && esc.id !== Number(escalationId))) {
      return { ok: false, error: 'No open voice escalation to acknowledge.' };
    }
    const name = userName || this._userName(userId);
    this.open = null;
    this.db.updateVoiceEscalation(esc.id, {
      status: 'ACKED',
      ackedByUserId: userId,
      ackedByName: name,
      ackedVia: via,
      closedAt: new Date(this.now()).toISOString(),
    });
    if (via === 'phone' && callId) {
      this.db.updateVoiceCall(callId, { result: 'acked', detail: `Acknowledged by ${name} via phone`, ended: true });
    } else {
      this.db.createVoiceCall({
        escalationId: esc.id, userId, userName: name, tier: 'console', result: 'acked',
        detail: `Acknowledged by ${name} via ${via}`,
      });
    }
    esc.resolveAck();
    this.logger.success(`📞 Voice escalation #${esc.id} ACKNOWLEDGED by ${name} via ${via}. Calls stopped.`);
    this._publish();
    return { ok: true, escalationId: esc.id };
  }

  /** Emergency Stop kill switch: closes the open escalation as CANCELLED (no cooldown). */
  cancel({ userId = null, userName = '', reason = 'Emergency Stop' } = {}) {
    const esc = this.open;
    if (!esc) return { ok: false, error: 'No open voice escalation to cancel.' };
    const name = userName || this._userName(userId);
    this.open = null;
    this.db.updateVoiceEscalation(esc.id, {
      status: 'CANCELLED',
      ackedByUserId: userId,
      ackedByName: name,
      ackedVia: reason,
      closedAt: new Date(this.now()).toISOString(),
    });
    this.db.createVoiceCall({
      escalationId: esc.id, userId, userName: name, tier: 'console', result: 'cancelled',
      detail: `Cancelled by ${name} (${reason})`,
    });
    esc.resolveAck();
    this.logger.warn(`📞 Voice escalation #${esc.id} CANCELLED by ${name} (${reason}). Calls stopped.`);
    this._publish();
    return { ok: true, escalationId: esc.id };
  }

  /** Verifies the dialplan's CURL callback (loopback listener only). */
  handlePhoneAck({ id, call, who, token }) {
    const escId = Number(id);
    const callId = Number(call);
    const userId = Number(who);
    if (!Number.isInteger(escId) || !Number.isInteger(callId) || !Number.isInteger(userId) || !token) {
      return { ok: false, error: 'Missing or malformed ack parameters.' };
    }
    if (!this._verifyToken(escId, callId, userId, String(token))) {
      this.logger.warn(`📞 Rejected phone ack with invalid token (escalation ${escId}, call ${callId}).`);
      return { ok: false, error: 'Invalid ack token.' };
    }
    if (escId === 0) {
      const waiter = this.testWaiters.get(callId);
      if (!waiter) return { ok: false, error: 'Test call is no longer active.' };
      waiter();
      return { ok: true, test: true };
    }
    return this.acknowledge({ userId, via: 'phone', callId, escalationId: escId });
  }

  /** Rings a single user once with a test prompt; result lands in the call log. */
  testCall(user) {
    if (!user || !String(user.voice_endpoint || '').trim()) {
      throw new Error('This user has no voice extension configured.');
    }
    let resolveAck;
    const ackPromise = new Promise((r) => { resolveAck = r; });
    let acked = false;
    const ctx = {
      escalationId: 0,
      reasons: ['Test call'],
      isActive: () => !acked,
      ackPromise,
    };
    const cfg = this.getConfig();
    const callId = this.db.createVoiceCall({
      userId: user.id, userName: user.name, tier: 'test', endpoint: user.voice_endpoint, result: 'calling',
    });
    this.testWaiters.set(callId, () => {
      acked = true;
      this.db.updateVoiceCall(callId, { result: 'acked', detail: 'Test call acknowledged (pressed 1)', ended: true });
      resolveAck();
    });
    const done = this._placeCall(ctx, { tier: 'test', user }, { callId, cfg })
      .catch((err) => this.logger.error(`Test call failed: ${err.message}`))
      .finally(() => this.testWaiters.delete(callId));
    return { callId, done };
  }

  /** Resumes an escalation that was still open when the server stopped. */
  resumeOpen() {
    const rows = this.db.listOpenVoiceEscalations();
    if (rows.length === 0 || this.open) return null;
    const keep = rows[rows.length - 1];
    for (const extra of rows.slice(0, -1)) {
      this.db.updateVoiceEscalation(extra.id, { status: 'UNACKED', closedAt: new Date(this.now()).toISOString() });
    }
    this.logger.alarm(`📞 Resuming voice escalation #${keep.id} after server restart (${keep.alert_keys.join(', ')}).`);
    this._open({ id: keep.id, alertKeys: keep.alert_keys, reasons: keep.reasons, round: 0 });
    return keep.id;
  }

  getSummary() {
    const esc = this.open;
    return {
      callsVersion: this.callsVersion,
      open: esc ? {
        id: esc.id,
        alertKeys: [...esc.alertKeys],
        reasons: [...esc.reasons],
        round: esc.round,
        rounds: this.getConfig().rounds,
        current: esc.current ? { ...esc.current } : null,
        noDialable: esc.noDialable || null,
      } : null,
    };
  }

  startAckListener(port, host = '127.0.0.1') {
    const server = http.createServer((req, res) => {
      const forwarded = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded;
      if (!isLoopback(req.socket.remoteAddress) || forwarded) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('FORBIDDEN');
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/api/voice/ack') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('NOT FOUND');
      }
      const result = this.handlePhoneAck(Object.fromEntries(url.searchParams));
      res.writeHead(result.ok ? 200 : 403, { 'Content-Type': 'text/plain' });
      return res.end(result.ok ? 'OK' : 'DENIED');
    });
    server.on('error', (err) => this.logger.error(`Voice ack listener error on ${host}:${port}: ${err.message}`));
    server.listen(port, host);
    return server;
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  _open(base) {
    let resolveAck;
    const ackPromise = new Promise((r) => { resolveAck = r; });
    const esc = { ...base, current: null, ackPromise, resolveAck };
    this.open = esc;
    this._publish();
    this.runPromise = this._run(esc).catch((err) => {
      this.logger.error(`Voice escalation #${esc.id} crashed: ${err.stack || err.message}`);
      if (this.open === esc) this._closeUnacked(esc, `internal error: ${err.message}`);
    });
  }

  _isOpen(esc) {
    return this.open === esc;
  }

  async _run(esc) {
    let cfg = this.getConfig();
    for (let round = 1; round <= cfg.rounds && this._isOpen(esc); round++) {
      cfg = this.getConfig();
      esc.round = round;
      this.db.updateVoiceEscalation(esc.id, { round });
      const chain = this.resolveChain(cfg); // re-read every round: a handover may have happened
      this._publish();

      let dialed = 0;
      for (const member of chain) {
        if (!this._isOpen(esc)) return;
        if (!String(member.user.voice_endpoint || '').trim()) {
          this.db.createVoiceCall({
            escalationId: esc.id, userId: member.user.id, userName: member.user.name, tier: member.tier,
            round, attempt: 0, result: 'no_endpoint', detail: 'No voice extension configured — skipped',
          });
          this.logger.warn(`📞 ${member.tier} ${member.user.name} has no voice extension — skipped.`);
          this._publish();
          continue;
        }
        for (let attempt = 1; attempt <= cfg.attemptsPerPerson; attempt++) {
          if (!this._isOpen(esc)) return;
          const ctx = {
            escalationId: esc.id,
            reasons: esc.reasons,
            isActive: () => this._isOpen(esc),
            ackPromise: esc.ackPromise,
          };
          esc.current = { userId: member.user.id, name: member.user.name, tier: member.tier, round, attempt };
          dialed += 1;
          await this._placeCall(ctx, member, { round, attempt, cfg });
          if (this._isOpen(esc)) esc.current = null;
        }
      }
      if (dialed === 0 && this._isOpen(esc)) {
        const msg = `Voice escalation #${esc.id} round ${round}/${cfg.rounds}: NOBODY dialable — no on-shift engineer, backup or admin has a voice extension.`;
        esc.noDialable = { round, at: new Date(this.now()).toISOString(), message: msg };
        this.logger.error(`📞 ${msg}`);
        try { this.db.logAudit(null, 'VOICE_NO_DIALABLE_TARGET', msg); } catch (_) {}
        this._publish();
        // Don't burn rounds in milliseconds: keep the console-ack window open for this round.
        await Promise.race([esc.ackPromise, this.sleep(cfg.ackWaitSeconds * 1000)]);
      } else {
        esc.noDialable = null;
      }
    }
    if (this._isOpen(esc)) this._closeUnacked(esc, `no acknowledgement after ${cfg.rounds} round(s)`);
  }

  async _placeCall(ctx, member, { round = null, attempt = null, cfg, callId = null }) {
    const { user, tier } = member;
    const id = callId || this.db.createVoiceCall({
      escalationId: ctx.escalationId, userId: user.id, userName: user.name, tier,
      endpoint: user.voice_endpoint, round, attempt, result: 'calling',
    });
    this._publish();

    const sound = await this.prepareSound(speechTextFor(ctx.reasons), {
      soundsDir: cfg.soundsDir, engine: cfg.tts, piperModel: cfg.piperModel, logger: this.logger,
    });
    if (!ctx.isActive()) {
      this.db.updateVoiceCall(id, { result: 'cancelled', detail: 'Acknowledged before dialing', ended: true });
      return;
    }

    const channelId = `wd-${ctx.escalationId}-${id}-${crypto.randomBytes(3).toString('hex')}`;
    const ackWaitMs = cfg.ackWaitSeconds * 1000;
    const label = `${tier} ${user.name} (${user.voice_endpoint})${round ? ` round ${round}/${cfg.rounds} attempt ${attempt}` : ''}`;
    this.logger.alarm(`📞 Calling ${label}...`);

    try {
      await this.ari.originate({
        endpoint: user.voice_endpoint,
        channelId,
        context: 'alert-ivr',
        extension: 's',
        priority: 1,
        timeoutSec: cfg.ringSeconds,
        callerId: cfg.callerId,
        variables: {
          ALERT_ID: String(ctx.escalationId),
          CALL_ID: String(id),
          CALLEE: String(user.id),
          SOUND: sound,
          ACK_TOKEN: this._token(ctx.escalationId, id, user.id),
        },
      });
    } catch (err) {
      this.db.updateVoiceCall(id, { result: 'originate_failed', detail: err.message, ended: true });
      this.logger.error(`📞 Originate FAILED for ${label}: ${err.message}`);
      this._publish();
      // Still honour the wait so a console ack can land and Asterisk has time to recover.
      if (ctx.escalationId) await Promise.race([ctx.ackPromise, this.sleep(ackWaitMs)]);
      return;
    }

    this.db.updateVoiceCall(id, { channelId, result: 'ringing' });
    this._publish();

    let answered = false;
    let gone = false;
    const deadline = this.now() + ackWaitMs;
    while (ctx.isActive() && this.now() < deadline) {
      await Promise.race([ctx.ackPromise, this.sleep(Math.min(POLL_MS, deadline - this.now()))]);
      if (!ctx.isActive()) break;
      try {
        const ch = await this.ari.getChannel(channelId);
        if (!ch) { gone = true; break; }
        if (ch.state === 'Up' && !answered) {
          answered = true;
          this.db.updateVoiceCall(id, { result: 'answered' });
          this._publish();
        }
      } catch (_) { /* transient ARI error: keep waiting */ }
    }
    // A phone ack already marked this row; leave that channel to the dialplan's thank-you + Hangup.
    const ackedByThisCall = this.db.getVoiceCall(id)?.result === 'acked';
    if (!gone && !ackedByThisCall) await this.ari.hangup(channelId).catch(() => {});

    if (!ctx.isActive()) {
      if (!ackedByThisCall) {
        this.db.updateVoiceCall(id, { result: 'stopped', detail: 'Escalation closed (acknowledged elsewhere or cancelled)', ended: true });
      }
    } else {
      const result = answered ? 'no_ack' : 'no_answer';
      this.db.updateVoiceCall(id, { result, ended: true });
      this.logger.warn(`📞 ${label}: ${result === 'no_ack' ? 'answered but NOT acknowledged' : 'no answer'}.`);
    }
    this._publish();
  }

  _closeUnacked(esc, why) {
    this.open = null;
    this.db.updateVoiceEscalation(esc.id, { status: 'UNACKED', closedAt: new Date(this.now()).toISOString() });
    esc.resolveAck();
    this.logger.alarm(`🚨🚨 VOICE ESCALATION #${esc.id} UNACKNOWLEDGED — ${why}. Alerts: ${esc.alertKeys.join(', ')} 🚨🚨`);
    this._publish();
    if (this.onUnacked) {
      try { this.onUnacked({ id: esc.id, alertKeys: [...esc.alertKeys], reasons: [...esc.reasons] }); } catch (_) {}
    }
  }

  /** Cooldown end (ms) for `key`, derived from the DB so it survives restarts. */
  _cooldownUntil(key, nowMs) {
    const minutes = Number(this.getConfig().ackCooldownMinutes) || 0;
    if (minutes <= 0) return null;
    const windowMs = minutes * 60000;
    const lastAck = this.db.getLastVoiceAckForKey(key, new Date(nowMs - windowMs).toISOString());
    return lastAck ? Date.parse(lastAck) + windowMs : null;
  }

  _token(escId, callId, userId) {
    return crypto.createHmac('sha256', this.secret).update(`${escId}:${callId}:${userId}`).digest('hex');
  }

  _verifyToken(escId, callId, userId, token) {
    const expected = Buffer.from(this._token(escId, callId, userId), 'utf8');
    const given = Buffer.from(token, 'utf8');
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  }

  _userName(userId) {
    try { return (userId && this.db.getUserById(userId)?.name) || 'Unknown'; } catch (_) { return 'Unknown'; }
  }

  _publish() {
    this.callsVersion += 1;
    if (this.broadcaster) {
      try { this.broadcaster.updateStatus({ voiceEscalation: this.getSummary() }); } catch (_) {}
    }
  }
}

// ── Production wiring ───────────────────────────────────────────────────────

/** on-shift engineer -> backup (chosen at start/handover, else next roster engineer) -> admins. */
function defaultResolveChain(cfg) {
  const { getDb } = require('../db/database');
  const { getHandoverManager } = require('../server/handoverManager');
  const db = getDb();
  const nowMs = Date.now();
  const session = getHandoverManager().getActiveSession();
  const primaryId = session?.dutyEngineer?.id || db.getRosterSlotAt(nowMs)?.userId || null;
  const backupId = session?.backupUser?.id || db.getNextRosterSlotAt(nowMs)?.userId || null;

  const chain = [];
  const seen = new Set();
  const add = (id, tier) => {
    if (!id || seen.has(id)) return;
    const u = db.getUserById(id);
    if (!u || !u.active) return;
    seen.add(id);
    chain.push({ tier, user: u });
  };
  add(primaryId, 'primary');
  add(backupId, 'backup');
  if (cfg.callAdmins) {
    for (const u of db.listUsers().filter((x) => x.role === 'ADMIN' && x.active)) add(u.id, 'admin');
  }
  return chain;
}

let instance = null;
function getVoiceManager() {
  if (!instance) {
    const { getDb } = require('../db/database');
    const { getVoiceConfig } = require('../config');
    const { createAriClient } = require('./ari');
    const logger = require('../logger');
    const broadcaster = require('../server/broadcaster');
    const cfg = getVoiceConfig();
    instance = new VoiceEscalationManager({
      db: getDb(),
      ari: createAriClient({ url: cfg.ariUrl, user: cfg.ariUser, password: cfg.ariPassword }),
      getConfig: () => getVoiceConfig(),
      resolveChain: defaultResolveChain,
      logger,
      broadcaster,
      onUnacked: (esc) => {
        try { getDb().logAudit(null, 'VOICE_ESCALATION_UNACKED', `Voice escalation #${esc.id} was not acknowledged: ${esc.alertKeys.join(', ')}`); } catch (_) {}
        const st = broadcaster.getStatus();
        broadcaster.updateStatus({
          alarmActive: true,
          alarmType: 'incident',
          alarmSequence: (st.alarmSequence || 0) + 1,
          alarmReason: `VOICE ESCALATION UNACKNOWLEDGED: ${esc.reasons[0] || esc.alertKeys[0]}`,
          alarmTargetUserId: st.activeEngineer?.id || st.alarmTargetUserId || null,
        });
      },
    });
  }
  return instance;
}

module.exports = {
  VoiceEscalationManager,
  getVoiceManager,
  deriveAlertKey,
  defaultResolveChain,
};
