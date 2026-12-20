'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const audio = require('./desktopAudio');
const path = require('path');
const axios = require('axios');
const logger = require('./logger');

const controlFile = path.join(__dirname, '..', '.incident-alarm-' + process.pid);
const players = new Set();
let active = false;
let generation = 0;
let alarmTimer, controlTimer, speechTimer;

// Background retry queue for Grafana Cloud OnCall in case network drops
let phoneRetryTimer = null;
const pendingPhoneAlerts = [];
const activeOncallAlerts = [];
const MAX_ACTIVE_ONCALL_ALERTS = 50;
const MAX_PENDING_PHONE_ALERTS = 20;
const MAX_ONCALL_RETRY_AGE_MS = 15 * 60 * 1000;

function stopLocalAudio() {
  active = false;
  generation++;
  clearTimeout(alarmTimer);
  clearInterval(controlTimer);
  clearTimeout(speechTimer);
  for (const child of players) child.kill('SIGKILL');
  players.clear();
  fs.rmSync(controlFile, { force: true });
}

/**
 * Kills all active alarm processes and stops pending retries.
 */
function stopAlarm() {
  stopLocalAudio();
  clearInterval(phoneRetryTimer);
  phoneRetryTimer = null;
}

process.on('exit', () => { if (active) stopAlarm(); });

/**
 * Returns dynamic voice speech messages tailored to the specific failure or incident.
 */
function getSpeechMessagesForReason(reason = '', alarmType = 'incident') {
  if (alarmType === 'resolved') {
    return [
      'NOTIFICATION! PORTAL INCIDENT RESOLVED! ACKNOWLEDGE ON DASHBOARD!',
      'UPDATE! SECURITY INCIDENT STATE IS NOW RESOLVED!',
    ];
  }

  const lower = (reason || '').toLowerCase();

  if (lower.includes('internet')) {
    return [
      'ALARM! INTERNET CONNECTION LOST! WAKE UP!',
      'EMERGENCY! NO INTERNET DETECTED! CHECK WI FI! WAKE UP!',
      'CRITICAL ALERT! INTERNET DISCONNECTED! WAKE UP NOW!',
    ];
  }

  if (lower.includes('email') || lower.includes('outlook')) {
    return [
      'ALARM! EMAIL MONITOR FAILED TO OPEN! WAKE UP!',
      'EMERGENCY! OUTLOOK MAILBOX CANNOT BE ACCESSED! WAKE UP!',
      'CRITICAL ALERT! EMAIL CHECK FAILED! WAKE UP NOW!',
    ];
  }

  if (lower.includes('portal')) {
    return [
      'ALARM! PORTAL FAILED TO OPEN OR LOGIN! WAKE UP!',
      'EMERGENCY! CANNOT LOGIN TO ASSERTION PORTAL! WAKE UP!',
      'CRITICAL ALERT! PORTAL CHECK FAILED! WAKE UP NOW!',
    ];
  }

  if (lower.includes('teams')) {
    return [
      'ALARM! TEAMS MESSAGE FAILED TO SEND! WAKE UP!',
      'EMERGENCY! COULD NOT DELIVER TEAMS STATUS UPDATE! WAKE UP!',
      'CRITICAL ALERT! TEAMS NOTIFICATION FAILED! WAKE UP NOW!',
    ];
  }

  // Default: incident detected
  return [
    'ALARM! ALARM! INCIDENT DETECTED! WAKE UP!',
    'EMERGENCY! CHECK THE INCIDENT! WAKE UP!',
    'CRITICAL ALERT! WAKE UP NOW!',
  ];
}

function resolveDutyEngineerVolume(options = {}) {
  const clamp = (v) => Math.min(100, Math.max(15, Math.round(Number(v))));
  if (options.volumePercent !== undefined && Number.isFinite(Number(options.volumePercent))) {
    return clamp(options.volumePercent);
  }
  if (options.userId) {
    try {
      const db = getSafeDb(options.db);
      const u = db ? db.getUserById(options.userId) : null;
      if (u && Number.isFinite(Number(u.alarm_volume_percent))) {
        return clamp(u.alarm_volume_percent);
      }
    } catch (_) {}
  }
  return 45;
}

// Restart the five-minute local alarm with the current warning message.
async function playLaptopAlarm(reason = '', options = {}) {
  if (active) stopLocalAudio();
  const current = ++generation;
  fs.writeFileSync(controlFile, '', { mode: 0o600 });
  active = true;
  const alarmVolume = resolveDutyEngineerVolume(options);
  try { audio.setVolume(alarmVolume); } catch (error) { logger.error('Volume control failed: ' + error.message); }
  const messages = getSpeechMessagesForReason(reason, options.alarmType);
  let nextMessage = 0;
  function launch(speech) {
    if (current !== generation) return;
    const child = audio.play(speech ? messages[nextMessage++ % messages.length] : undefined);
    players.add(child);
    child.on('error', error => logger.error('Audio launch failed: ' + error.message));
    child.once('close', code => {
      players.delete(child);
      if (current !== generation) return;
      if (code !== 0) {
        logger.error('Audio process stopped unexpectedly: ' + code);
        return;
      }
      if (speech) speechTimer = setTimeout(() => launch(true), 15000);
      else launch(false);
    });
  }
  for (let i = 0; i < 3; i++) launch(false);
  launch(true);
  controlTimer = setInterval(() => {
    if (!fs.existsSync(controlFile)) stopAlarm();
  }, 200);
  alarmTimer = setTimeout(stopLocalAudio, 5 * 60000);
}

function isValidHttpUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const parsed = new URL(urlStr.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function getSafeDb(explicitDb = null) {
  if (explicitDb) return explicitDb;
  try {
    return require('./db/database').getDb();
  } catch (_) {
    return null;
  }
}

/**
 * Resolves Grafana Cloud OnCall webhook target(s) for the current alarm.
 * Each Duty Engineer has their own personal Grafana Cloud OnCall webhook URL
 * (`users.oncall_webhook_url`) so alerts ring only the active Duty Engineer's phone.
 * In legacy CLI mode (when no userId/userIds is supplied), uses `GRAFANA_ONCALL_WEBHOOK_URL`.
 */
function resolveTargetWebhooks(options = {}) {
  const cliUrl = (process.env.GRAFANA_ONCALL_WEBHOOK_URL || '').trim();
  const targets = [];
  const seenUrls = new Set();

  const addTarget = (url, label, user = null) => {
    const clean = (url || '').trim();
    if (!isValidHttpUrl(clean) || seenUrls.has(clean)) return false;
    seenUrls.add(clean);
    targets.push({ url: clean, label, user });
    return true;
  };

  if (options.webhookUrl !== undefined) {
    addTarget(options.webhookUrl, options.targetLabel || 'Direct Webhook Target', options.user || null);
    return targets;
  }

  const db = getSafeDb(options.db);

  if (Array.isArray(options.userIds) && options.userIds.length > 0) {
    const uniqueIds = [...new Set(options.userIds.filter(Boolean))];
    for (const uid of uniqueIds) {
      const u = db ? db.getUserById(uid) : null;
      if (!u || !u.active || u.role !== 'DUTY_ENGINEER') continue;
      if (isValidHttpUrl(u.oncall_webhook_url)) {
        addTarget(u.oncall_webhook_url, `${u.name} (@${u.username})`, u);
      } else {
        logger.warn(`Duty Engineer ${u.name} (@${u.username}) has no personal Grafana Cloud OnCall webhook configured.`);
      }
    }
    return targets;
  }

  if (options.userId) {
    const u = db ? db.getUserById(options.userId) : null;
    if (u && u.role === 'DUTY_ENGINEER' && isValidHttpUrl(u.oncall_webhook_url)) {
      addTarget(u.oncall_webhook_url, `${u.name} (@${u.username})`, u);
    } else if (u) {
      logger.warn(
        `Duty Engineer ${u.name} (@${u.username}) has no personal Grafana Cloud OnCall webhook configured.`
      );
    }
    return targets;
  }

  if (isValidHttpUrl(cliUrl)) {
    addTarget(cliUrl, 'CLI OnCall Webhook', null);
  }

  return targets;
}

function getAlertTitle(message, customTitle = null) {
  if (customTitle) return customTitle;
  const lower = (message || '').toLowerCase();
  if (lower.includes('internet')) {
    return '🌐🚨 INTERNET OUTAGE ALERT — WAKE UP! 🚨🌐';
  }
  if (lower.includes('email') || lower.includes('outlook')) {
    return '📧🚨 EMAIL MONITOR OUTAGE — WAKE UP! 🚨📧';
  }
  if (lower.includes('portal')) {
    return '🔒🚨 PORTAL LOGIN OUTAGE — WAKE UP! 🚨🔒';
  }
  if (lower.includes('teams')) {
    return '💬🚨 TEAMS DELIVERY OUTAGE — WAKE UP! 🚨💬';
  }
  return '🚨🚨 CRITICAL INCIDENT ALERT — WAKE UP! 🚨🚨';
}

/**
 * Builds a Grafana Cloud OnCall Formatted Webhook JSON payload.
 * Uses `alert_uid` + `state` (`alerting` | `ok`) for grouping and auto-resolution.
 */
function buildOncallPayload({ alertUid, state = 'alerting', title, message, targetUser = null }) {
  const payload = {
    alert_uid: alertUid,
    state,
    title,
    message,
    severity: 'critical',
    source: 'watch-desk',
    timestamp_ist: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
  };

  if (targetUser) {
    payload.duty_engineer = {
      id: targetUser.id,
      username: targetUser.username,
      name: targetUser.name,
      email: targetUser.email,
    };
  }

  return payload;
}

/**
 * Starts background retry worker for Grafana Cloud OnCall alerts if network was down.
 */
function startOncallRetryQueue(entry) {
  if (pendingPhoneAlerts.length >= MAX_PENDING_PHONE_ALERTS) {
    pendingPhoneAlerts.shift();
  }
  pendingPhoneAlerts.push({ ...entry, createdAt: entry.createdAt || Date.now() });
  if (phoneRetryTimer) return;

  logger.warn('Grafana Cloud OnCall alert queued for network recovery retry...');
  phoneRetryTimer = setInterval(async () => {
    const now = Date.now();
    while (pendingPhoneAlerts.length > 0 && now - pendingPhoneAlerts[0].createdAt > MAX_ONCALL_RETRY_AGE_MS) {
      const expired = pendingPhoneAlerts.shift();
      logger.warn(`Dropping expired Grafana Cloud OnCall retry alert for ${expired.targetLabel} after 15m.`);
    }

    if (pendingPhoneAlerts.length === 0) {
      clearInterval(phoneRetryTimer);
      phoneRetryTimer = null;
      return;
    }

    const item = pendingPhoneAlerts[0];
    try {
      const response = await axios.post(item.webhookUrl, item.payload, {
        timeout: 8000,
        headers: { 'Content-Type': 'application/json' },
      });
      if (response.status >= 200 && response.status < 300) {
        logger.success(
          `✅ Queued Grafana Cloud OnCall alert delivered to ${item.targetLabel}! (uid: ${item.payload.alert_uid})`
        );
        pendingPhoneAlerts.shift();
      }
    } catch (_) {
      // Still offline, will retry on next tick
    }
  }, 5000);
  if (phoneRetryTimer.unref) phoneRetryTimer.unref();
}

function trackActiveAlert(alertRecord) {
  activeOncallAlerts.push(alertRecord);
  if (activeOncallAlerts.length > MAX_ACTIVE_ONCALL_ALERTS) {
    activeOncallAlerts.shift();
  }
}

/**
 * Sends a critical alert to Grafana Cloud OnCall Formatted Webhook(s)
 * configured for the active Duty Engineer (or target users / fallback).
 *
 * @param {string} message
 * @param {string|null} [customTitle]
 * @param {object} [options]
 */
async function sendPhoneAlarm(message, customTitle = null, options = {}) {
  const targets = resolveTargetWebhooks(options);

  if (targets.length === 0) {
    logger.warn('Grafana Cloud OnCall not configured for active Duty Engineer. Skipping phone alarm.');
    if (options.throwOnMissing) {
      throw new Error('No Grafana Cloud OnCall webhook URL configured');
    }
    return { sent: [], failed: [], skipped: true };
  }

  const title = getAlertTitle(message, customTitle);
  const sent = [];
  const failed = [];

  for (const target of targets) {
    const alertUid = options.alertUid || `incident-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const state = options.state || 'alerting';
    const payload = buildOncallPayload({
      alertUid,
      state,
      title,
      message,
      targetUser: target.user,
    });

    logger.alarm(`📱 SENDING GRAFANA CLOUD ONCALL ALERT -> [${target.label}]: ${message}`);

    try {
      const response = await axios.post(target.url, payload, {
        timeout: 8000,
        headers: { 'Content-Type': 'application/json' },
      });

      if (response.status >= 200 && response.status < 300) {
        logger.success(`Grafana Cloud OnCall alert delivered to [${target.label}] (uid: ${alertUid})`);
        if (state === 'alerting') {
          trackActiveAlert({ alertUid, webhookUrl: target.url, title, targetLabel: target.label });
        }
        sent.push({ targetLabel: target.label, alertUid, status: response.status });
      } else {
        throw new Error(`Unexpected HTTP status ${response.status}`);
      }
    } catch (err) {
      logger.error(`Failed to send Grafana Cloud OnCall alert to [${target.label}]: ${err.message}`);
      failed.push({ targetLabel: target.label, error: err.message });
      if (options.throwOnError) {
        throw err;
      }
      if (!options.noRetry) {
        startOncallRetryQueue({ webhookUrl: target.url, payload, targetLabel: target.label });
      }
    }
  }

  return { sent, failed, skipped: false };
}

/**
 * Sends `state: "ok"` auto-resolution payloads for any active Grafana Cloud OnCall
 * alerts triggered in this session when an operator acknowledges in the Web Console.
 */
async function resolvePhoneAlarms(resolvedBy = 'Operator') {
  pendingPhoneAlerts.length = 0;
  clearInterval(phoneRetryTimer);
  phoneRetryTimer = null;

  if (activeOncallAlerts.length === 0) return { resolved: 0 };

  const toResolve = activeOncallAlerts.splice(0, activeOncallAlerts.length);
  const results = await Promise.allSettled(
    toResolve.map((item) => {
      const payload = buildOncallPayload({
        alertUid: item.alertUid,
        state: 'ok',
        title: item.title,
        message: `Alarm acknowledged and silenced by ${resolvedBy} in Watch Desk.`,
      });
      return axios.post(item.webhookUrl, payload, {
        timeout: 6000,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );

  const resolved = results.filter((r) => r.status === 'fulfilled').length;
  if (resolved > 0) {
    logger.info(`Sent Grafana Cloud OnCall auto-resolution (state="ok") for ${resolved} alert(s).`);
  }
  return { resolved };
}

function getPhoneProvider() {
  const p = String(process.env.ALERT_PHONE_PROVIDER || 'asterisk').trim().toLowerCase();
  return ['asterisk', 'grafana', 'none'].includes(p) ? p : 'asterisk';
}

/**
 * Routes a phone alert to the configured provider (ALERT_PHONE_PROVIDER):
 * - grafana : existing per-engineer Grafana Cloud OnCall webhook path (unchanged)
 * - asterisk: self-hosted voice escalation (on-shift -> backup -> admins)
 * - none    : no phone alert (buzzer only)
 *
 * @param {object} [options]
 * @param {string|string[]} [options.alertKey] - Dedupe key(s); several keys join one escalation
 */
async function sendPhoneAlert(message, customTitle = null, options = {}) {
  const provider = getPhoneProvider();
  if (provider === 'grafana') return sendPhoneAlarm(message, customTitle, options);
  if (provider === 'none') {
    logger.warn('Phone alerts disabled (ALERT_PHONE_PROVIDER=none). Buzzer only.');
    return { skipped: true, provider };
  }
  if (!options.userId && !options.userIds) {
    // Legacy CLI mode has no roster to escalate through.
    logger.warn('Voice escalation needs the Watch Desk server roster; skipping phone alert in CLI mode.');
    return { skipped: true, provider };
  }
  const voice = require('./voice/escalation').getVoiceManager();
  const keys = [].concat(options.alertKey || []).filter(Boolean);
  const results = (keys.length ? keys : [undefined]).map((alertKey) => voice.start(message, { alertKey }));
  return { provider, results };
}

/**
 * Operator acknowledgement: resolves Grafana alerts (no-op when none are active) and
 * acknowledges the open voice escalation. `onlyKeyPrefix` limits the voice ack to
 * escalations whose every alert key starts with it (e.g. shift start acks a missed start).
 */
async function acknowledgePhoneAlerts(user = null, { via = 'console', onlyKeyPrefix = null } = {}) {
  const name = user?.name || 'Operator';
  const grafana = await resolvePhoneAlarms(name).catch(() => ({ resolved: 0 }));
  let voice = null;
  if (getPhoneProvider() === 'asterisk') {
    const vm = require('./voice/escalation').getVoiceManager();
    const open = vm.getSummary().open;
    if (open && (!onlyKeyPrefix || open.alertKeys.every((k) => k.startsWith(onlyKeyPrefix)))) {
      voice = vm.acknowledge({ userId: user?.id || null, userName: name, via, escalationId: open.id });
    }
  }
  return { grafana, voice };
}

/** Emergency Stop kill switch: cancels the open voice escalation (asterisk provider only). */
function cancelPhoneEscalation(user = null, reason = 'Emergency Stop') {
  if (getPhoneProvider() !== 'asterisk') return null;
  return require('./voice/escalation').getVoiceManager().cancel({ userId: user?.id || null, userName: user?.name || '', reason });
}

/**
 * Triggers BOTH laptop siren and the configured phone alert simultaneously.
 *
 * @param {string} reason
 * @param {object} [options]
 * @param {string} [options.title] - Optional custom title for OnCall alert
 * @param {number} [options.userId] - Active Duty Engineer user ID for per-engineer OnCall routing
 * @param {number[]} [options.userIds] - Multiple user IDs (e.g. missed handover escalation)
 */
async function triggerFullAlarm(reason, options = {}) {
  logger.alarm(`\n${'🚨'.repeat(20)}`);
  logger.alarm(`ALARM TRIGGERED: ${reason}`);
  logger.alarm(`${'🚨'.repeat(20)}\n`);

  const tasks = [playLaptopAlarm(reason, options)];
  if (!options.skipPhoneAlert) {
    tasks.push(sendPhoneAlert(reason, options.title, options).catch((err) => {
      logger.error(`Phone alert dispatch failed: ${err.message}`);
    }));
  }
  await Promise.all(tasks);
}

module.exports = {
  playLaptopAlarm,
  sendPhoneAlarm,
  sendPhoneAlert,
  resolvePhoneAlarms,
  acknowledgePhoneAlerts,
  cancelPhoneEscalation,
  getPhoneProvider,
  triggerFullAlarm,
  stopAlarm,
  buildOncallPayload,
  resolveTargetWebhooks,
  isValidHttpUrl,
};
