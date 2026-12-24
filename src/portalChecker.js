'use strict';

/**
 * portalChecker.js
 *
 * Automates the full portal check flow:
 *   1. Navigate to Incident Viewer (https://portal.assertion.cloud/incident-viewer)
 *   2. If session expired / redirected to /signin:
 *        a. Enter email (poc_mt@assertion.cloud) → click Sign In
 *        b. Fetch 6-char verification code from poc_mt Outlook mailbox
 *        c. Enter code → click Verify Code
 *        d. Navigate to Incident Viewer
 *   3. Click "Select date range"
 *   4. Click "Today" preset
 *   5. Click "Submit"
 *   6. Check for incidents in the last lookbackHours (default: 1 hour)
 *
 * All selectors and workflows confirmed against the live Assertion Cloud portal.
 */

const { createIsolatedPortalContext } = require('./browserSession');
const { requestOtpFromMailbox } = require('./emailMonitor');
const logger = require('./logger');
const { getSettings } = require('./config');

const MAX_CONCURRENT_PORTALS = 4;

function getMtConfig() {
  return (getSettings().clients || []).find((c) => c.id === 'mt')?.config || {};
}
function getPortalUrl(overrideUrl = null) {
  return overrideUrl || getMtConfig().portalUrl || 'https://portal.assertion.cloud/session/signin';
}
function getIncidentViewerUrl(overrideUrl = null) {
  return overrideUrl || getMtConfig().incidentViewerUrl || 'https://portal.assertion.cloud/incident-viewer';
}
function getDefaultPortalEmail() {
  return getMtConfig().portalLoginEmail || 'poc_mt@assertion.cloud';
}

function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const MONTH_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseDateComponents(dateStr) {
  if (!dateStr) return null;
  const s = dateStr.trim();
  const mAlpha = s.match(/^(\d{1,2})[-/]([a-zA-Z]{3})[-/](\d{4})$/);
  if (mAlpha) {
    const day = parseInt(mAlpha[1], 10);
    const mon = MONTH_MAP[mAlpha[2].toLowerCase()];
    const yr = parseInt(mAlpha[3], 10);
    if (mon !== undefined && day >= 1 && day <= 31) return { year: yr, month: mon, day };
  }
  const mIso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (mIso) {
    return { year: parseInt(mIso[1], 10), month: parseInt(mIso[2], 10) - 1, day: parseInt(mIso[3], 10) };
  }
  const mNum = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (mNum) {
    return { year: parseInt(mNum[3], 10), month: parseInt(mNum[2], 10) - 1, day: parseInt(mNum[1], 10) };
  }
  return null;
}

function parseTimeComponents(timeStr) {
  if (!timeStr) return null;
  const m = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AP]M))?$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const sec = m[3] ? parseInt(m[3], 10) : 0;
  const ampm = m[4] ? m[4].toUpperCase() : null;

  if (ampm === 'PM' && h < 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;

  if (h < 0 || h > 23 || min < 0 || min > 59 || sec < 0 || sec > 59) return null;
  return { h, min, sec };
}

/**
 * Parses a GMT date & time string into UTC epoch milliseconds (used for Incident Timeline).
 *
 * @param {string} dateStr - Date string (e.g. "13-Nov-2026" or "2026-11-13")
 * @param {string} timeStr - Time string (e.g. "09:16:49")
 * @returns {number|null} Epoch milliseconds (UTC), or null if unparseable
 */
function parseGmtTimestamp(dateStr, timeStr) {
  const d = parseDateComponents(dateStr);
  const t = parseTimeComponents(timeStr);
  if (!d || !t) return null;
  return Date.UTC(d.year, d.month, d.day, t.h, t.min, t.sec);
}

/**
 * Parses an IST (Asia/Calcutta, UTC+5:30) date & time string into UTC epoch milliseconds (used for Incidents Table).
 *
 * @param {string} dateStr - Date string (e.g. "13-Nov-2026" or "2026-11-13")
 * @param {string} timeStr - Time string (e.g. "15:29:59")
 * @returns {number|null} Epoch milliseconds (UTC), or null if unparseable
 */
function parseIstTimestamp(dateStr, timeStr) {
  const d = parseDateComponents(dateStr);
  const t = parseTimeComponents(timeStr);
  if (!d || !t) return null;
  const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
  return Date.UTC(d.year, d.month, d.day, t.h, t.min, t.sec) - IST_OFFSET_MS;
}

/**
 * Ensures the browser is logged in to Assertion Cloud.
 * Performs a clean OTP login flow every time (and on each retry)
 * because Assertion portal sessions expire after a few minutes of inactivity.
 *
 * @param {object} page
 */
async function ensurePortalLoggedIn(page, portalEmailOverride = null, { signal = null, portalUrl: portalUrlOverride = null } = {}) {
  if (signal?.aborted) {
    throw new Error('Portal login cancelled (shift stopped).');
  }
  const portalUrl = getPortalUrl(portalUrlOverride);
  const portalEmail = String(portalEmailOverride || getDefaultPortalEmail()).trim().toLowerCase();
  logger.info(`Starting fresh Assertion Cloud OTP login flow for [${portalEmail}]...`);
  await page.goto(portalUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
  await page.evaluate(() => localStorage.clear()).catch(() => {});
  await page.goto(portalUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
  await page.waitForTimeout(2000);

  // Step A: Enter email
  const emailInput = page.locator('input[type="email"], input[name="email"]:not([disabled])').first();
  await emailInput.waitFor({ state: 'visible', timeout: 15000 });
  logger.info(`Entering portal login email: ${portalEmail}`);
  await emailInput.fill(portalEmail);
  await page.waitForTimeout(500);

  if (signal?.aborted) {
    throw new Error('Portal login cancelled (shift stopped).');
  }
  const otpRequestTime = Date.now();
  logger.info(`[${portalEmail}] Clicking "Sign In" to dispatch fresh OTP email...`);
  await page.locator('button:has-text("Sign In")').click();

  // Wait for OTP input
  const otpInput = page.locator('input[name="password"], input[placeholder*="Verification" i]').first();
  await otpInput.waitFor({ state: 'visible', timeout: 20000 });
  if (signal?.aborted) {
    throw new Error('Portal login cancelled (shift stopped).');
  }
  logger.info(`[${portalEmail}] Verification code screen active.`);

  // Step B: Fetch fresh 6-char OTP from this email's own Outlook shared mailbox
  const otp = await requestOtpFromMailbox(portalEmail, otpRequestTime, 120, { signal });
  if (signal?.aborted) {
    throw new Error('Portal login cancelled (shift stopped).');
  }
  if (!otp) {
    throw new Error(`Failed to retrieve fresh OTP from [${portalEmail}] mailbox within 2 minutes.`);
  }

  // Step C: Enter OTP and click Verify Code
  const cleanOtp = (otp || '').trim().replace(/\s+/g, '');
  logger.info(`[${portalEmail}] Entering verification code: ${cleanOtp}`);
  await otpInput.click();
  await otpInput.fill('');
  await otpInput.pressSequentially(cleanOtp, { delay: 50 });
  await page.waitForTimeout(500);

  logger.info(`[${portalEmail}] Clicking "Verify Code"...`);
  await page.locator('button:has-text("Verify Code")').click();

  // Step D: Wait for navigation away from /signin
  await page.waitForURL((url) => !url.href.includes('/signin'), { timeout: 25000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(3000);

  logger.success(`Successfully authenticated [${portalEmail}] into Assertion Cloud: ${page.url()}`);
}

function formatPortalDateIst(epochMs = Date.now()) {
  return new Date(epochMs).toLocaleDateString('en-US', {
    timeZone: 'Asia/Kolkata',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function getIstDateParts(epochMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(epochMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    ym: `${map.year}-${map.month}`,
    ymd: `${map.year}-${map.month}-${map.day}`,
  };
}

function formatIstDatetimeLocal(epochMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}`;
}

function getIstEodDatetimeLocal(nowMs = Date.now()) {
  return `${getIstDateParts(nowMs).ymd}T23:59`;
}

function computeOutboundFilterWindow(incidentCreatedAtMs, nowMs = Date.now()) {
  const baseMs = Number.isFinite(Number(incidentCreatedAtMs)) ? Number(incidentCreatedAtMs) : nowMs;
  const startMs = baseMs - 60 * 1000;
  const startParts = getIstDateParts(startMs);
  const todayParts = getIstDateParts(nowMs);
  return {
    startMs,
    startLocal: formatIstDatetimeLocal(startMs),
    endLocal: getIstEodDatetimeLocal(nowMs),
    spansYesterday: startParts.ymd < todayParts.ymd,
  };
}

/**
 * Classifies a Called number cell for international unauthorized-call counting:
 * - Mauritius numbers (+230..., 020230..., or <= 8 digits) and any < 10-digit numbers are NOT counted.
 * - Numbers >= 10 digits (not starting with +230 or 020230) ARE counted as international calls.
 */
function isCountableInternationalNumber(rawNumber) {
  const raw = String(rawNumber || '').trim();
  if (!raw) return false;
  if (raw.startsWith('+230') || raw.startsWith('020230')) return false;
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 10;
}

function countInternationalCalls(rawCalledNumbers = []) {
  const calledNumbers = [];
  for (const raw of rawCalledNumbers || []) {
    const trimmed = String(raw || '').trim();
    if (isCountableInternationalNumber(trimmed)) {
      calledNumbers.push(trimmed);
    }
  }
  return { callsMade: calledNumbers.length, calledNumbers };
}

function isIstMidnightRolloverWindow(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  return map.hour === 0 && map.minute <= 10;
}

async function clickRdrDay(page, dayNum) {
  const visibleDay = page
    .locator('.rdrCalendarWrapper:visible .rdrDay:not(.rdrDayPassive):not(.rdrDayDisabled)')
    .filter({ hasText: new RegExp(`^${dayNum}$`) })
    .first();
  if (await visibleDay.isVisible({ timeout: 1000 }).catch(() => false)) {
    await visibleDay.click();
    await page.waitForTimeout(300);
    return true;
  }
  const clicked = await page.evaluate((targetDay) => {
    const days = Array.from(document.querySelectorAll('.rdrCalendarWrapper .rdrDay:not(.rdrDayPassive):not(.rdrDayDisabled)'));
    const match = days.find((btn) => {
      const span = btn.querySelector('.rdrDayNumber span') || btn.querySelector('.rdrDayNumber');
      return span && span.textContent.trim() === String(targetDay);
    });
    if (!match) return false;
    match.click();
    return true;
  }, dayNum).catch(() => false);
  if (clicked) {
    await page.waitForTimeout(300);
  }
  return clicked;
}

/**
 * Selects either Today or Yesterday->Today in the portal's react-date-range picker
 * without attempting .fill() on readonly inputs.
 */
async function selectPortalDateRange(page, nowMs = Date.now(), spanYesterday = false, portalEmail = '') {
  const todayFormatted = formatPortalDateIst(nowMs);
  const yesterdayFormatted = formatPortalDateIst(nowMs - 24 * 3600000);

  logger.info(`[${portalEmail}] Selecting ${spanYesterday ? `Yesterday..Today (${yesterdayFormatted} -> ${todayFormatted})` : 'Today'} date range...`);

  const todayBtn = page.locator('button:has-text("Today"), span:has-text("Today"), .rdrStaticRange:has-text("Today")').first();
  if (await todayBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await todayBtn.click();
    await page.waitForTimeout(500);
  }

  const earlyInput = page.locator('input[placeholder="Early"]').first();
  const contInput = page.locator('input[placeholder="Continuous"]').first();
  const earlyVisible = await earlyInput.isVisible().catch(() => false);
  const contVisible = await contInput.isVisible().catch(() => false);

  if (spanYesterday) {
    const earlyReadonly = earlyVisible
      ? await earlyInput.evaluate((el) => el.hasAttribute('readonly') || el.readOnly).catch(() => true)
      : true;
    const contReadonly = contVisible
      ? await contInput.evaluate((el) => el.hasAttribute('readonly') || el.readOnly).catch(() => true)
      : true;

    if (!earlyReadonly && !contReadonly) {
      await earlyInput.fill(yesterdayFormatted);
      await contInput.fill(todayFormatted);
      return;
    }

    const yesterdayParts = getIstDateParts(nowMs - 24 * 3600000);
    const todayParts = getIstDateParts(nowMs);
    let selectedRange = false;

    if (yesterdayParts.ym !== todayParts.ym) {
      const prevBtn = page.locator('.rdrCalendarWrapper button.rdrPprevButton').first();
      const nextBtn = page.locator('.rdrCalendarWrapper button.rdrNextButton').first();
      if (await prevBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await prevBtn.click();
        await page.waitForTimeout(300);
        const pickedY = await clickRdrDay(page, yesterdayParts.day);
        if (await nextBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await nextBtn.click();
          await page.waitForTimeout(300);
        }
        const pickedT = pickedY ? await clickRdrDay(page, todayParts.day) : false;
        selectedRange = pickedY && pickedT;
      }
    } else {
      const pickedY = await clickRdrDay(page, yesterdayParts.day);
      const pickedT = pickedY ? await clickRdrDay(page, todayParts.day) : false;
      selectedRange = pickedY && pickedT;
    }

    if (!selectedRange) {
      const last7Btn = page.locator('.rdrStaticRange:has-text("Last 7 Days"), button:has-text("Last 7 Days")').first();
      if (await last7Btn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await last7Btn.click();
        await page.waitForTimeout(300);
      } else {
        logger.warn(`[${portalEmail}] Could not pick Yesterday..Today on readonly date picker; keeping Today filter.`);
        if (await todayBtn.isVisible().catch(() => false)) {
          await todayBtn.click();
          await page.waitForTimeout(300);
        }
      }
    }
    return;
  }

  if (earlyVisible) {
    const val = await earlyInput.inputValue().catch(() => '');
    const isRo = await earlyInput.evaluate((el) => el.hasAttribute('readonly') || el.readOnly).catch(() => true);
    if (!val && !isRo) await earlyInput.fill(todayFormatted);
  }
  if (contVisible) {
    const val = await contInput.inputValue().catch(() => '');
    const isRo = await contInput.evaluate((el) => el.hasAttribute('readonly') || el.readOnly).catch(() => true);
    if (!val && !isRo) await contInput.fill(todayFormatted);
  }
}

/**
 * Parses Incident Viewer table rows and timeline markers into deduplicated incident items.
 * Returns cutoff-filtered `incidentItems` plus `allTableIncidents` across all visible rows
 * so tracked unresolved Event IDs can be monitored until their state becomes ACTION_COMPLETE (or RESOLVED).
 */
function parsePortalIncidents(rows = [], timelineEntries = [], cutoffMs = 0, nowMs = Date.now()) {
  const itemById = new Map();
  const allTableById = new Map();
  const rowTimestamps = [];

  for (const row of rows) {
    const cells = Array.isArray(row?.cells)
      ? row.cells.map((c) => String(c || '').trim())
      : String(row || '').split(' | ').map((c) => c.trim());
    const rowText = (row?.rowText || cells.join(' | ')).trim();
    if (!rowText || rowText.includes('No data found')) continue;

    const firstCell = cells[0] || '';
    const isUuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(firstCell);
    const hasDateInFirstCell = /(\d{1,2}[-/][a-zA-Z]{3}[-/]\d{4}|\d{4}[-/]\d{2}[-/]\d{2})/.test(firstCell);
    const eventId = isUuidLike ? firstCell.toLowerCase() : (!hasDateInFirstCell && firstCell.length >= 6 ? firstCell : '');

    const dateMatches = [...rowText.matchAll(/(\d{1,2}[-/][a-zA-Z]{3}[-/]\d{4}|\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)/gi)];
    const parsedTimes = [];
    for (const match of dateMatches) {
      const epochMs = parseIstTimestamp(match[1], match[2]);
      if (epochMs) {
        parsedTimes.push(epochMs);
        rowTimestamps.push(epochMs);
      }
    }

    const name = cells[1] || 'Security Incident';
    const state = cells[2] || '';

    if (parsedTimes.length > 0) {
      const createdMs = parsedTimes[0];
      const recentMs = parsedTimes[parsedTimes.length - 1];
      const id = eventId || `row:${name.toLowerCase().slice(0, 60)}|${Math.floor(createdMs / 60000)}`;
      const fullItem = { id, name, state, epochMs: recentMs, createdMs, recentMs, summary: rowText, isTableRow: true };
      allTableById.set(id, fullItem);

      const recentTimes = parsedTimes.filter((ts) => ts >= cutoffMs);
      if (recentTimes.length === 0) continue;
      const epochMs = Math.max(...recentTimes);
      itemById.set(id, { id, name, state, epochMs, createdMs, recentMs, summary: rowText, isTableRow: true });
    } else {
      // Fail-proof fallback if row has no parseable timestamp
      const id = eventId || `row:${rowText.toLowerCase().slice(0, 80)}`;
      const item = { id, name, state, epochMs: nowMs, createdMs: nowMs, recentMs: nowMs, summary: rowText, isTableRow: true };
      allTableById.set(id, item);
      itemById.set(id, item);
    }
  }

  for (const tStr of timelineEntries) {
    const m = String(tStr).match(/(\d{1,2}[-/][a-zA-Z]{3}[-/]\d{4}|\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\s+(\d{1,2}:\d{2}:\d{2})/);
    if (!m) continue;
    const epochMs = parseGmtTimestamp(m[1], m[2]);
    if (!epochMs || epochMs < cutoffMs) continue;

    // Avoid counting the exact same incident twice when both Timeline and Table show it
    const coveredByTable = rowTimestamps.some((ts) => Math.abs(ts - epochMs) <= 2 * 60 * 1000);
    if (coveredByTable) continue;

    const id = `timeline:${Math.floor(epochMs / 60000)}`;
    if (!itemById.has(id)) {
      const istStr = new Date(epochMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      itemById.set(id, {
        id,
        name: 'Timeline Event',
        state: 'TIMELINE',
        epochMs,
        createdMs: epochMs,
        recentMs: epochMs,
        summary: `Timeline: ${tStr} GMT (IST: ${istStr})`,
        isTableRow: false,
      });
    }
  }

  const incidentItems = [...itemById.values()];
  const allTableIncidents = [...allTableById.values()];
  return {
    hasIncident: incidentItems.length > 0,
    incidents: incidentItems.map((i) => i.summary),
    incidentItems,
    allTableIncidents,
  };
}

/**
 * Performs a single execution of the portal incident check in an isolated BrowserContext.
 */
async function _executePortalIncidentCheck(lookback = 5, portalEmailOverride = null, { signal = null, portalUrl = null, incidentViewerUrl = null, includeYesterday = false } = {}) {
  if (signal?.aborted) {
    throw new Error('Portal check cancelled (shift stopped).');
  }
  const portalEmail = String(portalEmailOverride || getDefaultPortalEmail()).trim().toLowerCase();
  logger.section(`PORTAL INCIDENT CHECK [${portalEmail}]`);

  // If lookback <= 2, interpret as hours (e.g. 1 -> 60 min) for legacy callers, else minutes
  const lookbackMins = lookback <= 2 ? lookback * 60 : lookback;
  const now = Date.now();
  const cutoffMs = now - lookbackMins * 60 * 1000;

  const isolatedCtx = await createIsolatedPortalContext();
  const onAbort = () => {
    isolatedCtx.close().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const page = await isolatedCtx.newPage();

  let hasIncident = false;
  let incidents = [];
  let incidentItems = [];
  let allTableIncidents = [];

  try {
    // 1. Always ensure fresh login with OTP
    await ensurePortalLoggedIn(page, portalEmail, { signal, portalUrl });

    if (!page.url().includes('/incident-viewer')) {
      logger.info(`[${portalEmail}] Navigating to Incident Viewer...`);
      const incidentTab = page.locator('a[href*="incident-viewer"], div[style*="rgb(41, 44, 161)"] button:has(img[src*="Threat"])').first();
      if (await incidentTab.isVisible({ timeout: 2000 }).catch(() => false)) {
        await incidentTab.click();
        await page.waitForTimeout(3000);
      }
      if (!page.url().includes('/incident-viewer')) {
        await page.goto(getIncidentViewerUrl(incidentViewerUrl), { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(3000);
      }
    }

    // 2. Open "Select date range" modal
    logger.info(`[${portalEmail}] Opening date range selector...`);
    const dateRangeBtn = page.locator('button:has-text("Select date range")').first();
    await dateRangeBtn.waitFor({ state: 'visible', timeout: 15000 });
    await dateRangeBtn.click();
    await page.waitForTimeout(1000);

    // 3. Select "Today" preset (or Yesterday -> Today when tracking unresolved prior-day incidents / midnight)
    const spanYesterday = Boolean(includeYesterday || isIstMidnightRolloverWindow(now));
    await selectPortalDateRange(page, now, spanYesterday, portalEmail);

    // 4. Click Submit
    logger.info(`[${portalEmail}] Submitting date filter for ${spanYesterday ? 'yesterday through today' : 'today'}...`);
    const submitBtn = page.locator('button:has-text("Submit")').first();
    await submitBtn.waitFor({ state: 'visible', timeout: 5000 });
    await submitBtn.click();
    await page.waitForTimeout(4000);

    // Capture lightweight JPEG screenshot and broadcast per portal email
    const shotBuffer = typeof page.screenshot === 'function'
      ? await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null)
      : null;
    if (shotBuffer) {
      try {
        require('./server/broadcaster').broadcastFrame(`portal:${portalEmail}`, `Portal (${portalEmail})`, shotBuffer);
      } catch (_) {}
    }

    // 5. Parse incident results
    logger.info(`[${portalEmail}] Evaluating incident results within last ${lookbackMins} min...`);
    const pageText = await page.locator('body').innerText().catch(() => '');
    const isClean = pageText.includes('No data found') ||
                    pageText.includes('No breaches, intrusions or attacks were detected');

    if (isClean) {
      logger.success(`Assertion Portal [${portalEmail}]: 0 incidents detected today — all clear.`);
    } else {
      const timelineEntries = await page.evaluate(() => {
        const timeline = document.querySelector('[class*="Timeline" i], [id*="timeline" i]');
        if (!timeline) return [];
        const text = timeline.innerText || '';
        const regex = /(\d{1,2}[-/][a-zA-Z]{3}[-/]\d{4}|\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\s+(\d{1,2}:\d{2}:\d{2})/g;
        const matches = [];
        let m;
        while ((m = regex.exec(text)) !== null) {
          matches.push(m[0]);
        }
        return matches;
      });

      const rows = await page.evaluate(() => {
        const trs = Array.from(document.querySelectorAll('table tbody tr, [role="row"]:not([role="columnheader"])'));
        return trs.map((tr) => {
          const cells = Array.from(tr.querySelectorAll('td, [role="cell"]')).map((c) => c.innerText.trim());
          return { cells, rowText: cells.join(' | ') };
        });
      });

      const parsed = parsePortalIncidents(rows, timelineEntries, cutoffMs, now);
      hasIncident = parsed.hasIncident;
      incidents = parsed.incidents;
      incidentItems = parsed.incidentItems;
      allTableIncidents = parsed.allTableIncidents;

      if (hasIncident) {
        logger.alarm(`PORTAL INCIDENT(S) [${portalEmail}] IN LAST ${lookbackMins} MINUTE(S):\n${incidents.join('\n')}`);
      } else {
        logger.success(`[${portalEmail}] Incidents exist in table, but none newly occurred in the last ${lookbackMins} minute(s).`);
      }
    }
  } catch (err) {
    if (!signal?.aborted) {
      logger.error(`Portal check [${portalEmail}] error: ${err.message}`);
      await page.screenshot({ path: 'portal_check_error.png' }).catch(() => {});
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (isolatedCtx) {
      await isolatedCtx.close().catch(() => {});
    }
  }

  return { portalEmail, hasIncident, incidents, incidentItems, allTableIncidents };
}

async function checkPortalIncidents(lookback = 5, maxRetries = 2, portalEmail = null, { signal = null, portalUrl = null, incidentViewerUrl = null, includeYesterday = false } = {}) {
  const targetEmail = String(portalEmail || getDefaultPortalEmail()).trim().toLowerCase();
  let lastErr = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new Error('Portal check cancelled (shift stopped).');
    }
    try {
      if (attempt > 1) {
        logger.warn(`Retrying portal incident check for [${targetEmail}] (attempt ${attempt}/${maxRetries})...`);
        await sleep(5000, signal);
        if (signal?.aborted) {
          throw new Error('Portal check cancelled (shift stopped).');
        }
      }
      return await _executePortalIncidentCheck(lookback, targetEmail, { signal, portalUrl, incidentViewerUrl, includeYesterday });
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
      logger.error(`Portal check [${targetEmail}] attempt ${attempt}/${maxRetries} failed: ${err.message}`);
    }
  }

  throw lastErr;
}

/**
 * Checks multiple portal login targets concurrently in isolated BrowserContexts.
 * Accepts string emails or { portalEmail, portalUrl, incidentViewerUrl, includeYesterday } objects.
 */
async function checkMultiplePortalIncidents(portalTargets = [], lookback = 5, maxRetries = 2, { signal = null } = {}) {
  const byEmail = new Map();
  for (const item of portalTargets || []) {
    const email = String(typeof item === 'string' ? item : item?.portalEmail || '').trim().toLowerCase();
    if (!email || byEmail.has(email)) continue;
    byEmail.set(email, typeof item === 'string' ? { portalEmail: email } : { ...item, portalEmail: email });
  }
  const uniqueTargets = [...byEmail.values()];
  const results = [];
  for (let i = 0; i < uniqueTargets.length; i += MAX_CONCURRENT_PORTALS) {
    if (signal?.aborted) break;
    const batch = uniqueTargets.slice(i, i + MAX_CONCURRENT_PORTALS);
    const settled = await Promise.allSettled(
      batch.map((t) => checkPortalIncidents(lookback, maxRetries, t.portalEmail, {
        signal,
        portalUrl: t.portalUrl || null,
        incidentViewerUrl: t.incidentViewerUrl || null,
        includeYesterday: Boolean(t.includeYesterday),
      }))
    );
    settled.forEach((res, idx) => {
      const portalEmail = batch[idx].portalEmail;
      if (res.status === 'fulfilled') {
        results.push({ portalEmail, ok: true, result: res.value });
      } else {
        results.push({ portalEmail, ok: false, error: res.reason });
      }
    });
  }
  return results;
}

async function waitForPortalApiResponse(page, urlSubstring, triggerFn, timeoutMs = 12000) {
  const waitPromise = typeof page.waitForResponse === 'function'
    ? page.waitForResponse((res) => res.url().includes(urlSubstring), { timeout: timeoutMs }).catch(() => null)
    : Promise.resolve(null);
  await triggerFn();
  await waitPromise;
  await page.waitForTimeout(600);
}

async function readIncidentExtensionFromInfoModal(page, eventId) {
  const cleanId = String(eventId || '').trim().toLowerCase();
  const marked = await page.evaluate((targetId) => {
    document.querySelectorAll('[data-wd-info-btn]').forEach((el) => el.removeAttribute('data-wd-info-btn'));
    const rows = Array.from(document.querySelectorAll('table tbody tr, [role="row"]:not([role="columnheader"])'));
    const row = rows.find((tr) => (tr.innerText || '').toLowerCase().includes(targetId));
    if (!row) return false;
    const btn = row.querySelector('td:last-child button, [role="cell"]:last-child button, button');
    if (!btn) return false;
    btn.setAttribute('data-wd-info-btn', '1');
    return true;
  }, cleanId).catch(() => false);

  if (!marked) return { opened: false, extension: '' };

  await page.locator('[data-wd-info-btn="1"]').first().click();
  await page.evaluate(() => {
    document.querySelectorAll('[data-wd-info-btn]').forEach((el) => el.removeAttribute('data-wd-info-btn'));
  }).catch(() => {});

  const dialog = page.locator('[role="dialog"]').first();
  await dialog.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(400);

  const extension = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return '';
    const spans = Array.from(dlg.querySelectorAll('span'));
    const extIdx = spans.findIndex((s) => s.textContent.trim().toLowerCase() === 'extension');
    if (extIdx !== -1 && spans[extIdx + 1]) {
      return spans[extIdx + 1].textContent.trim();
    }
    return '';
  }).catch(() => '');

  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
  return { opened: true, extension };
}

async function findEventIdInIncidentViewer(page, eventId) {
  const cleanId = String(eventId || '').trim().toLowerCase();
  if (!cleanId) return false;

  for (let pageNum = 0; pageNum < 10; pageNum++) {
    const found = await page.evaluate((targetId) => {
      const rows = Array.from(document.querySelectorAll('table tbody tr, [role="row"]:not([role="columnheader"])'));
      return rows.some((tr) => (tr.innerText || '').toLowerCase().includes(targetId));
    }, cleanId).catch(() => false);
    if (found) return true;

    const nextBtn = page.locator('button[aria-label="Go to next page"]:not([disabled])').first();
    if (!(await nextBtn.isVisible({ timeout: 500 }).catch(() => false))) break;
    await nextBtn.click();
    await page.waitForTimeout(1500);
  }
  return false;
}

async function collectAllOutboundCalledNumbers(page, { signal = null } = {}) {
  // Bump Rows per page to 500 when available to minimize pagination round-trips
  const rppControl = page.locator('text=Rows per page:').locator('..').locator('[role="button"], .MuiSelect-select').first();
  if (await rppControl.isVisible({ timeout: 1000 }).catch(() => false)) {
    await rppControl.click().catch(() => {});
    await page.waitForTimeout(300);
    const opt500 = page.locator('[role="option"][data-value="500"], li[data-value="500"]').first();
    if (await opt500.isVisible({ timeout: 1000 }).catch(() => false)) {
      await waitForPortalApiResponse(page, 'callScreenedTableStats', () => opt500.click());
    } else {
      await page.keyboard.press('Escape').catch(() => {});
    }
  }

  const allNumbers = [];
  for (let pageNum = 0; pageNum < 50; pageNum++) {
    if (signal?.aborted) break;
    const pageData = await page.evaluate(() => {
      const bodyText = document.body.innerText || '';
      const noData = /No data found/i.test(bodyText) || /\bCount:\s*0\b/i.test(bodyText);
      const headers = Array.from(document.querySelectorAll('table thead th')).map((th) => th.innerText.trim().toLowerCase());
      const calledIdx = headers.findIndex((h) => h.includes('called number'));
      const colIdx = calledIdx !== -1 ? calledIdx : 1;
      const rows = Array.from(document.querySelectorAll('table tbody tr')).map((tr) => {
        const cells = Array.from(tr.querySelectorAll('td'));
        return cells[colIdx] ? cells[colIdx].innerText.trim() : '';
      }).filter((val) => val && !/no data found/i.test(val));
      return { noData, rows };
    });

    if (pageData.noData && pageNum === 0 && pageData.rows.length === 0) {
      return [];
    }
    allNumbers.push(...pageData.rows);

    const nextBtn = page.locator('button[aria-label="Go to next page"]:not([disabled])').first();
    if (!(await nextBtn.isVisible({ timeout: 500 }).catch(() => false))) break;
    await waitForPortalApiResponse(page, 'callScreenedTableStats', () => nextBtn.click());
  }
  return allNumbers;
}

/**
 * Verifies a newly email-detected incident on Assertion Portal and counts unauthorized
 * outbound international calls made from its Extension:
 *   1. Confirm Event ID exists in Incident Viewer
 *   2. If email Extension is blank, click (i) button to confirm Extension is blank there too & skip
 *   3. Otherwise go back to Dashboard -> click inside Calls Screened circle -> OUTBOUND -> Filter
 *      (Calling number = extension, Start time = Incident Created At in IST - 1 min, End time = EOD)
 *   4. Count all Called number rows >= 10 digits excluding +230... and 020230...
 */
async function verifyIncidentAndCountOutboundCalls({
  eventId,
  emailExtension = '',
  incidentCreatedAtMs = null,
  portalEmail = null,
  portalUrl = null,
  incidentViewerUrl = null,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    throw new Error('Portal call check cancelled (shift stopped).');
  }
  const cleanEventId = String(eventId || '').trim();
  const cleanEmailExt = String(emailExtension || '').trim();
  const targetEmail = String(portalEmail || getDefaultPortalEmail()).trim().toLowerCase();
  const now = Date.now();
  const filterWindow = computeOutboundFilterWindow(incidentCreatedAtMs, now);
  const spanYesterday = Boolean(filterWindow.spansYesterday || isIstMidnightRolloverWindow(now));

  logger.section(`INCIDENT CALL VERIFICATION [${targetEmail}] Event: ${cleanEventId || 'N/A'}`);

  const isolatedCtx = await createIsolatedPortalContext();
  const onAbort = () => {
    isolatedCtx.close().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const page = await isolatedCtx.newPage();

  try {
    await ensurePortalLoggedIn(page, targetEmail, { signal, portalUrl });
    if (signal?.aborted) throw new Error('Portal call check cancelled (shift stopped).');

    // 1. Navigate to Incident Viewer & apply date range
    if (!page.url().includes('/incident-viewer')) {
      const incidentTab = page.locator('a[href*="incident-viewer"], button:has(img[src*="Threat"])').first();
      if (await incidentTab.isVisible({ timeout: 2000 }).catch(() => false)) {
        await incidentTab.click();
        await page.waitForTimeout(2500);
      }
      if (!page.url().includes('/incident-viewer')) {
        await page.goto(getIncidentViewerUrl(incidentViewerUrl), { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(2500);
      }
    }

    const ivDateBtn = page.locator('button:has-text("Select date range")').first();
    await ivDateBtn.waitFor({ state: 'visible', timeout: 15000 });
    await ivDateBtn.click();
    await page.waitForTimeout(800);
    await selectPortalDateRange(page, now, spanYesterday, targetEmail);
    await waitForPortalApiResponse(page, 'getactiveSecurityIncidents', () => page.locator('button:has-text("Submit")').first().click());

    // 2. Confirm Event ID exists in Incident Viewer
    const existsOnPortal = await findEventIdInIncidentViewer(page, cleanEventId);
    if (!existsOnPortal) {
      logger.warn(`[${targetEmail}] Event ID ${cleanEventId} NOT found in Portal Incident Viewer.`);
      return {
        portalEmail: targetEmail,
        status: 'NOT_FOUND_ON_PORTAL',
        eventId: cleanEventId,
        extension: cleanEmailExt,
        callsMade: null,
        calledNumbers: [],
        startTimeIst: filterWindow.startLocal,
        endTimeIst: filterWindow.endLocal,
      };
    }
    logger.success(`[${targetEmail}] Confirmed Event ID ${cleanEventId} exists in Incident Viewer.`);

    // 3. If email Extension is blank, click (i) button & confirm Extension is blank there too
    let effectiveExt = cleanEmailExt;
    if (!effectiveExt) {
      const modalRes = await readIncidentExtensionFromInfoModal(page, cleanEventId);
      if (!modalRes.extension) {
        logger.info(`[${targetEmail}] Confirmed via (i) modal that Extension is blank for ${cleanEventId} — 0 calls made.`);
        const shot = typeof page.screenshot === 'function' ? await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null) : null;
        if (shot) {
          try { require('./server/broadcaster').broadcastFrame(`portal:${targetEmail}`, `Portal (${targetEmail})`, shot); } catch (_) {}
        }
        return {
          portalEmail: targetEmail,
          status: 'NO_EXTENSION',
          eventId: cleanEventId,
          extension: '',
          callsMade: 0,
          calledNumbers: [],
          startTimeIst: filterWindow.startLocal,
          endTimeIst: filterWindow.endLocal,
        };
      }
      effectiveExt = modalRes.extension;
      logger.info(`[${targetEmail}] Email Extension was blank, but Portal (i) modal showed Extension=${effectiveExt}; proceeding.`);
    }

    // 4. Go back to Dashboard (/summary-report)
    const dashLink = page.locator('a[href="/summary-report"], a[href*="summary-report"]').first();
    if (await dashLink.isVisible({ timeout: 2500 }).catch(() => false)) {
      await dashLink.click();
      await page.waitForURL((u) => u.href.includes('/summary-report'), { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(2000);
    }
    if (!page.url().includes('/summary-report')) {
      const dashUrl = new URL('/summary-report', getPortalUrl(portalUrl)).toString();
      await page.goto(dashUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2500);
    }

    // 5. Click inside the circle under Call Screened
    const callsCircleLink = page.locator('a[href*="/calls-screened"]').first();
    await callsCircleLink.waitFor({ state: 'visible', timeout: 15000 });
    await callsCircleLink.click();
    await page.waitForURL((u) => u.href.includes('/calls-screened'), { timeout: 15000 });
    await page.waitForTimeout(2000);

    // 6. Click OUTBOUND at top middle (default is INBOUND)
    const outboundTab = page.locator('button[role="tab"]:has-text("OUTBOUND"), button:has-text("OUTBOUND")').first();
    await outboundTab.waitFor({ state: 'visible', timeout: 15000 });
    await waitForPortalApiResponse(page, 'callScreenedTableStats', () => outboundTab.click());

    // 7. Ensure date range includes Yesterday->Today if Incident Created At - 1m crossed midnight
    if (spanYesterday) {
      const csDateBtn = page.locator('button:has-text("Select date range"), button:has-text("Select Date Range")').first();
      if (await csDateBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await csDateBtn.click();
        await page.waitForTimeout(800);
        await selectPortalDateRange(page, now, true, targetEmail);
        await waitForPortalApiResponse(page, 'callScreenedTableStats', () => page.locator('button:has-text("Submit"):visible').first().click());
      }
    }

    // 8. Click Filter -> enter Extension in Calling number, Start time (IST - 1m), End time (EOD) -> Apply filter
    const filterBtn = page.locator('button:has-text("Filter")').first();
    await filterBtn.waitFor({ state: 'visible', timeout: 10000 });
    await filterBtn.click();
    await page.waitForTimeout(800);

    const callingInput = page.locator('form p:text-is("Calling number")').locator('..').locator('input[type="text"]').first();
    if (await callingInput.isVisible({ timeout: 2000 }).catch(() => false)) {
      await callingInput.fill(effectiveExt);
    } else {
      await page.locator('form input[type="text"], [role="dialog"] input[type="text"]').first().fill(effectiveExt);
    }

    const dtInputs = page.locator('form input[type="datetime-local"], [role="dialog"] input[type="datetime-local"]');
    const dtCount = await dtInputs.count();
    if (dtCount >= 1) {
      await dtInputs.nth(0).fill(filterWindow.startLocal);
    }
    if (dtCount >= 2) {
      await dtInputs.nth(1).fill(filterWindow.endLocal);
    }

    const applyBtn = page.locator('button[type="submit"]:has-text("Apply filter"), button:has-text("Apply filter")').first();
    await waitForPortalApiResponse(page, 'callScreenedTableStats', () => applyBtn.click());

    // 9. Collect all Called number entries across all pages and apply international-call rule
    const rawCalledNumbers = await collectAllOutboundCalledNumbers(page, { signal });
    const { callsMade, calledNumbers } = countInternationalCalls(rawCalledNumbers);

    const shotBuffer = typeof page.screenshot === 'function'
      ? await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null)
      : null;
    if (shotBuffer) {
      try {
        require('./server/broadcaster').broadcastFrame(`portal:${targetEmail}`, `Portal (${targetEmail})`, shotBuffer);
      } catch (_) {}
    }

    logger.info(
      `[${targetEmail}] Outbound call check complete for Event ${cleanEventId} (Ext: ${effectiveExt}, ` +
      `Start: ${filterWindow.startLocal} IST): ${callsMade} international call(s)` +
      (calledNumbers.length ? ` -> ${calledNumbers.join(', ')}` : '')
    );

    return {
      portalEmail: targetEmail,
      status: 'COMPLETED',
      eventId: cleanEventId,
      extension: effectiveExt,
      callsMade,
      calledNumbers,
      startTimeIst: filterWindow.startLocal,
      endTimeIst: filterWindow.endLocal,
    };
  } catch (err) {
    if (!signal?.aborted) {
      logger.error(`Portal call verification [${targetEmail}] error: ${err.message}`);
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (isolatedCtx) {
      await isolatedCtx.close().catch(() => {});
    }
  }
}

module.exports = {
  checkPortalIncidents,
  checkMultiplePortalIncidents,
  verifyIncidentAndCountOutboundCalls,
  parsePortalIncidents,
  selectPortalDateRange,
  parseGmtTimestamp,
  parseIstTimestamp,
  formatIstDatetimeLocal,
  getIstEodDatetimeLocal,
  computeOutboundFilterWindow,
  isCountableInternationalNumber,
  countInternationalCalls,
};
