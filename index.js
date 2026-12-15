'use strict';

process.env.TZ = process.env.TZ || 'Asia/Kolkata';
require('dotenv').config({ quiet: true });

const logger = require('./src/logger');
const { checkIncidentEmails } = require('./src/emailMonitor');
const { checkPortalIncidents } = require('./src/portalChecker');
const { triggerFullAlarm, stopAlarm } = require('./src/alarmPlayer');
const { sendHourlyStatusUpdate } = require('./src/teamsNotifier');
const { closeBrowser } = require('./src/browserSession');
const { isInternetAvailable } = require('./src/networkMonitor');
const { promptStartupChoice, waitForScheduledTime } = require('./src/scheduler');
const { getSettings } = require('./src/config');

// ─────────────────────────────────────────────────────────────────────────────
//  CONFIG (Backed by SQLite System Settings & Config Provider)
// ─────────────────────────────────────────────────────────────────────────────
function getConfig() {
  const settings = getSettings();
  const mtConfig = (settings.clients || []).find((c) => c.id === 'mt')?.config || {};
  return {
    runDurationHours: settings.shiftDurationHours || 8,
    emailIntervalMin: mtConfig.emailCheckIntervalMinutes || 2,
    portalIntervalMin: mtConfig.portalCheckIntervalMinutes || 5,
    teamsChatName: settings.teamsChatName || 'Incident Monitoring Group',
  };
}

function getEmailInterval() {
  const mtConfig = (getSettings().clients || []).find((c) => c.id === 'mt')?.config || {};
  return mtConfig.emailCheckIntervalMinutes || 2;
}
function getPortalInterval() {
  const mtConfig = (getSettings().clients || []).find((c) => c.id === 'mt')?.config || {};
  return mtConfig.portalCheckIntervalMinutes || 5;
}
function getShiftDurationHours() {
  return getSettings().shiftDurationHours || 8;
}

const RUN_DURATION_HOURS = getShiftDurationHours();
const EMAIL_INTERVAL_MIN = getEmailInterval();
const PORTAL_INTERVAL_MIN = getPortalInterval();
const PORTAL_LOOKBACK_MIN = PORTAL_INTERVAL_MIN;

// ─────────────────────────────────────────────────────────────────────────────
//  STATE
// ─────────────────────────────────────────────────────────────────────────────
const EmailCoverage = require('./src/emailCoverage');
const emailCoverage = new EmailCoverage();
const state = {
  startTime: null,
  endTime: null,
  lastEmailCheck: null,
  lastEmailSlotKey: null,      // e.g. "2026-9-12-4-2" (last 2-min fixed slot executed)
  lastPortalCheck: null,
  lastPortalSlotKey: null,     // e.g. "2026-9-12-4-5" (last 5-min fixed slot executed)
  lastHourlyReportKey: null,   // e.g. "2026-9-12-4" (last clock hour executed)
  currentHourIncidentFlag: false, // Was there ANY incident in the current hour?
  emailCheckCount: 0,
  portalCheckCount: 0,
  teamsMsgCount: 0,
  alarmCount: 0,
  running: true,
  isInternetDown: false,
  lastInternetCheck: null,
};

// ─────────────────────────────────────────────────────────────────────────────
//  HELPERS & FIXED WALL-CLOCK SCHEDULING
// ─────────────────────────────────────────────────────────────────────────────
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function msToDuration(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${h}h ${m}m ${s}s`;
}

function getSlotKey(d = new Date(), interval = getEmailInterval()) {
  const slotMin = Math.floor(d.getMinutes() / interval) * interval;
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${slotMin}`;
}

function getNextSlot(fromTime = new Date(), interval = getEmailInterval()) {
  const d = new Date(fromTime);
  d.setSeconds(0, 0);
  d.setMinutes((Math.floor(d.getMinutes() / interval) + 1) * interval);
  return d;
}

const getEmailSlotKey = (d = new Date(), interval = getEmailInterval()) => getSlotKey(d, interval);
const getNextEmailSlot = (fromTime = new Date(), interval = getEmailInterval()) => getNextSlot(fromTime, interval);
const getPortalSlotKey = (d = new Date(), interval = getPortalInterval()) => getSlotKey(d, interval);
const getNextPortalSlot = (fromTime = new Date(), interval = getPortalInterval()) => getNextSlot(fromTime, interval);

/**
 * Returns a key representing the current clock hour.
 * e.g. at 4:27 AM -> "2026-9-12-4"
 */
function getHourKey(d = new Date()) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`;
}

/**
 * Returns the upcoming "clock-hour boundary" time (:00 of the next hour).
 * e.g. if started at 4:27 AM, the next hour boundary is 5:00 AM, then 6:00 AM, etc.
 */
function getNextHourBoundary(fromTime = new Date()) {
  const d = new Date(fromTime);
  d.setSeconds(0, 0);
  d.setMinutes(0);
  d.setHours(d.getHours() + 1);
  return d;
}

/**
 * Determines if it is time for an email check (every 2 mins).
 */
function shouldRunEmailCheck() {
  const currentKey = getEmailSlotKey(new Date());
  if (state.lastEmailSlotKey === currentKey) return false;
  if (state.lastEmailCheck && Date.now() - state.lastEmailCheck < 30 * 1000) return false;
  return true;
}

/**
 * Determines if it is time for a portal check (every 5 mins).
 */
function shouldRunPortalCheck() {
  const currentKey = getPortalSlotKey(new Date());
  if (state.lastPortalSlotKey === currentKey) return false;
  if (state.lastPortalCheck && Date.now() - state.lastPortalCheck < 30 * 1000) return false;
  return true;
}

/**
 * Determines if it is time for the hourly Teams report (:00 of each hour).
 */
function shouldRunHourlyCheck(reportTime) {
  const currentKey = getHourKey(reportTime);
  if (state.lastHourlyReportKey === currentKey) return false;
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
//  CORE TASKS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * EMAIL CHECK TASK — runs at fixed :00, :15, :30, :45 clock boundaries.
 * 1. Verifies internet connection.
 * 2. Checks status-monitor mailbox for incidents in last 15 min.
 * 3. Triggers alarm if incident found OR if internet/email fails.
 */
async function runEmailCheck() {
  state.emailCheckCount++;
  logger.section(`EMAIL CHECK #${state.emailCheckCount}`);

  // Guard: Check internet connectivity first
  const online = await isInternetAvailable();
  if (!online) {
    state.isInternetDown = true;
    state.alarmCount++;
    logger.alarm('🚨 Internet connection is DOWN! Cannot perform email check.');
    await triggerFullAlarm(
      'INTERNET CONNECTION LOST — Internet is interrupted or disconnected! Unable to check emails.'
    );
    return false;
  }

  try {
    const result = await checkIncidentEmails(getEmailInterval());
    state.lastEmailCheck = Date.now();
    state.lastEmailSlotKey = getEmailSlotKey(new Date());

    if (!result.coverage || !Number.isFinite(result.coverage.start) ||
        !Number.isFinite(result.coverage.end) || result.coverage.end <= result.coverage.start) {
      throw new Error('Incomplete email check: no valid verified time window was returned');
    }
    emailCoverage.record(result.coverage.start, result.coverage.end);
    if (result.found) {
      state.currentHourIncidentFlag = true;
      state.alarmCount++;
      await triggerFullAlarm(
        `Incident email detected in status-monitor! ` +
        `Subject(s): ${result.emails.map((e) => e.subject).join(' | ')}`
      );
    }
    return true;
  } catch (err) {
    logger.error(`Email check failed: ${err.message}`);
    state.alarmCount++;
    state.lastEmailCheck = Date.now();
    state.lastEmailSlotKey = getEmailSlotKey(new Date());

    // Determine whether root cause was internet drop or Outlook Web / mailbox issue
    const stillOnline = await isInternetAvailable();
    if (!stillOnline) {
      state.isInternetDown = true;
      await triggerFullAlarm(`INTERNET CONNECTION LOST during email check: ${err.message}`);
    } else {
      await triggerFullAlarm(
        `EMAIL MONITOR FAILURE: Unable to open Outlook Web or status-monitor mailbox! Details: ${err.message}`
      );
    }
    return false;
  }
}

/**
 * PORTAL CHECK TASK — runs every 5 minutes.
 */
async function runPortalCheck() {
  state.portalCheckCount++;
  const portalInterval = getPortalInterval();
  logger.section(`PORTAL CHECK #${state.portalCheckCount} (Every ${portalInterval} mins)`);

  const online = await isInternetAvailable();
  if (!online) {
    state.isInternetDown = true;
    state.alarmCount++;
    logger.alarm('🚨 Internet connection is DOWN! Cannot perform portal check.');
    await triggerFullAlarm('INTERNET CONNECTION LOST during portal check.');
    return false;
  }

  try {
    const result = await checkPortalIncidents(portalInterval);
    state.lastPortalCheck = Date.now();
    state.lastPortalSlotKey = getPortalSlotKey(new Date());

    if (result.hasIncident) {
      state.currentHourIncidentFlag = true;
      state.alarmCount++;
      await triggerFullAlarm(
        `INCIDENT FOUND ON PORTAL! Details: ${result.incidents.slice(0, 3).join(' | ')}`
      );
    }
    return true;
  } catch (err) {
    logger.error(`Portal check failed: ${err.message}`);
    state.alarmCount++;
    state.lastPortalCheck = Date.now();
    state.lastPortalSlotKey = getPortalSlotKey(new Date());

    const stillOnline = await isInternetAvailable();
    if (!stillOnline) {
      state.isInternetDown = true;
      await triggerFullAlarm(`INTERNET CONNECTION LOST during portal check: ${err.message}`);
    } else {
      await triggerFullAlarm(
        `PORTAL FAILURE: Unable to open Assertion portal or login failed! Details: ${err.message}`
      );
    }
    return false;
  }
}

/**
 * HOURLY TASK — runs at each fixed clock-hour boundary (:00, e.g. 5:00 AM, 6:00 AM).
 * 1. Verifies internet connection.
 * 2. Checks portal for incidents.
 * 3. If portal incident → alarm.
 * 4. If portal fails to open or login fails → alarm.
 * 5. If NO email incident AND NO portal incident → send Teams status message.
 * 6. If Teams message fails to send → alarm.
 */
async function runHourlyCheck(reportTime, emailCheckSucceeded = true) {
  state.portalCheckCount++;
  logger.section(`HOURLY ALL-CLEAR CHECK (Portal + Teams Report)`);

  // Guard: Check internet connectivity first
  const online = await isInternetAvailable();
  if (!online) {
    state.isInternetDown = true;
    state.alarmCount++;
    state.lastHourlyReportKey = getHourKey(reportTime);
    logger.alarm('🚨 Internet connection is DOWN! Cannot perform hourly portal check or Teams update.');
    await triggerFullAlarm(
      'INTERNET CONNECTION LOST — Internet is interrupted or disconnected! Unable to check portal or send Teams update.'
    );
    return;
  }

  // ── Portal check ────────────────────────────────────────────────────────────
  try {
    const result = await checkPortalIncidents(PORTAL_LOOKBACK_MIN);
    state.lastPortalCheck = Date.now();
    state.lastPortalSlotKey = getPortalSlotKey(new Date());

    if (result.hasIncident) {
      state.currentHourIncidentFlag = true;
      state.alarmCount++;
      await triggerFullAlarm(
        `INCIDENT FOUND ON PORTAL! Details: ${result.incidents.slice(0, 3).join(' | ')}`
      );
    }
  } catch (err) {
    logger.error(`Portal check failed: ${err.message}`);
    state.alarmCount++;
    state.lastHourlyReportKey = getHourKey(reportTime);

    const stillOnline = await isInternetAvailable();
    if (!stillOnline) {
      state.isInternetDown = true;
      await triggerFullAlarm(`INTERNET CONNECTION LOST during portal check: ${err.message}`);
    } else {
      await triggerFullAlarm(
        `PORTAL FAILURE: Unable to open Assertion portal or login failed! Details: ${err.message}`
      );
    }
    // Since portal check failed, portal status is UNKNOWN — DO NOT send a false "No incident" report!
    return;
  }

  // ── Teams "No incident" report (only if portal succeeded and no incidents this hour) ─────
  const covered = emailCoverage.covers(reportTime.getTime(), state.startTime);
  if (!covered || !emailCheckSucceeded) {
    state.alarmCount++;
    const reason = !emailCheckSucceeded
      ? 'The latest email check failed'
      : 'Email checks did not verify the full monitored portion of the hour';
    logger.error(`Hourly report blocked: ${reason}. Triggering alarm.`);
    await triggerFullAlarm(`EMAIL MONITOR FAILURE: ${reason}. Cannot issue an all-clear Teams report.`);
  }
  if (emailCheckSucceeded && covered && !state.currentHourIncidentFlag) {

    try {
      await sendHourlyStatusUpdate(reportTime);
      state.teamsMsgCount++;
    } catch (err) {
      logger.error(`Teams message failed: ${err.message}`);
      state.alarmCount++;

      const stillOnline = await isInternetAvailable();
      if (!stillOnline) {
        state.isInternetDown = true;
        await triggerFullAlarm(`INTERNET CONNECTION LOST during Teams delivery: ${err.message}`);
      } else {
        await triggerFullAlarm(
          `TEAMS MESSAGE FAILED: Unable to send hourly status update to "${getConfig().teamsChatName}"! Details: ${err.message}`
        );
      }
    }
  } else if (state.currentHourIncidentFlag) {
    logger.warn('Incident detected this hour — NOT sending Teams "No incident" message.');
  }

  // Reset per-hour incident flag for the next hour
  state.lastHourlyReportKey = getHourKey(reportTime);
  state.currentHourIncidentFlag = false;
}

// ─────────────────────────────────────────────────────────────────────────────
//  MAIN LOOP
// ─────────────────────────────────────────────────────────────────────────────
async function main(startupOptions = {}) {
  state.startTime = Date.now();
  if (startupOptions && startupOptions.endDate) {
    state.endTime = startupOptions.endDate.getTime();
  } else if (startupOptions && startupOptions.durationMs) {
    state.endTime = state.startTime + startupOptions.durationMs;
  } else {
    state.endTime = state.startTime + RUN_DURATION_MS;
  }

  const totalDurationMs = Math.max(0, state.endTime - state.startTime);
  const durationHours = (totalDurationMs / (60 * 60 * 1000)).toFixed(1);

  // Initialize with current slot so startup check covers the current baseline
  state.lastEmailSlotKey = getEmailSlotKey(new Date());
  state.lastHourlyReportKey = getHourKey(new Date());

  logger.section('INCIDENT AUTOMATION STARTING');
  logger.info(`Run duration : ${durationHours} hours (${msToDuration(totalDurationMs)})`);
  logger.info(`Email check  : every ${getEmailInterval()} minute(s) on fixed clock slots`);
  logger.info(`Portal check : every ${getPortalInterval()} minute(s) + hourly Teams report at :00`);
  logger.info(`Final checks at : ${new Date(state.endTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`);

  // Graceful shutdown handlers
  const shutdown = async () => {
    logger.warn('Shutting down gracefully...');
    state.running = false;
    stopAlarm();
    await closeBrowser().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // ── Initial run (at startup) ────────────────────────────────────────────────
  logger.section('STARTUP — HEALTH & BASELINE VERIFICATION');

  logger.info('Verifying internet connectivity...');
  const initialOnline = await isInternetAvailable();
  if (!initialOnline) {
    state.isInternetDown = true;
    logger.error('❌ Internet connection is DOWN at startup!');
    await triggerFullAlarm('INTERNET CONNECTION LOST at startup — Please check your network!');
  } else {
    logger.success('✅ Internet connectivity verified: ONLINE.');
  }

  logger.info(`Opening Outlook Web status-monitor shared mailbox and checking last ${getEmailInterval()} min(s) baseline...`);
  if (await runEmailCheck()) logger.success('Initial email check complete.');
  else logger.warn('Initial email check failed. Monitoring will retry at the next eligible slot.');

  const nextEmailTime = new Date(Math.min(getNextEmailSlot().getTime(), state.endTime));
  const nextPortalTime = new Date(Math.min(getNextHourBoundary().getTime(), state.endTime));
  logger.info(`Next email check at : ${nextEmailTime.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`);
  logger.info(`Next portal check at: ${nextPortalTime.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`);

  // ── Main polling loop ───────────────────────────────────────────────────────
  while (state.running && Date.now() < state.endTime) {
    // Continuous Internet Health Monitor (every 15 seconds)
    if (!state.lastInternetCheck || Date.now() - state.lastInternetCheck >= 15 * 1000) {
      state.lastInternetCheck = Date.now();
      const online = await isInternetAvailable();

      if (!online) {
        if (!state.isInternetDown) {
          state.isInternetDown = true;
          state.alarmCount++;
          logger.alarm('🚨 INTERNET CONNECTION CUT OR INTERRUPTED! DETONATING FULL ALARM!');
          await triggerFullAlarm(
            'INTERNET CONNECTION LOST — Connection interrupted while monitoring!'
          );
        }
      } else {
        if (state.isInternetDown) {
          logger.success('✅ Internet connection has been RESTORED!');
          state.isInternetDown = false;
        }
      }
    }

    if (Date.now() >= state.endTime) break;

    // Email check (fires every 2 mins)
    if (shouldRunEmailCheck()) {
      console.log(''); // newline after ticker
      await runEmailCheck();
    }

    // Portal check (fires every 5 mins, except at :00 when runHourlyCheck runs its own portal check)
    const tickTime = new Date();
    if (shouldRunPortalCheck() && !shouldRunHourlyCheck(tickTime)) {
      console.log(''); // newline after ticker
      await runPortalCheck();
    }

    // Hourly check (Teams all-clear) (fires at fixed :00)
    if (tickTime.getTime() >= state.endTime) break;
    if (shouldRunHourlyCheck(tickTime)) {
      console.log(''); // newline after ticker
      tickTime.setMinutes(0, 0, 0);
      await runHourlyCheck(tickTime);
    }

    // Live countdown ticker towards upcoming fixed clock slots
    const remainingMs = Math.max(0, state.endTime - Date.now());
    const remainingStr = msToDuration(remainingMs);
    const nextEmailSlot = new Date(Math.min(getNextEmailSlot().getTime(), state.endTime));
    const nextPortalSlot = new Date(Math.min(getNextPortalSlot().getTime(), state.endTime));
    const nextTeamsSlot = new Date(Math.min(getNextHourBoundary().getTime(), state.endTime));
    const nextEmailMs = Math.max(0, nextEmailSlot.getTime() - Date.now());
    const nextPortalMs = Math.max(0, nextPortalSlot.getTime() - Date.now());
    const nextTeamsMs = Math.max(0, nextTeamsSlot.getTime() - Date.now());
    const netStatus = state.isInternetDown ? '❌ OFFLINE' : '🌐 OK';

    const tickerStr = `\r⏳ [Live Monitor] Left: ${remainingStr} | Net: ${netStatus} | Next Email: ${msToDuration(nextEmailMs)} (${nextEmailSlot.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}) | Next Portal: ${msToDuration(nextPortalMs)} (${nextPortalSlot.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}) | Next Teams: ${msToDuration(nextTeamsMs)} | Alarms: ${state.alarmCount}  `;
    process.stdout.write(tickerStr);
    logger.ticker(tickerStr.trim());

    // Sleep 5 seconds between ticks for responsive countdown
    await sleep(Math.min(5000, remainingMs));
  }
  console.log(''); // newline after loop finishes

  if (state.running) {
    logger.section('END TIME — FINAL EMAIL, PORTAL & TEAMS CHECK');
    const emailCheckSucceeded = await runEmailCheck();
    await runHourlyCheck(new Date(state.endTime), emailCheckSucceeded);
  }

  // ── Shutdown ────────────────────────────────────────────────────────────────
  logger.section('AUTOMATION COMPLETE');
  logger.info(`Total email checks  : ${state.emailCheckCount}`);
  logger.info(`Total portal checks : ${state.portalCheckCount}`);
  logger.info(`Teams messages sent : ${state.teamsMsgCount}`);
  logger.info(`Alarms triggered    : ${state.alarmCount}`);
  logger.info(`Total runtime       : ${msToDuration(Date.now() - state.startTime)}`);
  stopAlarm();
  await closeBrowser().catch(() => {});
}

async function init() {
  const earlyShutdown = () => {
    console.log('');
    logger.warn('Cancelled by user.');
    process.exit(0);
  };
  process.on('SIGINT', earlyShutdown);
  process.on('SIGTERM', earlyShutdown);

  require('./src/preflight').checkDesktop();
  const choice = await promptStartupChoice();

  process.removeListener('SIGINT', earlyShutdown);
  process.removeListener('SIGTERM', earlyShutdown);

  if (choice.mode === 'scheduled') {
    const standbyShutdown = () => {
      console.log('\n');
      logger.warn('Standby cancelled by user.');
      process.exit(0);
    };
    process.on('SIGINT', standbyShutdown);
    process.on('SIGTERM', standbyShutdown);

    await waitForScheduledTime(choice.targetDate, choice.displayStr);

    process.removeListener('SIGINT', standbyShutdown);
    process.removeListener('SIGTERM', standbyShutdown);
  }

  await main(choice);
}

init().catch((err) => {
  logger.error(`Fatal error: ${err.message}`);
  logger.error(err.stack);
  stopAlarm();
  process.exit(1);
});
