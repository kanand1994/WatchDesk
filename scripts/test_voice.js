'use strict';

// Self-hosted voice escalation tests against a MOCK Asterisk ARI server (no real Asterisk needed).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate the shared DB/log/session paths used by the API + wiring tests at the bottom.
const VOICE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-voice-'));
process.env.AUTOMATION_DB_PATH = path.join(VOICE_TMP, 'voice_test.db');
process.env.SHIFT_LOGS_DIR = path.join(VOICE_TMP, 'logs');
process.env.BROWSER_SESSIONS_DIR = path.join(VOICE_TMP, 'sessions');
process.on('exit', () => { try { fs.rmSync(VOICE_TMP, { recursive: true, force: true }); } catch (_) {} });

const { AutomationDb } = require('../src/db/database');
const { createAriClient } = require('../src/voice/ari');
const { VoiceEscalationManager, deriveAlertKey } = require('../src/voice/escalation');
const { prepareSound, speechTextFor } = require('../src/voice/tts');
const { getEndpointState, checkVoiceReadiness, EndpointMonitor, parsePjsipEndpoint } = require('../src/voice/endpoints');

const silentLogger = { info() {}, warn() {}, error() {}, success() {}, alarm() {}, section() {} };

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/**
 * Mock ARI. `behaviour[endpoint]` decides what the "phone" does:
 *   ack      - answers and presses 1 (CURLs the real ack listener, like the dialplan)
 *   noack    - answers but never presses 1
 *   noanswer - rings until WatchDesk hangs up
 *   fail     - originate rejected (endpoint unavailable)
 *   badtoken - answers and CURLs the ack listener with a forged token
 */
function createMockAri() {
  const state = { behaviour: {}, originates: [], channels: new Map(), hangups: [], ackPort: null, ackResponses: [], endpoints: {} };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(body ? JSON.stringify(body) : ''); };
    if (req.headers.authorization !== 'Basic ' + Buffer.from('watchdesk:test-pass').toString('base64')) return send(401, { message: 'auth' });

    if (req.method === 'POST' && url.pathname === '/ari/channels') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const endpoint = url.searchParams.get('endpoint');
      const id = url.searchParams.get('channelId');
      const variables = body.variables || {};
      state.originates.push({ endpoint, id, context: url.searchParams.get('context'), timeout: url.searchParams.get('timeout'), variables });
      const mode = state.behaviour[endpoint] || 'noanswer';
      if (mode === 'fail') return send(400, { message: 'Allocation failed' });
      state.channels.set(id, { id, state: 'Ringing' });
      if (mode === 'ack' || mode === 'noack' || mode === 'badtoken') {
        setTimeout(() => {
          const ch = state.channels.get(id);
          if (ch) ch.state = 'Up';
          if (mode === 'noack') return;
          const token = mode === 'badtoken' ? 'f'.repeat(64) : variables.ACK_TOKEN;
          const q = new URLSearchParams({ id: variables.ALERT_ID, call: variables.CALL_ID, who: variables.CALLEE, token });
          http.get(`http://127.0.0.1:${state.ackPort}/api/voice/ack?${q}`, (r) => {
            state.ackResponses.push(r.statusCode);
            r.resume();
            if (mode === 'ack') state.channels.delete(id); // dialplan plays thank-you and hangs up
          });
        }, 20);
      }
      return send(200, { id, state: 'Down' });
    }
    const ep = url.pathname.match(/^\/ari\/endpoints\/PJSIP\/(.+)$/);
    if (ep && req.method === 'GET') {
      const st = state.endpoints[decodeURIComponent(ep[1])];
      if (st === 'http500') return send(500, { message: 'boom' });
      return st ? send(200, { technology: 'PJSIP', resource: ep[1], state: st }) : send(404, { message: 'Endpoint not found' });
    }
    const m = url.pathname.match(/^\/ari\/channels\/(.+)$/);
    if (m && req.method === 'GET') {
      const ch = state.channels.get(decodeURIComponent(m[1]));
      return ch ? send(200, ch) : send(404, { message: 'Channel not found' });
    }
    if (m && req.method === 'DELETE') {
      const id = decodeURIComponent(m[1]);
      state.hangups.push(id);
      return state.channels.delete(id) ? send(204) : send(404, { message: 'Channel not found' });
    }
    return send(404, { message: 'nope' });
  });
  return { server, state };
}

async function setup({ cfg = {}, chainFn = null, now = undefined, logger = silentLogger } = {}) {
  const db = new AutomationDb(':memory:');
  const mkUser = (username, role, endpoint) => {
    const id = Number(db.createUser(username, username.toUpperCase(), `${username}@example.invalid`, role, 'Passw0rd!x'));
    if (endpoint !== null) db.setUserVoiceEndpoint(id, endpoint);
    return db.getUserById(id);
  };
  const users = {
    primary: mkUser('v_primary', 'DUTY_ENGINEER', 'PJSIP/1001'),
    backup: mkUser('v_backup', 'DUTY_ENGINEER', 'PJSIP/1002'),
    admin: mkUser('v_admin', 'ADMIN', 'PJSIP/1090'),
    other: mkUser('v_other', 'DUTY_ENGINEER', 'PJSIP/1003'),
  };
  const mock = createMockAri();
  const ariPort = await listen(mock.server);
  const config = {
    attemptsPerPerson: 2, ackWaitSeconds: 0.25, ringSeconds: 30, rounds: 2, callAdmins: true,
    ackCooldownMinutes: 15, soundsDir: '/tmp/watchdesk', tts: 'espeak-ng', piperModel: '', callerId: 'Watch Desk <9000>',
    ...cfg,
  };
  const spoken = [];
  const unacked = [];
  let chain = chainFn || (() => [
    { tier: 'primary', user: users.primary },
    { tier: 'backup', user: users.backup },
    ...(config.callAdmins ? [{ tier: 'admin', user: users.admin }] : []),
  ]);
  const mgr = new VoiceEscalationManager({
    db,
    ari: createAriClient({ url: `http://127.0.0.1:${ariPort}/ari`, user: 'watchdesk', password: 'test-pass' }),
    getConfig: () => config,
    resolveChain: (c) => chain(c),
    prepareSound: async (text) => { spoken.push(text); return 'watchdesk/test'; },
    logger,
    now,
    onUnacked: (esc) => unacked.push(esc),
  });
  const ackServer = mgr.startAckListener(0);
  await new Promise((r) => ackServer.once('listening', r));
  mock.state.ackPort = ackServer.address().port;
  const done = async () => {
    await mgr.runPromise;
    await new Promise((r) => mock.server.close(r));
    await new Promise((r) => ackServer.close(r));
    db.close();
  };
  const restart = (opts = {}) => new VoiceEscalationManager({
    db, ari: mgr.ari, getConfig: () => config, resolveChain: (c) => chain(c),
    prepareSound: async () => 'watchdesk/test', logger: silentLogger, ...opts,
  });
  return { db, mgr, mock, users, config, spoken, unacked, done, restart, setChain: (fn) => { chain = fn; } };
}

const results = (db, escId) => db.listVoiceCalls({ escalationId: escId, limit: 100 }).reverse().map((c) => `${c.tier}:${c.result}`);

test('ack on first call stops the escalation (phone ack, HMAC verified on loopback listener)', async () => {
  const t = await setup();
  try {
    t.mock.state.behaviour['PJSIP/1001'] = 'ack';
    const r = t.mgr.start('INCIDENT FOUND ON PORTAL! Details: x', { alertKey: 'portal:a:1' });
    assert.equal(r.action, 'started');
    await t.mgr.runPromise;
    const esc = t.db.getVoiceEscalation(r.escalationId);
    assert.equal(esc.status, 'ACKED');
    assert.equal(esc.acked_via, 'phone');
    assert.equal(esc.acked_by_user_id, t.users.primary.id);
    assert.equal(t.mock.state.originates.length, 1);
    assert.equal(t.mock.state.originates[0].context, 'alert-ivr');
    assert.equal(t.mock.state.originates[0].variables.CALLEE, String(t.users.primary.id));
    assert.deepEqual(results(t.db, r.escalationId), ['primary:acked']);
    while (t.mock.state.ackResponses.length === 0) await new Promise((x) => setTimeout(x, 5));
    assert.deepEqual(t.mock.state.ackResponses, [200]);
    assert.match(t.spoken[0], /Security incident detected on the portal/);
  } finally { await t.done(); }
});

test('escalates to backup after primary exhausts its attempts', async () => {
  const t = await setup();
  try {
    t.mock.state.behaviour['PJSIP/1001'] = 'noanswer';
    t.mock.state.behaviour['PJSIP/1002'] = 'ack';
    const r = t.mgr.start('Incident email detected! x', { alertKey: 'email:1' });
    await t.mgr.runPromise;
    assert.equal(t.db.getVoiceEscalation(r.escalationId).acked_by_user_id, t.users.backup.id);
    assert.deepEqual(results(t.db, r.escalationId), ['primary:no_answer', 'primary:no_answer', 'backup:acked']);
    assert.equal(t.mock.state.hangups.length, 2, 'unanswered calls are hung up before moving on');
  } finally { await t.done(); }
});

test('escalates to admin; answered-without-ack is logged as no_ack', async () => {
  const t = await setup();
  try {
    t.mock.state.behaviour['PJSIP/1001'] = 'noack';
    t.mock.state.behaviour['PJSIP/1002'] = 'noanswer';
    t.mock.state.behaviour['PJSIP/1090'] = 'ack';
    const r = t.mgr.start('PORTAL FAILURE: x', { alertKey: 'portal-failure' });
    await t.mgr.runPromise;
    const esc = t.db.getVoiceEscalation(r.escalationId);
    assert.equal(esc.status, 'ACKED');
    assert.equal(esc.acked_by_user_id, t.users.admin.id);
    assert.deepEqual(results(t.db, r.escalationId), [
      'primary:no_ack', 'primary:no_ack', 'backup:no_answer', 'backup:no_answer', 'admin:acked',
    ]);
  } finally { await t.done(); }
});

test('dedupe: same key never starts a 2nd chain; new keys join and switch to "multiple alerts"', async () => {
  const t = await setup({ cfg: { attemptsPerPerson: 1 } });
  try {
    t.mock.state.behaviour['PJSIP/1001'] = 'noanswer';
    t.mock.state.behaviour['PJSIP/1002'] = 'ack';
    const first = t.mgr.start('INTERNET CONNECTION LOST while monitoring!', { alertKey: 'internet' });
    const dup = t.mgr.start('INTERNET CONNECTION LOST during email check', { alertKey: 'internet' });
    assert.equal(dup.action, 'duplicate');
    assert.equal(dup.escalationId, first.escalationId);
    const joined = t.mgr.start('PORTAL FAILURE: y', { alertKey: 'portal-failure' });
    assert.equal(joined.action, 'joined');
    assert.equal(joined.escalationId, first.escalationId);
    await t.mgr.runPromise;
    const esc = t.db.getVoiceEscalation(first.escalationId);
    assert.deepEqual(esc.alert_keys, ['internet', 'portal-failure']);
    assert.equal(esc.status, 'ACKED');
    assert.equal(t.db.listRecentVoiceEscalations(10).length, 1, 'only one escalation row exists');
    assert.match(t.spoken[t.spoken.length - 1], /Multiple alerts/);
  } finally { await t.done(); }
});

test('exhausted chain -> UNACKED, onUnacked fires, every attempt in every round was made', async () => {
  const t = await setup({ cfg: { attemptsPerPerson: 2, rounds: 2 } });
  try {
    const r = t.mgr.start('EMAIL MONITOR FAILURE: z', { alertKey: 'email-failure' });
    await t.mgr.runPromise;
    assert.equal(t.db.getVoiceEscalation(r.escalationId).status, 'UNACKED');
    assert.equal(t.unacked.length, 1);
    assert.equal(t.mock.state.originates.length, 3 * 2 * 2);
    assert.equal(t.mgr.getSummary().open, null);
    // A new trigger after UNACKED starts a fresh chain (no cooldown applies to unacked).
    t.mock.state.behaviour['PJSIP/1001'] = 'ack';
    assert.equal(t.mgr.start('EMAIL MONITOR FAILURE: z', { alertKey: 'email-failure' }).action, 'started');
  } finally { await t.done(); }
});

test('originate failure is logged and the chain moves on', async () => {
  const t = await setup({ cfg: { attemptsPerPerson: 1 } });
  try {
    t.mock.state.behaviour['PJSIP/1001'] = 'fail';
    t.mock.state.behaviour['PJSIP/1002'] = 'ack';
    const r = t.mgr.start('TEAMS failure', { alertKey: 'teams-failure' });
    await t.mgr.runPromise;
    const calls = t.db.listVoiceCalls({ escalationId: r.escalationId }).reverse();
    assert.equal(calls[0].result, 'originate_failed');
    assert.match(calls[0].detail, /Allocation failed/);
    assert.equal(calls[1].result, 'acked');
  } finally { await t.done(); }
});

test('manual console ack stops the escalation mid-call and sets the cooldown', async () => {
  const t = await setup({ cfg: { ackWaitSeconds: 5 } });
  try {
    const r = t.mgr.start('INCIDENT FOUND ON PORTAL! q', { alertKey: 'portal:q' });
    while (t.mock.state.originates.length === 0) await new Promise((x) => setTimeout(x, 10));
    const ack = t.mgr.acknowledge({ userId: t.users.primary.id, via: 'console', escalationId: r.escalationId });
    assert.equal(ack.ok, true);
    await t.mgr.runPromise;
    assert.equal(t.mock.state.originates.length, 1, 'no further calls after console ack');
    const esc = t.db.getVoiceEscalation(r.escalationId);
    assert.equal(esc.status, 'ACKED');
    assert.equal(esc.acked_via, 'console');
    assert.deepEqual(results(t.db, r.escalationId), ['primary:stopped', 'console:acked']);
    assert.equal(t.mock.state.hangups.length, 1, 'ringing channel is hung up on console ack');
    // Cooldown: same key is suppressed, a different key still starts.
    assert.equal(t.mgr.start('INCIDENT FOUND ON PORTAL! q', { alertKey: 'portal:q' }).action, 'suppressed');
    t.mock.state.behaviour['PJSIP/1001'] = 'ack';
    assert.equal(t.mgr.start('other', { alertKey: 'other' }).action, 'started');
    // Second console ack with nothing open is rejected.
    await t.mgr.runPromise;
    assert.equal(t.mgr.acknowledge({ userId: 1 }).ok, false);
  } finally { await t.done(); }
});

test('bad or missing ack tokens are rejected; proxied requests are refused', async () => {
  const t = await setup({ cfg: { attemptsPerPerson: 1, rounds: 1 } });
  try {
    t.mock.state.behaviour['PJSIP/1001'] = 'badtoken';
    const r = t.mgr.start('PORTAL FAILURE', { alertKey: 'portal-failure' });
    await new Promise((x) => setTimeout(x, 120));
    assert.deepEqual(t.mock.state.ackResponses, [403]);
    assert.equal(t.db.getVoiceEscalation(r.escalationId).status, 'OPEN');

    assert.equal(t.mgr.handlePhoneAck({ id: r.escalationId, call: 1, who: t.users.primary.id }).ok, false, 'missing token');
    assert.equal(t.mgr.handlePhoneAck({ id: r.escalationId, call: 1, who: t.users.primary.id, token: 'abc' }).ok, false, 'short token');
    assert.equal(t.mgr.handlePhoneAck({ id: 'x', call: 1, who: 1, token: 'a'.repeat(64) }).ok, false, 'malformed id');
    // Token is bound to the callee: reusing a valid token for another user fails.
    const tokenForPrimary = t.mgr._token(r.escalationId, 1, t.users.primary.id);
    assert.equal(t.mgr.handlePhoneAck({ id: r.escalationId, call: 1, who: t.users.backup.id, token: tokenForPrimary }).ok, false);

    // nginx-style proxied request (X-Forwarded-For) is refused even with a valid token.
    const q = new URLSearchParams({ id: r.escalationId, call: 1, who: t.users.primary.id, token: tokenForPrimary });
    const status = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: t.mock.state.ackPort, path: `/api/voice/ack?${q}`, headers: { 'X-Forwarded-For': '203.0.113.9' } },
        (res) => { res.resume(); resolve(res.statusCode); });
    });
    assert.equal(status, 403);
    assert.equal(t.db.getVoiceEscalation(r.escalationId).status, 'OPEN');

    await t.mgr.runPromise;
    assert.equal(t.db.getVoiceEscalation(r.escalationId).status, 'UNACKED');
  } finally { await t.done(); }
});

test('chain is re-read every round (handover between rounds) and missing extensions are skipped', async () => {
  const t = await setup({ cfg: { attemptsPerPerson: 1, rounds: 2, callAdmins: false } });
  try {
    let round = 0;
    const noExt = { ...t.users.backup, voice_endpoint: '' };
    t.setChain(() => {
      round += 1;
      return round === 1
        ? [{ tier: 'primary', user: t.users.primary }, { tier: 'backup', user: noExt }]
        : [{ tier: 'primary', user: t.users.other }];
    });
    t.mock.state.behaviour['PJSIP/1003'] = 'ack';
    const r = t.mgr.start('MISSED SHIFT START: x', { alertKey: 'missed-start:x' });
    await t.mgr.runPromise;
    assert.deepEqual(results(t.db, r.escalationId), ['primary:no_answer', 'backup:no_endpoint', 'primary:acked']);
    assert.equal(t.db.getVoiceEscalation(r.escalationId).acked_by_user_id, t.users.other.id);
  } finally { await t.done(); }
});

test('test call rings one user and records the result without opening an escalation', async () => {
  const t = await setup();
  try {
    t.mock.state.behaviour['PJSIP/1002'] = 'ack';
    const { callId, done } = t.mgr.testCall(t.users.backup);
    await done;
    const row = t.db.getVoiceCall(callId);
    assert.equal(row.tier, 'test');
    assert.equal(row.result, 'acked');
    assert.equal(t.mock.state.originates[0].variables.ALERT_ID, '0');
    assert.equal(t.mgr.getSummary().open, null);
    assert.throws(() => t.mgr.testCall({ ...t.users.backup, voice_endpoint: '' }), /no voice extension/);
  } finally { await t.done(); }
});

test('TTS never blocks a call: failures fall back to the generic prompt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-sounds-'));
  try {
    const failing = async () => { throw new Error('espeak-ng: not found'); };
    assert.equal(await prepareSound('hello', { soundsDir: dir, runner: failing }), `${path.basename(dir)}/generic-alert`);
    assert.equal(await prepareSound('hello', { soundsDir: dir, engine: 'none' }), `${path.basename(dir)}/generic-alert`);
    const calls = [];
    const ok = async (cmd, args) => { calls.push(cmd); if (cmd === 'sox') fs.writeFileSync(args[args.length - 1], 'RIFF'); };
    const name = await prepareSound('hello', { soundsDir: dir, runner: ok });
    assert.match(name, /\/wd-[0-9a-f]{16}$/);
    assert.deepEqual(calls, ['espeak-ng', 'sox']);
    calls.length = 0;
    assert.equal(await prepareSound('hello', { soundsDir: dir, runner: ok }), name, 'cached file reused');
    assert.equal(calls.length, 0);
    assert.doesNotMatch(speechTextFor(['INCIDENT FOUND ON PORTAL! [poc@example.invalid] secret']), /example|secret/);
    assert.equal(deriveAlertKey('INTERNET CONNECTION LOST during portal check'), 'internet');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ack cooldown is derived from the DB, survives a restart and expires after the window', async () => {
  const t = await setup({ cfg: { ackCooldownMinutes: 15 } });
  try {
    t.mock.state.behaviour['PJSIP/1001'] = 'ack';
    const r = t.mgr.start('INTERNET CONNECTION LOST', { alertKey: 'internet' });
    t.mgr.start('PORTAL FAILURE', { alertKey: 'portal-failure' }); // joined keys are cooled down too
    await t.mgr.runPromise;
    assert.equal(t.db.getVoiceEscalation(r.escalationId).status, 'ACKED');

    // Simulated restart: a brand-new manager instance on the same DB (no in-memory state).
    const ackedAt = Date.parse(t.db.getVoiceEscalation(r.escalationId).closed_at);
    const fresh = t.restart({ now: () => ackedAt + 14 * 60000 });
    assert.equal(fresh.start('INTERNET CONNECTION LOST again', { alertKey: 'internet' }).action, 'suppressed');
    assert.equal(fresh.start('PORTAL FAILURE again', { alertKey: 'portal-failure' }).action, 'suppressed');

    // Window elapsed -> a new chain starts.
    const later = t.restart({ now: () => ackedAt + 16 * 60000 });
    const again = later.start('INTERNET CONNECTION LOST later', { alertKey: 'internet' });
    assert.equal(again.action, 'started');
    later.acknowledge({ userId: t.users.primary.id, escalationId: again.escalationId });
    await later.runPromise;

    // Cooldown 0 disables suppression; UNACKED/CANCELLED escalations never cool down.
    t.config.ackCooldownMinutes = 0;
    const noCool = t.restart({ now: () => ackedAt + 60000 });
    const nc = noCool.start('INTERNET CONNECTION LOST', { alertKey: 'internet' });
    assert.equal(nc.action, 'started');
    noCool.cancel({ userId: t.users.primary.id });
    await noCool.runPromise;
    t.config.ackCooldownMinutes = 15;
    assert.equal(t.db.getLastVoiceAckForKey('never-acked', new Date(0).toISOString()), null);
  } finally { await t.done(); }
});

test('round with nobody dialable: ERROR log + VOICE_NO_DIALABLE_TARGET audit + shown on card, then waits and continues', async () => {
  const errors = [];
  const logger = { ...silentLogger, error: (m) => errors.push(m) };
  const t = await setup({ cfg: { attemptsPerPerson: 1, rounds: 2, ackWaitSeconds: 0.4 }, logger });
  try {
    let round = 0;
    const noExt = { ...t.users.primary, voice_endpoint: '' };
    t.setChain(() => {
      round += 1;
      return round === 1 ? [{ tier: 'primary', user: noExt }] : [{ tier: 'primary', user: t.users.other }];
    });
    t.mock.state.behaviour['PJSIP/1003'] = 'ack';
    const started = Date.now();
    const r = t.mgr.start('PORTAL FAILURE', { alertKey: 'portal-failure' });
    await new Promise((x) => setTimeout(x, 50));
    const open = t.mgr.getSummary().open;
    assert.ok(open.noDialable, 'card shows the problem immediately');
    assert.match(open.noDialable.message, /NOBODY dialable/);
    assert.equal(open.noDialable.round, 1);
    assert.equal(errors.length, 1);
    const audits = t.db.getRecentAudits(20).filter((a) => a.action === 'VOICE_NO_DIALABLE_TARGET');
    assert.equal(audits.length, 1);

    await t.mgr.runPromise;
    assert.ok(Date.now() - started >= 380, 'still waits the ack window for that round');
    assert.equal(t.db.getVoiceEscalation(r.escalationId).status, 'ACKED', 'continues to the next round as before');
    assert.deepEqual(results(t.db, r.escalationId), ['primary:no_endpoint', 'primary:acked']);
  } finally { await t.done(); }
});

test('Emergency Stop cancel: CANCELLED (not acked), ringing call hung up, no more calls, no cooldown', async () => {
  const t = await setup({ cfg: { ackWaitSeconds: 5 } });
  try {
    const r = t.mgr.start('INCIDENT FOUND ON PORTAL! z', { alertKey: 'portal:z' });
    while (t.mock.state.originates.length === 0) await new Promise((x) => setTimeout(x, 10));
    const res = t.mgr.cancel({ userId: t.users.primary.id, reason: 'Emergency Stop' });
    assert.equal(res.ok, true);
    await t.mgr.runPromise;
    const esc = t.db.getVoiceEscalation(r.escalationId);
    assert.equal(esc.status, 'CANCELLED');
    assert.equal(esc.acked_via, 'Emergency Stop');
    assert.equal(esc.acked_by_user_id, t.users.primary.id);
    assert.equal(t.mock.state.originates.length, 1);
    assert.equal(t.mock.state.hangups.length, 1);
    assert.deepEqual(results(t.db, r.escalationId), ['primary:stopped', 'console:cancelled']);
    assert.equal(t.mgr.cancel({}).ok, false, 'nothing left to cancel');
    t.mock.state.behaviour['PJSIP/1001'] = 'ack';
    assert.equal(t.mgr.start('INCIDENT FOUND ON PORTAL! z', { alertKey: 'portal:z' }).action, 'started', 'cancel sets no cooldown');
  } finally { await t.done(); }
});

// ── Wiring: provider switch, chain resolution, handover backup and HTTP API ──

test('endpoint state: PJSIP via ARI; none / unsupported / not provisioned / ARI errors', async () => {
  const mock = createMockAri();
  const port = await listen(mock.server);
  const ari = createAriClient({ url: `http://127.0.0.1:${port}/ari`, user: 'watchdesk', password: 'test-pass' });
  mock.state.endpoints = { 1001: 'online', 1002: 'offline', 1003: 'http500' };
  try {
    assert.deepEqual(parsePjsipEndpoint('PJSIP/1001'), { tech: 'PJSIP', resource: '1001' });
    assert.equal(parsePjsipEndpoint('PJSIP/trunk/0123'), null);
    assert.equal(await getEndpointState(ari, 'PJSIP/1001'), 'online');
    assert.equal(await getEndpointState(ari, 'PJSIP/1002'), 'offline');
    assert.equal(await getEndpointState(ari, 'PJSIP/1009'), 'not_provisioned');
    assert.equal(await getEndpointState(ari, 'PJSIP/1003'), 'error');
    assert.equal(await getEndpointState(ari, ''), 'none');
    assert.equal(await getEndpointState(ari, 'SIP/1001'), 'unsupported', 'trunks / other techs are not state-checked');
    const dead = createAriClient({ url: 'http://127.0.0.1:1/ari', user: 'x', password: 'y', timeoutMs: 500 });
    assert.equal(await getEndpointState(dead, 'PJSIP/1001'), 'error');
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
  }
});

test('voice readiness: offline primary/backup, iOS, no backup and Asterisk down produce warnings', async () => {
  const db = new AutomationDb(':memory:');
  const mk = (n, ep, device) => {
    const id = Number(db.createUser(n, n.toUpperCase(), `${n}@example.invalid`, 'DUTY_ENGINEER', 'Passw0rd!x'));
    if (ep) db.setUserVoiceEndpoint(id, ep);
    if (device) db.setUserVoiceDevice(id, device);
    return id;
  };
  const a = mk('r_a', 'PJSIP/2001');
  const b = mk('r_b', 'PJSIP/2002');
  const ios = mk('r_ios', 'PJSIP/2003', 'ios');
  const noExt = mk('r_none', null);
  const states = { 2001: 'online', 2002: 'online', 2003: 'online' };
  let down = false;
  const ari = { async getEndpoint(_t, r) { if (down) throw new Error('ECONNREFUSED'); return states[r] ? { state: states[r] } : null; } };

  let r = await checkVoiceReadiness({ db, ari, primaryUserId: a, backupUserId: b });
  assert.equal(r.ok, true, JSON.stringify(r.warnings));
  assert.deepEqual(r.items.map((i) => [i.role, i.state, i.auto]), [['primary', 'online', false], ['backup', 'online', false]]);

  r = await checkVoiceReadiness({ db, ari, primaryUserId: a, autoBackupUserId: b });
  assert.equal(r.ok, true);
  assert.equal(r.items[1].auto, true, 'automatic backup = next roster engineer');

  states[2001] = 'offline';
  r = await checkVoiceReadiness({ db, ari, primaryUserId: a, backupUserId: b });
  assert.equal(r.ok, false);
  assert.match(r.warnings[0], /Your phone is offline/);

  states[2001] = 'online';
  states[2002] = 'offline';
  r = await checkVoiceReadiness({ db, ari, primaryUserId: a, backupUserId: b });
  assert.match(r.warnings.join('\n'), /chosen backup R_B's phone is offline/);

  r = await checkVoiceReadiness({ db, ari, primaryUserId: ios, backupUserId: a });
  assert.equal(r.ok, false, 'iOS always needs the explicit confirmation in Phase 1');
  assert.match(r.warnings.join('\n'), /iOS: .*browser buzzer is your primary alert/);

  r = await checkVoiceReadiness({ db, ari, primaryUserId: noExt, autoBackupUserId: noExt });
  assert.match(r.warnings.join('\n'), /no voice extension/);
  assert.match(r.warnings.join('\n'), /No backup engineer is available/, 'backup equal to primary is not a backup');

  down = true;
  r = await checkVoiceReadiness({ db, ari, primaryUserId: a, backupUserId: b });
  assert.equal(r.ok, false);
  assert.match(r.warnings[0], /Asterisk is not reachable/);
  assert.equal(r.warnings.length, 1, 'ARI down is reported once, not per phone');
});

test('endpoint monitor: offline > 3 min raises buzzer + warning + audit once; cleared when back or on handover', async () => {
  const db = new AutomationDb(':memory:');
  const mk = (n, ep) => {
    const id = Number(db.createUser(n, n.toUpperCase(), `${n}@example.invalid`, 'DUTY_ENGINEER', 'Passw0rd!x'));
    db.setUserVoiceEndpoint(id, ep);
    return db.getUserById(id);
  };
  const a = mk('m_a', 'PJSIP/3001');
  const b = mk('m_b', 'PJSIP/3002');
  const states = { 3001: 'offline', 3002: 'offline' };
  const ari = { async ping() { return true; }, async getEndpoint(_t, r) { return { state: states[r] }; } };
  let status = { alarmActive: false, alarmSequence: 0 };
  const broadcaster = { getStatus: () => ({ ...status }), updateStatus: (p) => { status = { ...status, ...p }; } };
  let t = 0;
  let onShift = { id: a.id, name: a.name };
  const mon = new EndpointMonitor({ db, ari, getOnShiftUser: () => onShift, broadcaster, logger: silentLogger, now: () => t });
  const audits = (action) => db.getRecentAudits(50).filter((x) => x.action === action);

  await mon.tick();
  t = 120000; await mon.tick();
  assert.equal(status.alarmActive, false, 'not before 3 minutes');
  t = 180000; await mon.tick();
  assert.equal(status.alarmActive, true);
  assert.equal(status.alarmTargetUserId, a.id, 'buzzer goes to the on-shift engineer');
  assert.match(status.alarmReason, /PHONE OFFLINE: M_A/);
  assert.equal(status.voiceEndpointWarning.userId, a.id);
  t = 240000; await mon.tick();
  assert.equal(audits('VOICE_ENDPOINT_OFFLINE').length, 1, 'alerted once per outage');
  assert.equal(status.alarmSequence, 1);

  states[3001] = 'online';
  t = 300000; await mon.tick();
  assert.equal(status.voiceEndpointWarning, null);
  assert.equal(status.alarmActive, false, 'our own buzzer is silenced when the phone returns');
  assert.equal(audits('VOICE_ENDPOINT_ONLINE').length, 1);

  // Another alarm already owns the buzzer: we add the warning but never overwrite or silence it.
  states[3001] = 'offline';
  status = { ...status, alarmActive: true, alarmReason: 'PORTAL FAILURE', alarmSequence: 7 };
  t = 400000; await mon.tick();
  t = 600000; await mon.tick();
  assert.equal(status.alarmReason, 'PORTAL FAILURE');
  assert.ok(status.voiceEndpointWarning);
  // Handover to B: A's warning cleared, B gets its own 3-minute grace.
  onShift = { id: b.id, name: b.name };
  t = 610000; await mon.tick();
  assert.equal(status.voiceEndpointWarning, null);
  assert.equal(status.alarmReason, 'PORTAL FAILURE', 'unrelated alarm untouched');
  t = 700000; await mon.tick();
  assert.equal(status.voiceEndpointWarning, null);
  t = 800000; await mon.tick();
  assert.equal(status.voiceEndpointWarning.userId, b.id);
  // Shift ends: warning cleared.
  onShift = null;
  await mon.tick();
  assert.equal(status.voiceEndpointWarning, null);
});

test('voice_provision: keeps passwords, adds/rotates/removes extensions, rejects duplicates and unsafe values', () => {
  const { planProvisioning, renderUsersConf, parseUsersConf, newSipPassword } = require('../src/voice/provision');
  let n = 0;
  const generate = () => `GeneratedPassw0rd_${String(++n).padStart(6, '0')}`;
  const users = [
    { id: 1, username: 'alice', voice_endpoint: 'PJSIP/1001', active: 1 },
    { id: 2, username: 'bob', voice_endpoint: 'PJSIP/1002', active: 1 },
    { id: 3, username: 'carol', voice_endpoint: 'PJSIP/1003', active: 0 },
    { id: 4, username: 'dave', voice_endpoint: 'SIP/trunk-later', active: 1 },
    { id: 5, username: 'erin', voice_endpoint: '', active: 1 },
  ];
  const first = planProvisioning(users, '', { generate });
  assert.deepEqual(first.created.map((d) => d.ext), ['1001', '1002'], 'inactive, non-PJSIP and empty are skipped');
  const text = renderUsersConf(first.entries);
  assert.match(text, /^\[1001\]\(watchdesk-endpoint\)$/m);
  assert.match(text, /^\[1002\]\(watchdesk-auth\)\nusername = 1002\npassword = GeneratedPassw0rd_000002$/m);
  assert.ok(!/alice|bob/.test(text), 'no WatchDesk usernames in the Asterisk file');
  assert.deepEqual([...parseUsersConf(text)], [['1001', 'GeneratedPassw0rd_000001'], ['1002', 'GeneratedPassw0rd_000002']]);

  // Re-run: unchanged passwords; bob rotated; alice removed (deactivated); carol reactivated.
  users[0].active = 0;
  users[2].active = 1;
  const second = planProvisioning(users, text, { generate, rotateUserIds: new Set([2]) });
  assert.deepEqual(second.removed, ['1001']);
  assert.deepEqual(second.rotated.map((d) => d.ext), ['1002']);
  assert.deepEqual(second.created.map((d) => d.ext), ['1003']);
  const third = planProvisioning(users, renderUsersConf(second.entries), { generate });
  assert.equal(third.created.length + third.rotated.length, 0, 'idempotent');
  assert.deepEqual(third.kept.map((d) => d.ext), ['1002', '1003']);

  users.push({ id: 6, username: 'frank', voice_endpoint: 'PJSIP/1002', active: 1 });
  assert.throws(() => planProvisioning(users, '', { generate }), /1002 is assigned to two users/);
  assert.throws(() => renderUsersConf([{ ext: '1001', userId: 1, password: 'short' }]), /Unsafe SIP password/);
  assert.throws(() => renderUsersConf([{ ext: '10]01', userId: 1, password: newSipPassword() }]), /Unsafe extension/);
  assert.match(newSipPassword(), /^[A-Za-z0-9_-]{24}$/);
});

test('doctor --voice: required modules come from modules.conf; module show parsing', () => {
  const { requiredModules, parseModuleShow, missingOrStopped } = require('../src/voice/doctor');
  const required = requiredModules(fs.readFileSync(path.join(__dirname, '..', 'deploy', 'asterisk', 'conf', 'modules.conf'), 'utf8'));
  for (const m of ['pbx_config.so', 'app_playback.so', 'app_read.so', 'app_echo.so', 'res_curl.so', 'func_curl.so', 'res_stasis.so', 'res_ari.so',
    'res_ari_channels.so', 'res_ari_endpoints.so', 'res_pjsip_authenticator_digest.so', 'res_pjsip_registrar.so', 'res_pjsip_nat.so', 'res_pjsip_acl.so',
    'codec_ulaw.so', 'format_wav.so', 'res_security_log.so']) {
    assert.ok(required.includes(m), `${m} is required`);
  }
  const sample = [
    'Module                         Description                              Use Count  Status      Support Level',
    'app_echo.so                    Simple Echo Application                  0          Running              core',
    'res_curl.so                    cURL Resource Module                     1          Running              core',
    'func_curl.so                   Load external URL                        0          Not Running          core',
    'res_ari.so                     Asterisk RESTful Interface               5          Running              core',
    '4 modules loaded',
  ].join('\n');
  const shown = parseModuleShow(sample);
  assert.equal(shown.get('app_echo.so'), 'Running');
  assert.equal(shown.get('func_curl.so'), 'Not Running');
  assert.deepEqual(missingOrStopped(['app_echo.so', 'func_curl.so', 'res_ari.so', 'app_read.so'], shown), ['func_curl.so (Not Running)', 'app_read.so (not loaded)']);
});

test('Asterisk unreachable > 3 min: "Voice system down" for everyone + VOICE_ASTERISK_UNREACHABLE once; on-shift still treated as offline', async () => {
  const db = new AutomationDb(':memory:');
  const id = Number(db.createUser('sd_a', 'SD_A', 'sd_a@example.invalid', 'DUTY_ENGINEER', 'Passw0rd!x'));
  db.setUserVoiceEndpoint(id, 'PJSIP/4001');
  let up = false;
  const ari = {
    async ping() { return up; },
    async getEndpoint() { if (!up) throw new Error('ECONNREFUSED'); return { state: 'online' }; },
  };
  let status = { alarmActive: false, alarmSequence: 0 };
  const broadcaster = { getStatus: () => ({ ...status }), updateStatus: (p) => { status = { ...status, ...p }; } };
  let t = 0;
  let onShift = null;
  const mon = new EndpointMonitor({ db, ari, getOnShiftUser: () => onShift, broadcaster, logger: silentLogger, now: () => t });
  const audits = (action) => db.getRecentAudits(50).filter((x) => x.action === action);

  // No shift running: the system check still runs (missed-start alerts also need phones).
  await mon.tick();
  t = 120000; await mon.tick();
  assert.equal(status.voiceSystemDown, undefined, 'grace period');
  t = 180000; await mon.tick();
  assert.match(status.voiceSystemDown.message, /VOICE SYSTEM DOWN: Asterisk has been unreachable for 3 min\. Nobody can be phoned/);
  assert.equal(status.alarmActive, false, 'no buzzer without an on-shift engineer');
  t = 240000; await mon.tick();
  assert.equal(audits('VOICE_ASTERISK_UNREACHABLE').length, 1, 'audited once per outage');

  // Shift starts while Asterisk is down: the engineer's phone counts as offline too.
  onShift = { id, name: 'SD_A' };
  t = 250000; await mon.tick();
  t = 430000; await mon.tick();
  assert.equal(status.voiceEndpointWarning.state, 'error');
  assert.equal(status.alarmTargetUserId, id, 'on-shift engineer buzzer');
  assert.ok(status.voiceSystemDown, 'distinct system-down warning stays');

  up = true;
  t = 500000; await mon.tick();
  assert.equal(status.voiceSystemDown, null);
  assert.equal(status.voiceEndpointWarning, null);
  assert.equal(audits('VOICE_ASTERISK_REACHABLE').length, 1);
  assert.equal(audits('VOICE_ENDPOINT_ONLINE').length, 1);
});

test('root-run voice tools only load Node built-ins and each other (nothing from /opt/watch-desk or node_modules)', () => {
  const repo = path.join(__dirname, '..');
  const sh = fs.readFileSync(path.join(repo, 'deploy', 'asterisk', 'install-asterisk.sh'), 'utf8');
  const list = /ROOT_TOOL_FILES=\(([^)]*)\)/.exec(sh)[1].split(/\s+/).filter(Boolean);
  assert.ok(list.includes('scripts/voice_provision.js') && list.includes('scripts/voice_doctor.js'));
  const set = new Set(list);
  for (const rel of list) {
    const src = fs.readFileSync(path.join(repo, rel), 'utf8');
    for (const [, spec] of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (spec.startsWith('node:')) continue;
      assert.ok(spec.startsWith('.'), `${rel} requires non-builtin "${spec}"`);
      const target = path.relative(repo, path.resolve(path.dirname(path.join(repo, rel)), spec)).replace(/\\/g, '/');
      const file = target.endsWith('.js') ? target : `${target}.js`;
      assert.ok(set.has(file), `${rel} requires ${file}, which is not in the root-owned tool set`);
    }
  }
});

test('readEnvFile parses .env as data (quotes, comments, export) and tolerates a missing file', () => {
  const { readEnvFile, voiceEnvConfig } = require('../src/voice/envConfig');
  const f = path.join(VOICE_TMP, 'env-test');
  fs.writeFileSync(f, '# c\nALERT_ARI_USER=watchdesk\nexport ALERT_ARI_PASSWORD="abc def"\nALERT_VOICE_ACK_PORT=3005 # inline\nALERT_VOICE_CALLER_ID=Watch Desk <9000>\nBROKEN LINE\n');
  const env = readEnvFile(f);
  assert.deepEqual(env, { ALERT_ARI_USER: 'watchdesk', ALERT_ARI_PASSWORD: 'abc def', ALERT_VOICE_ACK_PORT: '3005', ALERT_VOICE_CALLER_ID: 'Watch Desk <9000>' });
  assert.equal(voiceEnvConfig(env).ackPort, 3005);
  assert.equal(voiceEnvConfig({ ALERT_PHONE_PROVIDER: 'Bogus' }).provider, 'asterisk');
  assert.deepEqual(readEnvFile(path.join(VOICE_TMP, 'missing')), {});
});

const { EventEmitter } = require('node:events');

function simulateRequest(server, pathname, { method = 'GET', token = null, body = null } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = pathname;
    req.headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const res = new EventEmitter();
    let status = 200;
    let out = '';
    res.writeHead = (s) => { status = s; };
    res.end = (chunk) => {
      if (chunk) out += chunk;
      let parsed = out;
      try { parsed = JSON.parse(out); } catch (_) {}
      resolve({ status, body: parsed });
    };
    server.emit('request', req, res);
    if (body) req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
}

test('provider switch: none skips, asterisk starts/joins one escalation per key, grafana path untouched', async () => {
  const escalationModule = require('../src/voice/escalation');
  const alarmPlayer = require('../src/alarmPlayer');
  const original = escalationModule.getVoiceManager;
  const started = [];
  const acked = [];
  let open = null;
  escalationModule.getVoiceManager = () => ({
    start: (msg, { alertKey }) => { started.push(alertKey); open = open || { id: 7, alertKeys: [] }; open.alertKeys.push(alertKey); return { action: 'started' }; },
    getSummary: () => ({ open }),
    acknowledge: (args) => { acked.push(args); open = null; return { ok: true }; },
  });
  const prev = process.env.ALERT_PHONE_PROVIDER;
  try {
    process.env.ALERT_PHONE_PROVIDER = 'none';
    assert.equal((await alarmPlayer.sendPhoneAlert('x', null, { userId: 2 })).skipped, true);
    assert.equal(started.length, 0);

    process.env.ALERT_PHONE_PROVIDER = 'asterisk';
    await alarmPlayer.sendPhoneAlert('INCIDENT FOUND ON PORTAL!', null, { userId: 2, alertKey: ['portal:a:1', 'portal:a:2'] });
    assert.deepEqual(started, ['portal:a:1', 'portal:a:2']);
    assert.equal((await alarmPlayer.sendPhoneAlert('cli', null, {})).skipped, true, 'CLI mode has no roster to escalate');

    // Shift start only acks an escalation made purely of missed-start alerts.
    await alarmPlayer.acknowledgePhoneAlerts({ id: 2, name: 'E' }, { onlyKeyPrefix: 'missed-start:' });
    assert.equal(acked.length, 0);
    await alarmPlayer.acknowledgePhoneAlerts({ id: 2, name: 'E' });
    assert.equal(acked.length, 1);
    assert.equal(acked[0].via, 'console');

    process.env.ALERT_PHONE_PROVIDER = 'bogus';
    assert.equal(alarmPlayer.getPhoneProvider(), 'asterisk', 'unknown values fall back to the default');
  } finally {
    escalationModule.getVoiceManager = original;
    if (prev === undefined) delete process.env.ALERT_PHONE_PROVIDER; else process.env.ALERT_PHONE_PROVIDER = prev;
  }
});

test('chain = on-shift -> chosen backup (else next roster engineer) -> admins; VOICE_CALL_ADMINS respected', () => {
  const { getDb } = require('../src/db/database');
  const { getHandoverManager } = require('../src/server/handoverManager');
  const { defaultResolveChain } = require('../src/voice/escalation');
  const db = getDb();
  const e1 = db.getUserByUsername('engineer1');
  const e2 = db.getUserByUsername('engineer2');
  const e3 = db.getUserById(Number(db.createUser('chain_e3', 'Chain E3', 'e3@example.invalid', 'DUTY_ENGINEER', 'Passw0rd!x')));
  const admin = db.getUserByUsername('admin');
  const now = Date.now();
  for (const [slot, uid] of [[db.getRosterSlotAt(now), e1.id], [db.getNextRosterSlotAt(now), e2.id]]) {
    db.assignRosterOverride({ shiftDate: slot.shiftDate, dayOfWeek: slot.dayOfWeek, startTime: slot.startTime, endTime: slot.endTime, userId: uid, updatedBy: 1, isReassignment: false });
  }
  const hm = getHandoverManager();
  const ids = (cfg) => defaultResolveChain(cfg).map((m) => `${m.tier}:${m.user.id}`);

  assert.deepEqual(ids({ callAdmins: true }), [`primary:${e1.id}`, `backup:${e2.id}`, `admin:${admin.id}`]);
  assert.deepEqual(ids({ callAdmins: false }), [`primary:${e1.id}`, `backup:${e2.id}`]);

  hm.activeSession = { dutyEngineer: { id: e1.id }, backupUser: { id: e3.id } };
  try {
    assert.deepEqual(ids({ callAdmins: false }), [`primary:${e1.id}`, `backup:${e3.id}`], 'chosen backup wins over next roster');
    assert.throws(() => hm._resolveBackupUser(e1.id, e1), /yourself/);
    assert.throws(() => hm._resolveBackupUser(admin.id, e1), /active Duty Engineer/);
    assert.equal(hm._resolveBackupUser('', e1), null);
    assert.equal(hm._resolveBackupUser(e3.id, e1).id, e3.id);
  } finally {
    hm.activeSession = null;
  }
});

test('HTTP API: voice extension admin-only + private, console ack RBAC, /api/alarm/stop acks, test call rules', async () => {
  const mock = createMockAri();
  const ariPort = await listen(mock.server);
  const prev = { ...process.env };
  process.env.ALERT_ARI_URL = `http://127.0.0.1:${ariPort}/ari`;
  process.env.ALERT_ARI_USER = 'watchdesk';
  process.env.ALERT_ARI_PASSWORD = 'test-pass';
  process.env.ALERT_VOICE_TTS = 'none';
  process.env.ALERT_PHONE_PROVIDER = 'asterisk';
  const { server } = require('../src/server/apiServer');
  const { createToken } = require('../src/server/auth');
  const { getDb } = require('../src/db/database');
  const { getVoiceManager } = require('../src/voice/escalation');
  const db = getDb();
  const admin = db.getUserByUsername('admin');
  const e1 = db.getUserByUsername('engineer1');
  const outsider = db.getUserById(Number(db.createUser('outsider', 'Outsider', 'o@example.invalid', 'DUTY_ENGINEER', 'Passw0rd!x')));
  const tok = (u) => createToken({ id: u.id, username: u.username, role: u.role });
  const slot = db.getRosterSlotAt(Date.now());
  db.assignRosterOverride({ shiftDate: slot.shiftDate, dayOfWeek: slot.dayOfWeek, startTime: slot.startTime, endTime: slot.endTime, userId: e1.id, updatedBy: 1, isReassignment: false });
  const ackServer = getVoiceManager().startAckListener(0);
  await new Promise((x) => ackServer.once('listening', x));
  mock.state.ackPort = ackServer.address().port;
  try {
    // Admin sets extensions; bad dial strings and non-admins are rejected.
    assert.equal((await simulateRequest(server, `/api/users/${e1.id}`, { method: 'PUT', token: tok(admin), body: { voiceEndpoint: 'PJSIP/1001' } })).status, 200);
    assert.equal((await simulateRequest(server, `/api/users/${e1.id}`, { method: 'PUT', token: tok(admin), body: { voiceEndpoint: 'PJSIP/1001;rm -rf' } })).status, 400);
    assert.equal((await simulateRequest(server, `/api/users/${e1.id}`, { method: 'PUT', token: tok(e1), body: { voiceEndpoint: 'PJSIP/9' } })).status, 403);
    assert.equal(db.getUserById(e1.id).voice_endpoint, 'PJSIP/1001');

    const asOutsider = await simulateRequest(server, '/api/users', { token: tok(outsider) });
    const e1View = asOutsider.body.users.find((u) => u.id === e1.id);
    assert.equal(e1View.voice_configured, true);
    assert.equal(e1View.voice_endpoint, undefined, 'extensions are only visible to admins and the user');

    // Nothing open yet.
    assert.equal((await simulateRequest(server, '/api/voice/ack', { method: 'POST', token: tok(admin), body: {} })).status, 409);

    // Open an escalation (e1 is on shift via the roster override above).
    const vm = getVoiceManager();
    const r = vm.start('PORTAL FAILURE: api test', { alertKey: 'portal-failure' });
    assert.equal(r.action, 'started');
    while (mock.state.originates.length === 0) await new Promise((x) => setTimeout(x, 10));
    assert.equal(mock.state.originates[0].endpoint, 'PJSIP/1001');

    const status = await simulateRequest(server, '/api/voice/status', { token: tok(e1) });
    assert.equal(status.status, 200);
    assert.equal(status.body.provider, 'asterisk');
    assert.equal(status.body.summary.open.id, r.escalationId);
    assert.equal(status.body.calls[0].endpoint, undefined, 'engineers do not see dial strings');

    assert.equal((await simulateRequest(server, '/api/voice/ack', { method: 'POST', token: tok(outsider), body: {} })).status, 403);
    // The existing banner "Acknowledge" (/api/alarm/stop) also stops the voice escalation.
    const { getHandoverManager } = require('../src/server/handoverManager');
    getHandoverManager().activeSession = { dutyEngineer: { id: e1.id, name: e1.name, username: e1.username } };
    require('../src/server/broadcaster').updateStatus({ activeEngineer: { id: e1.id }, alarmActive: true });
    const stop = await simulateRequest(server, '/api/alarm/stop', { method: 'POST', token: tok(e1) });
    assert.equal(stop.status, 200);
    assert.match(stop.body.message, /voice escalation acknowledged/);
    await new Promise((x) => setTimeout(x, 20));
    await vm.runPromise;
    const esc = db.getVoiceEscalation(r.escalationId);
    assert.equal(esc.status, 'ACKED');
    assert.equal(esc.acked_via, 'console');
    assert.equal(esc.acked_by_user_id, e1.id);
    getHandoverManager().activeSession = null;

    // Emergency Stop (POST /api/shift/stop) cancels the escalation and audits who did it.
    const r2 = vm.start('EMAIL MONITOR FAILURE: storm', { alertKey: 'email-failure' });
    while (!db.listVoiceCalls({ escalationId: r2.escalationId }).length) await new Promise((x) => setTimeout(x, 10));
    getHandoverManager().activeSession = { executionId: null, dutyEngineer: { id: e1.id, name: e1.name, username: e1.username } };
    const stopRes = await simulateRequest(server, '/api/shift/stop', { method: 'POST', token: tok(e1), body: { reason: 'Emergency Stop' } });
    assert.equal(stopRes.status, 200);
    await vm.runPromise;
    assert.equal(db.getVoiceEscalation(r2.escalationId).status, 'CANCELLED');
    const cancelAudit = db.getRecentAudits(50).find((a) => a.action === 'VOICE_ESCALATION_CANCELLED');
    assert.ok(cancelAudit, 'audit entry written');
    assert.match(cancelAudit.details, new RegExp(`#${r2.escalationId} cancelled by ${e1.name}`));

    // Shift-boundary auto-stop does NOT cancel (escalation keeps calling).
    const r3 = vm.start('TEAMS failure: boundary', { alertKey: 'teams-failure' });
    const hm = getHandoverManager();
    hm.activeSession = { executionId: null, endTime: Date.now(), dutyEngineer: { id: e1.id, name: e1.name, username: e1.username } };
    await hm.autoStopAtSlotBoundary();
    hm.clearTimers();
    assert.equal(db.getVoiceEscalation(r3.escalationId).status, 'OPEN');
    vm.acknowledge({ userId: admin.id, escalationId: r3.escalationId });
    await vm.runPromise;

    // Test calls: engineers only to themselves, admins to anyone, only with the asterisk provider.
    assert.equal((await simulateRequest(server, '/api/voice/test-call', { method: 'POST', token: tok(outsider), body: { userId: e1.id } })).status, 403);
    assert.equal((await simulateRequest(server, '/api/voice/test-call', { method: 'POST', token: tok(outsider), body: {} })).status, 400, 'no extension');
    mock.state.behaviour['PJSIP/1001'] = 'ack';
    const tc = await simulateRequest(server, '/api/voice/test-call', { method: 'POST', token: tok(admin), body: { userId: e1.id } });
    assert.equal(tc.status, 202);
    process.env.ALERT_PHONE_PROVIDER = 'grafana';
    assert.equal((await simulateRequest(server, '/api/voice/test-call', { method: 'POST', token: tok(e1), body: {} })).status, 400);
    assert.equal((await simulateRequest(server, '/api/voice/ack', { method: 'GET' })).status, 404, 'phone ack path is not served by the public server');

    // Registration state + Start Shift readiness gate (shift internals stubbed: only the gate is under test).
    process.env.ALERT_PHONE_PROVIDER = 'asterisk';
    db.setUserVoiceEndpoint(outsider.id, 'PJSIP/1003');
    mock.state.endpoints = { 1001: 'offline', 1003: 'online' };
    const eps = await simulateRequest(server, '/api/voice/endpoints', { token: tok(outsider) });
    assert.equal(eps.status, 200);
    const e1Ep = eps.body.endpoints.find((x) => x.userId === e1.id);
    assert.equal(e1Ep.state, 'offline');
    assert.equal(e1Ep.endpoint, undefined, 'no dial strings in the state list');
    assert.equal((await simulateRequest(server, '/api/auth/voice-device', { method: 'PUT', token: tok(e1), body: { device: 'pager' } })).status, 400);
    assert.equal((await simulateRequest(server, '/api/auth/voice-device', { method: 'PUT', token: tok(e1), body: { device: 'ios' } })).status, 200);
    assert.equal(db.getUserById(e1.id).voice_device, 'ios');

    const hmGate = getHandoverManager();
    const orig = { elig: hmGate.getShiftStartEligibility, start: hmGate.startShift, active: hmGate.activeSession };
    hmGate.activeSession = null;
    hmGate.getShiftStartEligibility = () => ({ allowed: true });
    hmGate.startShift = () => ({ stub: true });
    try {
      const startBody = { mode: 'roster_slot', backupUserId: outsider.id };
      const blocked = await simulateRequest(server, '/api/shift/start', { method: 'POST', token: tok(e1), body: startBody });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.code, 'VOICE_NOT_READY');
      assert.match(blocked.body.voiceReadiness.warnings.join('\n'), /Your phone is offline/);
      assert.match(blocked.body.voiceReadiness.warnings.join('\n'), /iOS/);
      const goOn = await simulateRequest(server, '/api/shift/start', { method: 'POST', token: tok(e1), body: { ...startBody, voiceOfflineAcknowledged: true } });
      assert.equal(goOn.status, 200);
      const ackAudit = db.getRecentAudits(50).find((a) => a.action === 'VOICE_OFFLINE_ACKNOWLEDGED');
      assert.ok(ackAudit, 'continuing despite warnings is audited');
      assert.match(ackAudit.details, /Start Shift despite voice warnings: .*offline/);

      mock.state.endpoints[1001] = 'online';
      db.setUserVoiceDevice(e1.id, 'android');
      const before = db.getRecentAudits(200).filter((a) => a.action === 'VOICE_OFFLINE_ACKNOWLEDGED').length;
      assert.equal((await simulateRequest(server, '/api/shift/start', { method: 'POST', token: tok(e1), body: startBody })).status, 200, 'all online -> no prompt');
      assert.equal(db.getRecentAudits(200).filter((a) => a.action === 'VOICE_OFFLINE_ACKNOWLEDGED').length, before);
    } finally {
      hmGate.getShiftStartEligibility = orig.elig;
      hmGate.startShift = orig.start;
      hmGate.activeSession = orig.active;
    }
  } finally {
    process.env = prev;
    await new Promise((x) => setTimeout(x, 300));
    await new Promise((resolve) => mock.server.close(resolve));
    await new Promise((resolve) => ackServer.close(resolve));
  }
});
