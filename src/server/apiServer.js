'use strict';

process.env.TZ = process.env.TZ || 'Asia/Kolkata';
require('dotenv').config({ quiet: true });
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const logger = require('../logger');
const { getDb, getPatchResumeMarkerPath, hasPatchResumeMarker, verifyPassword, validateStrongPassword, validateTemporaryPassword, normalizeAlarmVolume, normalizeEmail, slugifyClientId, normalizeClients, ROSTER_SLOTS, isValidIsoDate, getMondayOfIsoDate, VALID_USER_ROLES, isOperationalEngineerRole, normalizeIsBackup } = require('../db/database');
const { createToken, verifyToken, parseAuthHeader } = require('./auth');
const { generateSecret, verifyTotp, getOtpAuthUrl, generateQrSvg } = require('./totp');
const broadcaster = require('./broadcaster');
const { getHandoverManager } = require('./handoverManager');
const { getWorker } = require('./automationWorker');
const { stopAlarm, resolvePhoneAlarms, sendPhoneAlarm, isValidHttpUrl } = require('../alarmPlayer');
const { sendSystemEmail } = require('../mailService');
const { pruneBrowserCache, hasSavedSessionFiles, getEngineerSessionDir } = require('../browserSession');
const { MicrosoftConnectManager } = require('./microsoftConnect');
const { generateAiRoster, testAiConnection } = require('./aiRoster');
const { validateAndProcessSopUpload, sanitizeSopHtml } = require('./sopHelper');
const {
  ALLOWED_ZOHO_DOMAINS,
  normalizeZohoDomain,
  isZohoApiConfigured,
  clearZohoTokenCache,
  extractZohoWebhookTickets,
  verifyZohoWebhookSecret,
  testZohoConnection,
  syncTicketsFromZoho,
  closeTicketInZoho,
} = require('./zohoTickets');
const { getSettings, updateSettings } = require('../config');
const { getShiftLogStore } = require('../shiftLogStore');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const SOUNDS_DIR = path.join(__dirname, '..', '..', 'sounds');
const ROOT_DIR = path.join(__dirname, '..', '..');

function getSopDir() {
  return process.env.SOP_STORAGE_DIR
    ? path.resolve(process.env.SOP_STORAGE_DIR)
    : path.join(ROOT_DIR, 'data', 'sop');
}

function sanitizeSopForApi(doc) {
  if (!doc) return null;
  const { storagePath: _omit, ...rest } = doc;
  return rest;
}

function loadAppVersionInfo() {
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')); } catch (_) { }
  let version = String(pkg.releaseVersion || pkg.version || '1.3').trim();
  try {
    const vFile = fs.readFileSync(path.join(ROOT_DIR, 'VERSION'), 'utf8').trim();
    if (vFile) version = vFile;
  } catch (_) { }
  const cleanVer = version.startsWith('v') ? version : `v${version}`;
  return {
    version: cleanVer.replace(/^v/, ''),
    label: cleanVer,
  };
}
const APP_VERSION_INFO = loadAppVersionInfo();

const db = getDb();
const shiftLogStore = getShiftLogStore();
const handoverManager = getHandoverManager(db, shiftLogStore);
const worker = getWorker();
const microsoftConnect = new MicrosoftConnectManager();

let credentialEmailSender = ({ to, subject, body }) => sendSystemEmail({ to, subject, body });

function setCredentialEmailSender(fn) {
  credentialEmailSender = typeof fn === 'function'
    ? fn
    : (({ to, subject, body }) => sendSystemEmail({ to, subject, body }));
}

function getConsoleLoginUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.trim();
  const host = req?.headers?.host || `localhost:${PORT}`;
  return `http://${host}`;
}

async function dispatchCredentialEmail(req, { to, name, username, role, tempPassword, isReset = false }) {
  const loginUrl = getConsoleLoginUrl(req);
  const roleLabel = role === 'ADMIN'
    ? 'System Administrator'
    : (role === 'BACKUP_ENGINEER' ? 'Backup Engineer' : 'Duty Engineer');
  const subject = isReset
    ? `Watch Desk — Temporary Password Reset (${username})`
    : `Watch Desk — Your Login Credentials (${username})`;
  const body = [
    `Hello ${name},`,
    '',
    isReset
      ? `Your Watch Desk (${roleLabel}) password has been reset by an Administrator.`
      : `A Watch Desk (${roleLabel}) account has been created for you.`,
    '',
    `Login URL          : ${loginUrl}`,
    `Username           : ${username}`,
    `Temporary Password : ${tempPassword}`,
    '',
    'For security, you will be required to set a new strong permanent password upon login',
    '(minimum 8 characters with at least 1 uppercase, 1 lowercase, 1 number, and 1 special symbol).',
    '',
    '— Watch Desk Control Plane',
  ].join('\n');

  try {
    await credentialEmailSender({ to, subject, body });
    return { emailSent: true, emailWarning: null };
  } catch (err) {
    logger.warn(`Credential email delivery failed for ${username} (${to}): ${err.message}`);
    return { emailSent: false, emailWarning: err.message };
  }
}

shiftLogStore.ensureAllEngineerFolders(db.listUsers());

// Connect handover manager with automation worker lifecycle
handoverManager.setAutomationHooks({
  start: (opts) => worker.startWorker(opts),
  stop: () => worker.stopWorker(),
});
broadcaster.updateStatus({
  versionInfo: APP_VERSION_INFO,
  incidentCallReports: db.getRecentIncidentCallReports(24),
});
const patchResumeResult = handoverManager.resumeFromPatchUpdate({ patchMarkerPath: getPatchResumeMarkerPath() });
if (!patchResumeResult.resumed) {
  handoverManager.syncRosterToStatus();
}
setInterval(() => {
  try { handoverManager.syncRosterToStatus(); } catch (_) { }
}, 60 * 1000).unref();

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(data));
}

function parseJsonBody(req, maxBytes = 1048576) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function getAuthenticatedUser(req) {
  const token = parseAuthHeader(req);
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload || !payload.id) return null;
  return db.getUserById(payload.id);
}

function isUserMicrosoftReady(user) {
  return Boolean(user && user.microsoft_connected && hasSavedSessionFiles(user.username));
}

function sanitizeUserForRequester(u, requester) {
  const isEngineer = isOperationalEngineerRole(u.role);
  const canViewUrl = Boolean(isEngineer && requester && (requester.role === 'ADMIN' || requester.id === u.id));
  return {
    ...u,
    is_backup: Boolean(normalizeIsBackup(u.role, u.is_backup)),
    alarm_volume_percent: normalizeAlarmVolume(u.alarm_volume_percent, 45),
    oncall_configured: isEngineer && isValidHttpUrl(u.oncall_webhook_url),
    oncall_webhook_url: canViewUrl ? (u.oncall_webhook_url || '') : undefined,
    microsoft_connected: isEngineer ? isUserMicrosoftReady(u) : false,
    microsoft_email: isEngineer ? (u.microsoft_email || '') : '',
    microsoft_verified_at: isEngineer ? (u.microsoft_verified_at || null) : null,
  };
}

function formatSessionUser(user) {
  const isEngineer = isOperationalEngineerRole(user.role);
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    isBackup: Boolean(normalizeIsBackup(user.role, user.is_backup)),
    email: user.email,
    totpEnabled: Boolean(user.totp_enabled),
    microsoftConnected: isEngineer && isUserMicrosoftReady(user),
    microsoftEmail: isEngineer ? (user.microsoft_email || '') : '',
    microsoftVerifiedAt: isEngineer ? (user.microsoft_verified_at || null) : null,
    alarmVolumePercent: isEngineer ? normalizeAlarmVolume(user.alarm_volume_percent, 45) : 45,
    oncallWebhookUrl: isEngineer ? (user.oncall_webhook_url || '') : '',
    oncallConfigured: isEngineer && isValidHttpUrl(user.oncall_webhook_url),
  };
}

function sanitizeSettingsForRequester(settings, requester) {
  const isAdmin = requester && requester.role === 'ADMIN';
  return {
    ...settings,
    smtpPass: undefined,
    graphClientSecret: undefined,
    aiApiKey: undefined,
    smtpUser: isAdmin ? (settings.smtpUser || '') : '',
    smtpFrom: isAdmin ? (settings.smtpFrom || '') : '',
    smtpHost: isAdmin ? (settings.smtpHost || '') : '',
    graphTenantId: isAdmin ? (settings.graphTenantId || '') : '',
    graphClientId: isAdmin ? (settings.graphClientId || '') : '',
    graphSenderEmail: isAdmin ? (settings.graphSenderEmail || '') : '',
    smtpPassConfigured: isAdmin ? Boolean(settings.smtpPass) : false,
    graphClientSecretConfigured: isAdmin ? Boolean(settings.graphClientSecret) : false,
    aiProvider: 'openrouter',
    aiModel: isAdmin ? (settings.aiModel || 'openrouter/free') : '',
    aiApiKeyConfigured: isAdmin ? Boolean(settings.aiApiKey) : false,
    zohoClientSecret: undefined,
    zohoRefreshToken: undefined,
    zohoWebhookSecret: undefined,
    zohoDomain: isAdmin ? (settings.zohoDomain || 'zoho.com') : '',
    zohoOrgId: isAdmin ? (settings.zohoOrgId || '') : '',
    zohoClientId: isAdmin ? (settings.zohoClientId || '') : '',
    zohoPollIntervalMinutes: isAdmin ? (parseInt(settings.zohoPollIntervalMinutes, 10) || 2) : 2,
    zohoClientSecretConfigured: isAdmin ? Boolean(settings.zohoClientSecret) : false,
    zohoRefreshTokenConfigured: isAdmin ? Boolean(settings.zohoRefreshToken) : false,
    zohoWebhookSecretConfigured: isAdmin ? Boolean(settings.zohoWebhookSecret) : false,
    zohoApiConfigured: isZohoApiConfigured(settings),
  };
}

function handleHandoverRequest(res, user, body) {
  const toUserId = parseInt(body.toUserId, 10);
  if (!toUserId) {
    return sendJson(res, 400, { error: 'toUserId is required to request shift handover' });
  }
  const toUser = db.getUserById(toUserId);
  if (!toUser || !toUser.active || !isOperationalEngineerRole(toUser.role)) {
    return sendJson(res, 400, { error: 'Target engineer does not exist, is inactive, or is not a Duty Engineer or Backup Engineer' });
  }
  try {
    const pendingHandover = handoverManager.requestHandover(user, toUser, {
      mode: body.mode,
      targetTime: body.targetTime,
      durationHours: body.durationHours,
      shiftId: body.shiftId,
    });
    return sendJson(res, 200, {
      success: true,
      pendingHandover,
      message: `Handover requested to ${toUser.name} (@${toUser.username}). Automation is still running until they accept.`,
    });
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
}

function verifyUserTotp(user, totpCode) {
  if (verifyTotp(totpCode, user.totp_secret)) return true;
  if (user.totp_pending_secret && verifyTotp(totpCode, user.totp_pending_secret)) {
    db.enableTotp(user.id, user.totp_pending_secret);
    return true;
  }
  return false;
}

function serveStatic(req, res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('File not found');
      return;
    }
    const total = content.length;
    const baseHeaders = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': contentType === 'audio/wav' ? 'public, max-age=3600' : 'no-cache',
    };

    const range = req.headers?.range;
    if (range && typeof range === 'string') {
      const m = range.match(/bytes=(\d*)-(\d*)/i);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : Math.max(0, total - parseInt(m[2] || '0', 10));
        const end = m[2] && m[1] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
        if (isNaN(start) || isNaN(end) || start > end || start >= total) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        const chunk = content.subarray(start, end + 1);
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': chunk.length,
        });
        res.end(chunk);
        return;
      }
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, 'http://localhost');
  const pathname = parsedUrl.pathname;
  const method = req.method;

  // Handle CORS Preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    });
    res.end();
    return;
  }

  try {
    // ── Static Assets ────────────────────────────────────────────────────────
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'index.html'), 'text/html');
    }
    if (method === 'GET' && pathname === '/style.css') {
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'style.css'), 'text/css');
    }
    if (method === 'GET' && pathname === '/app.js') {
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'app.js'), 'application/javascript');
    }
    if (method === 'GET' && pathname === '/alarm.wav') {
      return serveStatic(req, res, path.join(SOUNDS_DIR, 'alarm.wav'), 'audio/wav');
    }

    // ── Real-Time Event Stream (SSE) ─────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/stream') {
      const user = getAuthenticatedUser(req);
      if (!user) {
        return sendJson(res, 401, { error: 'Unauthorized: valid token required for event stream' });
      }
      if (user.role === 'ADMIN') {
        return sendJson(res, 403, { error: 'Live telemetry and console streams are restricted to Duty Engineers' });
      }
      return broadcaster.addClient(req, res);
    }

    // ── Authentication & Microsoft Authenticator 2FA ─────────────────────────
    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await parseJsonBody(req);
      const { username, password, totpCode } = body;
      if (!username || !password) {
        return sendJson(res, 400, { error: 'Username and password required' });
      }

      const user = db.getUserByUsername(username);
      if (!user || !user.active) {
        return sendJson(res, 401, { error: 'Invalid username or user is deactivated' });
      }

      const valid = verifyPassword(password, user.password_hash, user.password_salt);
      if (!valid) {
        return sendJson(res, 401, { error: 'Invalid password' });
      }

      // Check if Microsoft Authenticator 2FA is enabled
      if (user.totp_enabled) {
        if (!totpCode) {
          return sendJson(res, 200, {
            totpRequired: true,
            message: 'Please enter the 6-digit code from Microsoft Authenticator',
          });
        }
        if (!verifyUserTotp(user, totpCode)) {
          return sendJson(res, 401, { error: 'Invalid 6-digit code from Microsoft Authenticator' });
        }
      }

      const mustChange = Boolean(user.must_change_password);

      const token = createToken({
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role,
        mustChangePassword: mustChange,
      });

      db.logAudit(user.id, 'USER_LOGIN', `User ${user.username} logged in from UI (2FA=${Boolean(user.totp_enabled)})`);

      return sendJson(res, 200, {
        token,
        mustChangePassword: mustChange,
        user: formatSessionUser(user),
      });
    }

    if (method === 'POST' && pathname === '/api/auth/change-password') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      const { currentPassword, newPassword } = body;
      const pwCheck = validateStrongPassword(newPassword);
      if (!pwCheck.valid) {
        return sendJson(res, 400, { error: pwCheck.error });
      }

      const fullUser = db.getUserByUsername(user.username);
      if (!user.must_change_password && currentPassword) {
        const valid = verifyPassword(currentPassword, fullUser.password_hash, fullUser.password_salt);
        if (!valid) return sendJson(res, 400, { error: 'Current password is incorrect' });
      }

      db.setPassword(user.id, newPassword);
      db.logAudit(user.id, 'PASSWORD_CHANGED', `User ${user.username} set a new password`);

      return sendJson(res, 200, { success: true, message: 'Password updated successfully' });
    }

    if (method === 'POST' && pathname === '/api/auth/forgot-password') {
      const body = await parseJsonBody(req);
      const { username, email, totpCode, newPassword } = body;
      if (!username || !email || !newPassword) {
        return sendJson(res, 400, { error: 'Username, email, and new password are required' });
      }
      const pwCheck = validateStrongPassword(newPassword);
      if (!pwCheck.valid) {
        return sendJson(res, 400, { error: pwCheck.error });
      }

      const user = db.getUserByUsername(username);
      if (!user || user.email.toLowerCase() !== email.trim().toLowerCase() || !user.active) {
        return sendJson(res, 400, { error: 'No matching active account found with the given details' });
      }

      // If user has Microsoft Authenticator enabled, require 2FA verification
      if (user.totp_enabled) {
        if (!totpCode) {
          return sendJson(res, 400, { error: 'Microsoft Authenticator 6-digit code is required for password recovery' });
        }
        if (!verifyUserTotp(user, totpCode)) {
          return sendJson(res, 401, { error: 'Invalid 6-digit code from Microsoft Authenticator' });
        }
      }

      db.setPassword(user.id, newPassword);
      db.logAudit(user.id, 'PASSWORD_RESET', `Password reset performed for ${user.username}`);

      return sendJson(res, 200, { success: true, message: 'Password reset successfully. You may now log in.' });
    }

    if (method === 'POST' && pathname === '/api/auth/totp/setup') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const secret = generateSecret();
      db.setTotpSecret(user.id, secret);

      const otpAuthUrl = getOtpAuthUrl(user.username, secret);
      const qrSvg = generateQrSvg(otpAuthUrl);

      // Format key with spaces for easier manual entry in Microsoft Authenticator (e.g. ABCD EFGH ...)
      const formattedKey = secret.match(/.{1,4}/g).join(' ');

      return sendJson(res, 200, {
        secret,
        formattedKey,
        otpAuthUrl,
        qrSvg,
      });
    }

    if (method === 'POST' && pathname === '/api/auth/totp/verify') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      const { code } = body;
      const fullUser = db.getUserByUsername(user.username);
      const candidateSecret = fullUser.totp_pending_secret || fullUser.totp_secret;

      if (!candidateSecret) {
        return sendJson(res, 400, { error: '2FA setup was not initiated. Please click Setup first.' });
      }

      if (!verifyTotp(code, candidateSecret)) {
        return sendJson(res, 400, { error: 'Invalid verification code. Please check Microsoft Authenticator.' });
      }

      db.enableTotp(user.id, candidateSecret);
      db.logAudit(user.id, 'TOTP_ENABLED', `User ${user.username} enrolled Microsoft Authenticator`);

      return sendJson(res, 200, { success: true, message: 'Microsoft Authenticator enrolled successfully!' });
    }

    if (method === 'POST' && pathname === '/api/auth/totp/disable') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      const fullUser = db.getUserByUsername(user.username);
      const valid = verifyPassword(body.password || '', fullUser.password_hash, fullUser.password_salt);
      if (!valid) {
        return sendJson(res, 401, { error: 'Password confirmation required to disable 2FA' });
      }

      db.disableTotp(user.id);
      db.logAudit(user.id, 'TOTP_DISABLED', `User ${user.username} disabled 2FA`);

      return sendJson(res, 200, { success: true, message: 'Microsoft Authenticator disabled.' });
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      return sendJson(res, 200, { user: formatSessionUser(user), versionInfo: APP_VERSION_INFO });
    }

    if (method === 'PUT' && pathname === '/api/auth/alarm-volume') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      const rawVol = parseInt(body.alarmVolumePercent, 10);
      if (isNaN(rawVol) || rawVol < 15 || rawVol > 100) {
        return sendJson(res, 400, { error: 'Buzzer volume must be between 15% and 100%' });
      }

      const saved = db.setUserAlarmVolume(user.id, rawVol);
      db.logAudit(user.id, 'ALARM_VOLUME_UPDATED', `User ${user.username} set personal buzzer volume to ${saved}%`);
      return sendJson(res, 200, { success: true, alarmVolumePercent: saved });
    }

    if (method === 'PUT' && pathname === '/api/auth/oncall') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      if (user.role === 'ADMIN') {
        return sendJson(res, 403, { error: 'Admins do not use Grafana Cloud OnCall webhooks; configure webhooks on Duty Engineers instead.' });
      }

      const body = await parseJsonBody(req);
      const cleanUrl = String(body.oncallWebhookUrl || '').trim();
      if (cleanUrl && !isValidHttpUrl(cleanUrl)) {
        return sendJson(res, 400, { error: 'Invalid Grafana Cloud OnCall webhook URL (must start with http:// or https://)' });
      }

      db.setUserOncallWebhook(user.id, cleanUrl);
      db.logAudit(
        user.id,
        'USER_ONCALL_UPDATED',
        `User ${user.username} ${cleanUrl ? 'configured' : 'cleared'} their Grafana Cloud OnCall webhook URL`
      );
      return sendJson(res, 200, {
        success: true,
        oncallWebhookUrl: cleanUrl,
        oncallConfigured: isValidHttpUrl(cleanUrl),
      });
    }

    if (method === 'POST' && pathname === '/api/oncall/test') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      let targetUrl = '';
      let targetUser = user;
      let targetLabel = `${user.name} (@${user.username})`;

      if (body.mode === 'fallback') {
        return sendJson(res, 400, { error: 'System fallback Grafana OnCall webhook is not supported' });
      } else if (body.userId && parseInt(body.userId, 10) !== user.id) {
        if (user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required to test another engineer\'s webhook' });
        const target = db.getUserById(parseInt(body.userId, 10));
        if (!target) return sendJson(res, 404, { error: 'Target user not found' });
        if (!isOperationalEngineerRole(target.role)) return sendJson(res, 400, { error: 'OnCall alerts apply only to Duty or Backup Engineers' });
        targetUser = target;
        targetUrl = String(body.webhookUrl !== undefined ? body.webhookUrl : (target.oncall_webhook_url || '')).trim();
        targetLabel = `${target.name} (@${target.username})`;
      } else {
        if (user.role === 'ADMIN') return sendJson(res, 403, { error: 'Admins do not receive Grafana Cloud OnCall alerts' });
        targetUrl = String(body.webhookUrl !== undefined ? body.webhookUrl : (user.oncall_webhook_url || '')).trim();
      }

      if (!isValidHttpUrl(targetUrl)) {
        return sendJson(res, 400, { error: 'Please enter a valid Grafana Cloud OnCall webhook URL first.' });
      }

      try {
        const result = await sendPhoneAlarm(
          `TEST ALERT — Grafana Cloud OnCall phone verification triggered by ${user.name} (@${user.username}).`,
          '🔔 TEST ALERT — Grafana Cloud OnCall Verification',
          {
            webhookUrl: targetUrl,
            targetLabel,
            user: targetUser,
            throwOnMissing: true,
            throwOnError: true,
            noRetry: true,
          }
        );
        db.logAudit(user.id, 'ONCALL_TEST_ALERT', `Sent Grafana Cloud OnCall test alert for ${targetLabel}`);
        return sendJson(res, 200, {
          success: true,
          result,
          message: `Test alert delivered to Grafana Cloud OnCall (${targetLabel})!`,
        });
      } catch (err) {
        return sendJson(res, 502, {
          error: `Grafana Cloud OnCall delivery failed: ${err.message}`,
        });
      }
    }

    // ── System Status ────────────────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/status') {
      const user = getAuthenticatedUser(req);
      const rosterSnapshot = handoverManager.syncRosterToStatus();
      broadcaster.updateStatus({ incidentCallReports: db.getRecentIncidentCallReports(24) });
      return sendJson(res, 200, {
        status: broadcaster.getStatus(),
        activeSession: handoverManager.getActiveSession(),
        pendingHandover: handoverManager.getPendingHandover(),
        handoverNotification: user ? handoverManager.getUserNotification(user.id) : null,
        rosterSnapshot,
        frames: broadcaster.getFrames(),
        versionInfo: APP_VERSION_INFO,
      });
    }

    // ── Shift & Handover Operations (Duty Engineers Only) ─────────────────────
    if (pathname.startsWith('/api/shift/')) {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      if (user.role === 'ADMIN') {
        return sendJson(res, 403, { error: 'Admins cannot start or control automation shifts. Shift operations are restricted to Duty Engineers.' });
      }
    }

    if (method === 'POST' && pathname === '/api/shift/start') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      try {
        const session = handoverManager.startShift(user, {
          mode: body.mode,
          targetTime: body.targetTime,
          durationHours: body.durationHours,
          shiftId: body.shiftId,
          selectedClients: body.selectedClients,
        });
        return sendJson(res, 200, { success: true, session });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/shift/stop') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      await handoverManager.stopShift(user, body.reason || 'Stopped via UI');
      return sendJson(res, 200, { success: true });
    }

    // Phase 1: Request shift handover (automation remains running on A's side until B accepts)
    if (method === 'POST' && pathname === '/api/shift/handover/request') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      return handleHandoverRequest(res, user, body);
    }

    // Phase 2: Incoming engineer B accepts handover (stops automation on A's side, starts on B's side)
    if (method === 'POST' && pathname === '/api/shift/handover/accept') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      try {
        const session = await handoverManager.acceptHandover(user, {
          selectedClients: body.selectedClients,
        });
        return sendJson(res, 200, {
          success: true,
          session,
          versionInfo: APP_VERSION_INFO,
          message: session?.selfClaimed
            ? 'Handover self-claimed! Automation has been stopped on the previous engineer\'s side and started under your control.'
            : 'Handover successful! Automation has been stopped on the previous engineer\'s side and started under your control.',
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // Cancel or decline pending handover request
    if (method === 'POST' && pathname === '/api/shift/handover/cancel') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      try {
        const previousRequest = handoverManager.cancelHandover(user);
        return sendJson(res, 200, {
          success: true,
          previousRequest,
          message: 'Handover request cancelled. Automation continues running.',
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // Dismiss unread handover notification banner for current user
    if (method === 'POST' && pathname === '/api/shift/handover/notification/dismiss') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      handoverManager.dismissUserNotification(user.id);
      return sendJson(res, 200, { success: true });
    }

    // Legacy /api/shift/handover endpoint mapped cleanly into the two-phase handover flow
    if (method === 'POST' && pathname === '/api/shift/handover') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const body = await parseJsonBody(req);
      const toUserId = parseInt(body.toUserId, 10);
      if (toUserId === user.id) {
        try {
          const session = await handoverManager.acceptHandover(user);
          return sendJson(res, 200, { success: true, session });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      return handleHandoverRequest(res, user, body);
    }

    if (method === 'POST' && pathname === '/api/alarm/stop') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      const st = broadcaster.getStatus();
      const allowedEngineerId = st.activeEngineer?.id || st.alarmTargetUserId;
      if (!isOperationalEngineerRole(user.role) || (allowedEngineerId && user.id !== allowedEngineerId)) {
        return sendJson(res, 403, { error: 'Only the active assigned Duty Engineer or Backup Engineer can acknowledge and silence this alarm.' });
      }

      stopAlarm();
      resolvePhoneAlarms(user.name).catch(() => { });
      broadcaster.updateStatus({ alarmActive: false, alarmType: null, alarmReason: null, alarmTargetUserId: null });
      db.logAudit(user.id, 'ALARM_STOPPED', `Alarm manually acknowledged by ${user.name}`);
      return sendJson(res, 200, { success: true, message: 'Alarm silenced and Grafana Cloud OnCall alert resolved' });
    }

    // ── User Management (Admin Only) ─────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/users') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      const users = db.listUsers().map((u) => sanitizeUserForRequester(u, user));
      return sendJson(res, 200, { users });
    }

    if (method === 'POST' && pathname === '/api/users') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const { username, name, email, role, password, oncallWebhookUrl, isBackup } = body;
      if (!username || !name || !email || !role || !password) {
        return sendJson(res, 400, { error: 'All fields (username, name, email, role, password) are required' });
      }
      if (!VALID_USER_ROLES.includes(role)) {
        return sendJson(res, 400, { error: 'Invalid role. Must be ADMIN, DUTY_ENGINEER, or BACKUP_ENGINEER.' });
      }
      const tempPwCheck = validateTemporaryPassword(password);
      if (!tempPwCheck.valid) {
        return sendJson(res, 400, { error: tempPwCheck.error });
      }
      const cleanOncall = isOperationalEngineerRole(role) ? String(oncallWebhookUrl || '').trim() : '';
      if (cleanOncall && !isValidHttpUrl(cleanOncall)) {
        return sendJson(res, 400, { error: 'Invalid Grafana Cloud OnCall webhook URL (must start with http:// or https://)' });
      }

      try {
        const effectiveBackup = Boolean(normalizeIsBackup(role, isBackup));
        const id = db.createUser(username, name, email, role, password, 1, cleanOncall, 45, effectiveBackup);
        const createdUser = db.getUserById(id);
        if (isOperationalEngineerRole(role)) {
          shiftLogStore.ensureEngineerFolder(createdUser);
        }
        db.relinkTicketsToUsers();
        db.logAudit(user.id, 'USER_CREATED', `Created user ${username} (${role}${role === 'DUTY_ENGINEER' && effectiveBackup ? ' + BACKUP' : ''})`);
        const emailResult = await dispatchCredentialEmail(req, {
          to: createdUser.email,
          name: createdUser.name,
          username: createdUser.username,
          role: createdUser.role,
          tempPassword: password,
          isReset: false,
        });
        return sendJson(res, 201, {
          success: true,
          id,
          ...emailResult,
          message: emailResult.emailSent
            ? `User created and credentials emailed to ${createdUser.email}.`
            : `User created, but credential email failed to send: ${emailResult.emailWarning}`,
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    const userParamMatch = pathname.match(/^\/api\/users\/(\d+)$/);
    if (userParamMatch) {
      const targetUserId = parseInt(userParamMatch[1], 10);
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      if (method === 'PUT') {
        const body = await parseJsonBody(req);
        const existingTarget = db.getUserById(targetUserId);
        if (!existingTarget) return sendJson(res, 404, { error: 'User not found' });
        const nextRole = body.role || existingTarget.role;
        if (!VALID_USER_ROLES.includes(nextRole)) {
          return sendJson(res, 400, { error: 'Invalid role. Must be ADMIN, DUTY_ENGINEER, or BACKUP_ENGINEER.' });
        }
        if (nextRole !== 'ADMIN' && existingTarget.role === 'ADMIN' && existingTarget.active) {
          const otherAdmins = db.listUsers().filter((u) => u.role === 'ADMIN' && u.active && u.id !== targetUserId);
          if (otherAdmins.length === 0) {
            return sendJson(res, 400, { error: 'Cannot remove Admin role from the last active System Administrator.' });
          }
        }
        if (body.password !== undefined && body.password !== '') {
          const pwCheck = validateStrongPassword(body.password);
          if (!pwCheck.valid) return sendJson(res, 400, { error: pwCheck.error });
        }
        if (!isOperationalEngineerRole(nextRole)) {
          body.oncallWebhookUrl = '';
        } else if (body.oncallWebhookUrl !== undefined) {
          const cleanOncall = String(body.oncallWebhookUrl || '').trim();
          if (cleanOncall && !isValidHttpUrl(cleanOncall)) {
            return sendJson(res, 400, { error: 'Invalid Grafana Cloud OnCall webhook URL (must start with http:// or https://)' });
          }
          body.oncallWebhookUrl = cleanOncall;
        }
        db.updateUser(targetUserId, body);
        const updatedTarget = db.getUserById(targetUserId);
        if (updatedTarget && updatedTarget.active && isOperationalEngineerRole(updatedTarget.role)) {
          shiftLogStore.ensureEngineerFolder(updatedTarget);
        }
        db.relinkTicketsToUsers();
        db.logAudit(user.id, 'USER_UPDATED', `Updated user #${targetUserId} (${updatedTarget.role}${updatedTarget.role === 'DUTY_ENGINEER' && updatedTarget.is_backup ? ' + BACKUP' : ''})`);
        return sendJson(res, 200, { success: true, user: sanitizeUserForRequester(updatedTarget, user) });
      }
      if (method === 'DELETE') {
        const target = db.getUserById(targetUserId);
        if (!target) return sendJson(res, 404, { error: 'User not found' });
        if (targetUserId === user.id) {
          return sendJson(res, 400, { error: 'You cannot delete your own account.' });
        }
        if (target.role === 'ADMIN' && target.active) {
          const otherAdmins = db.listUsers().filter((u) => u.role === 'ADMIN' && u.active && u.id !== targetUserId);
          if (otherAdmins.length === 0) {
            return sendJson(res, 400, { error: 'Cannot delete the last active System Administrator.' });
          }
        }
        const activeSess = handoverManager.getActiveSession();
        const pendingHo = handoverManager.getPendingHandover();
        const isInUse =
          activeSess?.dutyEngineer?.id === targetUserId ||
          pendingHo?.fromUser?.id === targetUserId ||
          pendingHo?.toUser?.id === targetUserId;
        if (isInUse) {
          return sendJson(res, 400, { error: 'Cannot delete user while they have an active, scheduled, or pending handover shift.' });
        }

        await microsoftConnect.closeSession(targetUserId).catch(() => { });
        try {
          fs.rmSync(getEngineerSessionDir(target.username), { recursive: true, force: true });
        } catch (_) { }

        db.permanentlyDeleteUser(targetUserId);
        db.logAudit(user.id, 'USER_DELETED', `Permanently deleted user ${target.username} (${target.name}, #${targetUserId})`);
        return sendJson(res, 200, { success: true, message: `User ${target.username} deleted permanently.` });
      }
    }

    const resetPassMatch = pathname.match(/^\/api\/users\/(\d+)\/reset-password$/);
    if (resetPassMatch && method === 'POST') {
      const targetUserId = parseInt(resetPassMatch[1], 10);
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const target = db.getUserById(targetUserId);
      if (!target) return sendJson(res, 404, { error: 'User not found' });

      const body = await parseJsonBody(req);
      const tempPassword = body.tempPassword !== undefined ? String(body.tempPassword) : 'TempPass@123';
      const tempPwCheck = validateTemporaryPassword(tempPassword);
      if (!tempPwCheck.valid) {
        return sendJson(res, 400, { error: tempPwCheck.error });
      }

      db.resetPasswordWithMustChange(targetUserId, tempPassword);
      db.logAudit(user.id, 'ADMIN_PASSWORD_RESET', `Admin reset password for user #${targetUserId}`);
      const emailResult = await dispatchCredentialEmail(req, {
        to: target.email,
        name: target.name,
        username: target.username,
        role: target.role,
        tempPassword,
        isReset: true,
      });
      return sendJson(res, 200, {
        success: true,
        ...emailResult,
        message: emailResult.emailSent
          ? `Temporary password set to "${tempPassword}" and emailed to ${target.email}. User will be required to change it on next login.`
          : `Temporary password set to "${tempPassword}", but email delivery failed: ${emailResult.emailWarning}`,
      });
    }

    const reset2faMatch = pathname.match(/^\/api\/users\/(\d+)\/reset-2fa$/);
    if (reset2faMatch && method === 'POST') {
      const targetUserId = parseInt(reset2faMatch[1], 10);
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const target = db.getUserById(targetUserId);
      if (!target) return sendJson(res, 404, { error: 'User not found' });

      db.disableTotp(targetUserId);
      db.logAudit(user.id, 'ADMIN_2FA_RESET', `Admin reset 2FA for ${target.username} (#${targetUserId})`);
      return sendJson(res, 200, {
        success: true,
        message: `2FA reset for ${target.username}. They can now log in and enroll Microsoft Authenticator again.`,
      });
    }

    // ── Weekly Schedule Planning ─────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/shifts') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      const shifts = user.role === 'ADMIN' ? db.listShifts() : db.listShifts(user.id);
      return sendJson(res, 200, { shifts });
    }

    if (method === 'POST' && pathname === '/api/shifts') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const { dayOfWeek, startTime, endTime, userId } = body;
      if (dayOfWeek === undefined || !startTime || !endTime || !userId) {
        return sendJson(res, 400, { error: 'dayOfWeek, startTime, endTime, and userId are required' });
      }

      const uid = parseInt(userId, 10);
      const id = db.createShift({ dayOfWeek: parseInt(dayOfWeek, 10), startTime, endTime, userId: uid });
      shiftLogStore.ensureEngineerFolder(db.getUserById(uid));
      db.logAudit(user.id, 'SHIFT_CREATED', `Scheduled shift for user #${userId} on day ${dayOfWeek} (${startTime}-${endTime})`);
      return sendJson(res, 201, { success: true, id });
    }

    if (method === 'PUT' && pathname === '/api/shifts/slot') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const { dayOfWeek, startTime, endTime, userId } = body;
      if (dayOfWeek === undefined || !startTime || !endTime) {
        return sendJson(res, 400, { error: 'dayOfWeek, startTime, and endTime are required' });
      }

      const assignedUserId = userId ? parseInt(userId, 10) : null;
      db.assignShiftSlot({
        dayOfWeek: parseInt(dayOfWeek, 10),
        startTime,
        endTime,
        userId: assignedUserId,
      });
      if (assignedUserId) {
        shiftLogStore.ensureEngineerFolder(db.getUserById(assignedUserId));
      }

      db.logAudit(user.id, 'SHIFT_UPDATED', `Updated shift for day ${dayOfWeek} (${startTime}-${endTime}) to user #${userId || 'none'}`);
      handoverManager.syncRosterToStatus();
      return sendJson(res, 200, { success: true, shifts: db.listShifts() });
    }

    if (method === 'POST' && pathname === '/api/shifts/batch') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const { assignments } = body;
      if (!Array.isArray(assignments)) {
        return sendJson(res, 400, { error: 'assignments array required' });
      }

      const mappedAssignments = assignments.map((a) => ({
        dayOfWeek: parseInt(a.dayOfWeek, 10),
        startTime: a.startTime,
        endTime: a.endTime,
        userId: a.userId ? parseInt(a.userId, 10) : null,
      }));
      db.batchAssignShifts(mappedAssignments);
      for (const uid of new Set(mappedAssignments.map((a) => a.userId).filter(Boolean))) {
        shiftLogStore.ensureEngineerFolder(db.getUserById(uid));
      }

      db.logAudit(user.id, 'SHIFTS_BATCH_UPDATED', `Batch assigned ${assignments.length} shift slots`);
      handoverManager.syncRosterToStatus();
      return sendJson(res, 200, { success: true, shifts: db.listShifts() });
    }

    const shiftParamMatch = pathname.match(/^\/api\/shifts\/(\d+)$/);
    if (shiftParamMatch && method === 'DELETE') {
      const shiftId = parseInt(shiftParamMatch[1], 10);
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      db.deleteShift(shiftId);
      db.logAudit(user.id, 'SHIFT_DELETED', `Deleted shift #${shiftId}`);
      return sendJson(res, 200, { success: true });
    }

    // ── Weekly Roster (Date-Aware Schedule + Shift Reassignment) ─────────────
    if (method === 'GET' && pathname === '/api/roster') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      const weekStartParam = parsedUrl.searchParams.get('weekStart') || null;
      try {
        const roster = db.getRosterForWeek(weekStartParam);
        return sendJson(res, 200, { roster });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (method === 'PUT' && pathname === '/api/roster/slot') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const { shiftDate, dayOfWeek, startTime, userId, scope = 'date', reason = '', revertToTemplate = false } = body;
      const slotDef = ROSTER_SLOTS.find((s) => s.startTime === startTime);
      if (!slotDef) {
        return sendJson(res, 400, { error: 'Invalid shift startTime slot' });
      }

      if (revertToTemplate) {
        if (!isValidIsoDate(shiftDate)) {
          return sendJson(res, 400, { error: 'Valid shiftDate (YYYY-MM-DD) is required to revert override' });
        }
        db.clearRosterOverride(shiftDate, slotDef.startTime);
        db.logAudit(user.id, 'ROSTER_REVERTED', `Reverted shift ${shiftDate} (${slotDef.label}) to weekly template`);
        handoverManager.syncRosterToStatus();
        return sendJson(res, 200, { success: true, roster: db.getRosterForWeek(shiftDate) });
      }

      let assignedUser = null;
      if (userId !== undefined && userId !== null && userId !== '') {
        const uid = parseInt(userId, 10);
        assignedUser = db.getUserById(uid);
        if (!assignedUser || !assignedUser.active || !isOperationalEngineerRole(assignedUser.role)) {
          return sendJson(res, 400, { error: 'Assigned user must be an active Duty Engineer or Backup Engineer' });
        }
        if (scope === 'template' && assignedUser.role !== 'DUTY_ENGINEER') {
          return sendJson(res, 400, { error: 'Standalone Backup Engineers cannot be scheduled in recurring weekly templates; assign them per shift date instead.' });
        }
        shiftLogStore.ensureEngineerFolder(assignedUser);
      }

      const assignedId = assignedUser ? assignedUser.id : null;

      if (scope === 'template') {
        const effectiveDow = isValidIsoDate(shiftDate)
          ? new Date(`${shiftDate}T00:00:00Z`).getUTCDay()
          : parseInt(dayOfWeek, 10);
        if (Number.isNaN(effectiveDow) || effectiveDow < 0 || effectiveDow > 6) {
          return sendJson(res, 400, { error: 'Valid dayOfWeek or shiftDate is required' });
        }
        db.assignShiftSlot({
          dayOfWeek: effectiveDow,
          startTime: slotDef.startTime,
          endTime: slotDef.endTime,
          userId: assignedId,
        });
        if (isValidIsoDate(shiftDate)) {
          db.clearRosterOverride(shiftDate, slotDef.startTime);
        }
        db.logAudit(
          user.id,
          'SHIFT_UPDATED',
          `Updated weekly template day ${effectiveDow} (${slotDef.label}) to ${assignedUser ? assignedUser.name : 'Unassigned'}`
        );
        handoverManager.syncRosterToStatus();
        return sendJson(res, 200, { success: true, roster: db.getRosterForWeek(isValidIsoDate(shiftDate) ? shiftDate : null) });
      }

      if (!isValidIsoDate(shiftDate)) {
        return sendJson(res, 400, { error: 'Valid shiftDate (YYYY-MM-DD) is required' });
      }
      const weekRosterBefore = db.getRosterForWeek(shiftDate);
      const existingSlot = (weekRosterBefore.slots || []).find(
        (s) => s.shiftDate === shiftDate && s.startTime === slotDef.startTime
      );
      const cleanReason = String(reason || '').trim();
      const isReplacingAssigned = Boolean(existingSlot?.userId && assignedId && existingSlot.userId !== assignedId);
      if (isReplacingAssigned && !cleanReason) {
        return sendJson(res, 400, { error: 'A reason is required when replacing a scheduled engineer.' });
      }

      const derivedDow = new Date(`${shiftDate}T00:00:00Z`).getUTCDay();
      db.assignRosterOverride({
        shiftDate,
        dayOfWeek: derivedDow,
        startTime: slotDef.startTime,
        endTime: slotDef.endTime,
        userId: assignedId,
        reason: cleanReason,
        updatedBy: user.id,
      });
      const roleTag = assignedUser && (assignedUser.role === 'BACKUP_ENGINEER' || assignedUser.is_backup) ? ' [Backup]' : '';
      db.logAudit(
        user.id,
        'ROSTER_REASSIGNED',
        `Assigned ${assignedUser ? `${assignedUser.name}${roleTag}` : 'Unassigned'} for ${shiftDate} (${slotDef.label})${existingSlot?.userName && existingSlot.userId !== assignedId ? ` replacing ${existingSlot.userName}` : ''}${cleanReason ? ` — Reason: ${cleanReason}` : ''}`
      );
      await handoverManager.handleAdminSlotReassignment({
        shiftDate,
        startTime: slotDef.startTime,
        newUser: assignedUser,
        reason: cleanReason,
        actor: user,
      });
      return sendJson(res, 200, { success: true, roster: db.getRosterForWeek(shiftDate) });
    }

    if (method === 'POST' && pathname === '/api/roster/batch') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const { weekStart, assignments, scope = 'week' } = body;
      if (!Array.isArray(assignments) || assignments.length === 0) {
        return sendJson(res, 400, { error: 'assignments array required' });
      }
      if (scope !== 'template' && !isValidIsoDate(weekStart)) {
        return sendJson(res, 400, { error: 'Valid weekStart (YYYY-MM-DD) is required' });
      }

      const mapped = [];
      const assignedUsers = new Set();
      for (const a of assignments) {
        const slotDef = ROSTER_SLOTS.find((s) => s.startTime === a.startTime);
        if (!slotDef) return sendJson(res, 400, { error: `Invalid startTime: ${a.startTime}` });
        let uid = null;
        if (a.userId !== undefined && a.userId !== null && a.userId !== '') {
          const parsedId = parseInt(a.userId, 10);
          const eng = db.getUserById(parsedId);
          if (!eng || !eng.active || eng.role !== 'DUTY_ENGINEER') {
            return sendJson(res, 400, { error: `Invalid or inactive Duty Engineer ID: ${a.userId}` });
          }
          uid = eng.id;
          assignedUsers.add(eng);
        }
        if (scope === 'template') {
          const dow = parseInt(a.dayOfWeek, 10);
          if (Number.isNaN(dow) || dow < 0 || dow > 6) {
            return sendJson(res, 400, { error: `Invalid dayOfWeek: ${a.dayOfWeek}` });
          }
          mapped.push({ dayOfWeek: dow, startTime: slotDef.startTime, endTime: slotDef.endTime, userId: uid });
        } else {
          if (!isValidIsoDate(a.shiftDate)) {
            return sendJson(res, 400, { error: `Invalid shiftDate: ${a.shiftDate}` });
          }
          mapped.push({
            shiftDate: a.shiftDate,
            dayOfWeek: new Date(`${a.shiftDate}T00:00:00Z`).getUTCDay(),
            startTime: slotDef.startTime,
            endTime: slotDef.endTime,
            userId: uid,
            reason: a.reason || '',
          });
        }
      }

      if (scope === 'template') {
        db.batchAssignShifts(mapped);
      } else {
        db.batchAssignRosterWeek(mapped, user.id, { isReassignment: Boolean(body.isReassignment) });
      }
      for (const eng of assignedUsers) {
        shiftLogStore.ensureEngineerFolder(eng);
      }

      const targetMonday = isValidIsoDate(weekStart) ? getMondayOfIsoDate(weekStart) : null;
      db.logAudit(user.id, 'ROSTER_BATCH_UPDATED', `Updated ${mapped.length} roster slots (${scope}${targetMonday ? ` for week ${targetMonday}` : ''})`);
      handoverManager.syncRosterToStatus();
      return sendJson(res, 200, { success: true, roster: db.getRosterForWeek(targetMonday) });
    }

    if (method === 'GET' && pathname === '/api/roster/ai-prompts') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });
      return sendJson(res, 200, { prompts: db.listAiRosterPrompts(25) });
    }

    if (method === 'POST' && pathname === '/api/roster/ai-generate') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const settings = getSettings(true);
      if (!String(settings.aiApiKey || '').trim()) {
        return sendJson(res, 400, { error: 'OpenRouter API key is not configured. Save your key in Settings → AI Roster Configuration first.' });
      }

      const body = await parseJsonBody(req);
      try {
        const dutyEngineers = db.listUsers().filter((u) => u.active && u.role === 'DUTY_ENGINEER');
        const result = await generateAiRoster({
          prompt: body.prompt || '',
          answers: body.answers || '',
          skipClarification: Boolean(body.skipClarification),
          dutyEngineers,
          baseDate: body.weekStart || null,
          settings,
        });
        if (String(body.prompt || '').trim() || String(body.answers || '').trim()) {
          db.saveAiRosterPrompt({
            prompt: body.prompt || '',
            answers: body.answers || '',
            weekStart: result.currentWeekStart || body.weekStart || null,
            status: result.status || 'ready',
            summary: result.summary || '',
            userId: user.id,
            userName: user.name,
          });
        }
        if (result.status === 'ready') {
          db.logAudit(
            user.id,
            'ROSTER_AI_GENERATED',
            `Generated 2-week AI roster preview (${result.currentWeekStart} & ${result.nextWeekStart}) using OpenRouter`
          );
        }
        return sendJson(res, 200, { ...result, prompts: db.listAiRosterPrompts(25) });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // ── Audit Logs ───────────────────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/audits') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });
      return sendJson(res, 200, { audits: db.getRecentAudits(100) });
    }

    // ── System Settings ───────────────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/settings') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Authentication required' });
      return sendJson(res, 200, { settings: sanitizeSettingsForRequester(getSettings(), user) });
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const patch = {};
      const currentSettings = getSettings();

      if (body.clients !== undefined) {
        if (!Array.isArray(body.clients)) {
          return sendJson(res, 400, { error: 'clients must be an array' });
        }
        const seenIds = new Set();
        let hasMt = false;
        const currentMt = (currentSettings.clients || []).find((c) => c.id === 'mt');

        for (const entry of body.clients) {
          const name = String(entry?.name || '').trim();
          const id = slugifyClientId(entry?.id || name);
          if (!name || !id) {
            return sendJson(res, 400, { error: 'Each client must have a valid name' });
          }
          if (seenIds.has(id)) {
            return sendJson(res, 400, { error: `Duplicate client "${name}"` });
          }
          seenIds.add(id);

          if (id === 'mt') {
            hasMt = true;
            const cfg = entry?.config || {};
            const monitoredEmail = normalizeEmail(cfg.monitoredEmail);
            const portalLoginEmail = normalizeEmail(cfg.portalLoginEmail);
            const portalUrl = String(cfg.portalUrl || '').trim();
            const incidentViewerUrl = String(cfg.incidentViewerUrl || '').trim();
            const emailInt = parseInt(cfg.emailCheckIntervalMinutes, 10);
            const portalInt = parseInt(cfg.portalCheckIntervalMinutes, 10);

            if (!monitoredEmail || !monitoredEmail.includes('@')) {
              return sendJson(res, 400, { error: `Invalid MT monitored email: ${cfg.monitoredEmail}` });
            }
            if (!portalLoginEmail || !portalLoginEmail.includes('@')) {
              return sendJson(res, 400, { error: `Invalid MT portal login & OTP email: ${cfg.portalLoginEmail}` });
            }
            if (!portalUrl || !/^https?:\/\//i.test(portalUrl)) {
              return sendJson(res, 400, { error: 'Invalid MT portal sign-in URL' });
            }
            if (!incidentViewerUrl || !/^https?:\/\//i.test(incidentViewerUrl)) {
              return sendJson(res, 400, { error: 'Invalid MT incident viewer URL' });
            }
            if (isNaN(emailInt) || emailInt < 1) {
              return sendJson(res, 400, { error: 'MT email check interval must be at least 1 minute' });
            }
            if (isNaN(portalInt) || portalInt < 1) {
              return sendJson(res, 400, { error: 'MT portal check interval must be at least 1 minute' });
            }
          } else if (entry?.config && typeof entry.config === 'object' && Object.keys(entry.config).length > 0) {
            return sendJson(res, 400, {
              error: `Configuration for client "${name}" is Coming Soon and cannot be set yet.`,
            });
          }
        }

        if (!hasMt) {
          return sendJson(res, 400, { error: 'Default client MT cannot be removed' });
        }

        patch.clients = normalizeClients(body.clients, currentSettings.clients);
        if (currentMt && !patch.clients.some((c) => c.id === 'mt')) {
          return sendJson(res, 400, { error: 'Default client MT cannot be removed' });
        }
      }

      if (body.teamsUrl !== undefined) {
        const val = String(body.teamsUrl).trim();
        if (!val || !/^https?:\/\//i.test(val)) return sendJson(res, 400, { error: 'Invalid Teams URL' });
        patch.teamsUrl = val;
      }
      if (body.shiftDurationHours !== undefined) {
        const val = parseFloat(body.shiftDurationHours);
        if (isNaN(val) || val <= 0) return sendJson(res, 400, { error: 'Shift duration must be greater than 0' });
        patch.shiftDurationHours = val;
      }

      if (body.smtpHost !== undefined) patch.smtpHost = String(body.smtpHost || '').trim();
      if (body.smtpPort !== undefined) {
        const val = parseInt(body.smtpPort, 10);
        if (isNaN(val) || val < 1 || val > 65535) return sendJson(res, 400, { error: 'SMTP port must be between 1 and 65535' });
        patch.smtpPort = val;
      }
      if (body.smtpSecure !== undefined) patch.smtpSecure = Boolean(body.smtpSecure);
      if (body.smtpUser !== undefined) patch.smtpUser = String(body.smtpUser || '').trim();
      if (body.clearSmtpPass) {
        patch.smtpPass = '';
      } else if (body.smtpPass !== undefined && String(body.smtpPass) !== '') {
        patch.smtpPass = String(body.smtpPass);
      }
      if (body.smtpFrom !== undefined) patch.smtpFrom = String(body.smtpFrom || '').trim();
      if (body.graphTenantId !== undefined) patch.graphTenantId = String(body.graphTenantId || '').trim();
      if (body.graphClientId !== undefined) patch.graphClientId = String(body.graphClientId || '').trim();
      if (body.clearGraphClientSecret) {
        patch.graphClientSecret = '';
      } else if (body.graphClientSecret !== undefined && String(body.graphClientSecret) !== '') {
        patch.graphClientSecret = String(body.graphClientSecret);
      }
      if (body.graphSenderEmail !== undefined) patch.graphSenderEmail = normalizeEmail(body.graphSenderEmail);
      if (body.clearAiApiKey) {
        patch.aiApiKey = '';
      } else if (body.aiApiKey !== undefined && String(body.aiApiKey).trim() !== '') {
        patch.aiApiKey = String(body.aiApiKey).trim();
      }

      if (body.zohoDomain !== undefined) {
        const cleanDomain = String(body.zohoDomain || '').trim().toLowerCase();
        if (!ALLOWED_ZOHO_DOMAINS.includes(cleanDomain)) {
          return sendJson(res, 400, { error: `Invalid Zoho domain. Allowed: ${ALLOWED_ZOHO_DOMAINS.join(', ')}` });
        }
        patch.zohoDomain = cleanDomain;
      }
      if (body.zohoOrgId !== undefined) patch.zohoOrgId = String(body.zohoOrgId || '').trim();
      if (body.zohoClientId !== undefined) patch.zohoClientId = String(body.zohoClientId || '').trim();
      if (body.clearZohoClientSecret) {
        patch.zohoClientSecret = '';
      } else if (body.zohoClientSecret !== undefined && String(body.zohoClientSecret).trim() !== '') {
        patch.zohoClientSecret = String(body.zohoClientSecret).trim();
      }
      if (body.clearZohoRefreshToken) {
        patch.zohoRefreshToken = '';
      } else if (body.zohoRefreshToken !== undefined && String(body.zohoRefreshToken).trim() !== '') {
        patch.zohoRefreshToken = String(body.zohoRefreshToken).trim();
      }
      if (body.clearZohoWebhookSecret) {
        patch.zohoWebhookSecret = '';
      } else if (body.zohoWebhookSecret !== undefined && String(body.zohoWebhookSecret).trim() !== '') {
        patch.zohoWebhookSecret = String(body.zohoWebhookSecret).trim();
      }
      if (body.zohoPollIntervalMinutes !== undefined) {
        const val = parseInt(body.zohoPollIntervalMinutes, 10);
        if (isNaN(val) || val < 1 || val > 60) {
          return sendJson(res, 400, { error: 'Zoho poll interval must be between 1 and 60 minutes' });
        }
        patch.zohoPollIntervalMinutes = val;
      }

      const updated = updateSettings(patch, user.id);
      if (
        patch.zohoDomain !== undefined ||
        patch.zohoOrgId !== undefined ||
        patch.zohoClientId !== undefined ||
        patch.zohoClientSecret !== undefined ||
        patch.zohoRefreshToken !== undefined ||
        patch.zohoPollIntervalMinutes !== undefined
      ) {
        clearZohoTokenCache();
        scheduleZohoPoller();
      }
      broadcaster.broadcast('settings_updated', sanitizeSettingsForRequester(updated, { role: 'DUTY_ENGINEER' }));
      db.logAudit(user.id, 'SETTINGS_UPDATED', `Admin updated system settings: ${Object.keys(patch).join(', ')}`);
      return sendJson(res, 200, { success: true, settings: sanitizeSettingsForRequester(updated, user) });
    }

    if (method === 'POST' && pathname === '/api/settings/test-zoho') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const currentSettings = getSettings(true);
      const testSettings = {
        zohoDomain: body.zohoDomain ? normalizeZohoDomain(body.zohoDomain) : currentSettings.zohoDomain,
        zohoOrgId: body.zohoOrgId !== undefined ? String(body.zohoOrgId).trim() : currentSettings.zohoOrgId,
        zohoClientId: body.zohoClientId !== undefined ? String(body.zohoClientId).trim() : currentSettings.zohoClientId,
        zohoClientSecret: (body.zohoClientSecret && String(body.zohoClientSecret).trim()) || currentSettings.zohoClientSecret,
        zohoRefreshToken: (body.zohoRefreshToken && String(body.zohoRefreshToken).trim()) || currentSettings.zohoRefreshToken,
      };
      try {
        const resZoho = await testZohoConnection(testSettings);
        db.logAudit(user.id, 'ZOHO_CONFIG_TEST', `Verified Zoho Desk API connection (${resZoho.domain}, orgId=${resZoho.orgId})`);
        return sendJson(res, 200, {
          success: true,
          ...resZoho,
          message: `Connected to Zoho Desk (${resZoho.domain}, Org ${resZoho.orgId}) successfully!`,
        });
      } catch (err) {
        return sendJson(res, 400, { error: `Zoho Desk connection failed: ${err.message}` });
      }
    }

    if (method === 'POST' && pathname === '/api/settings/test-ai') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const currentSettings = getSettings(true);
      const apiKey = String(body.aiApiKey || '').trim() || currentSettings.aiApiKey;

      if (!apiKey) {
        return sendJson(res, 400, { error: 'Please enter an OpenRouter API key before testing.' });
      }
      try {
        const resAi = await testAiConnection({ model: currentSettings.aiModel, apiKey });
        db.logAudit(user.id, 'AI_CONFIG_TEST', `Verified OpenRouter API connection (${resAi.model})`);
        return sendJson(res, 200, {
          success: true,
          ...resAi,
          message: `Connected to OpenRouter (${resAi.model}) successfully!`,
        });
      } catch (err) {
        return sendJson(res, 400, { error: `OpenRouter connection failed: ${err.message}` });
      }
    }

    if (method === 'POST' && pathname === '/api/settings/test-email') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req);
      const to = normalizeEmail(body.to || user.email);
      if (!to || !to.includes('@')) {
        return sendJson(res, 400, { error: 'Valid recipient email address is required' });
      }
      try {
        const result = await credentialEmailSender({
          to,
          subject: 'Watch Desk — System Email Delivery Test',
          body: [
            `Hello ${user.name},`,
            '',
            'This is a test email from Watch Desk Control Plane verifying SMTP / Microsoft Graph API delivery.',
            '',
            '— Watch Desk Control Plane',
          ].join('\n'),
        });
        const channel = result?.channel || 'mail';
        db.logAudit(user.id, 'SYSTEM_EMAIL_TEST', `Sent test system email to ${to} via ${channel}`);
        return sendJson(res, 200, {
          success: true,
          channel,
          message: `Test email sent successfully to ${to} (via ${String(channel).toUpperCase()}).`,
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // ── Per-Engineer Microsoft Interactive Setup ─────────────────────────────
    if (method === 'POST' && pathname === '/api/microsoft/connect/start') {
      const user = getAuthenticatedUser(req);
      if (!user || !isOperationalEngineerRole(user.role)) {
        return sendJson(res, 403, { error: 'Duty or Backup Engineer role required' });
      }
      try {
        const isActiveShiftOwner = handoverManager.activeSession?.dutyEngineer?.id === user.id;
        const status = await microsoftConnect.startSession(user, { isActiveShiftOwner });
        return sendJson(res, 200, { success: true, ...status });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (method === 'GET' && pathname === '/api/microsoft/connect/frame') {
      const user = getAuthenticatedUser(req);
      if (!user || !isOperationalEngineerRole(user.role)) {
        return sendJson(res, 403, { error: 'Duty or Backup Engineer role required' });
      }
      try {
        const { buffer, status } = await microsoftConnect.getFrame(user.id);
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': buffer.length,
          'Cache-Control': 'no-store',
          'X-Microsoft-Url': status.url || '',
          'X-Microsoft-Tab': status.activeTab || 'outlook',
        });
        res.end(buffer);
        return;
      } catch (err) {
        return sendJson(res, 404, { error: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/microsoft/connect/navigate') {
      const user = getAuthenticatedUser(req);
      if (!user || !isOperationalEngineerRole(user.role)) {
        return sendJson(res, 403, { error: 'Duty or Backup Engineer role required' });
      }
      try {
        const body = await parseJsonBody(req);
        const status = await microsoftConnect.navigateTab(user.id, body.target, { reload: Boolean(body.reload) });
        return sendJson(res, 200, { success: true, ...status });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/microsoft/connect/input') {
      const user = getAuthenticatedUser(req);
      if (!user || !isOperationalEngineerRole(user.role)) {
        return sendJson(res, 403, { error: 'Duty or Backup Engineer role required' });
      }
      try {
        const body = await parseJsonBody(req);
        const status = await microsoftConnect.sendInput(user.id, body);
        return sendJson(res, 200, { success: true, ...status });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/microsoft/connect/verify') {
      const user = getAuthenticatedUser(req);
      if (!user || !isOperationalEngineerRole(user.role)) {
        return sendJson(res, 403, { error: 'Duty or Backup Engineer role required' });
      }
      try {
        const isActiveShiftOwner = handoverManager.activeSession?.dutyEngineer?.id === user.id;
        const updatedUser = await microsoftConnect.verifyAndComplete(user, { db, isActiveShiftOwner });
        db.logAudit(user.id, 'MICROSOFT_CONNECTED', `Connected personal Microsoft session (${updatedUser.microsoft_email || updatedUser.username})`);
        return sendJson(res, 200, {
          success: true,
          user: formatSessionUser(updatedUser),
          message: `Microsoft Outlook & Teams connected${updatedUser.microsoft_email ? ` (${updatedUser.microsoft_email})` : ''}.`,
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/microsoft/connect/close') {
      const user = getAuthenticatedUser(req);
      if (!user || !isOperationalEngineerRole(user.role)) {
        return sendJson(res, 403, { error: 'Duty or Backup Engineer role required' });
      }
      await microsoftConnect.closeSession(user.id).catch(() => { });
      return sendJson(res, 200, { success: true });
    }

    // ── SOP Document (All Users View; Admin Only Upload/Edit/Delete) ──────────
    if (method === 'GET' && pathname === '/api/sop') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      return sendJson(res, 200, { sop: sanitizeSopForApi(db.getSopDocument()) });
    }

    if (method === 'GET' && pathname === '/api/sop/file') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      const doc = db.getSopDocument();
      if (!doc || !doc.hasFile || !doc.storagePath || !fs.existsSync(doc.storagePath)) {
        return sendJson(res, 404, { error: 'No SOP file has been uploaded yet.' });
      }
      const forceDownload = parsedUrl.searchParams.get('download') === '1';
      const disposition = (!forceDownload && doc.fileExt === 'pdf') ? 'inline' : 'attachment';
      const safeName = String(doc.fileName || `sop.${doc.fileExt || 'pdf'}`).replace(/["\r\n]/g, '_');
      const fileBuf = fs.readFileSync(doc.storagePath);
      res.writeHead(200, {
        'Content-Type': doc.mimeType || 'application/octet-stream',
        'Content-Length': fileBuf.length,
        'Content-Disposition': `${disposition}; filename="${safeName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      });
      res.end(fileBuf);
      return;
    }

    if (method === 'POST' && pathname === '/api/sop') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req, 4 * 1024 * 1024);
      let processed;
      try {
        processed = validateAndProcessSopUpload({
          fileName: body.fileName,
          fileBase64: body.fileBase64,
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }

      const sopDir = getSopDir();
      fs.mkdirSync(sopDir, { recursive: true });
      const prev = db.getSopDocument();
      const targetPath = path.join(sopDir, `sop.${processed.fileExt}`);
      if (prev?.storagePath && prev.storagePath !== targetPath) {
        try { fs.rmSync(prev.storagePath, { force: true }); } catch (_) {}
      }
      fs.writeFileSync(targetPath, processed.buffer);

      const cleanTitle = String(body.title || '').trim() || processed.fileName.replace(/\.[^.]+$/, '') || 'Standard Operating Procedure (SOP)';
      const cleanDesc = String(body.description || '').trim();
      const saved = db.saveSopDocument({
        title: cleanTitle,
        description: cleanDesc,
        fileName: processed.fileName,
        fileExt: processed.fileExt,
        mimeType: processed.mimeType,
        fileSize: processed.fileSize,
        storagePath: targetPath,
        renderedHtml: processed.renderedHtml,
        updatedBy: user.id,
        updatedByName: user.name,
      });

      broadcaster.broadcast('sop_updated', { sop: sanitizeSopForApi(saved) });
      db.logAudit(user.id, 'SOP_UPLOADED', `Admin ${user.username} uploaded SOP "${saved.title}" (${saved.fileName}, ${saved.fileSize} bytes)`);
      return sendJson(res, 200, { success: true, sop: sanitizeSopForApi(saved) });
    }

    if (method === 'PUT' && pathname === '/api/sop') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const body = await parseJsonBody(req, 2 * 1024 * 1024);
      const existing = db.getSopDocument();
      const nextHtml = body.renderedHtml !== undefined ? sanitizeSopHtml(body.renderedHtml) : (existing?.renderedHtml || '');
      const cleanTitle = body.title !== undefined ? String(body.title).trim() : (existing?.title || '');
      if (!existing && !cleanTitle && !nextHtml) {
        return sendJson(res, 400, { error: 'Upload a PDF/DOCX file or provide a title and content first.' });
      }

      const saved = db.saveSopDocument({
        title: cleanTitle || existing?.title || 'Standard Operating Procedure (SOP)',
        description: body.description !== undefined ? String(body.description).trim() : (existing?.description || ''),
        fileName: existing?.fileName || '',
        fileExt: existing?.fileExt || '',
        mimeType: existing?.mimeType || '',
        fileSize: existing?.fileSize || 0,
        storagePath: existing?.storagePath || '',
        renderedHtml: nextHtml,
        updatedBy: user.id,
        updatedByName: user.name,
      });

      broadcaster.broadcast('sop_updated', { sop: sanitizeSopForApi(saved) });
      db.logAudit(user.id, 'SOP_UPDATED', `Admin ${user.username} updated SOP "${saved.title}"`);
      return sendJson(res, 200, { success: true, sop: sanitizeSopForApi(saved) });
    }

    if (method === 'DELETE' && pathname === '/api/sop') {
      const user = getAuthenticatedUser(req);
      if (!user || user.role !== 'ADMIN') return sendJson(res, 403, { error: 'Admin role required' });

      const existing = db.getSopDocument();
      db.deleteSopDocument();
      broadcaster.broadcast('sop_updated', { sop: null });
      db.logAudit(user.id, 'SOP_DELETED', `Admin ${user.username} removed SOP${existing?.title ? ` "${existing.title}"` : ''}`);
      return sendJson(res, 200, { success: true });
    }

    // ── Zoho Tickets Monitoring & Webhook ──────────────────────────────────
    if (method === 'POST' && pathname === '/api/tickets/zoho-webhook') {
      const settings = getSettings(true);
      if (!verifyZohoWebhookSecret(req, parsedUrl, settings.zohoWebhookSecret)) {
        return sendJson(res, 401, { error: 'Invalid Zoho webhook secret' });
      }
      const body = await parseJsonBody(req, 2 * 1024 * 1024);
      const parsedTickets = extractZohoWebhookTickets(body);
      if (parsedTickets.length === 0) {
        return sendJson(res, 400, { error: 'No valid Zoho ticket payload found' });
      }

      const saved = [];
      for (const t of parsedTickets) {
        const resUpsert = db.upsertTicket(t);
        saved.push(resUpsert.ticket);
        if (resUpsert.newlyAssignedToUserId) {
          broadcaster.broadcast('ticket_assigned', {
            userId: resUpsert.newlyAssignedToUserId,
            ticket: resUpsert.ticket,
          });
          db.logAudit(
            resUpsert.newlyAssignedToUserId,
            'TICKET_ASSIGNED',
            `Zoho Ticket #${resUpsert.ticket.ticketNumber} ("${resUpsert.ticket.subject}") assigned to ${resUpsert.ticket.assignedUserName || resUpsert.ticket.assigneeEmail}`
          );
        }
      }
      broadcaster.broadcast('tickets_updated', { count: saved.length });
      return sendJson(res, 200, { success: true, processed: saved.length, tickets: saved });
    }

    if (method === 'GET' && pathname === '/api/tickets') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });

      const statusFilter = parsedUrl.searchParams.get('status') || '';
      const assigneeParam = parsedUrl.searchParams.get('assigneeUserId');
      const searchParam = parsedUrl.searchParams.get('search') || '';
      const assigneeUserId = user.role === 'ADMIN' && assigneeParam ? parseInt(assigneeParam, 10) : null;

      const tickets = db.listTickets({
        role: user.role,
        userId: user.id,
        status: statusFilter,
        assigneeUserId: Number.isInteger(assigneeUserId) ? assigneeUserId : null,
        search: searchParam,
      });

      const unseenTickets = user.role === 'ADMIN' ? [] : db.getUnseenTicketsForUser(user.id);
      return sendJson(res, 200, {
        tickets,
        unseenCount: unseenTickets.length,
        unseenTickets,
        zohoApiConfigured: isZohoApiConfigured(getSettings()),
      });
    }

    if (method === 'POST' && pathname === '/api/tickets/sync') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      const settings = getSettings(true);
      try {
        const result = await syncTicketsFromZoho({ db, settings });
        for (const item of result.newlyAssigned) {
          broadcaster.broadcast('ticket_assigned', { userId: item.userId, ticket: item.ticket });
        }
        broadcaster.broadcast('tickets_updated', { count: result.synced });
        db.logAudit(user.id, 'ZOHO_TICKETS_SYNCED', `Synced ${result.synced} Zoho ticket(s)`);
        return sendJson(res, 200, {
          success: true,
          synced: result.synced,
          newlyAssignedCount: result.newlyAssigned.length,
          message: `Synced ${result.synced} ticket(s) from Zoho Desk.`,
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    const ticketSeenMatch = pathname.match(/^\/api\/tickets\/(\d+)\/seen$/);
    if (ticketSeenMatch && method === 'POST') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      const ticketId = parseInt(ticketSeenMatch[1], 10);
      const ticket = db.getTicketById(ticketId);
      if (!ticket) return sendJson(res, 404, { error: 'Ticket not found' });
      if (user.role !== 'ADMIN' && ticket.assignedUserId !== user.id) {
        return sendJson(res, 403, { error: 'Access denied' });
      }
      if (ticket.assignedUserId === user.id) {
        db.markTicketSeen(ticketId, user.id);
      }
      const unseenTickets = user.role === 'ADMIN' ? [] : db.getUnseenTicketsForUser(user.id);
      return sendJson(res, 200, { success: true, unseenCount: unseenTickets.length, unseenTickets });
    }

    const ticketCloseMatch = pathname.match(/^\/api\/tickets\/(\d+)\/close$/);
    if (ticketCloseMatch && method === 'POST') {
      const user = getAuthenticatedUser(req);
      if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
      if (!isOperationalEngineerRole(user.role)) {
        return sendJson(res, 403, { error: 'Only the assigned Duty or Backup Engineer can mark a ticket as closed.' });
      }
      const ticketId = parseInt(ticketCloseMatch[1], 10);
      const ticket = db.getTicketById(ticketId);
      if (!ticket) return sendJson(res, 404, { error: 'Ticket not found' });
      if (ticket.assignedUserId !== user.id) {
        return sendJson(res, 403, { error: 'You can only close tickets assigned to you.' });
      }
      if (String(ticket.status || '').toLowerCase() === 'closed') {
        return sendJson(res, 200, { success: true, ticket, zohoSynced: false, message: 'Ticket is already closed.' });
      }

      const body = await parseJsonBody(req);
      const resolutionNote = String(body.resolutionNote || '').trim();
      const settings = getSettings(true);

      let zohoResult = { zohoSynced: false, warning: null };
      if (isZohoApiConfigured(settings)) {
        try {
          zohoResult = await closeTicketInZoho({ ticket, resolutionNote, settings });
        } catch (err) {
          return sendJson(res, 502, {
            error: `Failed to close ticket in Zoho Desk: ${err.message}`,
          });
        }
      }

      const updatedTicket = db.closeTicket(ticketId, {
        closedByUserId: user.id,
        resolutionNote,
      });
      db.logAudit(
        user.id,
        'TICKET_CLOSED',
        `Closed Ticket #${updatedTicket.ticketNumber} ("${updatedTicket.subject}")${zohoResult.zohoSynced ? ' [Synced to Zoho]' : ''}`
      );
      broadcaster.broadcast('tickets_updated', { ticketId: updatedTicket.id });
      return sendJson(res, 200, {
        success: true,
        ticket: updatedTicket,
        zohoSynced: zohoResult.zohoSynced,
        warning: zohoResult.warning,
        message: zohoResult.zohoSynced
          ? `Ticket #${updatedTicket.ticketNumber} marked as Closed and synced to Zoho Desk.`
          : `Ticket #${updatedTicket.ticketNumber} marked as Closed.`,
      });
    }

    // ── Health ───────────────────────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        status: 'healthy',
        version: APP_VERSION_INFO.version,
        versionLabel: APP_VERSION_INFO.label,
        timestamp: new Date().toISOString(),
      });
    }

    return sendJson(res, 404, { error: 'Route not found' });
  } catch (err) {
    if (err.message === 'Payload too large') {
      return sendJson(res, 413, { error: 'Payload too large' });
    }
    logger.error(`API Server Exception: ${err.message}`);
    return sendJson(res, 500, { error: 'Internal Server Error', message: err.message });
  }
});

function runRetentionCleanup() {
  try {
    db.pruneOldRecords(24);
    broadcaster.updateStatus({ incidentCallReports: db.getRecentIncidentCallReports(24) });
  } catch (_) { }
  try { logger.pruneHistory(24 * 3600 * 1000); } catch (_) { }
  try { pruneBrowserCache(24 * 3600 * 1000); } catch (_) { }
  try { shiftLogStore.pruneOldLogs(30); } catch (_) { }
}
runRetentionCleanup();
setInterval(runRetentionCleanup, 6 * 3600 * 1000).unref();

let zohoPollTimer = null;
async function runZohoPollOnce() {
  try {
    const settings = getSettings(true);
    if (!isZohoApiConfigured(settings)) return;
    const res = await syncTicketsFromZoho({ db, settings });
    for (const item of res.newlyAssigned) {
      broadcaster.broadcast('ticket_assigned', { userId: item.userId, ticket: item.ticket });
    }
    if (res.synced > 0) {
      broadcaster.broadcast('tickets_updated', { count: res.synced });
    }
  } catch (err) {
    logger.warn(`Zoho Tickets background sync failed: ${err.message}`);
  }
}

function scheduleZohoPoller() {
  if (zohoPollTimer) {
    clearInterval(zohoPollTimer);
    zohoPollTimer = null;
  }
  const settings = getSettings(true);
  if (!isZohoApiConfigured(settings)) return;
  const intervalMin = Math.max(1, Math.min(60, parseInt(settings.zohoPollIntervalMinutes, 10) || 2));
  zohoPollTimer = setInterval(runZohoPollOnce, intervalMin * 60 * 1000);
  if (typeof zohoPollTimer.unref === 'function') zohoPollTimer.unref();
}
scheduleZohoPoller();

function startServer(port = PORT) {
  return new Promise((resolve, reject) => {
    let retries = 0;
    server.once('listening', () => {
      logger.section(`ENTERPRISE INCIDENT AUTOMATION SERVER STARTED`);
      logger.info(`Web UI & REST API running at: http://localhost:${port}`);
      resolve(server);
    });
    // shortcut: uses lsof on POSIX, upgrade if Windows port reclaim is needed
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && retries < 5) {
        retries += 1;
        try {
          const pids = require('node:child_process')
            .execFileSync('lsof', ['-ti', `:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' })
            .trim()
            .split(/\s+/)
            .map(Number)
            .filter((pid) => pid && pid !== process.pid);
          for (const pid of pids) process.kill(pid, retries > 2 ? 'SIGKILL' : 'SIGTERM');
          if (retries === 1 && pids.length > 0) {
            logger.warn(`Stopped previous server on port ${port} (PID ${pids.join(', ')}). Rebinding...`);
          }
          setTimeout(() => server.listen(port), 300);
          return;
        } catch (_) { }
      }
      reject(err);
    });
    server.listen(port);
  });
}

if (require.main === module) {
  const shutdown = async () => {
    try { server.close(); } catch (_) { }
    stopAlarm();
    const markerPath = getPatchResumeMarkerPath();
    if (hasPatchResumeMarker() && handoverManager.getActiveSession()) {
      let patchVer = '';
      try { patchVer = fs.readFileSync(markerPath, 'utf8').trim(); } catch (_) { }
      shiftLogStore.pauseShiftLogForPatch(Date.now(), patchVer);
    } else {
      shiftLogStore.closeShiftLog(Date.now(), 'Server stopped');
    }
    await microsoftConnect.closeAll().catch(() => { });
    await worker.stopWorker().catch(() => { });
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled promise rejection: ${reason?.stack || reason}`);
  });
  process.on('uncaughtException', (err) => {
    logger.error(`Uncaught exception: ${err?.stack || err}`);
  });
  startServer();
}

module.exports = {
  server,
  startServer,
  setCredentialEmailSender,
};
