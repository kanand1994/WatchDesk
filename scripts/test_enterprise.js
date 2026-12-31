'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const TEST_DB_PATH = path.join(__dirname, '..', 'data', 'test_automation.db');
const TEST_LOGS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-desk-logs-'));
const TEST_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-desk-sessions-'));
try { fs.unlinkSync(TEST_DB_PATH); } catch (_) { }
process.env.AUTOMATION_DB_PATH = TEST_DB_PATH;
process.env.SHIFT_LOGS_DIR = TEST_LOGS_DIR;
process.env.BROWSER_SESSIONS_DIR = TEST_SESSIONS_DIR;

process.on('exit', () => {
  try { fs.unlinkSync(TEST_DB_PATH); } catch (_) { }
  try { fs.rmSync(TEST_LOGS_DIR, { recursive: true, force: true }); } catch (_) { }
  try { fs.rmSync(TEST_SESSIONS_DIR, { recursive: true, force: true }); } catch (_) { }
});

const { AutomationDb, getDb, verifyPassword } = require('../src/db/database');
const { createToken, verifyToken } = require('../src/server/auth');
const { HandoverManager } = require('../src/server/handoverManager');
const broadcaster = require('../src/server/broadcaster');
const { generateSecret, generateTotp, verifyTotp, getOtpAuthUrl, generateQrSvg } = require('../src/server/totp');
const { getEngineerSessionDir, setActiveSessionUser, getActiveSessionUser, hasSavedSessionFiles } = require('../src/browserSession');

function makeEngineerReady(db, username) {
  const user = db.getUserByUsername(username);
  db.enableTotp(user.id, 'JBSWY3DPEHPK3PXP');
  db.setUserMicrosoftSession(user.id, { connected: true, email: user.email });
  const defaultDir = path.join(getEngineerSessionDir(username), 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.writeFileSync(path.join(defaultDir, 'Cookies'), 'dummy-cookie-sqlite');
  return db.getUserByUsername(username);
}

function assignSlotPair(db, currentUserId, nextUserId, nowMs = Date.now()) {
  const cur = db.getRosterSlotAt(nowMs);
  const nxt = db.getNextRosterSlotAt(nowMs);
  db.assignRosterOverride({
    shiftDate: cur.shiftDate,
    dayOfWeek: cur.dayOfWeek,
    startTime: cur.startTime,
    endTime: cur.endTime,
    userId: currentUserId,
    updatedBy: 1,
    isReassignment: false,
  });
  db.assignRosterOverride({
    shiftDate: nxt.shiftDate,
    dayOfWeek: nxt.dayOfWeek,
    startTime: nxt.startTime,
    endTime: nxt.endTime,
    userId: nextUserId,
    updatedBy: 1,
    isReassignment: false,
  });
  return { cur, nxt };
}

test('database user management, roles, and password hashing', () => {
  const db = new AutomationDb(':memory:');
  const users = db.listUsers();
  assert.equal(users.length, 3);

  const admin = db.getUserByUsername('admin');
  assert.equal(admin.role, 'ADMIN');
  assert.equal(verifyPassword('Admin@123', admin.password_hash, admin.password_salt), true);
  assert.equal(verifyPassword('WrongPass', admin.password_hash, admin.password_salt), false);

  const newId = db.createUser('engineer3', 'Marcus Vance', 'marcus@assertion.cloud', 'DUTY_ENGINEER', 'Marcus@123');
  assert.ok(newId > 0);
  const created = db.getUserById(newId);
  assert.equal(created.username, 'engineer3');
  assert.equal(created.role, 'DUTY_ENGINEER');

  // Deactivate
  db.deleteUser(newId);
  assert.equal(db.getUserById(newId).active, 0);

  db.close();
});

test('database weekly shift schedule and audit logging', () => {
  const db = new AutomationDb(':memory:');
  // Fresh DB must start with NO pre-seeded dummy shift assignments
  assert.equal(db.listShifts().length, 0);

  const shiftId = db.createShift({
    dayOfWeek: 1, // Monday
    startTime: '12:00',
    endTime: '20:00',
    userId: 2,
  });
  assert.ok(shiftId > 0);
  assert.equal(db.listShifts().length, 1);

  db.logAudit(1, 'TEST_ACTION', 'Unit test audit entry');
  const audits = db.getRecentAudits(10);
  assert.ok(audits.some(a => a.action === 'TEST_ACTION'));

  db.close();
});

test('JWT auth token generation, validation, and expiry rejection', () => {
  const token = createToken({ id: 42, username: 'testuser', role: 'DUTY_ENGINEER' }, 3600);
  const verified = verifyToken(token);
  assert.equal(verified.id, 42);
  assert.equal(verified.username, 'testuser');
  assert.equal(verified.role, 'DUTY_ENGINEER');

  // Tampered token must fail
  const tampered = token.slice(0, -4) + 'abcd';
  assert.equal(verifyToken(tampered), null);

  // Expired token must fail
  const expiredToken = createToken({ id: 99 }, -10);
  assert.equal(verifyToken(expiredToken), null);
});

test('handover manager enforces single-runner mutual exclusion and roster assignment', () => {
  const db = new AutomationDb(':memory:');
  const hm = new HandoverManager(db);

  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');

  // Unassigned slot must reject startShift
  assert.throws(() => hm.startShift(eng1), /No Duty Engineer is assigned/i);

  const { cur } = assignSlotPair(db, eng1.id, eng2.id);
  hm.now = () => cur.slotStartMs + 2 * 60000;

  // Non-assigned engineer must be rejected even when idle
  assert.throws(() => hm.startShift(eng2), /Only the Duty Engineer assigned to the current shift/i);

  // Assigned Engineer 1 starts shift within 5-min start window
  const session = hm.startShift(eng1);
  assert.equal(session.dutyEngineer.id, eng1.id);
  assert.equal(hm.isAutomationRunning(), true);

  // Simultaneous attempt under Engineer 2 must be strictly rejected
  assert.throws(() => {
    hm.startShift(eng2);
  }, /already running/);

  // Active runner remains Engineer 1
  assert.equal(hm.getActiveSession().dutyEngineer.id, eng1.id);

  hm.clearTimers();
  db.close();
});

test('handover manager 5-minute window transfer between Engineer A and Engineer B', async () => {
  const db = new AutomationDb(':memory:');
  const hm = new HandoverManager(db);

  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');
  const { cur, nxt } = assignSlotPair(db, eng1.id, eng2.id);

  // Start within 5-min start window
  const startMs = cur.slotStartMs + 2 * 60000;
  hm.now = () => startMs;
  hm.startShift(eng1);
  assert.equal(hm.getActiveSession().dutyEngineer.username, 'engineer1');

  // Outside 5-min window: handover must be rejected
  assert.throws(() => hm.requestHandover(eng1, eng2), /5-minute handover window/i);
  await assert.rejects(() => hm.acceptHandover(eng2), /5-minute handover window/i);

  // Inside 5-min window (e.g. 3 min before boundary): Engineer A requests, Engineer B accepts -> aligned to next slot end
  const windowMs = cur.slotEndMs - 3 * 60000;
  hm.now = () => windowMs;
  hm.requestHandover(eng1, eng2);
  const newSession = await hm.acceptHandover(eng2);
  assert.equal(newSession.dutyEngineer.username, 'engineer2');
  assert.equal(newSession.endTime, nxt.slotEndMs);

  // Verified in DB and memory: Active session is now Engineer 2, old session is marked COMPLETED
  assert.equal(hm.getActiveSession().dutyEngineer.username, 'engineer2');
  const audits = db.getRecentAudits(10);
  assert.ok(audits.some(a => a.action === 'HANDOVER_ACCEPTED'));

  hm.clearTimers();
  db.close();
});

test('handover manager auto-stops cleanly at boundary and rings only next assigned engineer at +5 min grace', async () => {
  const db = new AutomationDb(':memory:');
  const hm = new HandoverManager(db);

  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');
  const { cur } = assignSlotPair(db, eng1.id, eng2.id);

  let stoppedCalled = false;
  hm.setAutomationHooks({
    start: () => { },
    stop: () => { stoppedCalled = true; },
  });

  hm.now = () => cur.slotStartMs + 2 * 60000;
  hm.startShift(eng1);

  // At boundary (12:00 / 20:00 / 04:00): stops cleanly to IDLE with NO alarm
  hm.now = () => cur.slotEndMs;
  await hm.autoStopAtSlotBoundary();

  assert.equal(hm.isAutomationRunning(), false);
  assert.equal(stoppedCalled, true);
  assert.equal(broadcaster.getStatus().state, 'IDLE');
  assert.equal(broadcaster.getStatus().alarmActive, false);

  // At +5 minutes (12:05 / 20:05 / 04:05): triggers MISSED_SHIFT_START alarm targeted ONLY to eng2
  hm.now = () => cur.slotEndMs + 5 * 60000;
  const triggered = await hm.triggerMissedShiftStartAlarm(cur.slotEndMs + 1000);
  assert.equal(triggered, true);
  assert.equal(broadcaster.getStatus().alarmActive, true);
  assert.equal(broadcaster.getStatus().alarmTargetUserId, eng2.id);
  assert.match(broadcaster.getStatus().alarmReason, /MISSED SHIFT START/);

  const { stopAlarm } = require('../src/alarmPlayer');
  stopAlarm();
  hm.clearTimers();
  db.close();
});

const { server: apiServerInstance, setCredentialEmailSender } = require('../src/server/apiServer');
const { EventEmitter: EventEmitterClass } = require('node:events');

// Prevent non-email unit tests from launching Chromium Outlook Web
setCredentialEmailSender(async () => true);

function simulateRequest(pathname, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitterClass();
    req.method = method;
    req.url = pathname;
    req.headers = { 'content-type': 'application/json', ...headers };

    const res = new EventEmitterClass();
    res.headers = {};
    res.statusCode = 200;
    let resBody = '';

    res.writeHead = (status, hdrs = {}) => {
      res.statusCode = status;
      Object.assign(res.headers, hdrs);
    };
    res.end = (chunk) => {
      if (chunk) resBody += chunk;
      let parsed = resBody;
      try { parsed = JSON.parse(resBody); } catch (_) { }
      resolve({ status: res.statusCode, body: parsed, headers: res.headers });
    };

    apiServerInstance.emit('request', req, res);

    if (body) {
      req.emit('data', JSON.stringify(body));
    }
    req.emit('end');
  });
}

test('HTTP API authentication, RBAC, and shift control endpoints', async () => {

  // 1. Health check
  const health = await simulateRequest('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'healthy');

  // 2. Login invalid
  const badLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'WrongPassword' },
  });
  assert.equal(badLogin.status, 401);

  // 3. Login valid as Admin
  const checkDb = getDb();
  const adminRow = checkDb.getUserByUsername('admin');
  const adminTotp = (adminRow && adminRow.totp_enabled && adminRow.totp_secret) ? generateTotp(adminRow.totp_secret) : undefined;

  const adminLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'Admin@123', totpCode: adminTotp },
  });
  assert.equal(adminLogin.status, 200);
  assert.ok(adminLogin.body.token);
  assert.equal(adminLogin.body.user.role, 'ADMIN');

  const adminToken = adminLogin.body.token;

  // 4. Login as Duty Engineer
  const engLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'engineer1', password: 'Engineer@123' },
  });
  assert.equal(engLogin.status, 200);
  assert.equal(engLogin.body.user.role, 'DUTY_ENGINEER');
  const engToken = engLogin.body.token;

  // 5. RBAC check: Duty Engineer attempting to create a user must get 403 Forbidden
  const forbiddenCreate = await simulateRequest('/api/users', {
    method: 'POST',
    headers: { authorization: `Bearer ${engToken}` },
    body: { username: 'hacker', name: 'Hacker', email: 'h@h.com', role: 'ADMIN', password: '123' },
  });
  assert.equal(forbiddenCreate.status, 403);

  // 6. Admin creating a user succeeds
  const uniqueUsername = 'testeng_' + Date.now();
  const adminCreate = await simulateRequest('/api/users', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { username: uniqueUsername, name: 'Test Engineer', email: 'test@assertion.cloud', role: 'DUTY_ENGINEER', password: 'Test@12345' },
  });
  assert.equal(adminCreate.status, 201);

  // 7. System status
  const statusRes = await simulateRequest('/api/status');
  assert.equal(statusRes.status, 200);
  assert.ok(statusRes.body.status);

  // 8. Admin cannot start shift, stop shift, or connect to live telemetry stream
  const adminForbiddenStart = await simulateRequest('/api/shift/start', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { durationHours: 8 },
  });
  assert.equal(adminForbiddenStart.status, 403);

  const adminForbiddenStop = await simulateRequest('/api/shift/stop', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: {},
  });
  assert.equal(adminForbiddenStop.status, 403);

  const adminForbiddenStream = await simulateRequest('/api/stream', {
    method: 'GET',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminForbiddenStream.status, 403);

  // 9. Weekly shifts visibility: Admin assigns template shifts -> Admin sees all, Duty Engineer sees ONLY their own
  const seedAssignments = [];
  for (let d = 0; d <= 6; d++) {
    seedAssignments.push({ dayOfWeek: d, startTime: '12:00', endTime: '20:00', userId: engLogin.body.user.id });
    seedAssignments.push({ dayOfWeek: d, startTime: '20:00', endTime: '04:00', userId: null });
    seedAssignments.push({ dayOfWeek: d, startTime: '04:00', endTime: '12:00', userId: null });
  }
  await simulateRequest('/api/shifts/batch', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { assignments: seedAssignments },
  });

  const adminShiftsRes = await simulateRequest('/api/shifts', {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminShiftsRes.status, 200);
  assert.ok(adminShiftsRes.body.shifts.length >= 7);

  const engShiftsRes = await simulateRequest('/api/shifts', {
    headers: { authorization: `Bearer ${engToken}` },
  });
  assert.equal(engShiftsRes.status, 200);
  const engUser = engLogin.body.user;
  assert.ok(engShiftsRes.body.shifts.length > 0);
  assert.ok(engShiftsRes.body.shifts.every((s) => s.user_id === engUser.id));

  // 10. Single slot update and batch assignment APIs
  const updateSlotRes = await simulateRequest('/api/shifts/slot', {
    method: 'PUT',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { dayOfWeek: 1, startTime: '12:00', endTime: '20:00', userId: engUser.id },
  });
  assert.equal(updateSlotRes.status, 200);
  assert.equal(updateSlotRes.body.success, true);

  const batchRes = await simulateRequest('/api/shifts/batch', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: {
      assignments: [
        { dayOfWeek: 1, startTime: '12:00', endTime: '20:00', userId: engUser.id },
        { dayOfWeek: 1, startTime: '20:00', endTime: '04:00', userId: null },
      ],
    },
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.body.success, true);
});

test('RFC 6238 TOTP engine, Microsoft Authenticator compatibility, and QR generation', () => {
  const secret = generateSecret();
  assert.equal(typeof secret, 'string');
  assert.equal(secret.length, 32);

  const code = generateTotp(secret);
  assert.match(code, /^\d{6}$/);

  // Exact code verification must succeed
  assert.equal(verifyTotp(code, secret), true);

  // Incorrect code must fail
  assert.equal(verifyTotp('000000', secret), false);

  // Otpauth URL format for Microsoft Authenticator
  const url = getOtpAuthUrl('engineer1', secret);
  assert.ok(url.startsWith('otpauth://totp/Watch%20Desk%3Aengineer1'));
  assert.ok(url.includes(`secret=${secret}`));

  // QR SVG generation (authentic ISO/IEC 18004 encoded matrix)
  const svg = generateQrSvg(url);
  assert.ok(svg.includes('<svg'));
  assert.ok(svg.includes('</svg>'));
  assert.ok(svg.includes('<path d="'));
  assert.ok(svg.includes('shape-rendering="crispEdges"'));
  assert.ok(!svg.includes('AUTH 2FA'));

  const otherUrl = getOtpAuthUrl('engineer2', generateSecret());
  assert.notStrictEqual(svg, generateQrSvg(otherUrl));
});

test('Microsoft Authenticator 2FA enrollment, login challenge, first-login password change, and forgot-password flows', async () => {
  // 1. Admin logs in to obtain admin token
  const checkDb = getDb();
  const adminRow = checkDb.getUserByUsername('admin');
  const adminTotp = (adminRow && adminRow.totp_enabled && adminRow.totp_secret) ? generateTotp(adminRow.totp_secret) : undefined;

  const adminLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'Admin@123', totpCode: adminTotp },
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.body.token;

  // 2. Admin creates a new duty engineer
  const uniqueUser = 'neweng_' + Date.now();
  const initialPassword = 'InitialTemp@123';
  const email = `${uniqueUser}@assertion.cloud`;

  const createRes = await simulateRequest('/api/users', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { username: uniqueUser, name: 'New Engineer', email, role: 'DUTY_ENGINEER', password: initialPassword },
  });
  assert.equal(createRes.status, 201);
  const newUserId = createRes.body.id;

  // 3. New engineer logs in for the first time -> mustChangePassword must be true
  const firstLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: uniqueUser, password: initialPassword },
  });
  assert.equal(firstLogin.status, 200);
  assert.equal(firstLogin.body.mustChangePassword, true);
  const firstToken = firstLogin.body.token;

  // 4. New engineer changes password to permanent password
  const permanentPassword = 'PermanentSecure@999';
  const changeRes = await simulateRequest('/api/auth/change-password', {
    method: 'POST',
    headers: { authorization: `Bearer ${firstToken}` },
    body: { newPassword: permanentPassword },
  });
  assert.equal(changeRes.status, 200);
  assert.equal(changeRes.body.success, true);

  // 5. Subsequent login with permanent password -> mustChangePassword must now be false
  const secondLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: uniqueUser, password: permanentPassword },
  });
  assert.equal(secondLogin.status, 200);
  assert.equal(secondLogin.body.mustChangePassword, false);
  const permanentToken = secondLogin.body.token;

  // 6. Enroll Microsoft Authenticator: Request 2FA Setup
  const setupRes = await simulateRequest('/api/auth/totp/setup', {
    method: 'POST',
    headers: { authorization: `Bearer ${permanentToken}` },
  });
  assert.equal(setupRes.status, 200);
  assert.ok(setupRes.body.secret);
  assert.ok(setupRes.body.qrSvg);
  const totpSecret = setupRes.body.secret;

  // 7. Verify 2FA enrollment with valid TOTP code
  const currentOtp = generateTotp(totpSecret);
  const verifyRes = await simulateRequest('/api/auth/totp/verify', {
    method: 'POST',
    headers: { authorization: `Bearer ${permanentToken}` },
    body: { code: currentOtp },
  });
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.success, true);

  // 8. Next login now requires 2FA code (Step 1 challenge)
  const challengeLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: uniqueUser, password: permanentPassword },
  });
  assert.equal(challengeLogin.status, 200);
  assert.equal(challengeLogin.body.totpRequired, true);

  // 9. Login with invalid TOTP code fails
  const badTotpLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: uniqueUser, password: permanentPassword, totpCode: '000000' },
  });
  assert.equal(badTotpLogin.status, 401);

  // 10. Login with valid TOTP code succeeds
  const goodTotpLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: uniqueUser, password: permanentPassword, totpCode: generateTotp(totpSecret) },
  });
  assert.equal(goodTotpLogin.status, 200);
  assert.ok(goodTotpLogin.body.token);

  // 10b. Clicking 2FA Setup again without completing verify must NOT overwrite active totpSecret
  const abortedSetupRes = await simulateRequest('/api/auth/totp/setup', {
    method: 'POST',
    headers: { authorization: `Bearer ${goodTotpLogin.body.token}` },
  });
  assert.equal(abortedSetupRes.status, 200);
  assert.notEqual(abortedSetupRes.body.secret, totpSecret);

  const loginAfterAbortedSetup = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: uniqueUser, password: permanentPassword, totpCode: generateTotp(totpSecret) },
  });
  assert.equal(loginAfterAbortedSetup.status, 200);
  assert.ok(loginAfterAbortedSetup.body.token);

  // 11. Self-service Forgot Password flow with TOTP verification
  const recoveredPassword = 'RecoveredPass@777';
  const forgotRes = await simulateRequest('/api/auth/forgot-password', {
    method: 'POST',
    body: {
      username: uniqueUser,
      email,
      totpCode: generateTotp(totpSecret),
      newPassword: recoveredPassword,
    },
  });
  assert.equal(forgotRes.status, 200);
  assert.equal(forgotRes.body.success, true);

  // 12. Admin resets user's password with temporary password
  const adminResetRes = await simulateRequest(`/api/users/${newUserId}/reset-password`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { tempPassword: 'AdminAssigned@456' },
  });
  assert.equal(adminResetRes.status, 200);
  assert.equal(adminResetRes.body.success, true);

  // 13. Logging in with admin-assigned temporary password forces password change again (including spaced OTP)
  const spacedOtp = generateTotp(totpSecret).replace(/(\d{3})(\d{3})/, '$1 $2');
  const resetLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: {
      username: uniqueUser,
      password: 'AdminAssigned@456',
      totpCode: spacedOtp,
    },
  });
  assert.equal(resetLogin.status, 200);
  assert.equal(resetLogin.body.mustChangePassword, true);

  // 14. Admin resets user's 2FA (RBAC + recovery flow)
  const forbidden2faReset = await simulateRequest(`/api/users/${newUserId}/reset-2fa`, {
    method: 'POST',
    headers: { authorization: `Bearer ${resetLogin.body.token}` },
  });
  assert.equal(forbidden2faReset.status, 403);

  const admin2faReset = await simulateRequest(`/api/users/${newUserId}/reset-2fa`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(admin2faReset.status, 200);
  assert.equal(admin2faReset.body.success, true);

  const loginAfter2faReset = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: uniqueUser, password: 'AdminAssigned@456' },
  });
  assert.equal(loginAfter2faReset.status, 200);
  assert.equal(loginAfter2faReset.body.totpRequired, undefined);
  assert.equal(loginAfter2faReset.body.user.totpEnabled, false);
});

test('client-based monitoring settings (MT + Coming Soon clients), RBAC enforcement, and persistence', async () => {
  const { getSettings, updateSettings, normalizeClientSelection } = require('../src/config');
  const originalSettings = { ...getSettings() };

  try {
    // 1. Unauthenticated request to /api/settings fails with 401
    const unauthRes = await simulateRequest('/api/settings');
    assert.equal(unauthRes.status, 401);

    // 2. Duty Engineer can read settings (200 OK)
    const engLogin = await simulateRequest('/api/auth/login', {
      method: 'POST',
      body: { username: 'engineer1', password: 'Engineer@123' },
    });
    const engToken = engLogin.body.token;

    const engGetRes = await simulateRequest('/api/settings', {
      headers: { authorization: `Bearer ${engToken}` },
    });
    assert.equal(engGetRes.status, 200);
    assert.ok(engGetRes.body.settings);
    assert.ok(Array.isArray(engGetRes.body.settings.clients));
    const defaultMt = engGetRes.body.settings.clients.find((c) => c.id === 'mt');
    assert.ok(defaultMt && defaultMt.name === 'MT' && defaultMt.supported === true);
    assert.ok(defaultMt.config.monitoredEmail);
    assert.ok(defaultMt.config.portalLoginEmail);

    // 3. Duty Engineer cannot modify settings (403 Forbidden)
    const engPutRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${engToken}` },
      body: { shiftDurationHours: 12 },
    });
    assert.equal(engPutRes.status, 403);

    // 4. Admin validation: reject invalid MT emails/intervals, reject removing MT, reject configuring non-MT clients
    const db = getDb();
    const adminUser = db.getUserByUsername('admin');
    let adminTotpCode = undefined;
    if (adminUser.totp_enabled && adminUser.totp_secret) {
      adminTotpCode = generateTotp(adminUser.totp_secret);
    }
    const adminLogin = await simulateRequest('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'Admin@123', totpCode: adminTotpCode },
    });
    const adminToken = adminLogin.body.token;

    const badEmailRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        clients: [{
          id: 'mt',
          name: 'MT',
          config: {
            monitoredEmail: 'not-an-email',
            portalLoginEmail: 'poc_mt@assertion.cloud',
            portalUrl: 'https://portal.assertion.cloud/session/signin',
            incidentViewerUrl: 'https://portal.assertion.cloud/incident-viewer',
            emailCheckIntervalMinutes: 2,
            portalCheckIntervalMinutes: 5,
          },
        }],
      },
    });
    assert.equal(badEmailRes.status, 400);

    const removeMtRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { clients: [{ id: 'thr', name: 'THR' }] },
    });
    assert.equal(removeMtRes.status, 400);

    const configComingSoonRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        clients: [
          defaultMt,
          { id: 'thr', name: 'THR', config: { monitoredEmail: 'alerts@thr.com' } },
        ],
      },
    });
    assert.equal(configComingSoonRes.status, 400);

    const badIntervalRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        clients: [{
          id: 'mt',
          name: 'MT',
          config: {
            ...defaultMt.config,
            emailCheckIntervalMinutes: 0,
          },
        }],
      },
    });
    assert.equal(badIntervalRes.status, 400);

    // 5. Admin updates MT config & creates a new Coming Soon client (THR)
    const updateRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        clients: [
          {
            id: 'mt',
            name: 'MT',
            supported: true,
            config: {
              monitoredEmail: 'mt-alerts@assertion.cloud',
              portalLoginEmail: 'poc_mt@assertion.cloud',
              portalUrl: 'https://portal.assertion.cloud/session/signin',
              incidentViewerUrl: 'https://portal.assertion.cloud/incident-viewer',
              emailCheckIntervalMinutes: 3,
              portalCheckIntervalMinutes: 6,
            },
          },
          { id: 'thr', name: 'THR', supported: false, config: null },
        ],
        shiftDurationHours: 10,
      },
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.success, true);
    assert.equal(updateRes.body.settings.clients.length, 2);
    const updatedMt = updateRes.body.settings.clients.find((c) => c.id === 'mt');
    const createdThr = updateRes.body.settings.clients.find((c) => c.id === 'thr');
    assert.equal(updatedMt.config.monitoredEmail, 'mt-alerts@assertion.cloud');
    assert.equal(updatedMt.config.emailCheckIntervalMinutes, 3);
    assert.equal(updatedMt.config.portalCheckIntervalMinutes, 6);
    assert.equal(createdThr.supported, false);
    assert.equal(createdThr.config, null);
    assert.equal(updateRes.body.settings.shiftDurationHours, 10);

    // 6. Client selection validation in normalizeClientSelection
    const liveSettings = getSettings();
    const selMt = normalizeClientSelection(['mt'], liveSettings);
    assert.deepEqual(selMt.clientIds, ['mt']);
    assert.deepEqual(selMt.clientNames, ['MT']);

    assert.throws(() => normalizeClientSelection(['thr'], liveSettings), /Coming Soon/i);
    assert.throws(() => normalizeClientSelection(['unknown'], liveSettings), /Unknown client/i);

    // 7. Audit log recorded the configuration update
    const audits = db.getRecentAudits(5);
    const settingsAudit = audits.find((a) => a.action === 'SETTINGS_UPDATED');
    assert.ok(settingsAudit);
    assert.ok(settingsAudit.details.includes('clients'));
  } finally {
    // Restore original settings so tests do not dirty user's production DB
    updateSettings(originalSettings, 1);
  }
});

test('two-phase handover flow: A requests -> automation stays running -> B accepts -> stops A, starts B, notifies only A & B', async () => {
  const db = new AutomationDb(':memory:');
  const hm = new HandoverManager(db);

  let startCount = 0;
  let stopCount = 0;
  hm.setAutomationHooks({
    start: () => { startCount += 1; },
    stop: async () => { stopCount += 1; },
  });

  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');
  const eng3Id = db.createUser('engineer3_obs', 'Observer', 'obs@assertion.cloud', 'DUTY_ENGINEER', 'ObsPass@123');
  const { cur, nxt } = assignSlotPair(db, eng1.id, eng2.id);

  // 1. Engineer A starts shift -> automation starts
  hm.now = () => cur.slotStartMs + 2 * 60000;
  hm.startShift(eng1);
  assert.equal(startCount, 1);
  assert.equal(stopCount, 0);
  assert.equal(hm.getActiveSession().dutyEngineer.username, 'engineer1');

  // Outside 5-min window: Engineer A cannot request handover yet
  assert.throws(() => hm.requestHandover(eng1, eng2), /5-minute handover window/i);

  // 2. Inside 5-min window: Engineer A requests handover to Engineer B -> automation MUST still run under A
  hm.now = () => cur.slotEndMs - 2 * 60000;
  assert.throws(() => hm.requestHandover(eng1, db.getUserById(eng3Id)), /next roster-assigned/i);
  const pending = hm.requestHandover(eng1, eng2);
  assert.equal(pending.fromUser.id, eng1.id);
  assert.equal(pending.toUser.id, eng2.id);
  assert.equal(hm.getActiveSession().dutyEngineer.username, 'engineer1');
  assert.equal(startCount, 1);
  assert.equal(stopCount, 0);

  // 3. Engineer A or Observer cannot accept handover addressed to B
  await assert.rejects(() => hm.acceptHandover(eng1), /next shift/i);

  // 4. Engineer B accepts -> stops automation on A's side, starts on B's side aligned to nxt.slotEndMs
  const newSession = await hm.acceptHandover(eng2);
  assert.equal(stopCount, 1, 'Automation must stop on Engineer A side upon acceptance');
  assert.equal(startCount, 2, 'Automation must start on Engineer B side upon acceptance');
  assert.equal(newSession.dutyEngineer.username, 'engineer2');
  assert.equal(newSession.endTime, nxt.slotEndMs);
  assert.equal(hm.getPendingHandover(), null);

  // 5. ONLY A and B receive Handover Successful notifications (Observer gets null)
  const notifA = hm.getUserNotification(eng1.id);
  const notifB = hm.getUserNotification(eng2.id);
  const notifObs = hm.getUserNotification(eng3Id);
  assert.ok(notifA && notifA.type === 'success' && notifA.title === 'Handover Successful');
  assert.ok(notifB && notifB.type === 'success' && notifB.title === 'Handover Successful');
  assert.equal(notifObs, null);

  // 6. Decline flow inside B's upcoming 5-min window: B requests to next-slot eng1, eng1 declines
  hm.dismissUserNotification(eng1.id);
  hm.dismissUserNotification(eng2.id);
  const nextCur = db.getRosterSlotAt(nxt.slotEndMs - 2 * 60000);
  const afterNxt = db.getNextRosterSlotAt(nxt.slotEndMs - 2 * 60000);
  db.assignRosterOverride({
    shiftDate: afterNxt.shiftDate,
    dayOfWeek: afterNxt.dayOfWeek,
    startTime: afterNxt.startTime,
    endTime: afterNxt.endTime,
    userId: eng1.id,
    updatedBy: 1,
    isReassignment: false,
  });
  hm.now = () => nextCur.slotEndMs - 2 * 60000;
  hm.requestHandover(eng2, eng1);
  hm.cancelHandover(eng1);
  assert.equal(hm.getPendingHandover(), null);
  assert.equal(hm.getActiveSession().dutyEngineer.username, 'engineer2');
  assert.equal(stopCount, 1, 'Declining handover must NOT stop active automation');
  const declinedNotif = hm.getUserNotification(eng2.id);
  assert.ok(declinedNotif && declinedNotif.type === 'warning');

  hm.clearTimers();
  db.close();
});

test('HTTP API two-phase handover endpoints: request, status notification, accept, and dismiss', async () => {
  const { getHandoverManager } = require('../src/server/handoverManager');
  const hm = getHandoverManager();

  // Stub automation hooks so HTTP test does not launch Chromium
  let apiStarts = 0;
  let apiStops = 0;
  const origStart = hm.onStartAutomation;
  const origStop = hm.onStopAutomation;
  const origNow = hm.now;
  hm.setAutomationHooks({
    start: () => { apiStarts += 1; },
    stop: async () => { apiStops += 1; },
  });

  try {
    const db = getDb();
    const userA = makeEngineerReady(db, 'engineer1');
    const userB = makeEngineerReady(db, 'engineer2');
    const tokenA = createToken({ id: userA.id, username: userA.username, name: userA.name, role: userA.role }, 3600);
    const tokenB = createToken({ id: userB.id, username: userB.username, name: userB.name, role: userB.role }, 3600);

    // Ensure clean state
    if (hm.isAutomationRunning()) {
      await hm.stopShift(userA, 'Test cleanup');
      apiStops = 0;
    }

    const baseNow = Date.now();
    const { cur } = assignSlotPair(db, userA.id, userB.id, baseNow);
    hm.now = () => cur.slotStartMs + 2 * 60000;

    // 1. A starts shift
    const startRes = await simulateRequest('/api/shift/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
      body: {},
    });
    assert.equal(startRes.status, 200);
    assert.equal(apiStarts, 1);

    // 2. Move into 5-minute window and A requests handover to B
    hm.now = () => cur.slotEndMs - 2 * 60000;
    const reqRes = await simulateRequest('/api/shift/handover/request', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
      body: { toUserId: userB.id },
    });
    assert.equal(reqRes.status, 200);
    assert.equal(reqRes.body.success, true);
    assert.equal(reqRes.body.pendingHandover.toUser.id, userB.id);
    assert.ok(reqRes.body.message.toLowerCase().includes('still running'));
    assert.equal(apiStops, 0);

    // 3. B checks /api/status and sees incoming pending handover
    const statusB = await simulateRequest('/api/status', {
      method: 'GET',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(statusB.status, 200);
    assert.equal(statusB.body.pendingHandover.fromUser.id, userA.id);
    assert.equal(statusB.body.pendingHandover.toUser.id, userB.id);

    // 4. B accepts handover -> A's automation stops, B's automation starts
    const acceptRes = await simulateRequest('/api/shift/handover/accept', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.body.session.dutyEngineer.id, userB.id);
    assert.equal(apiStops, 1);
    assert.equal(apiStarts, 2);

    // 5. Both A and B see "Handover Successful" via /api/status, Admin does not
    const afterStatusA = await simulateRequest('/api/status', {
      method: 'GET',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(afterStatusA.body.handoverNotification.title, 'Handover Successful');

    const afterStatusB = await simulateRequest('/api/status', {
      method: 'GET',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(afterStatusB.body.handoverNotification.title, 'Handover Successful');

    // 6. Dismiss clears notification for A
    const dismissRes = await simulateRequest('/api/shift/handover/notification/dismiss', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(dismissRes.status, 200);
    const clearedStatusA = await simulateRequest('/api/status', {
      method: 'GET',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(clearedStatusA.body.handoverNotification, null);

    // Stop test shift cleanly
    await hm.stopShift(userB, 'Test complete');
  } finally {
    hm.now = origNow;
    hm.setAutomationHooks({ start: origStart, stop: origStop });
    try {
      const db = getDb();
      const e1 = db.getUserByUsername('engineer1');
      const e2 = db.getUserByUsername('engineer2');
      if (e1) { db.disableTotp(e1.id); db.setUserMicrosoftSession(e1.id, { connected: false }); }
      if (e2) { db.disableTotp(e2.id); db.setUserMicrosoftSession(e2.id, { connected: false }); }
    } catch (_) { }
  }
});

test('Grafana Cloud OnCall per-duty-engineer routing, privacy, no Admin/fallback webhook, auto-resolve, and missed-handover escalation', async () => {
  const axios = require('axios');
  const { sendPhoneAlarm, resolvePhoneAlarms, stopAlarm } = require('../src/alarmPlayer');
  const { getSettings, updateSettings } = require('../src/config');
  const db = getDb();
  const originalSettings = { ...getSettings() };

  const received = [];
  const origAxiosPost = axios.post;
  axios.post = async (targetUrl, body, config) => {
    const parsed = new URL(targetUrl);
    received.push({ url: targetUrl, path: parsed.pathname, payload: body, headers: config?.headers });
    return { status: 200, data: { ok: true } };
  };

  const eng1Url = 'https://oncall-prod-us-central-0.grafana.net/oncall/integrations/v1/formatted_webhook/eng1-token/';
  const eng2Url = 'https://oncall-prod-us-central-0.grafana.net/oncall/integrations/v1/formatted_webhook/eng2-token/';
  const adminUrl = 'https://oncall-prod-us-central-0.grafana.net/oncall/integrations/v1/formatted_webhook/admin-token/';

  try {
    // 1. Admin & Engineer login
    const adminRow = db.getUserByUsername('admin');
    const adminTotp = (adminRow && adminRow.totp_enabled && adminRow.totp_secret) ? generateTotp(adminRow.totp_secret) : undefined;
    const adminLogin = await simulateRequest('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'Admin@123', totpCode: adminTotp },
    });
    const adminToken = adminLogin.body.token;

    const eng1Login = await simulateRequest('/api/auth/login', {
      method: 'POST',
      body: { username: 'engineer1', password: 'Engineer@123' },
    });
    const eng1Token = eng1Login.body.token;
    const eng1 = db.getUserByUsername('engineer1');
    const eng2 = db.getUserByUsername('engineer2');

    // 2. Reject invalid OnCall URLs and reject Admin setting their own OnCall webhook
    const badSelfRes = await simulateRequest('/api/auth/oncall', {
      method: 'PUT',
      headers: { authorization: `Bearer ${eng1Token}` },
      body: { oncallWebhookUrl: 'not-a-valid-url' },
    });
    assert.equal(badSelfRes.status, 400);

    const adminSelfOncallRes = await simulateRequest('/api/auth/oncall', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { oncallWebhookUrl: adminUrl },
    });
    assert.equal(adminSelfOncallRes.status, 403);

    // 3. Engineer 1 self-configures personal webhook; Admin configures Engineer 2; Admin row stays cleared
    const selfSaveRes = await simulateRequest('/api/auth/oncall', {
      method: 'PUT',
      headers: { authorization: `Bearer ${eng1Token}` },
      body: { oncallWebhookUrl: eng1Url },
    });
    assert.equal(selfSaveRes.status, 200);
    assert.equal(selfSaveRes.body.oncallConfigured, true);

    const adminUpdateEng2 = await simulateRequest(`/api/users/${eng2.id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { oncallWebhookUrl: eng2Url },
    });
    assert.equal(adminUpdateEng2.status, 200);

    await simulateRequest(`/api/users/${adminRow.id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { oncallWebhookUrl: adminUrl },
    });
    assert.equal(db.getUserById(adminRow.id).oncall_webhook_url, '');

    // 4. Privacy: Engineer 1 can see their own URL, but NOT Engineer 2's secret webhook token
    const usersAsEng1 = await simulateRequest('/api/users', {
      headers: { authorization: `Bearer ${eng1Token}` },
    });
    assert.equal(usersAsEng1.status, 200);
    const eng1ViewOfSelf = usersAsEng1.body.users.find((u) => u.id === eng1.id);
    const eng1ViewOfEng2 = usersAsEng1.body.users.find((u) => u.id === eng2.id);
    assert.equal(eng1ViewOfSelf.oncall_webhook_url, eng1Url);
    assert.equal(eng1ViewOfEng2.oncall_configured, true);
    assert.equal(eng1ViewOfEng2.oncall_webhook_url, undefined);

    // 5. Route alert to active Duty Engineer 1 ONLY
    received.length = 0;
    const res1 = await sendPhoneAlarm('Incident email detected in status-monitor!', null, { userId: eng1.id });
    assert.equal(res1.sent.length, 1);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, eng1Url);
    assert.equal(received[0].payload.state, 'alerting');
    assert.equal(received[0].payload.duty_engineer.username, 'engineer1');
    const firstAlertUid = received[0].payload.alert_uid;
    assert.ok(firstAlertUid);

    // 6. After handover to Engineer 2, route alert ONLY to Engineer 2
    const res2 = await sendPhoneAlarm('Portal incident detected!', null, { userId: eng2.id });
    assert.equal(res2.sent.length, 1);
    assert.equal(received.length, 2);
    assert.equal(received[1].url, eng2Url);
    assert.equal(received[1].payload.duty_engineer.username, 'engineer2');

    // 7. Acknowledging / resolving sends state="ok" with matching alert_uid
    await resolvePhoneAlarms('Priya Sharma');
    const okEvents = received.filter((r) => r.payload.state === 'ok');
    assert.equal(okEvents.length, 2);
    assert.ok(okEvents.some((r) => r.payload.alert_uid === firstAlertUid && r.url === eng1Url));

    // 8. Engineer with NO personal webhook skips phone alarm (no fallback URL)
    const eng3Id = db.createUser('no_oncall_eng', 'No Oncall', 'no_oncall@assertion.cloud', 'DUTY_ENGINEER', 'Pass@1234', 1, '');
    received.length = 0;
    const skippedRes = await sendPhoneAlarm('No fallback test alert', null, { userId: eng3Id });
    assert.equal(skippedRes.skipped, true);
    assert.equal(received.length, 0);

    // 9. Boundary stop leaves IDLE with NO alert, and +5 min missed shift start notifies ONLY the next assigned Duty Engineer
    const hm = new HandoverManager(db);
    hm.setAutomationHooks({ start: () => { }, stop: async () => { } });
    const readyEng1 = makeEngineerReady(db, 'engineer1');
    const readyEng2 = makeEngineerReady(db, 'engineer2');
    const { cur } = assignSlotPair(db, readyEng1.id, readyEng2.id);
    hm.now = () => cur.slotStartMs + 2 * 60000;
    hm.startShift(readyEng1);
    received.length = 0;
    await hm.autoStopAtSlotBoundary();
    assert.equal(received.length, 0, 'Boundary auto-stop at 12:00/20:00/04:00 must NOT ring OnCall');
    await hm.triggerMissedShiftStartAlarm(cur.slotEndMs + 1000);
    const urls = received.map((r) => r.url);
    assert.deepEqual(urls, [eng2Url]);
    await resolvePhoneAlarms('Cleanup');
    hm.clearTimers();

    // 10. POST /api/oncall/test rejects fallback mode and Admin self-test, allows Duty Engineer
    const fallbackTest = await simulateRequest('/api/oncall/test', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { mode: 'fallback' },
    });
    assert.equal(fallbackTest.status, 400);

    const adminSelfTest = await simulateRequest('/api/oncall/test', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {},
    });
    assert.equal(adminSelfTest.status, 403);

    received.length = 0;
    const okTest = await simulateRequest('/api/oncall/test', {
      method: 'POST',
      headers: { authorization: `Bearer ${eng1Token}` },
      body: {},
    });
    assert.equal(okTest.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, eng1Url);
    await resolvePhoneAlarms('Cleanup');
  } finally {
    axios.post = origAxiosPost;
    stopAlarm();
    updateSettings(originalSettings, 1);
    // Clean up test user webhooks
    try {
      const e1 = db.getUserByUsername('engineer1');
      const e2 = db.getUserByUsername('engineer2');
      const adm = db.getUserByUsername('admin');
      if (e1) {
        db.setUserOncallWebhook(e1.id, '');
        db.disableTotp(e1.id);
        db.setUserMicrosoftSession(e1.id, { connected: false });
      }
      if (e2) {
        db.setUserOncallWebhook(e2.id, '');
        db.disableTotp(e2.id);
        db.setUserMicrosoftSession(e2.id, { connected: false });
      }
      if (adm) db.setUserOncallWebhook(adm.id, '');
    } catch (_) { }
  }
});

test('all three fixed roster boundaries (11:55-12:00, 19:55-20:00, 03:55-04:00 IST) align handover windows and auto-stop', async () => {
  const { getRosterSlotWindowAt } = require('../src/db/database');
  const IST = (5 * 60 + 30) * 60000;
  const istTime = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm, 0) - IST;

  // 1. Morning slot 04:00-12:00 -> window 11:55-12:00
  const morningWin = getRosterSlotWindowAt(istTime(2026, 12, 18, 10, 30));
  assert.equal(morningWin.startTime, '04:00');
  assert.equal(morningWin.endTime, '12:00');
  assert.equal(morningWin.handoverOpenMs, istTime(2026, 12, 18, 11, 55));
  assert.equal(morningWin.slotEndMs, istTime(2026, 12, 18, 12, 0));

  // 2. Afternoon slot 12:00-20:00 -> window 19:55-20:00
  const dayWin = getRosterSlotWindowAt(istTime(2026, 12, 18, 14, 15));
  assert.equal(dayWin.startTime, '12:00');
  assert.equal(dayWin.endTime, '20:00');
  assert.equal(dayWin.handoverOpenMs, istTime(2026, 12, 18, 19, 55));
  assert.equal(dayWin.slotEndMs, istTime(2026, 12, 18, 20, 0));

  // 3. Overnight slot 20:00-04:00 -> window 03:55-04:00 next morning
  const nightWin = getRosterSlotWindowAt(istTime(2026, 12, 19, 1, 10));
  assert.equal(nightWin.shiftDate, '2026-12-18');
  assert.equal(nightWin.startTime, '20:00');
  assert.equal(nightWin.endTime, '04:00');
  assert.equal(nightWin.handoverOpenMs, istTime(2026, 12, 19, 3, 55));
  assert.equal(nightWin.slotEndMs, istTime(2026, 12, 19, 4, 0));

  // 4. End-to-end handover across 11:55-12:00 aligns incoming shift to 20:00
  const db = new AutomationDb(':memory:');
  const hm = new HandoverManager(db);
  hm.setAutomationHooks({ start: () => { }, stop: async () => { } });
  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');
  assignSlotPair(db, eng1.id, eng2.id, istTime(2026, 12, 18, 10, 0));

  try {
    hm.now = () => istTime(2026, 12, 18, 4, 2);
    const s1 = hm.startShift(eng1);
    assert.equal(s1.endTime, istTime(2026, 12, 18, 12, 0));
    assert.equal(s1.overlapStartTime, istTime(2026, 12, 18, 11, 55));

    // Request at 11:54 fails; at 11:55 succeeds
    hm.now = () => istTime(2026, 12, 18, 11, 54);
    assert.throws(() => hm.requestHandover(eng1, eng2), /5-minute handover window/i);
    hm.now = () => istTime(2026, 12, 18, 11, 55);
    hm.requestHandover(eng1, eng2);

    const s2 = await hm.acceptHandover(eng2);
    assert.equal(s2.endTime, istTime(2026, 12, 18, 20, 0));
    assert.equal(s2.overlapStartTime, istTime(2026, 12, 18, 19, 55));
    await hm.stopShift(eng2, 'Test cleanup');
  } finally {
    hm.clearTimers();
    db.close();
  }
});

test('24h storage/log retention cleanup, Outlook date formats, and worker cancellation/hourly safety', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { isTimeOrDateString, parseRelativeTime } = require('../src/emailMonitor');
  const { pruneBrowserCache } = require('../src/browserSession');
  const { AutomationWorker } = require('../src/server/automationWorker');

  // 1. Outlook date/time format recognition
  for (const valid of ['01:34', '1:34 PM', 'Sun 18:02', 'Mon 11/10', 'Wed 18/11', 'Mon 10 Nov', '10 Nov', 'Oct 10', 'Nov 10, 2026', '2026-11-18', 'Yesterday']) {
    assert.equal(isTimeOrDateString(valid), true, `Expected "${valid}" to be recognized as time/date`);
    assert.ok(Number.isFinite(parseRelativeTime(valid)));
  }
  assert.equal(isTimeOrDateString('unknown'), false);
  assert.equal(isTimeOrDateString('Active Security Incident'), false);

  // 2. DB orphaned RUNNING shift recovery & 24h audit/shift pruning
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'incident-test-'));
  const tmpDbPath = path.join(tmpDir, 'test.db');
  try {
    const db1 = new AutomationDb(tmpDbPath);
    const execId = db1.recordShiftStart(2, null);
    const oldIso = new Date(Date.now() - 30 * 3600 * 1000).toISOString();
    db1.db.prepare('INSERT INTO audit_logs (user_id, action, details, timestamp) VALUES (1, ?, ?, ?)').run('OLD_EVENT', 'old', oldIso);
    db1.db.prepare("INSERT INTO shift_executions (duty_engineer_id, status, started_at, ended_at) VALUES (2, 'COMPLETED', ?, ?)").run(oldIso, oldIso);
    db1.close();

    // Re-opening DB halts orphaned RUNNING execution and prunes >24h records
    const db2 = new AutomationDb(tmpDbPath);
    const recovered = db2.db.prepare('SELECT status, halt_reason FROM shift_executions WHERE id = ?').all(execId)[0];
    assert.equal(recovered.status, 'HALTED');
    assert.equal(recovered.halt_reason, 'Server restarted');

    const oldAudits = db2.db.prepare("SELECT COUNT(*) as c FROM audit_logs WHERE action = 'OLD_EVENT'").all()[0].c;
    assert.equal(oldAudits, 0, 'Audit logs older than 24h should be pruned');
    const oldShifts = db2.db.prepare("SELECT COUNT(*) as c FROM shift_executions WHERE status = 'COMPLETED'").all()[0].c;
    assert.equal(oldShifts, 0, 'Completed shift executions older than 24h should be pruned');
    db2.close();

    // 3. Browser session cache & screenshot 24h pruning (preserving Cookies & Microsoft/Assertion IndexedDB)
    const fakeSession = path.join(tmpDir, 'browser-session');
    const cacheFile = path.join(fakeSession, 'Default', 'Cache', 'old_cache.bin');
    const swCacheFile = path.join(fakeSession, 'Default', 'Service Worker', 'CacheStorage', 'sw_old.bin');
    const cookieFile = path.join(fakeSession, 'Default', 'Cookies');
    const teamsIdbFile = path.join(fakeSession, 'Default', 'IndexedDB', 'https_teams.cloud.microsoft_0.indexeddb.leveldb', '0001.ldb');
    const ytIdbFile = path.join(fakeSession, 'Default', 'IndexedDB', 'https_www.youtube.com_0.indexeddb.leveldb', '0001.ldb');
    const oldShot = path.join(tmpDir, 'outlook_inbox_results.png');

    for (const f of [cacheFile, swCacheFile, cookieFile, teamsIdbFile, ytIdbFile, oldShot]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'data');
      const oldTime = new Date(Date.now() - 26 * 3600 * 1000);
      fs.utimesSync(f, oldTime, oldTime);
    }

    const removed = pruneBrowserCache(24 * 3600 * 1000, fakeSession, tmpDir);
    assert.ok(removed >= 4);
    assert.equal(fs.existsSync(cacheFile), false, 'Old Cache file should be deleted');
    assert.equal(fs.existsSync(swCacheFile), false, 'Old Service Worker CacheStorage should be deleted');
    assert.equal(fs.existsSync(ytIdbFile), false, 'Unrelated IndexedDB origin should be deleted');
    assert.equal(fs.existsSync(oldShot), false, 'Old screenshot should be deleted');
    assert.equal(fs.existsSync(cookieFile), true, 'Auth Cookies must NEVER be deleted');
    assert.equal(fs.existsSync(teamsIdbFile), true, 'Microsoft Teams IndexedDB must NEVER be deleted');

    // 4. Worker hourly boundary check works even if minute > 0 (e.g. :01 after email+portal check)
    const worker = new AutomationWorker();
    worker.state.lastHourlyReportKey = '2026-10-18-14';
    const tickAt1501 = new Date(2026, 10, 18, 15, 1, 25);
    assert.equal(worker.shouldRunHourlyTeamsReport(tickAt1501), true);

    // Stopped worker runId guard prevents false alarms on cancelled checks
    worker.running = false;
    worker.runId = 5;
    assert.equal(await worker.runEmailCheck(4), false);
    assert.equal(await worker.runPortalCheck(4), false);
    assert.equal(worker.state.alarmCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('per-duty-engineer buzzer volume (15-100), email dedupe, and exact hourly paired incident reporting', async () => {
  const { AutomationWorker } = require('../src/server/automationWorker');
  const { playLaptopAlarm, stopAlarm } = require('../src/alarmPlayer');
  const audio = require('../src/desktopAudio');
  const db = getDb();

  // 1. Per-engineer buzzer volume API bounds (15%-100%) and DB persistence
  const eng1Login = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'engineer1', password: 'Engineer@123' },
  });
  const eng1Token = eng1Login.body.token;
  const eng1 = db.getUserByUsername('engineer1');

  const tooLowRes = await simulateRequest('/api/auth/alarm-volume', {
    method: 'PUT',
    headers: { authorization: `Bearer ${eng1Token}` },
    body: { alarmVolumePercent: 10 },
  });
  assert.equal(tooLowRes.status, 400);

  const okVolRes = await simulateRequest('/api/auth/alarm-volume', {
    method: 'PUT',
    headers: { authorization: `Bearer ${eng1Token}` },
    body: { alarmVolumePercent: 72 },
  });
  assert.equal(okVolRes.status, 200);
  assert.equal(okVolRes.body.alarmVolumePercent, 72);

  // Laptop audio backend honors active Duty Engineer's chosen volume
  const origAudio = { ...audio };
  let appliedVol = null;
  try {
    const { EventEmitter } = require('node:events');
    audio.setVolume = (v) => { appliedVol = v; };
    audio.play = () => {
      const c = new EventEmitter();
      c.kill = () => { };
      return c;
    };
    await playLaptopAlarm('test', { userId: eng1.id, db });
    assert.equal(appliedVol, 72);
  } finally {
    stopAlarm();
    Object.assign(audio, origAudio);
    db.setUserAlarmVolume(eng1.id, 45);
  }

  // 2. Worker deduplication + paired incident correlation + exact Teams hour counting per client
  const worker = new AutomationWorker();
  worker.clientIdByMonitoredEmail.set('status-monitor@assertion.cloud', 'mt');
  worker.clientIdByPortalEmail.set('poc_mt@assertion.cloud', 'mt');

  const baseTime = new Date(2026, 10, 20, 14, 20, 0).getTime();
  // Incident 1: email arrives at 14:20, portal Event ID appears at 14:21 (same incident for MT!)
  worker.recordEmailIncident('status-monitor@assertion.cloud', {
    convId: 'conv-1',
    subject: 'Active Security Incident Detected',
    receivedMs: baseTime,
  });
  worker.recordPortalIncident('poc_mt@assertion.cloud', {
    id: '11111111-1111-1111-1111-111111111111',
    epochMs: baseTime + 60 * 1000,
  });
  // Repeated portal scan sees same Event ID again at 14:25
  worker.recordPortalIncident('poc_mt@assertion.cloud', {
    id: '11111111-1111-1111-1111-111111111111',
    epochMs: baseTime + 60 * 1000,
  });
  // Incident 2: distinct portal Event ID at 14:40
  worker.recordPortalIncident('poc_mt@assertion.cloud', {
    id: '22222222-2222-2222-2222-222222222222',
    epochMs: baseTime + 20 * 60 * 1000,
  });
  // Separate client has 0 incidents in this hour
  const hourKey = '2026-10-20-14';
  assert.equal(worker.getHourIncidentCount(hourKey, 'mt'), 2);
  assert.equal(worker.getHourIncidentCount(hourKey, 'thr'), 0);
});

test('worker 2nd email check suppresses duplicate buzzer and hourly Teams always sends per-client counts', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const workerPath = path.join(__dirname, '..', 'src', 'server', 'automationWorker.js');
  const realRequire = createRequire(workerPath);

  const alarms = [];
  const teamsBatches = [];
  let currentScanEmails = [];

  const sampleSettings = {
    clients: [
      {
        id: 'mt',
        name: 'MT',
        supported: true,
        config: {
          monitoredEmail: 'status-monitor@assertion.cloud',
          portalLoginEmail: 'poc_mt@assertion.cloud',
          portalUrl: 'https://portal.assertion.cloud/session/signin',
          incidentViewerUrl: 'https://portal.assertion.cloud/incident-viewer',
          emailCheckIntervalMinutes: 2,
          portalCheckIntervalMinutes: 5,
        },
      },
    ],
  };

  const mocks = {
    '../logger': new Proxy({}, { get: () => () => { } }),
    '../networkMonitor': { isInternetAvailable: async () => true },
    '../alarmPlayer': { triggerFullAlarm: async (msg) => alarms.push(msg), stopAlarm() { } },
    '../browserSession': { closeBrowser: async () => { } },
    './broadcaster': { updateStatus() { }, clearFrames() { } },
    '../portalChecker': { checkMultiplePortalIncidents: async () => [] },
    '../emailMonitor': {
      getEmailIncidentKeys: realRequire('../emailMonitor').getEmailIncidentKeys,
      checkMultipleIncidentEmails: async (mailboxes) => mailboxes.map((mb) => ({
        mailbox: mb,
        ok: true,
        result: {
          mailbox: mb,
          found: currentScanEmails.length > 0,
          emails: currentScanEmails.map((e) => ({ ...e, mailbox: mb })),
          coverage: { start: Date.now() - 120000, end: Date.now() },
        },
      })),
    },
    '../teamsNotifier': {
      formatStatusMessage: realRequire('../teamsNotifier').formatStatusMessage,
      sendTeamsMessages: async (msgs) => { teamsBatches.push(msgs); return true; },
    },
    '../config': {
      getSettings: () => sampleSettings,
      getClientById: (id) => sampleSettings.clients.find((c) => c.id === id) || null,
      normalizeClientSelection: realRequire('../config').normalizeClientSelection,
    },
  };

  const ctx = vm.createContext({
    require: (id) => mocks[id] || realRequire(id),
    module: { exports: {} },
    exports: {},
    process,
    console,
    Date,
    Set,
    Map,
    setTimeout,
  });
  ctx.exports = ctx.module.exports;
  vm.runInContext(fs.readFileSync(workerPath, 'utf8'), ctx);
  const { AutomationWorker } = ctx.module.exports;

  const w = new AutomationWorker();
  w.running = true;
  w.runId = 1;
  w.selection = realRequire('../config').normalizeClientSelection(['mt'], sampleSettings);
  w.clientIdByMonitoredEmail.set('status-monitor@assertion.cloud', 'mt');
  w.clientIdByPortalEmail.set('poc_mt@assertion.cloud', 'mt');

  const incidentTime = new Date(2026, 10, 20, 13, 18, 0).getTime();
  currentScanEmails = [
    { convId: 'conv-abc', subject: 'Active Security Incident Detected', timeText: '13:18', receivedMs: incidentTime },
  ];

  // Check #1 detects email and rings buzzer ONCE
  await w.runEmailCheck(1);
  assert.equal(alarms.length, 1);

  // Check #2 sees the exact same email again (even if Outlook changed timeText to "Yesterday 13:18") -> MUST NOT ring buzzer!
  currentScanEmails = [
    { convId: 'conv-abc', subject: 'Active Security Incident Detected', timeText: 'Yesterday 13:18', receivedMs: incidentTime },
  ];
  await w.runEmailCheck(1);
  assert.equal(alarms.length, 1, 'Second email check must NOT detonate buzzer for the same incident');

  // Hourly report at 14:00 covers hour 13:00-14:00 -> sends MT count (1 Incident)
  const boundary = new Date(2026, 10, 20, 14, 0, 0);
  await w.runHourlyTeamsReport(boundary, 1);
  assert.equal(teamsBatches.length, 1);
  assert.deepEqual(teamsBatches[0], [
    '02:00PM, 20 Nov 26 1 Incident reported (MT)',
  ]);
});

test('HTTP shift start and handover enforce client selection and reject Coming Soon clients', async () => {
  const { getHandoverManager } = require('../src/server/handoverManager');
  const hm = getHandoverManager();

  const startPayloads = [];
  const origStart = hm.onStartAutomation;
  const origStop = hm.onStopAutomation;
  const origNow = hm.now;
  hm.setAutomationHooks({
    start: (opts) => startPayloads.push(opts),
    stop: async () => { },
  });

  try {
    const db = getDb();
    const user1 = makeEngineerReady(db, 'engineer1');
    const user2 = makeEngineerReady(db, 'engineer2');
    const token1 = createToken({ id: user1.id, username: user1.username, name: user1.name, role: user1.role }, 3600);
    const token2 = createToken({ id: user2.id, username: user2.username, name: user2.name, role: user2.role }, 3600);

    if (hm.isAutomationRunning()) {
      await hm.stopShift(user1, 'Test cleanup');
    }

    const { cur } = assignSlotPair(db, user1.id, user2.id);
    hm.now = () => cur.slotStartMs + 2 * 60000;

    // Empty client selection must be rejected
    const emptyStart = await simulateRequest('/api/shift/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${token1}` },
      body: { selectedClients: [] },
    });
    assert.equal(emptyStart.status, 400);

    // Admin creates a Coming Soon client (THR)
    const adminRow = db.getUserByUsername('admin');
    const adminTotp = (adminRow && adminRow.totp_enabled && adminRow.totp_secret) ? generateTotp(adminRow.totp_secret) : undefined;
    const adminLogin = await simulateRequest('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'Admin@123', totpCode: adminTotp },
    });
    const { getSettings, updateSettings } = require('../src/config');
    const prevSettings = { ...getSettings() };
    const mtClient = prevSettings.clients.find((c) => c.id === 'mt');
    await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminLogin.body.token}` },
      body: {
        clients: [
          mtClient,
          { id: 'thr', name: 'THR', supported: false, config: null },
        ],
      },
    });

    // Selecting Coming Soon client must be rejected
    const comingSoonStart = await simulateRequest('/api/shift/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${token1}` },
      body: { selectedClients: ['thr'] },
    });
    assert.equal(comingSoonStart.status, 400);

    // Selecting active client MT succeeds
    const startOk = await simulateRequest('/api/shift/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${token1}` },
      body: { selectedClients: ['mt'] },
    });
    assert.equal(startOk.status, 200);
    assert.deepEqual(startOk.body.session.selectedClients, ['mt']);

    // Engineer 1 requests handover inside 5-min window -> Engineer 2 rejects empty selection, then selects MT
    hm.now = () => cur.slotEndMs - 2 * 60000;
    await simulateRequest('/api/shift/handover/request', {
      method: 'POST',
      headers: { authorization: `Bearer ${token1}` },
      body: { toUserId: user2.id },
    });

    const emptyAccept = await simulateRequest('/api/shift/handover/accept', {
      method: 'POST',
      headers: { authorization: `Bearer ${token2}` },
      body: { selectedClients: [] },
    });
    assert.equal(emptyAccept.status, 400);

    const acceptOk = await simulateRequest('/api/shift/handover/accept', {
      method: 'POST',
      headers: { authorization: `Bearer ${token2}` },
      body: { selectedClients: ['mt'] },
    });
    assert.equal(acceptOk.status, 200);
    assert.deepEqual(acceptOk.body.session.selectedClients, ['mt']);

    await hm.stopShift(user2, 'Test cleanup');
    updateSettings(prevSettings, 1);
  } finally {
    hm.now = origNow;
    hm.setAutomationHooks({ start: origStart, stop: origStop });
    try {
      const db = getDb();
      const e1 = db.getUserByUsername('engineer1');
      const e2 = db.getUserByUsername('engineer2');
      if (e1) { db.disableTotp(e1.id); db.setUserMicrosoftSession(e1.id, { connected: false }); }
      if (e2) { db.disableTotp(e2.id); db.setUserMicrosoftSession(e2.id, { connected: false }); }
    } catch (_) { }
  }
});

test('dashboard alarmCount updates on broadcaster when alarms ring, handover rejects Admin, and 30-day Logs store works', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const logger = require('../src/logger');
  const { ShiftLogStore, getEngineerFolderName, buildShiftFilename } = require('../src/shiftLogStore');

  // 1. Handover rejects Admin on both manager and HTTP endpoint, and /api/alarm/stop enforces active engineer RBAC
  const db = getDb();
  const adminUser = db.getUserByUsername('admin');
  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = db.getUserByUsername('engineer2');
  const { cur } = assignSlotPair(db, eng1.id, eng2.id);
  const hm = new HandoverManager(db);
  hm.setAutomationHooks({ start: () => { }, stop: async () => { } });
  hm.now = () => cur.slotStartMs + 2 * 60000;
  hm.startShift(eng1);
  hm.now = () => cur.slotEndMs - 2 * 60000;
  assert.throws(() => hm.requestHandover(eng1, adminUser), /Duty Engineer/i);

  const eng1Login = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'engineer1', password: 'Engineer@123', totpCode: generateTotp('JBSWY3DPEHPK3PXP') },
  });
  const eng2Login = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'engineer2', password: 'Engineer@123' },
  });
  const adminLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'Admin@123' },
  });

  const badHoRes = await simulateRequest('/api/shift/handover/request', {
    method: 'POST',
    headers: { authorization: `Bearer ${eng1Login.body.token}` },
    body: { toUserId: adminUser.id },
  });
  assert.equal(badHoRes.status, 400);

  // Admin & unassigned Engineer 2 cannot silence Engineer 1's active alarm
  broadcaster.updateStatus({ activeEngineer: { id: eng1.id, username: eng1.username, name: eng1.name }, alarmActive: true, alarmTargetUserId: eng1.id });
  const adminStopAlarm = await simulateRequest('/api/alarm/stop', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminLogin.body.token}` },
  });
  assert.equal(adminStopAlarm.status, 403);
  const eng2StopAlarm = await simulateRequest('/api/alarm/stop', {
    method: 'POST',
    headers: { authorization: `Bearer ${eng2Login.body.token}` },
  });
  assert.equal(eng2StopAlarm.status, 403);
  const eng1StopAlarm = await simulateRequest('/api/alarm/stop', {
    method: 'POST',
    headers: { authorization: `Bearer ${eng1Login.body.token}` },
  });
  assert.equal(eng1StopAlarm.status, 200);

  await hm.stopShift(eng1, 'Test cleanup');
  db.disableTotp(eng1.id);
  db.setUserMicrosoftSession(eng1.id, { connected: false });

  // 2. Worker alarmCount syncs to broadcaster on every triggered alarm
  const workerPath = path.join(__dirname, '..', 'src', 'server', 'automationWorker.js');
  const realRequire = createRequire(workerPath);
  const statusUpdates = [];
  const mocks = {
    '../logger': new Proxy({}, { get: () => () => { } }),
    '../networkMonitor': { isInternetAvailable: async () => true },
    '../alarmPlayer': { triggerFullAlarm: async () => { }, stopAlarm() { } },
    '../browserSession': { closeBrowser: async () => { }, setActiveSessionUser() { } },
    './broadcaster': { updateStatus: (patch) => statusUpdates.push(patch), clearFrames() { } },
    '../portalChecker': { checkMultiplePortalIncidents: async () => [] },
    '../emailMonitor': {
      getEmailIncidentKeys: realRequire('../emailMonitor').getEmailIncidentKeys,
      checkMultipleIncidentEmails: async () => [],
    },
    '../teamsNotifier': {
      formatStatusMessage: realRequire('../teamsNotifier').formatStatusMessage,
      sendTeamsMessages: async () => true,
    },
    '../config': {
      getSettings: () => ({ clients: [] }),
      getClientById: () => null,
      normalizeClientSelection: realRequire('../config').normalizeClientSelection,
    },
  };
  const ctx = vm.createContext({
    require: (id) => mocks[id] || realRequire(id),
    module: { exports: {} },
    exports: {},
    process,
    console,
    Date,
    Set,
    Map,
    setTimeout,
  });
  ctx.exports = ctx.module.exports;
  vm.runInContext(fs.readFileSync(workerPath, 'utf8'), ctx);
  const { AutomationWorker } = ctx.module.exports;
  const w = new AutomationWorker();
  w.running = true;
  w.runId = 1;
  w.state.dutyEngineer = { id: eng1.id, username: eng1.username, name: eng1.name };
  await w.triggerAlarm('Test incident 1');
  await w.triggerAlarm('Test incident 2');
  assert.equal(w.state.alarmCount, 2);
  assert.equal(statusUpdates.at(-1).alarmCount, 2);
  assert.equal(statusUpdates.at(-1).alarmActive, true);

  // 3. 30-day ShiftLogStore: per-engineer folder, shift start-to-end filename, excludes tickers, prunes >30 days
  const tmpLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-log-unit-'));
  try {
    const store = new ShiftLogStore(tmpLogsDir);
    const startMs = Date.UTC(2026, 10, 29, 6, 30, 0); // 12:00 PM IST, 2026-11-29
    const plannedEndMs = startMs + 8 * 3600000;       // 08:00 PM IST, 2026-11-29
    const activePath = store.openShiftLog({
      dutyEngineer: { id: 99, name: 'Test Duty', username: 'test_duty', role: 'DUTY_ENGINEER' },
      startedAt: startMs,
      plannedEndAt: plannedEndMs,
      executionId: 123,
    });
    assert.ok(activePath.includes(getEngineerFolderName({ name: 'Test Duty', username: 'test_duty' })));
    assert.ok(path.basename(activePath).includes('(ACTIVE).log'));

    logger.info('Checking monitored inbox');
    logger.ticker('Left: 07h 59m 00s | Net: OK');
    logger.alarm('Incident found!');

    const endMs = startMs + 4 * 3600000; // 04:00 PM IST
    const finalPath = store.closeShiftLog(endMs, 'Completed in test');
    assert.equal(path.basename(finalPath), buildShiftFilename(startMs, endMs, false));
    assert.equal(fs.existsSync(activePath), false);
    assert.equal(fs.existsSync(finalPath), true);

    const content = fs.readFileSync(finalPath, 'utf8');
    assert.ok(content.includes('Checking monitored inbox'));
    assert.ok(content.includes('Incident found!'));
    assert.equal(content.includes('Left: 07h 59m 00s'), false);

    // Create an expired 31-day-old log file and verify auto-deletion while keeping recent log
    const engDir = path.dirname(finalPath);
    const oldLog = path.join(engDir, '2026-10-01, 12-00 PM to 08-00 PM.log');
    fs.writeFileSync(oldLog, 'old log');
    const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 3600 * 1000);
    fs.utimesSync(oldLog, thirtyOneDaysAgo, thirtyOneDaysAgo);

    const deleted = store.pruneOldLogs(30);
    assert.equal(deleted, 1);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(finalPath), true);
  } finally {
    fs.rmSync(tmpLogsDir, { recursive: true, force: true });
  }
});

test('strict password rules, 8-20 char temp password rules, and welcome/reset credential email dispatch', async () => {
  const { validateStrongPassword, validateTemporaryPassword } = require('../src/db/database');
  const db = getDb();

  // 1. Unit checks for password validators
  for (const weak of ['short', 'Ab1!', 'alllowercase1!', 'ALLUPPERCASE1!', 'NoNumbersHere!', 'NoSymbolHere123']) {
    assert.equal(validateStrongPassword(weak).valid, false, `Expected "${weak}" to fail strong password policy`);
  }
  assert.equal(validateStrongPassword('ValidPass@1').valid, true);

  assert.equal(validateTemporaryPassword('1234567').valid, false);
  assert.equal(validateTemporaryPassword('a'.repeat(21)).valid, false);
  assert.equal(validateTemporaryPassword('simple12').valid, true);
  assert.equal(validateTemporaryPassword('a'.repeat(20)).valid, true);

  // 2. Admin login & email capture stub
  const adminRow = db.getUserByUsername('admin');
  const adminTotp = (adminRow && adminRow.totp_enabled && adminRow.totp_secret) ? generateTotp(adminRow.totp_secret) : undefined;
  const adminLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'Admin@123', totpCode: adminTotp },
  });
  const adminToken = adminLogin.body.token;

  const sentEmails = [];
  let shouldFailEmail = false;
  setCredentialEmailSender(async (mail) => {
    if (shouldFailEmail) throw new Error('Outlook session expired');
    sentEmails.push(mail);
    return true;
  });

  try {
    const uname = 'pwtest_' + Date.now();
    const userEmail = `${uname}@assertion.cloud`;

    // 3. Reject temp passwords < 8 or > 20 chars
    const shortTempRes = await simulateRequest('/api/users', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { username: uname, name: 'PW Test', email: userEmail, role: 'DUTY_ENGINEER', password: '1234567' },
    });
    assert.equal(shortTempRes.status, 400);

    const longTempRes = await simulateRequest('/api/users', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { username: uname, name: 'PW Test', email: userEmail, role: 'DUTY_ENGINEER', password: 'x'.repeat(21) },
    });
    assert.equal(longTempRes.status, 400);

    // 4. Accept simple 8-20 char temp password and deliver welcome email with username + password
    const simpleTemp = 'simple12';
    const createOk = await simulateRequest('/api/users', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, host: 'watchdesk.test:3000' },
      body: { username: uname, name: 'PW Test', email: userEmail, role: 'DUTY_ENGINEER', password: simpleTemp },
    });
    assert.equal(createOk.status, 201);
    assert.equal(createOk.body.emailSent, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, userEmail);
    assert.ok(sentEmails[0].body.includes(uname));
    assert.ok(sentEmails[0].body.includes(simpleTemp));
    assert.ok(sentEmails[0].body.includes('http://watchdesk.test:3000'));

    const createdUserId = createOk.body.id;

    // 5. Login with temp password and attempt weak permanent password -> rejected with 400
    const loginRes = await simulateRequest('/api/auth/login', {
      method: 'POST',
      body: { username: uname, password: simpleTemp },
    });
    assert.equal(loginRes.status, 200);
    const userToken = loginRes.body.token;

    const weakChange = await simulateRequest('/api/auth/change-password', {
      method: 'POST',
      headers: { authorization: `Bearer ${userToken}` },
      body: { newPassword: 'weakpassword' },
    });
    assert.equal(weakChange.status, 400);

    const strongChange = await simulateRequest('/api/auth/change-password', {
      method: 'POST',
      headers: { authorization: `Bearer ${userToken}` },
      body: { newPassword: 'StrongUser#2026' },
    });
    assert.equal(strongChange.status, 200);

    // 6. Forgot password also enforces strong password
    const weakForgot = await simulateRequest('/api/auth/forgot-password', {
      method: 'POST',
      body: { username: uname, email: userEmail, newPassword: 'onlylowercase123' },
    });
    assert.equal(weakForgot.status, 400);

    // 7. Admin reset-password validates 8-20 chars and emails reset credentials; failure still succeeds with warning
    const badReset = await simulateRequest(`/api/users/${createdUserId}/reset-password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { tempPassword: 'short' },
    });
    assert.equal(badReset.status, 400);

    sentEmails.length = 0;
    const okReset = await simulateRequest(`/api/users/${createdUserId}/reset-password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { tempPassword: 'resetpass9' },
    });
    assert.equal(okReset.status, 200);
    assert.equal(okReset.body.emailSent, true);
    assert.equal(sentEmails.length, 1);
    assert.ok(sentEmails[0].body.includes('resetpass9'));

    shouldFailEmail = true;
    const uname2 = 'pwfail_' + Date.now();
    const failEmailCreate = await simulateRequest('/api/users', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { username: uname2, name: 'Fail Email', email: `${uname2}@assertion.cloud`, role: 'ADMIN', password: 'temppass8' },
    });
    assert.equal(failEmailCreate.status, 201);
    assert.equal(failEmailCreate.body.emailSent, false);
    assert.match(failEmailCreate.body.emailWarning, /Outlook session expired/);
  } finally {
    setCredentialEmailSender(async () => true);
  }
});

test('clean handover worker shutdown waits for active run, cancels OTP polls, and refreshes Outlook tabs hourly', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');

  // 1. Worker stopWorker() wakes sleeping runLoop, cancels pending OTP polls, awaits activeRunPromise BEFORE closeBrowser()
  const events = [];
  const workerPath = path.join(__dirname, '..', 'src', 'server', 'automationWorker.js');
  const realWorkerReq = createRequire(workerPath);
  const wMocks = {
    '../logger': new Proxy({}, { get: () => () => { } }),
    '../networkMonitor': { isInternetAvailable: async () => true },
    '../alarmPlayer': { triggerFullAlarm: async () => { }, stopAlarm() { } },
    '../browserSession': { closeBrowser: async () => { events.push('closeBrowser'); }, setActiveSessionUser() { } },
    './broadcaster': { updateStatus() { }, clearFrames() { } },
    '../portalChecker': { checkMultiplePortalIncidents: async () => [] },
    '../emailMonitor': {
      getEmailIncidentKeys: realWorkerReq('../emailMonitor').getEmailIncidentKeys,
      checkMultipleIncidentEmails: async () => [],
      cancelPendingOtpPolls: () => { events.push('cancelPendingOtpPolls'); },
    },
    '../teamsNotifier': {
      formatStatusMessage: realWorkerReq('../teamsNotifier').formatStatusMessage,
      sendTeamsMessages: async () => true,
    },
    '../config': {
      getSettings: () => ({
        clients: [],
        shiftDurationHours: 8,
      }),
      getClientById: () => null,
      normalizeClientSelection: realWorkerReq('../config').normalizeClientSelection,
    },
  };
  const wCtx = vm.createContext({
    require: (id) => wMocks[id] || realWorkerReq(id),
    module: { exports: {} },
    exports: {},
    process, console, Date, Array, Set, Map, Promise, setTimeout, clearTimeout,
  });
  wCtx.exports = wCtx.module.exports;
  vm.runInContext(fs.readFileSync(workerPath, 'utf8'), wCtx);
  const worker = new wCtx.module.exports.AutomationWorker();
  const runPromise = worker.startWorker({ durationHours: 8 });
  await new Promise((r) => setTimeout(r, 40));
  await worker.stopWorker();
  await runPromise;
  assert.deepEqual(events, ['cancelPendingOtpPolls', 'closeBrowser']);

  // 2. emailMonitor periodic Outlook tab refresh + cancelPendingOtpPolls
  const emPath = path.join(__dirname, '..', 'src', 'emailMonitor.js');
  const realEmReq = createRequire(emPath);
  let reloads = 0;
  const fakePage = {
    url: () => 'https://outlook.cloud.microsoft/mail/',
    reload: async () => { reloads += 1; },
  };
  const emCtx = vm.createContext({
    require: (id) => {
      if (id === './browserSession') {
        return {
          getOutlookPage: async () => fakePage,
          getOutlookMonitorPage: async () => fakePage,
          getOtpOutlookPage: async () => fakePage,
          newPage: async () => fakePage,
        };
      }
      if (id === './logger') return new Proxy({}, { get: () => () => { } });
      return realEmReq(id);
    },
    module: { exports: {} },
    exports: {},
    process, console, Date, Array, Set, Map, Promise, setTimeout, clearTimeout,
  });
  emCtx.exports = emCtx.module.exports;
  vm.runInContext(fs.readFileSync(emPath, 'utf8') + '\nglobalThis.maybeRefreshOutlookTab = maybeRefreshOutlookTab;', emCtx);
  await emCtx.maybeRefreshOutlookTab(fakePage);
  assert.equal(reloads, 0);
  fakePage._lastReloadAt = Date.now() - 61 * 60 * 1000;
  await emCtx.maybeRefreshOutlookTab(fakePage);
  assert.equal(reloads, 1);

  const otpPromise = emCtx.module.exports.requestOtpFromMailbox('poc_mt@assertion.cloud', Date.now(), 60);
  emCtx.module.exports.cancelPendingOtpPolls();
  assert.equal(await otpPromise, null);
});

test('per-engineer Microsoft isolation, mandatory 2FA + Microsoft gates, and SMTP + Graph fallback', async () => {
  const { sendSystemEmail, setMailTransports } = require('../src/mailService');
  const { getSettings, updateSettings } = require('../src/config');

  // 1. Per-engineer isolated session dirs
  const dir1 = getEngineerSessionDir('engineer1');
  const dir2 = getEngineerSessionDir('engineer2');
  assert.notEqual(dir1, dir2);
  assert.ok(dir1.startsWith(TEST_SESSIONS_DIR));
  assert.ok(dir2.startsWith(TEST_SESSIONS_DIR));
  setActiveSessionUser('Engineer1');
  assert.equal(getActiveSessionUser(), 'engineer1');
  setActiveSessionUser(null);
  assert.equal(getActiveSessionUser(), null);

  // 2. Mandatory 2FA + Microsoft gates on BOTH startShift & acceptHandover
  const memDb = new AutomationDb(':memory:');
  const hm = new HandoverManager(memDb);
  hm.setAutomationHooks({ start: () => { }, stop: async () => { } });
  const freshEng1 = memDb.getUserByUsername('engineer1');
  const freshEng2 = memDb.getUserByUsername('engineer2');
  const { cur } = assignSlotPair(memDb, freshEng1.id, freshEng2.id);
  hm.now = () => cur.slotStartMs + 2 * 60000;

  assert.throws(() => hm.startShift(freshEng1), /Authenticator \(2FA\) is mandatory/i);

  memDb.enableTotp(freshEng1.id, 'JBSWY3DPEHPK3PXP');
  assert.throws(() => hm.startShift(memDb.getUserByUsername('engineer1')), /Microsoft account.*mandatory/i);

  const readyEng1 = makeEngineerReady(memDb, 'engineer1');
  hm.startShift(readyEng1);
  hm.now = () => cur.slotEndMs - 2 * 60000;
  hm.requestHandover(readyEng1, freshEng2);

  // Incoming Engineer B without 2FA must be rejected
  await assert.rejects(() => hm.acceptHandover(freshEng2), /Authenticator \(2FA\) is mandatory/i);
  // Incoming Engineer B with 2FA but without Microsoft must be rejected
  memDb.enableTotp(freshEng2.id, 'JBSWY3DPEHPK3PXP');
  await assert.rejects(() => hm.acceptHandover(memDb.getUserByUsername('engineer2')), /Microsoft account.*mandatory/i);
  // Once both are ready, handover succeeds
  const readyEng2 = makeEngineerReady(memDb, 'engineer2');
  const handedOver = await hm.acceptHandover(readyEng2);
  assert.equal(handedOver.dutyEngineer.username, 'engineer2');
  hm.clearTimers();
  memDb.close();

  // 3. SMTP primary -> Graph fallback in mailService
  const calls = [];
  setMailTransports({
    smtp: async (msg) => {
      calls.push({ channel: 'smtp', to: msg.to, host: msg.host });
      return { messageId: 'smtp-1' };
    },
    graph: async (msg) => {
      calls.push({ channel: 'graph', to: msg.to, tenant: msg.tenantId });
      return { messageId: 'graph-1' };
    },
  });

  try {
    const resPrimary = await sendSystemEmail(
      { to: 'user@company.com', subject: 'Creds', body: 'Hello' },
      { smtpHost: 'smtp.office365.com', smtpPort: 587, smtpUser: 'noreply@company.com', smtpPass: 'sec', smtpFrom: 'noreply@company.com', graphTenantId: 't1', graphClientId: 'c1', graphClientSecret: 's1', graphSenderEmail: 'noreply@company.com' }
    );
    assert.equal(resPrimary.channel, 'smtp');
    assert.equal(calls.length, 1);

    // Force SMTP failure -> automatic fallback to Graph API
    calls.length = 0;
    setMailTransports({
      smtp: async () => { throw new Error('SMTP connection timed out'); },
      graph: async (msg) => { calls.push({ channel: 'graph', to: msg.to }); return { ok: true }; },
    });
    const resFallback = await sendSystemEmail(
      { to: 'user@company.com', subject: 'Creds', body: 'Hello' },
      { smtpHost: 'smtp.office365.com', smtpPort: 587, smtpUser: 'noreply@company.com', smtpPass: 'sec', graphTenantId: 't1', graphClientId: 'c1', graphClientSecret: 's1', graphSenderEmail: 'noreply@company.com' }
    );
    assert.equal(resFallback.channel, 'graph');
    assert.equal(calls.length, 1);

    // Neither configured -> clear error
    await assert.rejects(() => sendSystemEmail({ to: 'user@company.com', subject: 'x', body: 'y' }, { smtpHost: '', graphTenantId: '', graphClientId: '', graphClientSecret: '', graphSenderEmail: '' }), /configured in System Settings/i);
  } finally {
    setMailTransports(null);
  }

  // 4. GET /api/settings hides secrets, PUT preserves saved password when blank, POST /api/settings/test-email works for Admin
  const origSettings = getSettings();
  const db = getDb();
  const admin = db.getUserByUsername('admin');
  const eng = db.getUserByUsername('engineer1');
  const adminToken = createToken({ id: admin.id, username: admin.username, role: 'ADMIN' }, 3600);
  const engToken = createToken({ id: eng.id, username: eng.username, role: 'DUTY_ENGINEER' }, 3600);

  try {
    const putRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        smtpHost: 'smtp.office365.com',
        smtpPort: 587,
        smtpUser: 'noreply@assertion.cloud',
        smtpPass: 'SuperSecretSmtpPass!',
        smtpFrom: 'noreply@assertion.cloud',
        graphTenantId: 'tenant-123',
        graphClientId: 'client-456',
        graphClientSecret: 'SuperSecretGraph!',
        graphSenderEmail: 'noreply@assertion.cloud',
      },
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.body.settings.smtpPass, undefined);
    assert.equal(putRes.body.settings.graphClientSecret, undefined);
    assert.equal(putRes.body.settings.smtpPassConfigured, true);
    assert.equal(putRes.body.settings.graphClientSecretConfigured, true);

    const engGet = await simulateRequest('/api/settings', {
      method: 'GET',
      headers: { authorization: `Bearer ${engToken}` },
    });
    assert.equal(engGet.status, 200);
    assert.equal(engGet.body.settings.smtpPass, undefined);
    assert.equal(engGet.body.settings.graphClientSecret, undefined);
    assert.equal(engGet.body.settings.smtpUser, '');
    assert.equal(engGet.body.settings.smtpPassConfigured, false);

    // Duty Engineer rejected on /api/settings/test-email
    const engTestMail = await simulateRequest('/api/settings/test-email', {
      method: 'POST',
      headers: { authorization: `Bearer ${engToken}` },
      body: { to: 'eng@assertion.cloud' },
    });
    assert.equal(engTestMail.status, 403);

    // Admin allowed on /api/settings/test-email
    const admTestMail = await simulateRequest('/api/settings/test-email', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { to: 'eng@assertion.cloud' },
    });
    assert.equal(admTestMail.status, 200);
  } finally {
    updateSettings(origSettings, admin.id);
    assert.ok(hasSavedSessionFiles('engineer1'));
  }
});

test('abort signal stops in-flight portal check and OTP polling immediately without starting retry attempt 2', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');

  const portalPath = path.join(__dirname, '..', 'src', 'portalChecker.js');
  const realPortalReq = createRequire(portalPath);

  let contextCreateCount = 0;
  let contextCloseCount = 0;
  let otpSignals = [];
  const ac = new AbortController();

  const fakePage = {
    url: () => 'https://portal.assertion.cloud/session/signin',
    goto: async () => { },
    evaluate: async () => { },
    waitForTimeout: async () => { },
    waitForLoadState: async () => { },
    waitForURL: async () => { },
    screenshot: async () => Buffer.from(''),
    locator: () => {
      const loc = {
        first: () => loc,
        waitFor: async () => { },
        fill: async () => { },
        click: async () => { },
      };
      return loc;
    },
  };

  const pMocks = {
    './logger': new Proxy({}, { get: () => () => { } }),
    './config': {
      getSettings: () => ({
        clients: [{
          id: 'mt',
          name: 'MT',
          supported: true,
          config: {
            portalUrl: 'https://portal.assertion.cloud/session/signin',
            portalLoginEmail: 'poc_mt@assertion.cloud',
          },
        }],
      }),
    },
    './browserSession': {
      createIsolatedPortalContext: async () => {
        contextCreateCount += 1;
        return {
          newPage: async () => fakePage,
          close: async () => { contextCloseCount += 1; },
        };
      },
    },
    './emailMonitor': {
      requestOtpFromMailbox: (_email, _afterMs, _waitSec, opts = {}) => new Promise((resolve) => {
        otpSignals.push(opts.signal);
        opts.signal?.addEventListener('abort', () => resolve(null), { once: true });
      }),
    },
  };

  const pCtx = vm.createContext({
    require: (id) => pMocks[id] || realPortalReq(id),
    module: { exports: {} },
    exports: {},
    process, console, Date, Set, Map, Promise, setTimeout, clearTimeout, AbortController,
  });
  pCtx.exports = pCtx.module.exports;
  vm.runInContext(fs.readFileSync(portalPath, 'utf8'), pCtx);

  const checkPromise = pCtx.module.exports.checkPortalIncidents(5, 2, 'poc_mt@assertion.cloud', { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 30));
  ac.abort();

  await assert.rejects(() => checkPromise, /cancelled/i);
  assert.equal(contextCreateCount, 1, 'Retry attempt 2 must NEVER start after abort');
  assert.ok(contextCloseCount >= 1, 'Isolated portal context must be closed on abort');
  assert.equal(otpSignals[0]?.aborted, true);

  // Verify /alarm.wav honors Safari HTTP Range probes (206 Partial Content)
  const rangeRes = await simulateRequest('/alarm.wav', {
    method: 'GET',
    headers: { range: 'bytes=0-1' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers['Accept-Ranges'], 'bytes');
  assert.match(String(rangeRes.headers['Content-Range']), /^bytes 0-1\/\d+$/);
});

test('permanent user deletion and date-aware weekly roster reassignment + template editing', async () => {
  const { getHandoverManager } = require('../src/server/handoverManager');
  const hm = getHandoverManager();
  const origStart = hm.onStartAutomation;
  const origStop = hm.onStopAutomation;
  hm.setAutomationHooks({ start: () => { }, stop: async () => { } });

  const db = getDb();
  const adminRow = db.getUserByUsername('admin');
  const adminTotp = (adminRow && adminRow.totp_enabled && adminRow.totp_secret) ? generateTotp(adminRow.totp_secret) : undefined;
  const adminLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'Admin@123', totpCode: adminTotp },
  });
  const adminToken = adminLogin.body.token;

  const eng1Login = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'engineer1', password: 'Engineer@123' },
  });
  const eng1Token = eng1Login.body.token;
  const eng1 = db.getUserByUsername('engineer1');
  const eng2 = db.getUserByUsername('engineer2');

  // 1. Create a temporary engineer, give them a browser session dir and roster assignment, then test deletion guards & permanent delete
  const tempUname = 'del_test_' + Date.now();
  const createRes = await simulateRequest('/api/users', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { username: tempUname, name: 'Temp Engineer', email: `${tempUname}@assertion.cloud`, role: 'DUTY_ENGINEER', password: 'TempPass@1' },
  });
  assert.equal(createRes.status, 201);
  const tempUserId = createRes.body.id;

  const tempSessionDir = getEngineerSessionDir(tempUname);
  fs.mkdirSync(path.join(tempSessionDir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(tempSessionDir, 'Default', 'Cookies'), 'cookie');

  // Duty engineer cannot delete users
  const engDeleteForbidden = await simulateRequest(`/api/users/${tempUserId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${eng1Token}` },
  });
  assert.equal(engDeleteForbidden.status, 403);

  // Admin cannot delete themselves
  const selfDeleteErr = await simulateRequest(`/api/users/${adminRow.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(selfDeleteErr.status, 400);

  // Cannot delete a user who has an active shift
  const readyTemp = makeEngineerReady(db, tempUname);
  const { cur: delCur } = assignSlotPair(db, tempUserId, eng2.id);
  hm.now = () => delCur.slotStartMs + 2 * 60000;
  hm.startShift(readyTemp);
  const activeDeleteErr = await simulateRequest(`/api/users/${tempUserId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(activeDeleteErr.status, 400);
  await hm.stopShift(readyTemp, 'Test cleanup');
  db.clearRosterOverride(delCur.shiftDate, delCur.startTime);

  // 2. Date-aware roster reassignment & clean baseline rotation (no false "Reassigned")
  // First set weekly template Wednesday 20:00 to eng1 so overriding 2026-12-16 is a real reassignment
  await simulateRequest('/api/roster/slot', {
    method: 'PUT',
    headers: { authorization: `Bearer ${adminToken}` },
    body: {
      shiftDate: '2026-12-16',
      dayOfWeek: 3,
      startTime: '20:00',
      userId: eng1.id,
      scope: 'template',
    },
  });

  // Assign temp engineer to 2026-12-16 20:00 (date-only override) due to unavailability
  const reassignRes = await simulateRequest('/api/roster/slot', {
    method: 'PUT',
    headers: { authorization: `Bearer ${adminToken}` },
    body: {
      shiftDate: '2026-12-16',
      dayOfWeek: 3,
      startTime: '20:00',
      userId: tempUserId,
      scope: 'date',
      reason: 'Engineer unavailable - on leave',
    },
  });
  assert.equal(reassignRes.status, 200);
  const dec16Day = reassignRes.body.roster.days.find((d) => d.shiftDate === '2026-12-16');
  const dec16Slot = dec16Day.slots.find((s) => s.startTime === '20:00');
  assert.equal(dec16Slot.userId, tempUserId);
  assert.equal(dec16Slot.isOverride, true);
  assert.equal(dec16Slot.reason, 'Engineer unavailable - on leave');

  // Next week (2026-12-23) must remain on the weekly template (NOT overwritten by date-only override)
  const nextWeekRes = await simulateRequest('/api/roster?weekStart=2026-12-21', {
    headers: { authorization: `Bearer ${eng1Token}` },
  });
  assert.equal(nextWeekRes.status, 200);
  assert.equal(nextWeekRes.body.roster.days.length, 7);
  assert.equal(nextWeekRes.body.roster.slots.length, 21);
  const dec23Slot = nextWeekRes.body.roster.days.find((d) => d.shiftDate === '2026-12-23').slots.find((s) => s.startTime === '20:00');
  assert.equal(dec23Slot.isOverride, false);
  assert.notEqual(dec23Slot.userId, tempUserId);

  // Duty engineer cannot edit roster
  const engRosterForbidden = await simulateRequest('/api/roster/slot', {
    method: 'PUT',
    headers: { authorization: `Bearer ${eng1Token}` },
    body: { shiftDate: '2026-12-16', startTime: '20:00', userId: eng1.id, scope: 'date' },
  });
  assert.equal(engRosterForbidden.status, 403);

  // Revert override back to weekly template
  const revertRes = await simulateRequest('/api/roster/slot', {
    method: 'PUT',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { shiftDate: '2026-12-16', startTime: '20:00', revertToTemplate: true },
  });
  assert.equal(revertRes.status, 200);
  const revertedSlot = revertRes.body.roster.days.find((d) => d.shiftDate === '2026-12-16').slots.find((s) => s.startTime === '20:00');
  assert.equal(revertedSlot.isOverride, false);

  // Batch baseline rotation (isReassignment: false) must NEVER show "Reassigned" (isOverride === false)
  const weekBatchAssignments = reassignRes.body.roster.days.flatMap((d) =>
    d.slots.map((s) => ({
      shiftDate: d.shiftDate,
      startTime: s.startTime,
      userId: d.shiftDate === '2026-12-14' && s.startTime === '12:00' ? eng2.id : eng1.id,
    }))
  );
  const batchWeekRes = await simulateRequest('/api/roster/batch', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { weekStart: '2026-12-14', assignments: weekBatchAssignments, scope: 'week', isReassignment: false },
  });
  assert.equal(batchWeekRes.status, 200);
  const rotatedSlot = batchWeekRes.body.roster.days.find((d) => d.shiftDate === '2026-12-14').slots.find((s) => s.startTime === '12:00');
  assert.equal(rotatedSlot.userId, eng2.id);
  assert.equal(rotatedSlot.isOverride, false);

  // Now permanently delete the temporary user
  const deleteOk = await simulateRequest(`/api/users/${tempUserId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(deleteOk.status, 200);
  assert.equal(deleteOk.body.success, true);
  assert.equal(db.getUserById(tempUserId), null);
  assert.equal(fs.existsSync(tempSessionDir), false);

  const usersAfter = await simulateRequest('/api/users', {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(usersAfter.body.users.some((u) => u.id === tempUserId), false);

  hm.now = () => Date.now();
  hm.setAutomationHooks({ start: origStart, stop: origStop });
});

test('Teams message delivery verification catches stuck/failed/empty-circle messages and succeeds only when actually delivered', async () => {
  const { verifyTeamsMessageDelivered, countMessageOccurrences } = require('../src/teamsNotifier');

  const msg = '01:00AM, 10 Oct 26 No Incident reported (MT)';

  // 1. Succeeds when compose box clears and chat pane count increases
  let tick = 0;
  const okPage = {
    evaluate: async () => {
      tick += 1;
      return tick >= 2 ? ['Earlier message', msg] : ['Earlier message'];
    },
  };
  const okCompose = { innerText: async () => (tick >= 2 ? '' : msg) };
  assert.equal(await verifyTeamsMessageDelivered(okPage, okCompose, msg, 0, { timeoutMs: 3000 }), true);

  // 2. Rejects when Teams shows a send failure
  const failPage = {
    evaluate: async () => [`${msg} Failed to send. Retry`],
  };
  const emptyCompose = { innerText: async () => '' };
  await assert.rejects(
    () => verifyTeamsMessageDelivered(failPage, emptyCompose, msg, 0, { timeoutMs: 1000 }),
    /send failure/i
  );

  // 3. Rejects when message stays stuck in compose box and never appears in chat
  const stuckPage = { evaluate: async () => ['Earlier message'] };
  const stuckCompose = { innerText: async () => msg };
  await assert.rejects(
    () => verifyTeamsMessageDelivered(stuckPage, stuckCompose, msg, 0, { timeoutMs: 600 }),
    /stuck or unverified/i
  );

  // 4. Rejects when optimistic bubble remains in "Sending" (empty circle) state
  const pendingEntries = [{ text: msg, pending: true, failed: false, delivered: false }];
  assert.equal(countMessageOccurrences(pendingEntries, msg, { excludePending: true }), 0);
  const pendingOnlyPage = { evaluate: async () => pendingEntries };
  await assert.rejects(
    () => verifyTeamsMessageDelivered(pendingOnlyPage, emptyCompose, msg, 0, { timeoutMs: 650 }),
    /Sending.*empty circle/i
  );

  // 5. Waits while in-flight network POST or pending DOM status finishes, then succeeds when confirmed Sent
  let stage = 0;
  const transitioningPage = {
    evaluate: async () => {
      stage += 1;
      if (stage < 3) return [{ text: msg, pending: true, failed: false, delivered: false }];
      return [{ text: msg, pending: false, failed: false, delivered: true }];
    },
  };
  assert.equal(
    await verifyTeamsMessageDelivered(transitioningPage, emptyCompose, msg, 0, {
      timeoutMs: 4000,
      baselinePostCount: 0,
      getNetworkState: () => (
        stage < 3
          ? { inFlightCount: 1, confirmedCount: 0, failedError: null }
          : { inFlightCount: 0, confirmedCount: 1, failedError: null }
      ),
    }),
    true
  );

  // 6. Immediately rejects if network POST fails
  await assert.rejects(
    () => verifyTeamsMessageDelivered(okPage, emptyCompose, msg, 0, {
      timeoutMs: 2000,
      baselinePostCount: 0,
      getNetworkState: () => ({ inFlightCount: 0, confirmedCount: 0, failedError: 'HTTP 401' }),
    }),
    /network send failed/i
  );
});

test('portal unresolved Event ID repeats reminder every 5m without duplicate OnCall, chimes once on ACTION_COMPLETE (or RESOLVED fallback), and never repeats', async () => {
  const { parsePortalIncidents } = require('../src/portalChecker');
  const { AutomationWorker } = require('../src/server/automationWorker');
  const { AutomationDb } = require('../src/db/database');
  const broadcaster = require('../src/server/broadcaster');

  const tmpDbPath = path.join(os.tmpdir(), `portal_tracking_test_${Date.now()}_${Math.random().toString(16).slice(2)}.db`);
  const testDb = new AutomationDb(tmpDbPath);

  try {
    // 1. parsePortalIncidents returns older rows in allTableIncidents while keeping 5-min cutoff on incidentItems
    const baseMs = Date.UTC(2026, 11, 18, 8, 0, 0); // 13:30:00 IST on 18-Dec-2026
    const parsedOld = parsePortalIncidents(
      [
        {
          cells: [
            'bc229e25-eaef-4377-81e9-29889db17b45',
            'Remote worker enumeration',
            'ACTIVE',
            '18-Dec-2026 13:15:00',
            '18-Dec-2026 13:16:00',
          ],
          rowText: 'bc229e25-eaef-4377-81e9-29889db17b45 | Remote worker enumeration | ACTIVE | 18-Dec-2026 13:15:00 | 18-Dec-2026 13:16:00',
        },
      ],
      [],
      baseMs - 5 * 60000,
      baseMs
    );
    assert.equal(parsedOld.hasIncident, false);
    assert.equal(parsedOld.incidentItems.length, 0);
    assert.equal(parsedOld.allTableIncidents.length, 1);
    assert.equal(parsedOld.allTableIncidents[0].id, 'bc229e25-eaef-4377-81e9-29889db17b45');
    assert.equal(parsedOld.allTableIncidents[0].state, 'ACTIVE');

    // 2. End-to-end AutomationWorker state machine across 5-minute checks + handover + ACTION_COMPLETE -> RESOLVED
    const createWorker = () => {
      const w = new AutomationWorker();
      w.dbOverride = testDb;
      w.clientIdByPortalEmail = new Map([['poc_mt@assertion.cloud', 'mt']]);
      w.selection = {
        clientIds: ['mt'],
        clientNames: ['MT'],
        clients: [{ id: 'mt', name: 'MT', supported: true, config: { portalLoginEmail: 'poc_mt@assertion.cloud' } }],
      };
      w.recordedCalls = [];
      w.triggerAlarm = async (reason, options = {}) => {
        w.recordedCalls.push({ reason, options });
        const nextSeq = (broadcaster.getStatus().alarmSequence || 0) + 1;
        const alarmType = options.alarmType === 'resolved'
          ? 'resolved'
          : (options.alarmType === 'reminder' ? 'reminder' : 'incident');
        broadcaster.updateStatus({
          alarmActive: true,
          alarmType,
          alarmSequence: nextSeq,
          alarmReason: reason,
        });
      };
      return w;
    };

    const workerA = createWorker();
    const ev1 = 'aaaaaaaa-1111-2222-3333-444444444444';
    const hourKey = `${new Date(baseMs).getFullYear()}-${new Date(baseMs).getMonth()}-${new Date(baseMs).getDate()}-${new Date(baseMs).getHours()}`;

    // Check #1 (13:30 IST): ev1 newly detected as ACTIVE -> normal incident alarm WITH phone alert
    const row1Active = {
      id: ev1,
      name: 'Remote worker enumeration',
      state: 'ACTIVE',
      createdMs: baseMs - 60000,
      recentMs: baseMs - 60000,
      epochMs: baseMs - 60000,
      summary: `${ev1} | Remote worker enumeration | ACTIVE`,
      isTableRow: true,
    };
    await workerA.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: true, incidentItems: [row1Active], allTableIncidents: [row1Active] } },
    ], baseMs);
    assert.equal(workerA.recordedCalls.length, 1);
    assert.equal(workerA.recordedCalls[0].options.alarmType, 'incident');
    assert.equal(workerA.recordedCalls[0].options.skipPhoneAlert, false);
    assert.equal(testDb.getPortalIncident('poc_mt@assertion.cloud', ev1).oncall_alerted, 1);
    assert.equal(workerA.getHourIncidentCount(hourKey, 'mt'), 1);

    // Engineer acknowledges alarm between checks
    broadcaster.updateStatus({ alarmActive: false, alarmType: null });
    const seqAfterCheck1 = broadcaster.getStatus().alarmSequence;

    // Check #2 (13:35 IST): ev1 aged past 5m cutoff (not in incidentItems), still IN_PROGRESS in allTableIncidents
    // Must re-ring light soft reminder buzzer with new alarmSequence, WITHOUT firing Grafana OnCall phone alert again
    const row1StillOpen = { ...row1Active, state: 'IN_PROGRESS' };
    await workerA.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: false, incidentItems: [], allTableIncidents: [row1StillOpen] } },
    ], baseMs + 5 * 60000);
    assert.equal(workerA.recordedCalls.length, 2);
    assert.equal(workerA.recordedCalls[1].options.alarmType, 'reminder');
    assert.equal(workerA.recordedCalls[1].options.skipPhoneAlert, true);
    assert.ok(broadcaster.getStatus().alarmSequence > seqAfterCheck1);
    assert.equal(workerA.getHourIncidentCount(hourKey, 'mt'), 1);

    // Check #3 (after simulated handover / restart to workerB): ev1 becomes ACTION_COMPLETE -> distinct completion chime ONCE, no phone call
    const workerB = createWorker();
    const row1ActionComplete = { ...row1Active, state: 'ACTION_COMPLETE', recentMs: baseMs + 9 * 60000 };
    await workerB.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: true, incidentItems: [row1ActionComplete], allTableIncidents: [row1ActionComplete] } },
    ], baseMs + 10 * 60000);
    assert.equal(workerB.recordedCalls.length, 1);
    assert.equal(workerB.recordedCalls[0].options.alarmType, 'resolved');
    assert.equal(workerB.recordedCalls[0].options.skipPhoneAlert, true);
    assert.match(workerB.recordedCalls[0].reason, /ACTION COMPLETE/i);
    assert.equal(testDb.getPortalIncident('poc_mt@assertion.cloud', ev1).resolved_alerted, 1);

    // Check #4 (13:45 IST): ev1 later transitions ACTION_COMPLETE -> RESOLVED in table (even inside 5m window) -> MUST NOT re-ring
    const row1ResolvedAfterAction = { ...row1Active, state: 'RESOLVED', recentMs: baseMs + 14 * 60000 };
    await workerB.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: true, incidentItems: [row1ResolvedAfterAction], allTableIncidents: [row1ResolvedAfterAction] } },
    ], baseMs + 15 * 60000);
    assert.equal(workerB.recordedCalls.length, 1);
    assert.equal(testDb.getUnresolvedPortalIncidents('poc_mt@assertion.cloud').length, 0);

    // Check #5: New ev2 created AND skipped ACTION_COMPLETE directly to RESOLVED within first 5m check -> chimes once, counts as 1 incident
    const ev2 = 'bbbbbbbb-1111-2222-3333-555555555555';
    const row2AutoResolved = {
      id: ev2,
      name: 'Fast auto-resolved anomaly',
      state: 'RESOLVED',
      createdMs: baseMs + 18 * 60000,
      recentMs: baseMs + 19 * 60000,
      epochMs: baseMs + 19 * 60000,
      summary: `${ev2} | Fast auto-resolved anomaly | RESOLVED`,
      isTableRow: true,
    };
    await workerB.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: true, incidentItems: [row2AutoResolved], allTableIncidents: [row1ResolvedAfterAction, row2AutoResolved] } },
    ], baseMs + 20 * 60000);
    assert.equal(workerB.recordedCalls.length, 2);
    assert.equal(workerB.recordedCalls[1].options.alarmType, 'resolved');
    assert.equal(workerB.recordedCalls[1].options.skipPhoneAlert, true);
    assert.equal(workerB.getHourIncidentCount(hourKey, 'mt'), 2);

    // Check #6: Next check after ev2 auto-resolved -> MUST NOT ring completion sound again
    await workerB.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: true, incidentItems: [row2AutoResolved], allTableIncidents: [row1ResolvedAfterAction, row2AutoResolved] } },
    ], baseMs + 25 * 60000);
    assert.equal(workerB.recordedCalls.length, 2);

    // Check #7: New ev3 detected alongside existing open ev3 -> first check normal incident buzzer,
    // and if brand-new ev4 arrives during ev3 reminder, normal incident buzzer rings for ev4
    const ev3 = 'cccccccc-1111-2222-3333-666666666666';
    const ev4 = 'dddddddd-1111-2222-3333-777777777777';
    const row3Open = {
      id: ev3,
      name: 'Persistent anomaly',
      state: 'OPEN',
      createdMs: baseMs + 28 * 60000,
      recentMs: baseMs + 28 * 60000,
      epochMs: baseMs + 28 * 60000,
      summary: `${ev3} | Persistent anomaly | OPEN`,
      isTableRow: true,
    };
    await workerB.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: true, incidentItems: [row3Open], allTableIncidents: [row3Open] } },
    ], baseMs + 30 * 60000);
    assert.equal(workerB.recordedCalls[2].options.alarmType, 'incident');
    assert.equal(workerB.recordedCalls[2].options.skipPhoneAlert, false);

    const row4New = {
      id: ev4,
      name: 'Second simultaneous incident',
      state: 'OPEN',
      createdMs: baseMs + 34 * 60000,
      recentMs: baseMs + 34 * 60000,
      epochMs: baseMs + 34 * 60000,
      summary: `${ev4} | Second simultaneous incident | OPEN`,
      isTableRow: true,
    };
    await workerB.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: true, incidentItems: [row4New], allTableIncidents: [row3Open, row4New] } },
    ], baseMs + 35 * 60000);
    assert.equal(workerB.recordedCalls[3].options.alarmType, 'incident');
    assert.equal(workerB.recordedCalls[3].options.skipPhoneAlert, false);

    // Check #8: Next check when both ev3 and ev4 remain open -> soft reminder buzzer without phone call
    await workerB.processPortalScanResults([
      { portalEmail: 'poc_mt@assertion.cloud', ok: true, result: { hasIncident: false, incidentItems: [], allTableIncidents: [row3Open, row4New] } },
    ], baseMs + 40 * 60000);
    assert.equal(workerB.recordedCalls[4].options.alarmType, 'reminder');
    assert.equal(workerB.recordedCalls[4].options.skipPhoneAlert, true);

    // Check #9: Prior-day unresolved incident flips includeYesterday=true on portal target
    const evYesterday = 'eeeeeeee-1111-2222-3333-888888888888';
    const oldMs = Date.now() - 26 * 3600000;
    testDb.upsertActivePortalIncident({
      portalEmail: 'poc_mt@assertion.cloud',
      eventId: evYesterday,
      name: 'Yesterday open alert',
      state: 'OPEN',
      createdMs: oldMs,
      recentMs: oldMs,
      nowIso: new Date(oldMs).toISOString(),
    });
    const targets = workerB._getPortalTargets();
    assert.equal(targets[0].includeYesterday, true);
  } finally {
    testDb.close();
    try { fs.rmSync(tmpDbPath, { force: true }); } catch (_) { }
  }
});

test('selectPortalDateRange handles readonly react-date-range inputs cleanly without fill timeout', async () => {
  const { chromium } = require('playwright');
  const { selectPortalDateRange } = require('../src/portalChecker');

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div>
        <button class="rdrStaticRange">Today</button>
        <input readonly placeholder="Early" value="Dec 20, 2026" />
        <input readonly placeholder="Continuous" value="Dec 20, 2026" />
        <div class="rdrCalendarWrapper">
          <button class="rdrPprevButton">Prev</button>
          <button class="rdrNextButton">Next</button>
          <button class="rdrDay"><span class="rdrDayNumber"><span>19</span></span></button>
          <button class="rdrDay"><span class="rdrDayNumber"><span>20</span></span></button>
          <button class="rdrDay"><span class="rdrDayNumber"><span>31</span></span></button>
          <button class="rdrDay"><span class="rdrDayNumber"><span>1</span></span></button>
        </div>
      </div>
      <script>
        window.__clicked = [];
        document.querySelectorAll('.rdrStaticRange, .rdrPprevButton, .rdrNextButton, .rdrDay').forEach((el) => {
          el.addEventListener('click', () => window.__clicked.push(el.innerText.trim()));
        });
      </script>
    `);

    // 1. Same month midnight window (Dec 19 -> Dec 20, 2026)
    const dec20MidnightIst = Date.UTC(2026, 11, 19, 18, 32, 0); // 00:02 IST Dec 20
    await selectPortalDateRange(page, dec20MidnightIst, true, 'poc_mt@assertion.cloud');
    const clicksSameMonth = await page.evaluate(() => window.__clicked.splice(0));
    assert.deepEqual(clicksSameMonth, ['Today', '19', '20']);

    // 2. Month boundary midnight window (Dec 31 -> Jan 1)
    const jan1MidnightIst = Date.UTC(2026, 11, 31, 18, 32, 0); // 00:02 IST Jan 1, 2027
    await selectPortalDateRange(page, jan1MidnightIst, true, 'poc_mt@assertion.cloud');
    const clicksAcrossMonth = await page.evaluate(() => window.__clicked.splice(0));
    assert.deepEqual(clicksAcrossMonth, ['Today', 'Prev', '31', 'Next', '1']);
  } finally {
    await browser.close();
  }
});

test('browser audio topbar arming and alarm playback activate cleanly for target Duty Engineer', async () => {
  const { chromium } = require('playwright');
  const alarmBuf = fs.readFileSync(path.join(__dirname, '..', 'sounds', 'alarm.wav'));
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
  const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'));
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.endsWith('/alarm.wav')) return route.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: alarmBuf });
      if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
      if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
      if (u.includes('/api/auth/me')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 2, username: 'eng1', name: 'Eng 1', role: 'DUTY_ENGINEER', totpEnabled: true, microsoftConnected: true, alarmVolumePercent: 45 } }) });
      }
      if (u.includes('/api/status')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'IDLE', activeEngineer: null, currentRosterEngineerId: 2, nextRosterEngineerId: 3, alarmActive: false, alarmSequence: 0 } }) });
      }
      if (u.includes('/api/stream')) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: ': ok\n\n' });
      }
      if (u.includes('/api/alarm/stop')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
      }
      if (u.includes('/api/')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [], settings: { clients: [] }, roster: { days: [], slots: [] }, alerts: [] }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
    });

    await page.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake'));
    await page.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });
    await page.click('#topbarAudioArmBtn');
    await page.waitForTimeout(1350);

    const armedText = await page.textContent('#topbarAudioArmBtn');
    assert.match(armedText, /45% ARMED/i);

    await page.evaluate(() => {
      applyStatus({ state: 'RUNNING', activeEngineer: { id: 2, username: 'eng1', name: 'Eng 1' }, alarmActive: true, alarmType: 'incident', alarmSequence: 1, alarmReason: 'TEST INCIDENT' });
    });
    await page.waitForTimeout(400);

    const activeState = await page.evaluate(() => ({
      isAudioPlaying,
      currentPlayingAlarmType,
      ctxState: audioCtx?.state,
      hasBufSrc: Boolean(alarmBufferSource),
      bannerVisible: !document.getElementById('alarmBanner')?.classList.contains('hidden'),
      bannerTitle: document.getElementById('alarmBannerTitle')?.textContent,
    }));
    assert.equal(activeState.isAudioPlaying, true);
    assert.equal(activeState.currentPlayingAlarmType, 'incident');
    assert.equal(activeState.ctxState, 'running');
    assert.equal(activeState.hasBufSrc, true);
    assert.equal(activeState.bannerVisible, true);
    assert.equal(activeState.bannerTitle, 'EMERGENCY INCIDENT ALARM ACTIVE');

    // Switch to soft 5-min reminder -> amber reminder banner and gentle loop (no loud alarm.wav buffer)
    await page.evaluate(() => {
      applyStatus({ state: 'RUNNING', activeEngineer: { id: 2, username: 'eng1', name: 'Eng 1' }, alarmActive: true, alarmType: 'reminder', alarmSequence: 2, alarmReason: 'ONGOING PORTAL INCIDENT REMINDER' });
    });
    await page.waitForTimeout(200);
    const reminderState = await page.evaluate(() => ({
      isAudioPlaying,
      currentPlayingAlarmType,
      hasBufSrc: Boolean(alarmBufferSource),
      hasReminderClass: document.getElementById('alarmBanner')?.classList.contains('reminder-banner'),
      bannerTitle: document.getElementById('alarmBannerTitle')?.textContent,
      silenceText: document.getElementById('silenceAlarmBtn')?.textContent,
    }));
    assert.equal(reminderState.isAudioPlaying, true);
    assert.equal(reminderState.currentPlayingAlarmType, 'reminder');
    assert.equal(reminderState.hasBufSrc, false);
    assert.equal(reminderState.hasReminderClass, true);
    assert.equal(reminderState.bannerTitle, 'ONGOING PORTAL INCIDENT REMINDER');
    assert.equal(reminderState.silenceText, 'Silence Reminder & Acknowledge');

    // Switch to ACTION_COMPLETE completion chime -> green banner
    await page.evaluate(() => {
      applyStatus({ state: 'RUNNING', activeEngineer: { id: 2, username: 'eng1', name: 'Eng 1' }, alarmActive: true, alarmType: 'resolved', alarmSequence: 3, alarmReason: 'INCIDENT ACTION COMPLETE ON PORTAL' });
    });
    await page.waitForTimeout(200);
    const resolvedState = await page.evaluate(() => ({
      isAudioPlaying,
      currentPlayingAlarmType,
      hasResolvedClass: document.getElementById('alarmBanner')?.classList.contains('resolved-banner'),
      hasReminderClass: document.getElementById('alarmBanner')?.classList.contains('reminder-banner'),
      bannerTitle: document.getElementById('alarmBannerTitle')?.textContent,
    }));
    assert.equal(resolvedState.isAudioPlaying, true);
    assert.equal(resolvedState.currentPlayingAlarmType, 'resolved');
    assert.equal(resolvedState.hasResolvedClass, true);
    assert.equal(resolvedState.hasReminderClass, false);
    assert.equal(resolvedState.bannerTitle, 'INCIDENT ACTION COMPLETE ON PORTAL');

    await page.click('#silenceAlarmBtn');
    await page.waitForTimeout(100);
    const stopped = await page.evaluate(() => isAudioPlaying);
    assert.equal(stopped, false);
  } finally {
    await browser.close();
  }
});

test('5-min shift start lockout blocks starts after :05 except Admin reassignment or mid-shift server restart', async () => {
  const db = new AutomationDb(':memory:');
  const hm = new HandoverManager(db);
  hm.setAutomationHooks({ start: () => { }, stop: async () => { } });

  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');
  const IST = (5 * 60 + 30) * 60000;
  const istTime = (y, m, d, hh, mm, ss = 0) => Date.UTC(y, m - 1, d, hh, mm, ss) - IST;

  try {
    // Slot 12:00 - 20:00 IST on 2026-12-20
    const { cur } = assignSlotPair(db, eng1.id, eng2.id, istTime(2026, 12, 20, 12, 1));

    // 1. After 12:05:00 (e.g. 12:05:30 IST): fresh start MUST be rejected
    hm.now = () => istTime(2026, 12, 20, 12, 5, 30);
    assert.throws(() => hm.startShift(eng1), /Shift start window closed/i);
    const snap = hm.syncRosterToStatus();
    assert.equal(snap.startWindowClosed, true);

    // 2. Exception A: Server restarted mid-shift (prior shift_execution halted with 'Server restarted')
    const restartedExecId = db.recordShiftStart(eng1.id, null, new Date(istTime(2026, 12, 20, 12, 2)).toISOString());
    db.recordShiftHalt(restartedExecId, 'Server restarted');
    const resumed = hm.startShift(eng1);
    assert.equal(resumed.dutyEngineer.id, eng1.id);
    await hm.stopShift(eng1, 'Cleanup');

    // 3. Slot 20:00 - 04:00 IST: locked after 20:05, unlocked ONLY when Admin explicitly reassigns after 20:05
    const nightCur = db.getRosterSlotAt(istTime(2026, 12, 20, 20, 1));
    db.assignRosterOverride({
      shiftDate: nightCur.shiftDate,
      dayOfWeek: nightCur.dayOfWeek,
      startTime: nightCur.startTime,
      endTime: nightCur.endTime,
      userId: eng1.id,
      updatedBy: 1,
      isReassignment: false,
      nowIso: new Date(istTime(2026, 12, 20, 19, 0)).toISOString(),
    });
    hm.now = () => istTime(2026, 12, 20, 20, 6);
    assert.throws(() => hm.startShift(eng1), /Shift start window closed/i);

    // Admin reassigns slot to eng2 at 20:08 -> eng2 is allowed to start
    db.assignRosterOverride({
      shiftDate: nightCur.shiftDate,
      dayOfWeek: nightCur.dayOfWeek,
      startTime: nightCur.startTime,
      endTime: nightCur.endTime,
      userId: eng2.id,
      reason: 'Reassigned after missed start',
      updatedBy: 1,
      isReassignment: true,
      nowIso: new Date(istTime(2026, 12, 20, 20, 8)).toISOString(),
    });
    hm.now = () => istTime(2026, 12, 20, 20, 9);
    const reassignedSession = hm.startShift(eng2);
    assert.equal(reassignedSession.dutyEngineer.id, eng2.id);
    await hm.stopShift(eng2, 'Cleanup');
  } finally {
    hm.clearTimers();
    db.close();
  }
});

test('self-claimed handover without request records HANDOVER_NOT_GIVEN and HANDOVER_SELF_CLAIMED in Audit Trail', async () => {
  const db = new AutomationDb(':memory:');
  const hm = new HandoverManager(db);
  hm.setAutomationHooks({ start: () => { }, stop: async () => { } });

  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');
  const { cur } = assignSlotPair(db, eng1.id, eng2.id);

  try {
    hm.now = () => cur.slotStartMs + 2 * 60000;
    hm.startShift(eng1);

    // Jump to 5-min handover window WITHOUT eng1 requesting handover
    hm.now = () => cur.slotEndMs - 2 * 60000;
    const sessionB = await hm.acceptHandover(eng2);
    assert.equal(sessionB.dutyEngineer.id, eng2.id);
    assert.equal(sessionB.selfClaimed, true);

    const audits = db.getRecentAudits(10);
    const notGiven = audits.find((a) => a.action === 'HANDOVER_NOT_GIVEN');
    const selfClaimed = audits.find((a) => a.action === 'HANDOVER_SELF_CLAIMED');
    assert.ok(notGiven && notGiven.details.includes('did not give handover'));
    assert.ok(selfClaimed && selfClaimed.details.includes('self-claimed'));

    await hm.stopShift(eng2, 'Cleanup');
  } finally {
    hm.clearTimers();
    db.close();
  }
});

test('release version v2.4 exposed by API, left-rail Info popup for all users, and Admin Dashboard-only 5s auto-refresh pill', async () => {
  const { chromium } = require('playwright');
  const pkg = require('../package.json');
  assert.equal(pkg.releaseVersion, '2.4');
  assert.equal(pkg.version, '2.4.0');
  assert.equal(pkg.patchNumber, undefined);
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'PATCH')), false);

  const healthRes = await simulateRequest('/api/health');
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.body.version, '2.4');
  assert.equal(healthRes.body.patchNumber, undefined);
  assert.equal(healthRes.body.versionLabel, 'v2.4');

  const statusRes = await simulateRequest('/api/status');
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.versionInfo?.label, 'v2.4');

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
  const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'));
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let dashStatusHits = 0;
    await page.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
      if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
      if (u.includes('/api/auth/me')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 1, username: 'admin', name: 'Admin', role: 'ADMIN', totpEnabled: true }, versionInfo: { version: '2.0', label: 'v2.0' } }) });
      }
      if (u.includes('/api/status')) {
        dashStatusHits += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'IDLE', activeEngineer: null, versionInfo: { version: '2.0', label: 'v2.0' } }, versionInfo: { version: '2.0', label: 'v2.0' } }) });
      }
      if (u.includes('/api/users')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [] }) });
      }
      if (u.includes('/api/settings')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: { clients: [] } }) });
      }
      if (u.includes('/api/roster')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ roster: { days: [], slots: [] } }) });
      }
      if (u.includes('/api/audits')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ audits: [] }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
    });

    await page.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake-admin'));
    await page.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });

    // Confirm old Settings version badge is removed and Info button sits above Settings on left rail
    assert.equal(await page.locator('#settingsVersionBadge').count(), 0);
    const railOrderOk = await page.evaluate(() => {
      const infoBtn = document.getElementById('appInfoBtn');
      const settingsBtn = document.querySelector('.rail-bottom [data-tab="settingsTab"]');
      return Boolean(infoBtn && settingsBtn && infoBtn.nextElementSibling === settingsBtn);
    });
    assert.equal(railOrderOk, true);

    // Click Info button -> popup displays Watch Desk and v2.0
    await page.click('#appInfoBtn');
    assert.equal(await page.isVisible('#appInfoModal'), true);
    assert.equal((await page.textContent('#appInfoName')).trim(), 'Watch Desk');
    assert.equal((await page.textContent('#appInfoVersion')).trim(), 'v2.0');
    await page.click('#appInfoModal .closeModalBtn');
    assert.equal(await page.isVisible('#appInfoModal'), false);

    // Confirm Admin Dashboard auto-refresh pill matches "Updated HH:MM:SS (Asia/Calcutta) | Next in 0:0X" with no Pause button
    const pillText = (await page.textContent('#adminRefreshPill')).replace(/\s+/g, ' ').trim();
    assert.match(pillText, /^Updated \d{2}:\d{2}:\d{2} \(Asia\/Calcutta\) Next in 0:0[0-5]$/);
    assert.equal(await page.locator('.admin-refresh-toggle-btn').count(), 0);
    assert.equal(await page.locator('#settingsViewUsers .admin-refresh-pill').count(), 0);
    assert.equal(await page.locator('#settingsViewAudits .admin-refresh-pill').count(), 0);

    // Verify 5s auto-refresh actually triggers another refresh cycle on Admin Dashboard
    const hitsBefore = dashStatusHits;
    const deadline = Date.now() + 7000;
    while (dashStatusHits <= hitsBefore && Date.now() < deadline) {
      await page.waitForTimeout(250);
    }
    assert.ok(dashStatusHits > hitsBefore, 'Admin Dashboard should auto-refresh after 5 seconds');

    // Also confirm Info button is visible and works for Duty Engineers
    const engPage = await browser.newPage();
    await engPage.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
      if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
      if (u.includes('/api/auth/me')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 2, username: 'eng1', name: 'Eng 1', role: 'DUTY_ENGINEER', totpEnabled: true, microsoftConnected: true, alarmVolumePercent: 45 }, versionInfo: { version: '2.0', label: 'v2.0' } }) });
      }
      if (u.includes('/api/status')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'IDLE', activeEngineer: null, versionInfo: { version: '2.0', label: 'v2.0' } }, versionInfo: { version: '2.0', label: 'v2.0' } }) });
      }
      if (u.includes('/api/stream')) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: ': ok\n\n' });
      }
      if (u.includes('/api/')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [], settings: { clients: [] }, roster: { days: [], slots: [] } }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
    });
    await engPage.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake-eng'));
    await engPage.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });
    assert.equal(await engPage.isVisible('#appInfoBtn'), true);
    await engPage.click('#appInfoBtn');
    assert.equal(await engPage.isVisible('#appInfoModal'), true);
    assert.equal((await engPage.textContent('#appInfoName')).trim(), 'Watch Desk');
    assert.equal((await engPage.textContent('#appInfoVersion')).trim(), 'v2.0');
    await engPage.close();
  } finally {
    await browser.close();
  }
});

test('OTP polling rejects stale top-row verification emails, skips already-used codes, and extracts fresh code from conversation threads', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const { chromium } = require('playwright');
  const { isOtpRowRecentEnough, extractAllOtpsFromEmailText } = require('../src/emailMonitor');

  // 1. Unit checks for isOtpRowRecentEnough & extractAllOtpsFromEmailText
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const requestedAtMs = nowMs - 10000;

  const pad2 = (n) => String(n).padStart(2, '0');
  const curHHMM = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const oldDate = new Date(nowMs - 5 * 60000);
  const oldHHMM = `${pad2(oldDate.getHours())}:${pad2(oldDate.getMinutes())}`;

  assert.equal(isOtpRowRecentEnough(`Assertion verification code ${oldHHMM}`, requestedAtMs, nowMs), false);
  assert.equal(isOtpRowRecentEnough(`Assertion verification code Yesterday ${curHHMM}`, requestedAtMs, nowMs), false);
  assert.equal(isOtpRowRecentEnough(`Assertion verification code 18/12/2026`, requestedAtMs, nowMs), false);
  assert.equal(isOtpRowRecentEnough(`Assertion verification code ${curHHMM}`, requestedAtMs, nowMs), true);

  const threadText = `
    Use the verification code below to complete your sign-in.
    k p p d 4 j
    Tip: Triple-click the code above.
    ---
    Use the verification code below to complete your sign-in.
    m 9 x 2 q p
    Tip: Triple-click the code above.
  `;
  assert.deepEqual(extractAllOtpsFromEmailText(threadText), ['kppd4j', 'm9x2qp']);

  // 2. End-to-end pollSingleMailboxForOtp with a real Playwright page simulating Outlook DOM
  const emPath = path.join(__dirname, '..', 'src', 'emailMonitor.js');
  const realEmReq = createRequire(emPath);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('https://outlook.cloud.microsoft/**', (route) => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `
        <div role="treeitem" title="poc_mt" aria-expanded="true"></div>
        <div role="treeitem" title="Inbox" aria-level="2" aria-selected="true"></div>
        <div id="inboxRows"></div>
        <div role="main" id="readingPane"></div>
      `,
    }));
    await page.goto('https://outlook.cloud.microsoft/mail/', { waitUntil: 'domcontentloaded' });

    const emCtx = vm.createContext({
      require: (id) => {
        if (id === './browserSession') {
          return {
            getOutlookPage: async () => page,
            getOutlookMonitorPage: async () => page,
            getOtpOutlookPage: async () => page,
            newPage: async () => page,
          };
        }
        if (id === './logger') return new Proxy({}, { get: () => () => { } });
        return realEmReq(id);
      },
      module: { exports: {} },
      exports: {},
      process, console, Date, Set, Map, Promise, setTimeout, clearTimeout,
    });
    emCtx.exports = emCtx.module.exports;
    vm.runInContext(
      fs.readFileSync(emPath, 'utf8') + '\nglobalThis.pollSingleMailboxForOtp = pollSingleMailboxForOtp;\nglobalThis.markOtpUsed = markOtpUsed;',
      emCtx
    );

    const realNow = new Date();
    const fiveMinsAgo = new Date(realNow.getTime() - 5 * 60000);
    const fmt = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

    // A) Only stale 5-min-old email exists -> MUST return null (no blind index-0 fallback!)
    await page.evaluate((tOld) => {
      document.getElementById('inboxRows').innerHTML = `
        <div role="option" aria-label="Assertion SecureVoice verification code ${tOld}">Assertion verification code ${tOld}</div>
      `;
      document.getElementById('readingPane').innerHTML = `
        <div aria-label="Message body"><p>Use the verification code below to complete your sign-in.</p><p>k p p d 4 j</p><p>Tip: Triple-click</p></div>
      `;
    }, fmt(fiveMinsAgo));

    const staleRes = await emCtx.pollSingleMailboxForOtp(page, 'poc_mt@assertion.cloud', realNow.getTime() - 5000, 1, realNow.getTime());
    assert.equal(staleRes, null, 'Stale 5m-old OTP email must never be returned via blind index-0 fallback');

    // B) Conversation thread arrives at index 0 containing already-used kppd4j AND new m9x2qp -> MUST skip kppd4j and return m9x2qp
    emCtx.markOtpUsed('poc_mt@assertion.cloud', 'kppd4j');
    await page.evaluate((tNow) => {
      document.getElementById('inboxRows').innerHTML = `
        <div role="option" aria-label="Assertion SecureVoice verification code ${tNow}">Assertion verification code ${tNow}</div>
      `;
      document.getElementById('readingPane').innerHTML = `
        <div aria-label="Message body"><p>Use the verification code below to complete your sign-in.</p><p>k p p d 4 j</p><p>Tip: Triple-click</p></div>
        <div aria-label="Message body"><p>Use the verification code below to complete your sign-in.</p><p>m 9 x 2 q p</p><p>Tip: Triple-click</p></div>
      `;
    }, fmt(realNow));

    const freshRes = await emCtx.pollSingleMailboxForOtp(page, 'poc_mt@assertion.cloud', realNow.getTime() - 5000, 2, realNow.getTime());
    assert.equal(freshRes, 'm9x2qp');

    // C) Immediate retry in the same minute when no newer code exists -> MUST NOT reuse m9x2qp!
    const retryRes = await emCtx.pollSingleMailboxForOtp(page, 'poc_mt@assertion.cloud', realNow.getTime() - 2000, 1, realNow.getTime());
    assert.equal(retryRes, null, 'Already-used OTP m9x2qp must not be reused on subsequent retry');
  } finally {
    await browser.close();
  }
});

test('email incident table extraction, IST-1m filter window, international call counting, and portal call verification flow', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const { chromium } = require('playwright');
  const { extractIncidentReportRowsFromTables, parseEmailIncidentCreatedAtMs } = require('../src/emailMonitor');
  const {
    computeOutboundFilterWindow,
    isCountableInternationalNumber,
    countInternationalCalls,
  } = require('../src/portalChecker');

  // 1. Email table extraction: blank extension vs populated Extension column (ignoring Details)
  const sampleTables = [
    [
      ['Event ID', 'Incident Name', 'SBC Targeted', 'Incident Created At', 'Attacker source', 'Extension', 'Details'],
      ['42083907-0883-42ac-bd22-ca403cd66858', 'Remote worker enumeration', 'SBCE_20210706_10.177.0.41', 'Wed Dec 23 2026 12:36:56 GMT+0000', '41.207.52.242', '', 'Extension: "9999"\nCOUNT: 5'],
      ['438bee69-5dcc-4601-b169-1f282f59d8be', 'Remote worker enumeration', 'SBC-HA_10.187.0.42', 'Fri Nov 13 2026 06:37:31 GMT+0000', '156.38.17.226', '4007', 'Extension: "4007"\nCOUNT: 8'],
    ],
  ];
  const parsedRows = extractIncidentReportRowsFromTables(sampleTables);
  assert.equal(parsedRows.length, 2);
  assert.equal(parsedRows[0].eventId, '42083907-0883-42ac-bd22-ca403cd66858');
  assert.equal(parsedRows[0].extension, '', 'Must read strictly from Extension column, never Details');
  assert.equal(parsedRows[0].incidentCreatedAtMs, Date.UTC(2026, 11, 23, 12, 36, 56));
  assert.equal(parsedRows[1].eventId, '438bee69-5dcc-4601-b169-1f282f59d8be');
  assert.equal(parsedRows[1].extension, '4007');
  assert.equal(parsedRows[1].incidentCreatedAtMs, parseEmailIncidentCreatedAtMs('Fri Nov 13 2026 06:37:31 GMT+0000'));

  // 2. IST - 1 minute conversion, EOD 23:59, and midnight rollover detection
  const dec23Utc = Date.UTC(2026, 11, 23, 12, 36, 56); // 18:06:56 IST on 2026-12-23
  const winSameDay = computeOutboundFilterWindow(dec23Utc, Date.UTC(2026, 11, 23, 12, 38, 0));
  assert.equal(winSameDay.startLocal, '2026-12-23T18:05');
  assert.equal(winSameDay.endLocal, '2026-12-23T23:59');
  assert.equal(winSameDay.spansYesterday, false);

  const midnightCrossingUtc = Date.UTC(2026, 11, 23, 18, 30, 30); // 00:00:30 IST on 2026-12-24 -> -1m = 23:59 on 2026-12-23
  const winMidnight = computeOutboundFilterWindow(midnightCrossingUtc, Date.UTC(2026, 11, 23, 18, 32, 0));
  assert.equal(winMidnight.startLocal, '2026-12-23T23:59');
  assert.equal(winMidnight.endLocal, '2026-12-24T23:59');
  assert.equal(winMidnight.spansYesterday, true);

  // 3. International Called number filtering (+230, 020230, <= 8 / < 10 digits ignored; >= 10 digits & duplicates counted)
  assert.equal(isCountableInternationalNumber('+23059301548'), false);
  assert.equal(isCountableInternationalNumber('02023059301548'), false);
  assert.equal(isCountableInternationalNumber('54772067'), false);
  assert.equal(isCountableInternationalNumber('8912'), false);
  assert.equal(isCountableInternationalNumber('+447911123456'), true);
  assert.equal(isCountableInternationalNumber('00447911123456'), true);
  assert.equal(isCountableInternationalNumber('919876543210'), true);

  const counted = countInternationalCalls([
    '+23059301548',
    '02023054772067',
    '54772067',
    '+447911123456',
    '919876543210',
    '+447911123456', // duplicate row must still count
  ]);
  assert.equal(counted.callsMade, 3);
  assert.deepEqual(counted.calledNumbers, ['+447911123456', '919876543210', '+447911123456']);

  // 4. Full Playwright portal verification flow across all 3 scenarios
  const portalPath = path.join(__dirname, '..', 'src', 'portalChecker.js');
  const realPortalReq = createRequire(portalPath);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    let scenario = 'no_ext';
    let lastFilterSubmitted = null;

    await page.route('https://portal.assertion.cloud/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname.includes('/session/signin')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `
            <input type="email" name="email" />
            <button type="button" onclick="document.getElementById('otpBox').style.display='block'">Sign In</button>
            <div id="otpBox" style="display:none">
              <input name="password" placeholder="Verification code" />
              <button type="button" onclick="window.location.href='/summary-report'">Verify Code</button>
            </div>
          `,
        });
      }
      if (u.pathname.includes('/incident-viewer')) {
        const rowsHtml = scenario === 'not_found'
          ? `<tr><td colspan="6">No data found</td></tr>`
          : `<tr>
              <td>42083907-0883-42ac-bd22-ca403cd66858</td>
              <td>Remote worker enumeration</td>
              <td>RESOLVED</td>
              <td>23-Dec-2026 18:06:56</td>
              <td>23-Dec-2026 17:34:36</td>
              <td><button type="button" onclick="document.getElementById('dlg').style.display='block'"><span class="material-icons">info</span></button></td>
            </tr>`;
        const extVal = scenario === 'no_ext' ? '' : '4007';
        return route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `
            <a href="/summary-report">Dashboard</a>
            <button type="button" onclick="document.getElementById('cal').style.display='block'">Select date range</button>
            <div id="cal" style="display:none" class="rdrCalendarWrapper">
              <button class="rdrStaticRange">Today</button>
              <button class="rdrDay"><span class="rdrDayNumber"><span>23</span></span></button>
              <button class="rdrDay"><span class="rdrDayNumber"><span>24</span></span></button>
              <button type="button" onclick="fetch('/api/getactiveSecurityIncidents').catch(()=>{});document.getElementById('cal').style.display='none'">Submit</button>
            </div>
            <table><tbody>${rowsHtml}</tbody></table>
            <div id="dlg" role="dialog" style="display:none">
              <span>Investigation Details</span>
              <span>Extension</span><span>${extVal}</span>
            </div>
          `,
        });
      }
      if (u.pathname.includes('/summary-report')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `
            <h3>Calls Screened</h3>
            <a href="/calls-screened?direction=IN"><div><span>11,038</span><span>Calls</span></div></a>
          `,
        });
      }
      if (u.pathname.includes('/calls-screened')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `
            <button role="tab" id="tabIn" aria-selected="true" onclick="this.setAttribute('aria-selected','true');document.getElementById('tabOut').setAttribute('aria-selected','false');window.__dir='IN'">INBOUND</button>
            <button role="tab" id="tabOut" aria-selected="false" onclick="this.setAttribute('aria-selected','true');document.getElementById('tabIn').setAttribute('aria-selected','false');window.__dir='OUT';fetch('/api/callScreenedTableStats').catch(()=>{})">OUTBOUND</button>
            <button type="button" onclick="document.getElementById('filterDlg').style.display='block'">Filter</button>
            <div id="filterDlg" role="dialog" style="display:none">
              <form onsubmit="event.preventDefault(); window.__applyFilter();">
                <div><p>Calling number</p><input id="fCaller" type="text" /></div>
                <div><p>Start time (Asia/Calcutta)</p><input id="fStart" type="datetime-local" value="2026-12-23T00:00" /></div>
                <div><p>End time (Asia/Calcutta)</p><input id="fEnd" type="datetime-local" value="2026-12-23T23:59" /></div>
                <button type="submit">Apply filter</button>
              </form>
            </div>
            <table>
              <thead><tr><th>Calling number</th><th>Called number</th><th>Defender Disposition</th></tr></thead>
              <tbody id="csBody"><tr><td>100</td><td>8912</td><td>ALLOWED</td></tr></tbody>
            </table>
            <button aria-label="Go to next page" id="nextPageBtn" disabled onclick="window.__loadPage2()">Next</button>
            <script>
              window.__dir = 'IN';
              window.__applyFilter = function() {
                window.__lastFilter = {
                  dir: window.__dir,
                  caller: document.getElementById('fCaller').value,
                  start: document.getElementById('fStart').value,
                  end: document.getElementById('fEnd').value,
                };
                document.getElementById('filterDlg').style.display = 'none';
                document.getElementById('csBody').innerHTML =
                  '<tr><td>4007</td><td>+23059301548</td><td>ALLOWED</td></tr>' +
                  '<tr><td>4007</td><td>02023054772067</td><td>BLOCKED</td></tr>' +
                  '<tr><td>4007</td><td>54772067</td><td>ALLOWED</td></tr>' +
                  '<tr><td>4007</td><td>+447911123456</td><td>BLOCKED</td></tr>';
                document.getElementById('nextPageBtn').disabled = false;
                fetch('/api/callScreenedTableStats').catch(()=>{});
              };
              window.__loadPage2 = function() {
                document.getElementById('csBody').innerHTML =
                  '<tr><td>4007</td><td>919876543210</td><td>ALLOWED</td></tr>' +
                  '<tr><td>4007</td><td>+447911123456</td><td>ALLOWED</td></tr>';
                document.getElementById('nextPageBtn').disabled = true;
                fetch('/api/callScreenedTableStats').catch(()=>{});
              };
            </script>
          `,
        });
      }
      return route.fulfill({ status: 200, body: 'ok' });
    });

    const pMocks = {
      './logger': new Proxy({}, { get: () => () => { } }),
      './config': {
        getSettings: () => ({
          clients: [{
            id: 'mt',
            name: 'MT',
            supported: true,
            config: {
              portalUrl: 'https://portal.assertion.cloud/session/signin',
              incidentViewerUrl: 'https://portal.assertion.cloud/incident-viewer',
              portalLoginEmail: 'poc_mt@assertion.cloud',
            },
          }],
        }),
      },
      './browserSession': {
        createIsolatedPortalContext: async () => ({
          newPage: async () => page,
          close: async () => { },
        }),
      },
      './emailMonitor': {
        requestOtpFromMailbox: async () => 'ab12cd',
      },
    };
    const pCtx = vm.createContext({
      require: (id) => pMocks[id] || realPortalReq(id),
      module: { exports: {} },
      exports: {},
      process, console, Date, Array, Set, Map, Promise, setTimeout, clearTimeout, URL,
    });
    pCtx.exports = pCtx.module.exports;
    vm.runInContext(fs.readFileSync(portalPath, 'utf8'), pCtx);
    const { verifyIncidentAndCountOutboundCalls } = pCtx.module.exports;

    // A) Blank extension -> confirms Event ID + (i) modal Extension is blank -> skips Calls Screened
    scenario = 'no_ext';
    const resNoExt = await verifyIncidentAndCountOutboundCalls({
      eventId: '42083907-0883-42ac-bd22-ca403cd66858',
      emailExtension: '',
      incidentCreatedAtMs: dec23Utc,
      portalEmail: 'poc_mt@assertion.cloud',
    });
    assert.equal(resNoExt.status, 'NO_EXTENSION');
    assert.equal(resNoExt.callsMade, 0);
    assert.deepEqual([...resNoExt.calledNumbers], []);

    // B) Not found on portal -> returns NOT_FOUND_ON_PORTAL
    scenario = 'not_found';
    const resNotFound = await verifyIncidentAndCountOutboundCalls({
      eventId: '42083907-0883-42ac-bd22-ca403cd66858',
      emailExtension: '4007',
      incidentCreatedAtMs: dec23Utc,
      portalEmail: 'poc_mt@assertion.cloud',
    });
    assert.equal(resNotFound.status, 'NOT_FOUND_ON_PORTAL');
    assert.equal(resNotFound.callsMade, null);

    // C) Extension present -> navigates Dashboard -> Calls Screened -> OUTBOUND -> Filter -> counts across pages
    scenario = 'has_ext';
    const resExt = await verifyIncidentAndCountOutboundCalls({
      eventId: '438bee69-5dcc-4601-b169-1f282f59d8be',
      emailExtension: '4007',
      incidentCreatedAtMs: dec23Utc,
      portalEmail: 'poc_mt@assertion.cloud',
    });
    // Note: in mock /incident-viewer row ID is 42083907..., so let's query with that Event ID + extension 4007
    const resExtMatched = await verifyIncidentAndCountOutboundCalls({
      eventId: '42083907-0883-42ac-bd22-ca403cd66858',
      emailExtension: '4007',
      incidentCreatedAtMs: dec23Utc,
      portalEmail: 'poc_mt@assertion.cloud',
    });
    lastFilterSubmitted = await page.evaluate(() => window.__lastFilter);
    assert.equal(resExt.status, 'NOT_FOUND_ON_PORTAL');
    assert.equal(resExtMatched.status, 'COMPLETED');
    assert.equal(lastFilterSubmitted.dir, 'OUT', 'Must click OUTBOUND before filtering');
    assert.equal(lastFilterSubmitted.caller, '4007');
    assert.equal(lastFilterSubmitted.start, '2026-12-23T18:05');
    assert.match(lastFilterSubmitted.end, /T23:59$/);
    assert.equal(resExtMatched.callsMade, 3);
    assert.deepEqual([...resExtMatched.calledNumbers], ['+447911123456', '919876543210', '+447911123456']);

    await context.close();
  } finally {
    await browser.close();
  }

  // 5. AutomationWorker executes call verification once per incident Event ID without re-triggering OnCall or changing Teams format
  const workerPath = path.join(__dirname, '..', 'src', 'server', 'automationWorker.js');
  const realWReq = createRequire(workerPath);
  let verifyCalls = 0;
  const triggeredAlarms = [];
  const statusUpdates = [];
  let currentBroadcasterStatus = { alarmActive: false, alarmReason: null };
  const wMocks = {
    '../logger': new Proxy({}, { get: () => () => { } }),
    '../networkMonitor': { isInternetAvailable: async () => true },
    '../alarmPlayer': { triggerFullAlarm: async () => { }, stopAlarm() { } },
    '../browserSession': { closeBrowser: async () => { }, setActiveSessionUser() { } },
    './broadcaster': {
      getStatus: () => currentBroadcasterStatus,
      updateStatus: (patch) => {
        currentBroadcasterStatus = { ...currentBroadcasterStatus, ...patch };
        statusUpdates.push(patch);
      },
      clearFrames() { },
    },
    '../portalChecker': {
      checkMultiplePortalIncidents: async () => [],
      verifyIncidentAndCountOutboundCalls: async ({ eventId, emailExtension }) => {
        verifyCalls += 1;
        return {
          portalEmail: 'poc_mt@assertion.cloud',
          status: 'COMPLETED',
          eventId,
          extension: emailExtension,
          callsMade: 2,
          calledNumbers: ['+447911123456', '919876543210'],
          startTimeIst: '2026-12-23T18:05',
          endTimeIst: '2026-12-23T23:59',
        };
      },
    },
    '../emailMonitor': {
      getEmailIncidentKeys: realWReq('../emailMonitor').getEmailIncidentKeys,
      checkMultipleIncidentEmails: async () => [{
        mailbox: 'status-monitor@assertion.cloud',
        ok: true,
        result: {
          mailbox: 'status-monitor@assertion.cloud',
          found: true,
          emails: [{
            convId: 'conv-call-1',
            subject: 'Active Security Incident Detected until 12-30-2026 12:36:59',
            receivedMs: Date.now() - 60000,
            reportRows: [{
              eventId: '438bee69-5dcc-4601-b169-1f282f59d8be',
              extension: '4007',
              incidentCreatedAtRaw: new Date(Date.now() - 60000).toUTCString(),
              incidentCreatedAtMs: Date.now() - 60000,
            }],
          }],
          coverage: { start: Date.now() - 180000, end: Date.now() },
        },
      }],
    },
    '../teamsNotifier': {
      formatStatusMessage: realWReq('../teamsNotifier').formatStatusMessage,
      sendTeamsMessages: async () => true,
    },
    '../config': {
      getSettings: () => ({
        clients: [{
          id: 'mt',
          name: 'MT',
          supported: true,
          config: {
            monitoredEmail: 'status-monitor@assertion.cloud',
            portalLoginEmail: 'poc_mt@assertion.cloud',
            portalUrl: 'https://portal.assertion.cloud/session/signin',
            incidentViewerUrl: 'https://portal.assertion.cloud/incident-viewer',
            emailCheckIntervalMinutes: 2,
            portalCheckIntervalMinutes: 5,
          },
        }],
      }),
      getClientById: () => null,
      normalizeClientSelection: realWReq('../config').normalizeClientSelection,
    },
  };
  const wCtx = vm.createContext({
    require: (id) => wMocks[id] || realWReq(id),
    module: { exports: {} },
    exports: {},
    process, console, Date, Array, Set, Map, Promise, setTimeout, clearTimeout,
  });
  wCtx.exports = wCtx.module.exports;
  vm.runInContext(fs.readFileSync(workerPath, 'utf8'), wCtx);
  const w = new wCtx.module.exports.AutomationWorker();
  w.running = true;
  w.runId = 1;
  w.selection = realWReq('../config').normalizeClientSelection(['mt'], wMocks['../config'].getSettings());
  w.clientIdByMonitoredEmail.set('status-monitor@assertion.cloud', 'mt');
  w.triggerAlarm = async (reason, opts = {}) => {
    triggeredAlarms.push({ reason, opts });
    currentBroadcasterStatus = { ...currentBroadcasterStatus, alarmActive: true, alarmReason: reason };
  };

  await w.runEmailCheck(1);
  assert.match(currentBroadcasterStatus.alarmReason, /2 international call\(s\) made/);
  assert.match(currentBroadcasterStatus.alarmReason, /\+447911123456, 919876543210/);

  // Repeat scan for same incident Event ID (even if alertedEmails cleared) must NOT re-run portal call check
  w.alertedEmails.clear();
  await w.runEmailCheck(1);

  assert.equal(verifyCalls, 1, 'Portal call verification must run strictly once per incident Event ID');
  assert.equal(w.incidentCallReports.length, 1);
  assert.equal(w.incidentCallReports[0].callsMade, 2);
  assert.deepEqual([...w.incidentCallReports[0].calledNumbers], ['+447911123456', '919876543210']);

  // 6. Verify Duty Engineer UI renders Incident Outbound Call Analysis section & called number chips
  const uiBrowser = await chromium.launch();
  try {
    const uiPage = await uiBrowser.newPage();
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
    const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'));
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));
    await uiPage.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
      if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
      if (u.includes('/api/auth/me')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 2, username: 'eng1', name: 'Eng 1', role: 'DUTY_ENGINEER', totpEnabled: true, microsoftConnected: true, alarmVolumePercent: 45 } }) });
      }
      if (u.includes('/api/status')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'RUNNING', activeEngineer: { id: 2, username: 'eng1', name: 'Eng 1' }, incidentCallReports: [] } }) });
      }
      if (u.includes('/api/stream')) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: ': ok\n\n' });
      }
      if (u.includes('/api/')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [], settings: { clients: [] }, roster: { days: [], slots: [] } }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
    });
    await uiPage.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake-eng'));
    await uiPage.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });
    assert.equal(await uiPage.isVisible('#incidentCallAnalysisSection'), false);

    await uiPage.evaluate((reports) => {
      applyStatus({ state: 'RUNNING', activeEngineer: { id: 2, username: 'eng1', name: 'Eng 1' }, incidentCallReports: reports });
    }, w.incidentCallReports);

    assert.equal(await uiPage.isVisible('#incidentCallAnalysisSection'), true);
    const chips = await uiPage.locator('.call-number-chip').allTextContents();
    assert.deepEqual(chips, ['+447911123456', '919876543210']);
  } finally {
    await uiBrowser.close();
  }
});

test('UI self-destruct triggers and /api/system/destroy endpoint are completely removed while Info popup still works', async () => {
  const { chromium } = require('playwright');
  const db = getDb();
  const adminRow = db.getUserByUsername('admin');
  const adminTotp = (adminRow && adminRow.totp_enabled && adminRow.totp_secret) ? generateTotp(adminRow.totp_secret) : undefined;
  const adminLogin = await simulateRequest('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'Admin@123', totpCode: adminTotp },
  });
  const adminToken = adminLogin.body.token;

  const destroyAdminRes = await simulateRequest('/api/system/destroy', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(destroyAdminRes.status, 404);

  const destroyKeyRes = await simulateRequest('/api/system/destroy', {
    method: 'POST',
    body: { recoveryKey: 'anything' },
  });
  assert.equal(destroyKeyRes.status, 404);

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
  const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'));
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let destroyRequests = 0;
    await page.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
      if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
      if (u.includes('/api/system/destroy')) {
        destroyRequests += 1;
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Route not found' }) });
      }
      if (u.includes('/api/auth/me')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 1, username: 'admin', name: 'Admin', role: 'ADMIN', totpEnabled: true }, versionInfo: { version: '2.4', label: 'v2.4' } }) });
      }
      if (u.includes('/api/status')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'IDLE', activeEngineer: null } }) });
      }
      if (u.includes('/api/')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [], settings: { clients: [] }, roster: { days: [], slots: [] }, audits: [] }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
    });

    // 1. Login page 31-click on Watch Desk badge does nothing destructive and no recovery modal exists
    await page.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });
    assert.equal(await page.locator('#loginRecoveryModal').count(), 0);
    const badgeBox = await page.locator('#loginLogoBadge').boundingBox();
    for (let i = 0; i < 35; i++) {
      await page.mouse.click(badgeBox.x + badgeBox.width / 2, badgeBox.y + badgeBox.height / 2);
    }
    assert.equal(destroyRequests, 0);
    assert.equal(await page.isVisible('#loginModal'), true);

    // 2. Admin 25-click on Info button opens normal Info modal without logout or destroy request
    await page.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake-admin'));
    await page.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });
    const infoBox = await page.locator('#appInfoBtn').boundingBox();
    for (let i = 0; i < 25; i++) {
      await page.mouse.click(infoBox.x + infoBox.width / 2, infoBox.y + infoBox.height / 2);
    }
    assert.equal(destroyRequests, 0);
    assert.equal(await page.isVisible('#appInfoModal'), true);
    assert.equal(Boolean(await page.evaluate(() => localStorage.getItem('incident_auth_token'))), true);
    await page.close();
  } finally {
    await browser.close();
  }
});

test('Backup Engineer role, legacy DB migration, mandatory reassignment reason, and mid-shift takeover', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const legacyDbPath = path.join(os.tmpdir(), `watch-desk-legacy-${Date.now()}.db`);
  try {
    // 1. Create a legacy DB lacking BACKUP_ENGINEER in CHECK constraint and lacking is_backup
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('ADMIN', 'DUTY_ENGINEER')),
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      INSERT INTO users (username, name, email, role, password_hash, password_salt, active, created_at)
      VALUES ('admin', 'Admin', 'admin@test.com', 'ADMIN', 'h', 's', 1, '2026-01-01T00:00:00Z');
    `);
    rawDb.close();

    const migratedDb = new AutomationDb(legacyDbPath);
    const backupId = migratedDb.createUser('backup_only', 'Backup Bob', 'bob@test.com', 'BACKUP_ENGINEER', 'Backup@123', 0, '', 45, false);
    const backupUser = migratedDb.getUserById(backupId);
    assert.equal(backupUser.role, 'BACKUP_ENGINEER');
    assert.equal(backupUser.is_backup, 1);

    const adminUser = migratedDb.getUserByUsername('admin');
    migratedDb.updateUser(adminUser.id, { isBackup: true });
    assert.equal(migratedDb.getUserById(adminUser.id).is_backup, 0, 'Admin cannot be made Backup Engineer');
    migratedDb.close();
  } finally {
    try { fs.unlinkSync(legacyDbPath); } catch (_) { }
  }

  // 2. Full API + Handover flow on shared test DB
  const db = getDb();
  const { getHandoverManager } = require('../src/server/handoverManager');
  const hm = getHandoverManager();
  const origStart = hm.onStartAutomation;
  const origStop = hm.onStopAutomation;
  let stopCount = 0;
  hm.setAutomationHooks({ start: () => { }, stop: async () => { stopCount += 1; } });

  const admin = db.getUserByUsername('admin');
  const adminToken = createToken({ id: admin.id, username: admin.username, name: admin.name, role: 'ADMIN' }, 3600);
  const eng1 = makeEngineerReady(db, 'engineer1');
  const eng2 = makeEngineerReady(db, 'engineer2');

  let backupOnlyId = null;
  const { cur } = assignSlotPair(db, eng1.id, eng2.id);

  try {
    // Create standalone Backup Engineer + mark engineer2 as Duty + Backup
    const createRes = await simulateRequest('/api/users', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        username: 'backup1',
        name: 'Sam Backup',
        email: 'sam@assertion.cloud',
        role: 'BACKUP_ENGINEER',
        password: 'TempBackup123',
      },
    });
    assert.equal(createRes.status, 201);
    backupOnlyId = createRes.body.id;

    const toggleBackupRes = await simulateRequest(`/api/users/${eng2.id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { isBackup: true },
    });
    assert.equal(toggleBackupRes.status, 200);
    assert.equal(toggleBackupRes.body.user.is_backup, true);

    // Standalone Backup Engineer cannot be scheduled on recurring weekly template
    const tplRes = await simulateRequest('/api/roster/slot', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        dayOfWeek: cur.dayOfWeek,
        startTime: cur.startTime,
        userId: backupOnlyId,
        scope: 'template',
      },
    });
    assert.equal(tplRes.status, 400);
    assert.match(tplRes.body.error, /Standalone Backup Engineers/i);

    // Replacing an assigned Duty Engineer on a date WITHOUT a reason must be rejected
    const noReasonRes = await simulateRequest('/api/roster/slot', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        shiftDate: cur.shiftDate,
        startTime: cur.startTime,
        userId: backupOnlyId,
        scope: 'date',
        reason: '',
      },
    });
    assert.equal(noReasonRes.status, 400);
    assert.match(noReasonRes.body.error, /reason is required/i);

    // Engineer 1 starts shift, then becomes unavailable mid-shift -> Admin reassigns live slot to Backup Engineer
    hm.now = () => cur.slotStartMs + 2 * 60000;
    hm.startShift(eng1);
    assert.equal(hm.getActiveSession().dutyEngineer.id, eng1.id);

    const readyBackup = makeEngineerReady(db, 'backup1');
    const reassignRes = await simulateRequest('/api/roster/slot', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        shiftDate: cur.shiftDate,
        startTime: cur.startTime,
        userId: readyBackup.id,
        scope: 'date',
        reason: 'Medical emergency mid-shift',
      },
    });
    assert.equal(reassignRes.status, 200);
    assert.equal(hm.getActiveSession(), null, 'Previous running shift must stop cleanly on live reassignment');
    assert.ok(stopCount >= 1);

    const updatedSlot = reassignRes.body.roster.slots.find(
      (s) => s.shiftDate === cur.shiftDate && s.startTime === cur.startTime
    );
    assert.equal(updatedSlot.userId, readyBackup.id);
    assert.equal(updatedSlot.isOverride, true);
    assert.equal(updatedSlot.isBackupAssignment, true);
    assert.equal(updatedSlot.reason, 'Medical emergency mid-shift');

    // Backup Engineer can now start the shift even past the 5-minute :05 grace window
    hm.now = () => cur.slotStartMs + 20 * 60000;
    const backupToken = createToken({ id: readyBackup.id, username: readyBackup.username, name: readyBackup.name, role: 'BACKUP_ENGINEER' }, 3600);
    const startRes = await simulateRequest('/api/shift/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${backupToken}` },
      body: { mode: 'roster_slot', selectedClients: ['mt'] },
    });
    assert.equal(startRes.status, 200);
    assert.equal(hm.getActiveSession().dutyEngineer.id, readyBackup.id);

    await hm.stopShift(readyBackup, 'Test cleanup');

    // Existing Duty Engineer assigned as Backup Engineer (eng2) can also replace a scheduled engineer with reason and start
    const dutyBackupReassignRes = await simulateRequest('/api/roster/slot', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        shiftDate: cur.shiftDate,
        startTime: cur.startTime,
        userId: eng2.id,
        scope: 'date',
        reason: 'Backup coverage by existing Duty Engineer',
      },
    });
    assert.equal(dutyBackupReassignRes.status, 200);
    const dutyBackupSlot = dutyBackupReassignRes.body.roster.slots.find(
      (s) => s.shiftDate === cur.shiftDate && s.startTime === cur.startTime
    );
    assert.equal(dutyBackupSlot.userId, eng2.id);
    assert.equal(dutyBackupSlot.isOverride, true);
    assert.equal(dutyBackupSlot.isBackupAssignment, true);
    assert.equal(dutyBackupSlot.reason, 'Backup coverage by existing Duty Engineer');
    const eng2Token = createToken({ id: eng2.id, username: eng2.username, name: eng2.name, role: 'DUTY_ENGINEER' }, 3600);
    const eng2StartRes = await simulateRequest('/api/shift/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${eng2Token}` },
      body: { mode: 'roster_slot', selectedClients: ['mt'] },
    });
    assert.equal(eng2StartRes.status, 200);
    assert.equal(hm.getActiveSession().dutyEngineer.id, eng2.id);
    await hm.stopShift(eng2, 'Test cleanup');
  } finally {
    db.clearRosterOverride(cur.shiftDate, cur.startTime);
    db.updateUser(eng2.id, { isBackup: false });
    if (backupOnlyId) {
      db.permanentlyDeleteUser(backupOnlyId);
    }
    hm.now = () => Date.now();
    hm.setAutomationHooks({ start: origStart, stop: origStop });
  }
});

test('AI settings masking, OpenRouter 2-week roster clarification, preview fairness, and UI gating', async () => {
  const { setAiHttpPost } = require('../src/server/aiRoster');
  const { chromium } = require('playwright');
  const db = getDb();
  const admin = db.getUserByUsername('admin');
  const eng1 = db.getUserByUsername('engineer1');
  const eng2 = db.getUserByUsername('engineer2');
  const adminToken = createToken({ id: admin.id, username: admin.username, name: admin.name, role: 'ADMIN' }, 3600);

  // Create a standalone backup engineer to verify they are excluded from normal AI scheduling pool
  const backupOnlyId = db.createUser('ai_backup_excl', 'Backup Excluded', 'bexcl@test.com', 'BACKUP_ENGINEER', 'Backup@123', 0);

  try {
    // Clear any existing AI key
    await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { clearAiApiKey: true },
    });

    const settingsBefore = await simulateRequest('/api/settings', {
      method: 'GET',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(settingsBefore.status, 200);
    assert.equal(settingsBefore.body.settings.aiApiKeyConfigured, false);
    assert.equal(settingsBefore.body.settings.aiApiKey, undefined);

    // Generating without API key must fail
    const noKeyRes = await simulateRequest('/api/roster/ai-generate', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { prompt: 'Make a fair roster' },
    });
    assert.equal(noKeyRes.status, 400);
    assert.match(noKeyRes.body.error, /API key is not configured/i);

    // Save OpenRouter API key and verify masking
    const saveKeyRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { aiApiKey: 'sk-or-v1-test_secret_123' },
    });
    assert.equal(saveKeyRes.status, 200);
    assert.equal(saveKeyRes.body.settings.aiApiKeyConfigured, true);
    assert.equal(saveKeyRes.body.settings.aiApiKey, undefined);

    const capturedCalls = [];
    setAiHttpPost(async (url, data, cfg) => {
      capturedCalls.push({ url, data, auth: cfg?.headers?.Authorization, headers: cfg?.headers });
      const userText = data?.messages?.[1]?.content || '';
      if (userText.includes('Respond with {"ok": true}')) {
        // Simulate OpenRouter upstream rejecting response_format once to exercise fallback retry
        if (url.includes('openrouter.ai') && data?.response_format) {
          const err = new Error('Provider returned error');
          err.response = { status: 400, data: { error: { message: 'response_format is not supported by this model' } } };
          throw err;
        }
        return { data: { choices: [{ message: { content: '{"ok": true}' } }] } };
      }
      if (!userText.includes('Admin Availability Clarification Answer') && !userText.includes('confirmed everyone is available')) {
        return {
          data: {
            choices: [{
              message: {
                content: JSON.stringify({
                  status: 'needs_clarification',
                  message: `Please specify who is unavailable and when among: ${eng1.name}, ${eng2.name}.`,
                }),
              },
            }],
          },
        };
      }
      // Build a balanced 42-slot schedule across Current Week + Next Week
      const dateLines = userText.match(/\d{4}-\d{2}-\d{2} \([^)]+\)/g) || [];
      const dates = dateLines.map((l) => l.slice(0, 10));
      const slots = ['12:00', '20:00', '04:00'];
      const assignments = [];
      let idx = 0;
      for (const d of dates) {
        for (const s of slots) {
          assignments.push({ shiftDate: d, startTime: s, userId: idx % 2 === 0 ? eng1.id : eng2.id });
          idx += 1;
        }
      }
      return {
        data: {
          choices: [{
            message: {
              content: JSON.stringify({
                status: 'ready',
                summary: 'Balanced 21 shifts each across 2 weeks with zero consecutive overlaps.',
                warnings: [],
                assignments,
              }),
            },
          }],
        },
      };
    });

    const testAiRes = await simulateRequest('/api/settings/test-ai', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {},
    });
    assert.equal(testAiRes.status, 200);
    assert.equal(testAiRes.body.provider, 'openrouter');
    assert.equal(testAiRes.body.model, 'openrouter/free');
    assert.equal(capturedCalls.length, 2);
    assert.equal(capturedCalls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(capturedCalls[0].auth, 'Bearer sk-or-v1-test_secret_123');
    assert.equal(capturedCalls[0].headers['X-Title'], 'Watch Desk');
    assert.ok(capturedCalls[0].headers['HTTP-Referer']);
    assert.ok(capturedCalls[0].data.response_format);
    assert.equal(capturedCalls[1].data.response_format, undefined);

    // Step 1: Prompt without availability triggers clarification listing Duty Engineers (excluding standalone backup)
    const clarifyRes = await simulateRequest('/api/roster/ai-generate', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { prompt: 'Make a fair roster with no overlap', weekStart: '2026-12-28' },
    });
    assert.equal(clarifyRes.status, 200);
    assert.equal(clarifyRes.body.status, 'needs_clarification');
    assert.ok(clarifyRes.body.engineers.some((e) => e.id === eng1.id));
    assert.ok(clarifyRes.body.engineers.some((e) => e.id === eng2.id));
    assert.equal(clarifyRes.body.engineers.some((e) => e.id === backupOnlyId), false);

    // Step 2: Answering clarification generates both Current Week & Next Week (42 slots)
    const previewRes = await simulateRequest('/api/roster/ai-generate', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        prompt: 'Make a fair roster with no overlap',
        answers: 'Everyone is available',
        weekStart: '2026-12-28',
      },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.status, 'ready');
    assert.equal(previewRes.body.assignments.length, 42);
    assert.equal(previewRes.body.currentWeek.days.length, 7);
    assert.equal(previewRes.body.nextWeek.days.length, 7);
    assert.deepEqual(previewRes.body.warnings, []);
    assert.equal(previewRes.body.fairness.find((f) => f.userId === eng1.id).totalCount, 21);
    assert.equal(previewRes.body.fairness.find((f) => f.userId === eng2.id).totalCount, 21);

    // Step 3: Compact rules response (fast OpenRouter rule extraction + deterministic overlap-free solver)
    setAiHttpPost(async (url, data) => {
      assert.equal(data.provider?.sort, 'latency');
      assert.equal(data.reasoning?.exclude, true);
      return {
        data: {
          choices: [{
            message: {
              content: JSON.stringify({
                status: 'ready',
                summary: `${eng1.name} blocked on Wednesdays; fair non-consecutive roster built.`,
                warnings: [],
                rules: {
                  unavailable: [{ userId: eng1.id, daysOfWeek: ['Wednesday'] }],
                },
              }),
            },
          }],
        },
      };
    });
    const eng3Id = db.createUser('ai_eng3_rule', 'Sam Patel', 'sam@test.com', 'DUTY_ENGINEER', 'Sam@1234', 0);
    try {
      const rulesRes = await simulateRequest('/api/roster/ai-generate', {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: { prompt: `${eng1.username} not available on wed`, weekStart: '2026-12-28' },
      });
      assert.equal(rulesRes.status, 200);
      assert.equal(rulesRes.body.status, 'ready');
      assert.equal(rulesRes.body.assignments.length, 42);
      assert.deepEqual(rulesRes.body.warnings, []);
      const wedEng1 = rulesRes.body.assignments.filter((a) => a.dayName === 'Wednesday' && a.userId === eng1.id);
      assert.equal(wedEng1.length, 0, 'Blocked engineer must have 0 assignments on Wednesdays');
      for (let i = 1; i < rulesRes.body.assignments.length; i++) {
        assert.notEqual(
          rulesRes.body.assignments[i].userId,
          rulesRes.body.assignments[i - 1].userId,
          'Solver must prevent back-to-back consecutive shifts',
        );
      }
    } finally {
      db.permanentlyDeleteUser(eng3Id);
    }

    // Verify submitted prompt + follow-up answers are persisted cleanly (Step 1 coalesced into Step 2)
    assert.ok(Array.isArray(previewRes.body.prompts));
    const promptsRes = await simulateRequest('/api/roster/ai-prompts', {
      method: 'GET',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(promptsRes.status, 200);
    assert.equal(promptsRes.body.prompts.length >= 2, true);
    assert.equal(promptsRes.body.prompts[0].prompt, `${eng1.username} not available on wed`);
    assert.equal(promptsRes.body.prompts[1].prompt, 'Make a fair roster with no overlap');
    assert.equal(promptsRes.body.prompts[1].answers, 'Everyone is available');
    assert.equal(promptsRes.body.prompts[1].status, 'ready');

    // UI check: Create with AI disabled when key missing, enabled when configured, and stored prompts viewable/loadable
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
    const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'));
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      let aiConfiguredFlag = false;
      const storedPromptsMock = [
        {
          id: 99,
          prompt: 'Priya off Wednesday, balance 8h shifts',
          answers: 'Alex ok for night shift',
          weekStart: '2026-12-28',
          status: 'ready',
          createdByName: 'Admin',
          createdAt: '2026-12-29T04:55:00.000Z',
        },
      ];
      await page.route('**/*', async (route) => {
        const u = route.request().url();
        if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
        if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
        if (u.includes('/api/auth/me')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 1, username: 'admin', name: 'Admin', role: 'ADMIN', totpEnabled: true }, versionInfo: { version: '2.3', label: 'v2.3' } }) });
        }
        if (u.includes('/api/settings')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: { clients: [], aiProvider: 'openrouter', aiModel: 'openrouter/free', aiApiKeyConfigured: aiConfiguredFlag } }) });
        }
        if (u.includes('/api/roster/ai-prompts')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ prompts: storedPromptsMock }) });
        }
        if (u.includes('/api/status')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'IDLE', activeEngineer: null } }) });
        }
        if (u.includes('/api/')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [], roster: { weekStart: '2026-12-28', weekEnd: '2027-01-04', days: [], slots: [] }, audits: [] }) });
        }
        return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
      });
      await page.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake-admin'));
      await page.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });
      await page.click('[data-tab="scheduleTab"]');
      assert.equal(await page.isDisabled('#schedCreateAiBtn'), true);

      aiConfiguredFlag = true;
      await page.click('[data-tab="settingsTab"]');
      await page.click('[data-settings-view="aiConfig"]');
      await page.waitForSelector('#settingsViewAiConfig:not(.hidden)');
      assert.equal(await page.locator('#settingAiProvider').count(), 0);
      assert.equal(await page.locator('#settingAiModel').count(), 0);
      assert.equal(await page.locator('#settingAiApiKey').count(), 1);
      await page.click('[data-tab="scheduleTab"]');
      assert.equal(await page.isDisabled('#schedCreateAiBtn'), false);

      // Open Create with AI modal and confirm stored prompts are visible & loadable
      await page.click('#schedCreateAiBtn');
      await page.waitForSelector('#aiRosterModal:not(.hidden)');
      assert.equal(await page.textContent('#aiSavedPromptsCount'), '1');
      const savedText = await page.textContent('#aiSavedPromptsList');
      assert.match(savedText, /Priya off Wednesday, balance 8h shifts/);
      assert.match(savedText, /Alex ok for night shift/);
      await page.click('#aiSavedPromptsList button');
      assert.equal(await page.inputValue('#aiRosterPromptInput'), 'Priya off Wednesday, balance 8h shifts');
      assert.equal(await page.inputValue('#aiClarificationAnswerInput'), 'Alex ok for night shift');
      await page.close();
    } finally {
      await browser.close();
    }
  } finally {
    setAiHttpPost(null);
    db.updateSettings({ aiApiKey: '' }, admin.id);
    db.permanentlyDeleteUser(backupOnlyId);
  }
});

test('patch.sh restart auto-resumes active RUNNING shift and appends to existing shift log', async () => {
  const { ShiftLogStore, getEngineerFolderName } = require('../src/shiftLogStore');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-patch-resume-'));
  const tmpDbPath = path.join(tmpDir, 'automation.db');
  const tmpLogsDir = path.join(tmpDir, 'Logs');
  const tmpMarker = path.join(tmpDir, '.patch-resume');
  const prevMarkerEnv = process.env.PATCH_RESUME_FILE;
  process.env.PATCH_RESUME_FILE = tmpMarker;

  try {
    const db1 = new AutomationDb(tmpDbPath);
    const logStore1 = new ShiftLogStore(tmpLogsDir);
    const eng1 = makeEngineerReady(db1, 'engineer1');
    const eng2 = db1.getUserByUsername('engineer2');
    const { cur } = assignSlotPair(db1, eng1.id, eng2.id);

    const hm1 = new HandoverManager(db1, logStore1);
    hm1.setAutomationHooks({ start: () => { }, stop: async () => { } });
    hm1.now = () => cur.slotStartMs + 2 * 60000;
    const session1 = hm1.startShift(eng1, { selectedClients: ['mt'] });
    const origExecId = session1.executionId;

    const engFolder = path.join(tmpLogsDir, getEngineerFolderName(eng1));
    const filesBefore = fs.readdirSync(engFolder).filter((f) => f.endsWith('.log'));
    assert.equal(filesBefore.length, 1);
    const origLogPath = path.join(engFolder, filesBefore[0]);

    // Simulate patch.sh writing .patch-resume and stopping the service cleanly
    fs.writeFileSync(tmpMarker, 'v2.3\n', 'utf8');
    logStore1.pauseShiftLogForPatch(Date.now(), 'v2.3');
    hm1.clearTimers();
    db1.close();

    // Simulate service starting back up on new patched version
    const db2 = new AutomationDb(tmpDbPath);
    const rowPreserved = db2.db.prepare('SELECT status, selected_clients, planned_end_at, log_file_path FROM shift_executions WHERE id = ?').all(origExecId)[0];
    assert.equal(rowPreserved.status, 'RUNNING', 'RUNNING shift must not be halted when .patch-resume marker is present');
    assert.equal(rowPreserved.selected_clients, '["mt"]');
    assert.equal(rowPreserved.log_file_path, origLogPath);

    const logStore2 = new ShiftLogStore(tmpLogsDir);
    const hm2 = new HandoverManager(db2, logStore2);
    const resumedStarts = [];
    hm2.setAutomationHooks({
      start: (opts) => resumedStarts.push(opts),
      stop: async () => { },
    });
    hm2.now = () => cur.slotStartMs + 3 * 60000;

    const resumeRes = hm2.resumeFromPatchUpdate({ patchMarkerPath: tmpMarker });
    assert.equal(resumeRes.resumed, true);
    assert.equal(fs.existsSync(tmpMarker), false, 'One-shot .patch-resume marker must be removed on boot');
    assert.equal(hm2.getActiveSession().executionId, origExecId);
    assert.deepEqual(hm2.getActiveSession().selectedClients, ['mt']);
    assert.equal(resumedStarts.length, 1);
    assert.equal(resumedStarts[0].dutyEngineer.id, eng1.id);
    assert.equal(resumedStarts[0].endTime, cur.slotEndMs);

    // Log must append to the exact same file (no second log file created)
    const filesAfter = fs.readdirSync(engFolder).filter((f) => f.endsWith('.log'));
    assert.equal(filesAfter.length, 1);
    const logContent = fs.readFileSync(origLogPath, 'utf8');
    assert.match(logContent, /\[PATCH\] Watch Desk stopping for in-place update \(v2\.3\)/);
    assert.match(logContent, /\[PATCH\] Watch Desk updated to v2\.3 — Shift auto-resumed/);
    assert.match(logContent, /SHIFT AUTO-RESUMED AFTER PATCH/);

    const audits = db2.getRecentAudits(10);
    assert.ok(audits.some((a) => a.action === 'SHIFT_RESUMED_AFTER_PATCH'));

    // Test expired shift edge case: if shift boundary already passed during patch, mark COMPLETED and do not resume
    hm2.clearTimers();
    db2.close();
    fs.writeFileSync(tmpMarker, 'v2.3\n', 'utf8');
    const db3 = new AutomationDb(tmpDbPath);
    const hm3 = new HandoverManager(db3, new ShiftLogStore(tmpLogsDir));
    const expiredStarts = [];
    hm3.setAutomationHooks({ start: (o) => expiredStarts.push(o), stop: async () => { } });
    hm3.now = () => cur.slotEndMs + 60000;
    const expiredRes = hm3.resumeFromPatchUpdate({ patchMarkerPath: tmpMarker });
    assert.equal(expiredRes.resumed, false);
    assert.equal(expiredRes.reason, 'shift_ended');
    assert.equal(expiredStarts.length, 0);
    const finalRow = db3.db.prepare('SELECT status FROM shift_executions WHERE id = ?').all(origExecId)[0];
    assert.equal(finalRow.status, 'COMPLETED');
    db3.close();
  } finally {
    if (prevMarkerEnv === undefined) delete process.env.PATCH_RESUME_FILE;
    else process.env.PATCH_RESUME_FILE = prevMarkerEnv;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { }
  }
});

test('24-hour Incident Outbound Call Analysis persistence, IST Created At conversion, pruning, and branding', async () => {
  const { chromium } = require('playwright');
  const { parseEmailIncidentCreatedAtMs } = require('../src/emailMonitor');

  // Verify GMT and IST string parsing into UTC epoch ms
  const gmtMs = parseEmailIncidentCreatedAtMs('Wed Dec 30 2026 06:30:00 GMT+0000');
  const istMs = parseEmailIncidentCreatedAtMs('Wed Dec 30 2026 12:00:00 IST');
  assert.equal(gmtMs, Date.UTC(2026, 11, 30, 6, 30, 0));
  assert.equal(istMs, gmtMs);

  const tmpDbPath = path.join(os.tmpdir(), `wd-call-24h-${Date.now()}.db`);
  const testDb = new AutomationDb(tmpDbPath);
  const nowMs = Date.UTC(2026, 11, 30, 10, 0, 0);
  try {
    // 23h old -> kept; 25h old -> pruned
    testDb.saveIncidentCallReport({
      id: 'rep-23h',
      clientName: 'MT',
      eventId: 'evt-recent-23h',
      extension: '4007',
      status: 'COMPLETED',
      callsMade: 2,
      calledNumbers: ['+447911123456', '919876543210'],
      incidentCreatedAtMs: nowMs - 23 * 3600000,
      incidentCreatedAtRaw: 'Tue Dec 29 2026 11:00:00 GMT+0000',
      summary: 'Recent incident',
      checkedAt: new Date(nowMs - 23 * 3600000).toISOString(),
    }, 24, nowMs);

    testDb.saveIncidentCallReport({
      id: 'rep-25h',
      clientName: 'MT',
      eventId: 'evt-expired-25h',
      extension: '4008',
      status: 'COMPLETED',
      callsMade: 1,
      calledNumbers: ['+14155551234'],
      incidentCreatedAtMs: nowMs - 25 * 3600000,
      incidentCreatedAtRaw: 'Tue Dec 29 2026 09:00:00 GMT+0000',
      summary: 'Expired incident',
      checkedAt: new Date(nowMs - 25 * 3600000).toISOString(),
    }, 24, nowMs);

    const activeReports = testDb.getRecentIncidentCallReports(24, nowMs);
    assert.equal(activeReports.length, 1);
    assert.equal(activeReports[0].eventId, 'evt-recent-23h');

    // UI verification: branding + Created At (IST) header + client-side 24h filtering
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(indexHtml, /24\/7 Incident &amp; Tickets Monitoring/);
    assert.match(indexHtml, /<th>Created At \(IST\)<\/th>/);
    const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'));
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.route('**/*', async (route) => {
        const u = route.request().url();
        if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
        if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
        if (u.includes('/api/auth/me')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 2, username: 'eng1', name: 'Eng 1', role: 'DUTY_ENGINEER', totpEnabled: true, microsoftConnected: true, alarmVolumePercent: 45 } }) });
        }
        if (u.includes('/api/status')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'IDLE', activeEngineer: null, incidentCallReports: [] } }) });
        }
        if (u.includes('/api/stream')) {
          return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: ': ok\n\n' });
        }
        if (u.includes('/api/tickets')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tickets: [], unseenCount: 0, unseenTickets: [] }) });
        }
        if (u.includes('/api/')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [], settings: { clients: [] }, roster: { days: [], slots: [] } }) });
        }
        return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
      });
      await page.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake-eng'));
      await page.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });

      const brandText = (await page.textContent('.telemetry-brand')).replace(/\s+/g, ' ').trim();
      assert.equal(brandText, 'WATCH DESK 24/7 Incident & Tickets Monitoring');

      const recentCreated = Date.now() - 2 * 3600000;
      const expiredCreated = Date.now() - 26 * 3600000;
      await page.evaluate(({ recentCreated, expiredCreated }) => {
        applyStatus({
          state: 'IDLE',
          activeEngineer: null,
          incidentCallReports: [
            { id: 'r1', eventId: 'evt-2h', extension: '4007', status: 'COMPLETED', callsMade: 1, calledNumbers: ['+447911123456'], incidentCreatedAtMs: recentCreated, summary: 'Within 24h' },
            { id: 'r2', eventId: 'evt-26h', extension: '4008', status: 'COMPLETED', callsMade: 1, calledNumbers: ['+14155551234'], incidentCreatedAtMs: expiredCreated, summary: 'Older than 24h' },
          ],
        });
      }, { recentCreated, expiredCreated });

      const rowsText = await page.textContent('#incidentCallReportsBody');
      assert.match(rowsText, /evt-2h/);
      assert.doesNotMatch(rowsText, /evt-26h/);
      await page.close();
    } finally {
      await browser.close();
    }
  } finally {
    testDb.close();
    try { fs.unlinkSync(tmpDbPath); } catch (_) { }
  }
});

function buildMinimalZipDocx(documentXml) {
  const zlib = require('node:zlib');
  const fileNameBuf = Buffer.from('word/document.xml', 'utf8');
  const rawBuf = Buffer.from(documentXml, 'utf8');
  const compBuf = zlib.deflateRawSync(rawBuf);

  const localHeader = Buffer.alloc(30 + fileNameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(0, 14);
  localHeader.writeUInt32LE(compBuf.length, 18);
  localHeader.writeUInt32LE(rawBuf.length, 22);
  localHeader.writeUInt16LE(fileNameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  fileNameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compBuf.length;
  const cdHeader = Buffer.alloc(46 + fileNameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0, 8);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt16LE(0, 12);
  cdHeader.writeUInt16LE(0, 14);
  cdHeader.writeUInt32LE(0, 16);
  cdHeader.writeUInt32LE(compBuf.length, 20);
  cdHeader.writeUInt32LE(rawBuf.length, 24);
  cdHeader.writeUInt16LE(fileNameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt16LE(0, 34);
  cdHeader.writeUInt16LE(0, 36);
  cdHeader.writeUInt32LE(0, 38);
  cdHeader.writeUInt32LE(0, 42);
  fileNameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compBuf, cdHeader, eocd]);
}

test('SOP upload/edit/delete (PDF & DOCX, 2MB cap) and Engineer view-only RBAC', async () => {
  const db = getDb();
  const admin = db.getUserByUsername('admin');
  const eng1 = db.getUserByUsername('engineer1');
  const adminToken = createToken({ id: admin.id, username: admin.username, name: admin.name, role: 'ADMIN' }, 3600);
  const engToken = createToken({ id: eng1.id, username: eng1.username, name: eng1.name, role: 'DUTY_ENGINEER' }, 3600);
  const tmpSopDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-sop-test-'));
  const prevSopDir = process.env.SOP_STORAGE_DIR;
  process.env.SOP_STORAGE_DIR = tmpSopDir;

  try {
    // Reject > 2 MB upload
    const oversizedBuf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2 * 1024 * 1024 + 64, 65)]);
    const overRes = await simulateRequest('/api/sop', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { title: 'Too Big', fileName: 'big.pdf', fileBase64: oversizedBuf.toString('base64') },
    });
    assert.equal(overRes.status, 400);
    assert.match(overRes.body.error, /2 MB/i);

    // Reject non-PDF/DOCX extension
    const badExtRes = await simulateRequest('/api/sop', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { title: 'Bad Ext', fileName: 'notes.txt', fileBase64: Buffer.from('hello').toString('base64') },
    });
    assert.equal(badExtRes.status, 400);

    // Duty Engineer cannot upload, edit, or delete SOP
    const engUploadRes = await simulateRequest('/api/sop', {
      method: 'POST',
      headers: { authorization: `Bearer ${engToken}` },
      body: { title: 'Eng Try', fileName: 'test.pdf', fileBase64: Buffer.from('%PDF-1.4').toString('base64') },
    });
    assert.equal(engUploadRes.status, 403);

    // Admin uploads DOCX -> extracts clean HTML
    const docxXml = `
      <w:document><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Incident SOP</w:t></w:r></w:p>
        <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Step 1:</w:t></w:r><w:r><w:t> Verify Event ID in portal.</w:t></w:r></w:p>
      </w:body></w:document>`;
    const docxBuf = buildMinimalZipDocx(docxXml);
    const upDocxRes = await simulateRequest('/api/sop', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        title: 'Watch Desk SOP v1',
        description: 'DOCX procedure',
        fileName: 'incident-sop.docx',
        fileBase64: docxBuf.toString('base64'),
      },
    });
    assert.equal(upDocxRes.status, 200);
    assert.equal(upDocxRes.body.sop.fileExt, 'docx');
    assert.match(upDocxRes.body.sop.renderedHtml, /<h1>Incident SOP<\/h1>/);
    assert.match(upDocxRes.body.sop.renderedHtml, /<strong>Step 1:<\/strong> Verify Event ID in portal\./);

    // Admin edits SOP metadata & sanitized content
    const editRes = await simulateRequest('/api/sop', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        title: 'Watch Desk SOP v2',
        description: 'Updated steps',
        renderedHtml: '<h1>Incident SOP</h1><script>alert(1)</script><p>Updated guidance</p>',
      },
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.sop.title, 'Watch Desk SOP v2');
    assert.doesNotMatch(editRes.body.sop.renderedHtml, /<script/i);
    assert.match(editRes.body.sop.renderedHtml, /<p>Updated guidance<\/p>/);

    // Duty Engineer can read SOP metadata + download file
    const engGetRes = await simulateRequest('/api/sop', {
      method: 'GET',
      headers: { authorization: `Bearer ${engToken}` },
    });
    assert.equal(engGetRes.status, 200);
    assert.equal(engGetRes.body.sop.title, 'Watch Desk SOP v2');
    assert.equal(engGetRes.body.sop.storagePath, undefined);

    const engEditRes = await simulateRequest('/api/sop', {
      method: 'PUT',
      headers: { authorization: `Bearer ${engToken}` },
      body: { title: 'Tamper' },
    });
    assert.equal(engEditRes.status, 403);

    // Admin replaces with valid PDF
    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'ascii');
    const upPdfRes = await simulateRequest('/api/sop', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        title: 'PDF SOP',
        fileName: 'sop-guide.pdf',
        fileBase64: pdfBuf.toString('base64'),
      },
    });
    assert.equal(upPdfRes.status, 200);
    assert.equal(upPdfRes.body.sop.fileExt, 'pdf');

    const pdfDownload = await simulateRequest('/api/sop/file', {
      method: 'GET',
      headers: { authorization: `Bearer ${engToken}` },
    });
    assert.equal(pdfDownload.status, 200);
    assert.equal(pdfDownload.headers['Content-Type'], 'application/pdf');
    assert.match(pdfDownload.headers['Content-Disposition'], /^inline;/);

    const engDelRes = await simulateRequest('/api/sop', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${engToken}` },
    });
    assert.equal(engDelRes.status, 403);

    const adminDelRes = await simulateRequest('/api/sop', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminDelRes.status, 200);
    assert.equal(db.getSopDocument(), null);
  } finally {
    if (prevSopDir === undefined) delete process.env.SOP_STORAGE_DIR;
    else process.env.SOP_STORAGE_DIR = prevSopDir;
    db.deleteSopDocument();
    try { fs.rmSync(tmpSopDir, { recursive: true, force: true }); } catch (_) { }
  }
});

test('Zoho Tickets webhook, OAuth polling sync, email mapping, Bell notification, Closed filter, and Mark as Closed', async () => {
  const { setZohoHttpClient, clearZohoTokenCache } = require('../src/server/zohoTickets');
  const { chromium } = require('playwright');
  const db = getDb();
  const admin = db.getUserByUsername('admin');
  const eng1 = db.getUserByUsername('engineer1');
  const eng2 = db.getUserByUsername('engineer2');
  const adminToken = createToken({ id: admin.id, username: admin.username, name: admin.name, role: 'ADMIN' }, 3600);
  const eng1Token = createToken({ id: eng1.id, username: eng1.username, name: eng1.name, role: 'DUTY_ENGINEER' }, 3600);
  const eng2Token = createToken({ id: eng2.id, username: eng2.username, name: eng2.name, role: 'DUTY_ENGINEER' }, 3600);

  const zohoCalls = [];
  clearZohoTokenCache();
  setZohoHttpClient({
    get: async (url, cfg) => {
      zohoCalls.push({ method: 'GET', url, headers: cfg?.headers });
      return {
        data: {
          data: [
            {
              id: 'zoho-tkt-101',
              ticketNumber: '101',
              subject: 'SBC SIP Trunk Down',
              description: 'Investigate trunk registration failure',
              status: 'Open',
              priority: 'High',
              channel: 'Email',
              webUrl: 'https://desk.zoho.in/support/ShowHomePage.do#Cases/dv/zoho-tkt-101',
              assignee: { email: eng1.email, name: eng1.name },
              createdTime: '2026-12-30T05:00:00.000Z',
              modifiedTime: '2026-12-30T05:05:00.000Z',
            },
            {
              id: 'zoho-tkt-102',
              ticketNumber: '102',
              subject: 'Audit Extension 4007',
              description: 'Already resolved',
              status: 'Closed',
              priority: 'Low',
              assignee: { email: eng2.email, name: eng2.name },
            },
          ],
        },
      };
    },
    post: async (url, data) => {
      zohoCalls.push({ method: 'POST', url, data });
      if (url.includes('/oauth/v2/token')) {
        return { data: { access_token: 'zoho-access-tok-1', expires_in: 3600 } };
      }
      return { data: { id: 'comment-1' } };
    },
    patch: async (url, data, cfg) => {
      zohoCalls.push({ method: 'PATCH', url, data, headers: cfg?.headers });
      return { data: { id: 'zoho-tkt-101', status: 'Closed' } };
    },
  });

  try {
    // 1. Admin configures Zoho settings (masked from Duty Engineer)
    const saveZohoRes = await simulateRequest('/api/settings', {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        zohoDomain: 'zoho.in',
        zohoOrgId: '600999888',
        zohoClientId: '1000.TESTCLIENT',
        zohoClientSecret: 'zoho-secret-xyz',
        zohoRefreshToken: '1000.refresh-xyz',
        zohoWebhookSecret: 'wh-secret-123',
        zohoPollIntervalMinutes: 2,
      },
    });
    assert.equal(saveZohoRes.status, 200);
    assert.equal(saveZohoRes.body.settings.zohoClientSecret, undefined);
    assert.equal(saveZohoRes.body.settings.zohoRefreshToken, undefined);
    assert.equal(saveZohoRes.body.settings.zohoClientSecretConfigured, true);
    assert.equal(saveZohoRes.body.settings.zohoApiConfigured, true);

    const engSettingsRes = await simulateRequest('/api/settings', {
      method: 'GET',
      headers: { authorization: `Bearer ${eng1Token}` },
    });
    assert.equal(engSettingsRes.status, 200);
    assert.equal(engSettingsRes.body.settings.zohoOrgId, '');
    assert.equal(engSettingsRes.body.settings.zohoClientSecret, undefined);

    // 2. Test Zoho connection
    const testZohoRes = await simulateRequest('/api/settings/test-zoho', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {},
    });
    assert.equal(testZohoRes.status, 200);
    assert.equal(testZohoRes.body.domain, 'zoho.in');

    // 3. Sync from Zoho Desk API & verify email matching
    const syncRes = await simulateRequest('/api/tickets/sync', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.synced, 2);

    // 4. Inbound Webhook (reject invalid secret, accept valid secret)
    const badWh = await simulateRequest('/api/tickets/zoho-webhook', {
      method: 'POST',
      headers: { 'x-zoho-webhook-secret': 'wrong' },
      body: { id: 'zoho-tkt-103', ticketNumber: '103', subject: 'Webhook Ticket', status: 'Open', assigneeEmail: eng1.email },
    });
    assert.equal(badWh.status, 401);

    const okWh = await simulateRequest('/api/tickets/zoho-webhook', {
      method: 'POST',
      headers: { 'x-zoho-webhook-secret': 'wh-secret-123' },
      body: {
        payload: {
          id: 'zoho-tkt-103',
          ticketNumber: '103',
          subject: 'Webhook Ticket for Alex',
          status: 'Open',
          priority: 'Urgent',
          assignee: { email: eng1.email.toUpperCase() },
        },
      },
    });
    assert.equal(okWh.status, 200);
    assert.equal(okWh.body.processed, 1);

    // 5. Admin sees all 3 tickets; Engineer 1 sees only their 2 assigned tickets + 2 unseen bell notifications
    const adminTickets = await simulateRequest('/api/tickets', {
      method: 'GET',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminTickets.status, 200);
    assert.equal(adminTickets.body.tickets.length, 3);

    const eng1Tickets = await simulateRequest('/api/tickets', {
      method: 'GET',
      headers: { authorization: `Bearer ${eng1Token}` },
    });
    assert.equal(eng1Tickets.status, 200);
    assert.equal(eng1Tickets.body.tickets.length, 2);
    assert.equal(eng1Tickets.body.unseenCount, 2);

    const tkt101 = eng1Tickets.body.tickets.find((t) => t.ticketNumber === '101');
    assert.ok(tkt101);

    // Engineer 2 cannot close Engineer 1's ticket
    const eng2CloseAttempt = await simulateRequest(`/api/tickets/${tkt101.id}/close`, {
      method: 'POST',
      headers: { authorization: `Bearer ${eng2Token}` },
      body: { resolutionNote: 'Not mine' },
    });
    assert.equal(eng2CloseAttempt.status, 403);

    // Engineer 1 marks ticket #101 as seen, then marks as Closed -> syncs PATCH + comment to Zoho Desk
    const seenRes = await simulateRequest(`/api/tickets/${tkt101.id}/seen`, {
      method: 'POST',
      headers: { authorization: `Bearer ${eng1Token}` },
    });
    assert.equal(seenRes.status, 200);
    assert.equal(seenRes.body.unseenCount, 1);

    const closeRes = await simulateRequest(`/api/tickets/${tkt101.id}/close`, {
      method: 'POST',
      headers: { authorization: `Bearer ${eng1Token}` },
      body: { resolutionNote: 'SIP trunk restored and verified.' },
    });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.body.ticket.status, 'Closed');
    assert.equal(closeRes.body.zohoSynced, true);
    assert.ok(zohoCalls.some((c) => c.method === 'PATCH' && c.url.includes('/tickets/zoho-tkt-101') && c.data.status === 'Closed'));
    assert.ok(zohoCalls.some((c) => c.method === 'POST' && c.url.includes('/tickets/zoho-tkt-101/comments')));

    // Closed filter returns closed ticket #101 for eng1 and both closed tickets (#101, #102) for Admin
    const eng1Closed = await simulateRequest('/api/tickets?status=Closed', {
      method: 'GET',
      headers: { authorization: `Bearer ${eng1Token}` },
    });
    assert.equal(eng1Closed.status, 200);
    assert.equal(eng1Closed.body.tickets.length, 1);
    assert.equal(eng1Closed.body.tickets[0].ticketNumber, '101');

    // 6. Playwright UI check: Bell notification badge, click ticket -> opens ticket detail window, Closed filter, SOP nav
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
    const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'));
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const tkt103 = eng1Tickets.body.tickets.find((t) => t.ticketNumber === '103');
      let uiTickets = [
        { ...tkt103, unseen: true },
        { ...tkt101, status: 'Closed', unseen: false, resolutionNote: 'SIP trunk restored and verified.' },
      ];
      await page.route('**/*', async (route) => {
        const u = route.request().url();
        if (u.endsWith('/style.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: styleCss });
        if (u.endsWith('/app.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: appJs });
        if (u.includes('/api/auth/me')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: eng1.id, username: eng1.username, name: eng1.name, role: 'DUTY_ENGINEER', totpEnabled: true, microsoftConnected: true, alarmVolumePercent: 45 } }) });
        }
        if (u.includes('/api/status')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'IDLE', activeEngineer: null } }) });
        }
        if (u.includes('/api/stream')) {
          return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: ': ok\n\n' });
        }
        if (u.includes(`/api/tickets/${tkt103.id}/seen`)) {
          uiTickets = uiTickets.map((t) => (t.id === tkt103.id ? { ...t, unseen: false } : t));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, unseenCount: 0, unseenTickets: [] }) });
        }
        if (u.includes('/api/tickets')) {
          const parsedU = new URL(u);
          const statusParam = parsedU.searchParams.get('status') || '';
          const filtered = statusParam ? uiTickets.filter((t) => t.status.toLowerCase() === statusParam.toLowerCase()) : uiTickets;
          const unseen = uiTickets.filter((t) => t.unseen && t.status !== 'Closed');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tickets: filtered, unseenCount: unseen.length, unseenTickets: unseen, zohoApiConfigured: false }) });
        }
        if (u.includes('/api/sop')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sop: { title: 'Test SOP', fileExt: 'docx', hasFile: true, renderedHtml: '<p>Follow SOP</p>' } }) });
        }
        if (u.includes('/api/')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: [], settings: { clients: [] }, roster: { days: [], slots: [] } }) });
        }
        return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
      });

      await page.addInitScript(() => localStorage.setItem('incident_auth_token', 'fake-eng'));
      await page.goto('http://watchdesk.test/', { waitUntil: 'networkidle' });

      // Bell icon visible in top-right with 1 unseen ticket
      await page.waitForSelector('#ticketNotifCount:not(.hidden)');
      assert.equal((await page.textContent('#ticketNotifCount')).trim(), '1');

      // Click bell -> click notification item -> switches to Tickets tab & opens Ticket Detail Modal
      await page.click('#ticketNotifBellBtn');
      await page.waitForSelector('#ticketNotifDropdown:not(.hidden)');
      await page.click('.ticket-bell-item');
      await page.waitForSelector('#ticketDetailModal:not(.hidden)');
      assert.equal((await page.textContent('#ticketDetailNumberBadge')).trim(), 'Ticket #103');
      assert.equal(await page.isVisible('#ticketMarkClosedBtn'), true);
      await page.click('#ticketDetailModal .closeModalBtn');

      // Filter by Closed tickets
      await page.selectOption('#ticketStatusFilter', 'Closed');
      await page.waitForTimeout(150);
      const closedBody = await page.textContent('#ticketsTableBody');
      assert.match(closedBody, /#101/);
      assert.doesNotMatch(closedBody, /#103/);

      // SOP tab is visible and read-only for Duty Engineer (no upload/edit/delete buttons)
      await page.click('[data-tab="sopTab"]');
      await page.waitForSelector('#sopTab.active');
      await page.waitForSelector('#sopHtmlViewer:not(.hidden)');
      assert.equal(await page.isVisible('#sopUploadModalBtn'), false);
      assert.equal(await page.isVisible('#sopHtmlViewer'), true);
      assert.match(await page.textContent('#sopHtmlViewer'), /Follow SOP/);
      await page.close();
    } finally {
      await browser.close();
    }
  } finally {
    setZohoHttpClient(null);
    clearZohoTokenCache();
    db.updateSettings({
      zohoDomain: 'zoho.com',
      zohoOrgId: '',
      zohoClientId: '',
      zohoClientSecret: '',
      zohoRefreshToken: '',
      zohoWebhookSecret: '',
    }, admin.id);
    db.db.exec("DELETE FROM tickets WHERE zoho_ticket_id IN ('zoho-tkt-101', 'zoho-tkt-102', 'zoho-tkt-103')");
  }
});
