'use strict';

/**
 * emailMonitor.js
 *
 * Reads emails from Outlook Web (outlook.cloud.microsoft/mail) using Playwright.
 * Uses the saved persistent browser session.
 *
 * Handles:
 *  - checkIncidentEmails() / checkMultipleIncidentEmails() → reads monitored shared mailbox(es)
 *  - requestOtpFromMailbox() → reads a portal email's shared mailbox for Assertion OTP code
 */

const { getOutlookPage, getOutlookMonitorPage, getOtpOutlookPage } = require('./browserSession');
const logger = require('./logger');
const { getSettings } = require('./config');

const OWA_BASE = 'https://outlook.cloud.microsoft/mail/';
const MAX_CONCURRENT_OUTLOOK_SCANS = 3;
const OUTLOOK_TAB_REFRESH_MS = 60 * 60 * 1000;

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

async function maybeRefreshOutlookTab(page) {
  if (!page || typeof page.reload !== 'function') return;
  const now = Date.now();
  if (!page._lastReloadAt) {
    page._lastReloadAt = now;
    return;
  }
  if (now - page._lastReloadAt >= OUTLOOK_TAB_REFRESH_MS && page.url().includes('outlook.')) {
    logger.info('Periodically refreshing Outlook Web tab to flush browser memory...');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
    await sleep(3000);
    page._lastReloadAt = Date.now();
  }
}

function getDefaultMonitoredMailbox(settings = getSettings()) {
  const mt = (settings?.clients || []).find((c) => c.id === 'mt');
  return mt?.config?.monitoredEmail || 'status-monitor@assertion.cloud';
}

function getEmailIncidentKeys(emailObj, mailbox) {
  const mb = String(mailbox || '').trim().toLowerCase();
  const normSubject = String(emailObj?.subject || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const minute = Math.floor((Number(emailObj?.receivedMs) || 0) / 60000);
  const keys = [];
  if (emailObj?.convId) {
    keys.push(`${mb}|cid:${String(emailObj.convId).trim()}`);
  }
  keys.push(`${mb}|sub:${normSubject}|min:${minute}`);
  return keys;
}

/**
 * Navigates to a shared mailbox inbox in Outlook Web using exact treeitem selectors.
 *
 * @param {object} page - Playwright page
 * @param {string} mailboxEmail - Full email or name of the shared mailbox
 */
async function navigateToSharedMailboxInbox(page, mailboxEmail) {
  const cleanEmail = String(mailboxEmail || '').trim();
  const mailboxName = cleanEmail.split('@')[0].toLowerCase();

  logger.info(`Navigating to shared mailbox inbox: [${mailboxName}] (${cleanEmail})`);

  // Navigate to Outlook if not already there
  if (!page.url().includes('outlook.')) {
    await page.goto(OWA_BASE, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForTimeout(4000);
  }

  // Check if redirected to Microsoft login page (session expired)
  if (page.url().includes('login.microsoftonline.com') || page.url().includes('login.live.com')) {
    throw new Error('Outlook Web session expired — redirected to Microsoft sign-in page');
  }

  // Fast path: if this tab is already showing the target mailbox's selected Inbox, no need to re-expand
  const alreadySelected = await page.evaluate((targetName) => {
    const items = Array.from(document.querySelectorAll('[role="treeitem"]'));
    const targetIdx = items.findIndex((el) => {
      const t = (el.getAttribute('title') || el.getAttribute('aria-label') || '').toLowerCase();
      return t === targetName || t.split('@')[0] === targetName;
    });
    if (targetIdx === -1) return false;
    const baseLevel = Number(items[targetIdx].getAttribute('aria-level') || 1);
    for (let i = targetIdx + 1; i < items.length; i++) {
      const lvl = items[i].getAttribute('aria-level');
      if (lvl && Number(lvl) <= baseLevel) break;
      const title = (items[i].getAttribute('title') || '').trim();
      if (/^inbox(?:\s+[-–—]\s+[\d,]+\s+items?(?:\s+\([\d,]+\s+unread\))?)?$/i.test(title) &&
          items[i].getAttribute('aria-selected') === 'true') {
        return true;
      }
    }
    return false;
  }, mailboxName).catch(() => false);

  if (alreadySelected) {
    logger.info(`Already inside Inbox for [${mailboxName}]`);
    return;
  }

  // Find the mailbox in the tree (title="poc_mt", "poc_thr", "status-monitor", etc.)
  const mailboxLocator = page.locator(
    `[role="treeitem"][title="${mailboxName}" i], [role="treeitem"][title="${cleanEmail}" i], [role="treeitem"][aria-label="${mailboxName}" i], [role="treeitem"][aria-label="${cleanEmail}" i]`
  ).first();
  await mailboxLocator.waitFor({ state: 'visible', timeout: 15000 });

  // Expand if collapsed
  const isExpanded = await mailboxLocator.getAttribute('aria-expanded');
  if (isExpanded !== 'true') {
    logger.info(`Expanding folder tree for [${mailboxName}]...`);
    await mailboxLocator.click();
    await page.waitForTimeout(1500);
  }

  // Click the child Inbox belonging to this mailbox
  const clicked = await page.evaluate((targetName) => {
    const items = Array.from(document.querySelectorAll('[role="treeitem"]'));
    const targetIdx = items.findIndex((el) => {
      const t = (el.getAttribute('title') || el.getAttribute('aria-label') || '').toLowerCase();
      return t === targetName || t.split('@')[0] === targetName;
    });
    if (targetIdx !== -1) {
      const baseLevel = Number(items[targetIdx].getAttribute('aria-level') || 1);
      for (let i = targetIdx + 1; i < items.length; i++) {
        const title = items[i].getAttribute('title') || '';
        if (items[i].getAttribute('aria-level') && Number(items[i].getAttribute('aria-level')) <= baseLevel) break;
        if (/^inbox(?:\s+[-–—]\s+[\d,]+\s+items?(?:\s+\([\d,]+\s+unread\))?)?$/i.test(title.trim())) {
          items[i].click();
          return true;
        }
      }
    }
    return false;
  }, mailboxName);

  if (!clicked) {
    throw new Error(`Could not find Inbox folder under shared mailbox "${mailboxName}"`);
  }

  await page.waitForTimeout(3000);
  logger.success(`Opened Inbox for [${mailboxName}]`);
}

const MONTH_REGEX = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';

/**
 * Checks if a string represents an email timestamp or date in Outlook Web.
 * Formats: "01:34", "1:34 AM", "18:02", "Sun 18:02", "Yesterday", "10-08-2026", "Oct 10", "10 Nov", "Mon 11/10", "Nov 10, 2026"
 */
function isTimeOrDateString(str) {
  if (!str || typeof str !== 'string') return false;
  const s = str.trim();
  // Pure time: e.g. "01:34", "1:34 AM", "18:02"
  if (/^\d{1,2}:\d{2}(?:\s*[AP]M)?$/i.test(s)) return true;
  // Day of week + time or date: e.g. "Sun 18:02", "Mon 11/10", "Wed 18/11", "Mon 10 Nov"
  if (new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[,\\s]+(?:\\d{1,2}:\\d{2}(?:\\s*[AP]M)?|\\d{1,2}[/-]\\d{1,2}(?:[/-]\\d{2,4})?|\\d{1,2}\\s+${MONTH_REGEX}|${MONTH_REGEX}\\s+\\d{1,2})$`, 'i').test(s)) return true;
  // Yesterday with optional time
  if (/^Yesterday(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?$/i.test(s)) return true;
  // Numeric / ISO date with optional time: e.g. "10-08-2026", "10/08/2026", "2026-11-18"
  if (/^(?:\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?$/i.test(s)) return true;
  // Month-day or Day-month with optional year: e.g. "Oct 10", "10 Nov", "Nov 10, 2026", "10 Nov 2026"
  if (new RegExp(`^(?:${MONTH_REGEX}\\s+\\d{1,2}(?:[,\\s]+\\d{2,4})?|\\d{1,2}[\\s-]+${MONTH_REGEX}(?:[,\\s-]+\\d{2,4})?)$`, 'i').test(s)) return true;
  return false;
}

/**
 * Reads emails from the active Outlook Web inbox view.
 * @param {object} page
 * @returns {Promise<Array<{subject: string, sender: string, timeText: string, receivedMs: number, fullText: string, bodySnippet: string}>>}
 */
async function readInboxEmails(page) {
  const emailRows = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[role="option"], [role="listitem"], [data-convid]'));
    return rows
      .filter((r) => {
        const parentRow = r.parentElement ? r.parentElement.closest('[role="option"], [role="listitem"], [data-convid]') : null;
        return !parentRow;
      })
      .map((r, rowIndex) => {
        const convId = r.getAttribute('data-convid') || r.getAttribute('data-item-id') ||
                       r.closest('[data-convid]')?.getAttribute('data-convid') || '';
        const ariaLabel = r.getAttribute('aria-label') || '';
        const rawText = r.innerText || '';
        return { rowIndex, convId, ariaLabel, rawText };
      });
  });

  const parsed = [];
  const seenRows = new Set();

  for (const row of emailRows.slice(0, 30)) {
    const lines = (row.rawText || '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length === 0 && !row.ariaLabel) continue;

    let sender = '';
    let subject = '';
    let timeText = '';
    let bodySnippet = '';

    const timeIndex = lines.findIndex((l) => isTimeOrDateString(l));
    if (timeIndex !== -1) {
      timeText = lines[timeIndex];
      subject = timeIndex > 0 ? lines[timeIndex - 1] : '';
      sender = timeIndex > 1 ? lines[timeIndex - 2] : '';
      bodySnippet = lines.slice(timeIndex + 1).join(' ');
    } else if (lines.length >= 4) {
      sender = lines[1];
      subject = lines[2];
      timeText = lines[3];
      bodySnippet = lines.slice(4).join(' ');
    } else {
      subject = lines.join(' ');
    }

    const receivedMs = parseRelativeTime(timeText, row.ariaLabel);
    const dedupeKey = row.convId
      ? `cid:${row.convId}`
      : `txt:${sender.toLowerCase()}|${subject.toLowerCase()}|${Math.floor(receivedMs / 60000)}`;
    if (seenRows.has(dedupeKey)) continue;
    seenRows.add(dedupeKey);

    const fullText = `${sender} ${subject} ${timeText} ${bodySnippet} ${row.ariaLabel}`.trim();

    parsed.push({
      rowIndex: row.rowIndex,
      convId: row.convId || '',
      sender,
      subject,
      timeText,
      bodySnippet,
      receivedMs,
      fullText,
    });
  }

  if (!parsed.length && !(await page.getByText(/^(this folder is empty|there are no items to show|your inbox is empty)[.!]?$/i).first().isVisible())) {
    throw new Error('Outlook inbox contents could not be verified');
  }
  return parsed;
}

/**
 * Parses time text into approximate epoch milliseconds.
 * Accurately handles:
 *  - "01:34" (today's time)
 *  - "Sun 18:02" (past day in the current week)
 *  - "Yesterday 23:55"
 *  - Midnight crossover (email at 23:55 when current time is 00:05)
 *  - Prevents future timestamps from false positive "recent" matches
 *
 * @param {string} timeStr - The extracted timestamp string (e.g. "01:34")
 * @param {string} [fullText] - Optional fallback text for context
 * @returns {number} Epoch milliseconds
 */
function parseRelativeTime(timeStr, fullText = '') {
  if (!timeStr || typeof timeStr !== 'string') {
    return Date.now() - 48 * 60 * 60 * 1000;
  }
  const trimmed = timeStr.trim();
  const context = (fullText || '').trim();
  const now = new Date();

  const isPastDayOfWeek = /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/i.test(trimmed);
  const isYesterday = /\bYesterday\b/i.test(trimmed) || /\bYesterday\b/i.test(context);
  const isDateOnly = (/\b(\d{1,2}[/-]\d{1,2}|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b)/i.test(trimmed)) &&
                     !/\b\d{1,2}:\d{2}\b/.test(trimmed);

  // If date-only or Yesterday with no time -> definitely past days
  if (isDateOnly || (isYesterday && !/\b\d{1,2}:\d{2}\b/.test(trimmed))) {
    return Date.now() - 48 * 60 * 60 * 1000;
  }

  // Extract HH:MM and optional AM/PM
  const timeMatch = trimmed.match(/\b(\d{1,2}):(\d{2})(?:\s*([AP]M))?\b/i);
  if (!timeMatch) {
    return Date.now() - 48 * 60 * 60 * 1000;
  }

  let [, hStr, mStr, ampm] = timeMatch;
  let h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);
  if (ampm) {
    if (ampm.toUpperCase() === 'PM' && h !== 12) h += 12;
    if (ampm.toUpperCase() === 'AM' && h === 12) h = 0;
  }

  const emailDate = new Date(now);
  emailDate.setHours(h, m, 0, 0);

  // "Yesterday" with time
  if (isYesterday) {
    emailDate.setDate(emailDate.getDate() - 1);
    return emailDate.getTime();
  }

  // Day of week specified (e.g. "Sun 18:02")
  if (isPastDayOfWeek) {
    const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const todayIdx = now.getDay();
    const match = trimmed.match(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/i);
    if (match) {
      const emailDayName = match[1].toLowerCase();
      const emailIdx = days.indexOf(emailDayName);
      if (emailIdx !== -1) {
        let diffDays = todayIdx - emailIdx;
        if (diffDays <= 0) diffDays += 7;
        emailDate.setDate(emailDate.getDate() - diffDays);
        return emailDate.getTime();
      }
    }
  }

  // Today's email:
  // If emailDate is in the future by > 2 minutes (allow 2m clock drift),
  // it was sent yesterday before midnight!
  if (emailDate.getTime() > now.getTime() + 2 * 60 * 1000) {
    emailDate.setDate(emailDate.getDate() - 1);
  }

  return emailDate.getTime();
}

function parseEmailIncidentCreatedAtMs(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const normalized = s
    .replace(/\s+/g, ' ')
    .replace(/\(India Standard Time\)/gi, '')
    .replace(/\bIST\b/gi, 'GMT+0530')
    .trim();
  const parsed = Date.parse(normalized);
  if (Number.isFinite(parsed)) return parsed;
  // Fallback for "GMT +0000" or "UTC" variants without weekday
  const cleaned = normalized.replace(/GMT\s*([+-]\d{4})/i, 'GMT$1');
  const retry = Date.parse(cleaned);
  return Number.isFinite(retry) ? retry : null;
}

/**
 * Extracts incident rows from reading-pane HTML tables matching the Assertion
 * "Security incident report" columns (Event ID, Incident Created At, Extension).
 */
function extractIncidentReportRowsFromTables(tables = []) {
  const out = [];
  for (const trs of tables || []) {
    if (!Array.isArray(trs) || trs.length < 2) continue;
    const headerCells = trs[0].map((c) => String(c || '').replace(/\s+/g, ' ').trim().toLowerCase());
    const eventIdx = headerCells.findIndex((h) => h === 'event id' || h.includes('event id'));
    const createdIdx = headerCells.findIndex((h) => h.includes('incident created at'));
    if (eventIdx === -1 || createdIdx === -1) continue;

    const nameIdx = headerCells.findIndex((h) => h.includes('incident name'));
    const sbcIdx = headerCells.findIndex((h) => h.includes('sbc'));
    const attackerIdx = headerCells.findIndex((h) => h.includes('attacker'));
    const extIdx = headerCells.findIndex((h) => h === 'extension');

    for (let r = 1; r < trs.length; r++) {
      const cells = trs[r];
      if (!Array.isArray(cells)) continue;
      const eventId = String(cells[eventIdx] || '').replace(/\s+/g, '').trim();
      if (!eventId) continue;
      const incidentCreatedAtRaw = String(cells[createdIdx] || '').replace(/\s+/g, ' ').trim();
      const extension = extIdx !== -1 ? String(cells[extIdx] || '').trim() : '';
      out.push({
        eventId,
        incidentName: nameIdx !== -1 ? String(cells[nameIdx] || '').trim() : '',
        sbcTargeted: sbcIdx !== -1 ? String(cells[sbcIdx] || '').trim() : '',
        incidentCreatedAtRaw,
        incidentCreatedAtMs: parseEmailIncidentCreatedAtMs(incidentCreatedAtRaw),
        attackerSource: attackerIdx !== -1 ? String(cells[attackerIdx] || '').trim() : '',
        extension,
      });
    }
  }
  return out;
}

async function readOpenedIncidentEmailTable(page, emailObj, { signal = null } = {}) {
  if (!page || typeof page.evaluate !== 'function' || typeof page.locator !== 'function') {
    return [];
  }
  if (signal?.aborted) return [];

  const marked = await page.evaluate(({ rowIndex, convId }) => {
    document.querySelectorAll('[data-wd-inc-row]').forEach((el) => el.removeAttribute('data-wd-inc-row'));
    const rows = Array.from(document.querySelectorAll('[role="option"], [role="listitem"], [data-convid]'))
      .filter((r) => !r.parentElement?.closest('[role="option"], [role="listitem"], [data-convid]'));
    let target = convId
      ? rows.find((r) => (r.getAttribute('data-convid') || r.getAttribute('data-item-id') || '') === convId)
      : null;
    if (!target && Number.isInteger(rowIndex) && rows[rowIndex]) {
      target = rows[rowIndex];
    }
    if (!target) return false;
    target.setAttribute('data-wd-inc-row', '1');
    return true;
  }, { rowIndex: emailObj?.rowIndex, convId: emailObj?.convId || '' }).catch(() => false);

  if (!marked) return [];

  await page.locator('[data-wd-inc-row="1"]').first().click({ timeout: 5000 }).catch(() => {});
  await page.evaluate(() => {
    document.querySelectorAll('[data-wd-inc-row]').forEach((el) => el.removeAttribute('data-wd-inc-row'));
  }).catch(() => {});

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (signal?.aborted) return [];
    const tables = await page.evaluate(() => {
      const collectTables = (root) => {
        const list = [];
        for (const tbl of root.querySelectorAll('table')) {
          const trs = Array.from(tbl.querySelectorAll('tr')).map((tr) =>
            Array.from(tr.querySelectorAll('th, td')).map((c) => (c.innerText || '').trim())
          );
          if (trs.length >= 2) list.push(trs);
        }
        return list;
      };
      const results = [];
      const bodies = Array.from(document.querySelectorAll('[aria-label*="Message body" i], div[role="document"]'));
      const containers = bodies.length > 0
        ? bodies
        : [document.querySelector('.ReadingPane, [aria-label*="Reading Pane" i], [role="main"]') || document.body];
      for (const c of containers) results.push(...collectTables(c));
      for (const iframe of document.querySelectorAll('iframe')) {
        try {
          const doc = iframe.contentDocument || iframe.contentWindow.document;
          if (doc && doc.body) results.push(...collectTables(doc.body));
        } catch (_) {}
      }
      return results;
    }).catch(() => []);

    const parsedRows = extractIncidentReportRowsFromTables(tables);
    if (parsedRows.length > 0) return parsedRows;
    await sleep(600, signal);
  }
  return [];
}

/**
 * Internal single check for incident emails in the status-monitor shared mailbox.
 */
async function _executeCheckIncidentEmails(windowMinutes = 15, mailboxOverride = null, { signal = null } = {}) {
  const mailbox = String(mailboxOverride || getDefaultMonitoredMailbox()).trim().toLowerCase();
  const now = Date.now();
  const cutoffMs = now - windowMinutes * 60 * 1000;

  logger.info(`Checking inbox of [${mailbox}] for "Active Security Incident Detected" in last ${windowMinutes} min`);

  const page = typeof getOutlookMonitorPage === 'function'
    ? await getOutlookMonitorPage(mailbox)
    : await getOutlookPage();
  try {
    await maybeRefreshOutlookTab(page);
    await navigateToSharedMailboxInbox(page, mailbox);

    // Refresh inbox
    const refreshBtn = page.locator('button[aria-label*="Refresh" i], button[title*="Refresh" i]').first();
    if (await refreshBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await refreshBtn.click();
      await page.waitForTimeout(2000);
    }

    const emails = await readInboxEmails(page);
    logger.info(`Read ${emails.length} emails from ${mailbox} inbox`);

    // Capture lightweight JPEG screenshot for live multi-target screencast in UI
    const shotBuffer = typeof page.screenshot === 'function'
      ? await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null)
      : null;
    if (shotBuffer) {
      try {
        require('./server/broadcaster').broadcastFrame(`outlook:${mailbox}`, `Outlook (${mailbox})`, shotBuffer);
      } catch (_) {}
    }

    const activeIncidentEmails = [];
    // Outlook truncates received times to the minute. Inspect one extra minute
    // for coverage only, so small variations in polling time do not leave gaps.
    const coverageStart = Math.floor(cutoffMs / 60000) * 60000;
    let coverageKnown = emails.every(e => isTimeOrDateString(e.timeText)) &&
      (emails.length < 30 || emails[emails.length - 1].receivedMs < coverageStart);

    for (const e of emails) {
      const subject = e.subject || '';
      const full = e.fullText || '';

      // 1. Check if email is "Security Incident resolved"
      const isResolved =
        /resolved/i.test(subject) ||
        /security incident resolved/i.test(full);

      if (isResolved) {
        logger.info(`Ignoring resolved incident email in [${mailbox}]: "${subject}" [${e.timeText}]`);
        continue;
      }

      // 2. Must specifically be "Active Security Incident Detected"
      const isActiveIncident =
        /active\s+security\s+incident\s+detected/i.test(subject) ||
        /active\s+security\s+incident\s+detected/i.test(full);

      if (!isActiveIncident) {
        continue;
      }

      // 3. Time window check
      const ageMs = now - e.receivedMs;
      const ageMinutes = Math.max(0, Math.round(ageMs / 60000));
      // Allow up to 2 minutes of future clock skew
      const isRecent = e.receivedMs >= cutoffMs && e.receivedMs <= (now + 2 * 60 * 1000);

      if (!isRecent) {
        if (e.receivedMs >= coverageStart && e.receivedMs < cutoffMs) coverageKnown = false;
        logger.info(
          `Skipping older Active Security Incident email in [${mailbox}]: "${subject}" ` +
          `[${e.timeText}] (~${ageMinutes}m ago > ${windowMinutes}m threshold)`
        );
        continue;
      }

      logger.alarm(
        `🚨 ACTIVE SECURITY INCIDENT DETECTED IN ${mailbox}! [${e.timeText}] (~${ageMinutes}m ago):\n` +
        `  Subject: ${subject}`
      );
      activeIncidentEmails.push({ ...e, mailbox });
    }

    if (!coverageKnown) {
      const unknownTimes = emails.filter(e => !isTimeOrDateString(e.timeText));
      const reason = unknownTimes.length
        ? `${unknownTimes.length} inbox row(s) have unrecognized timestamps: ${unknownTimes.map(e => JSON.stringify(e.timeText)).join(', ')}`
        : 'the visible inbox does not establish the full lookback window';
      throw new Error(`Incomplete email check [${mailbox}]: ${reason}`);
    }
    const coverage = { start: coverageStart, end: now };
    if (activeIncidentEmails.length > 0) {
      for (const incEmail of activeIncidentEmails) {
        if (signal?.aborted) break;
        const reportRows = await readOpenedIncidentEmailTable(page, incEmail, { signal }).catch(() => []);
        incEmail.reportRows = reportRows;
        if (reportRows.length > 0) {
          incEmail.eventId = reportRows[0].eventId;
          incEmail.extension = reportRows[0].extension;
          incEmail.incidentCreatedAtRaw = reportRows[0].incidentCreatedAtRaw;
          incEmail.incidentCreatedAtMs = reportRows[0].incidentCreatedAtMs;
          logger.info(
            `Parsed incident email table [${mailbox}]: Event ID=${reportRows[0].eventId}, ` +
            `Extension=${reportRows[0].extension || '(blank)'}, CreatedAt=${reportRows[0].incidentCreatedAtRaw}`
          );
        }
      }
      const openedShotBuffer = typeof page.screenshot === 'function'
        ? await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null)
        : null;
      if (openedShotBuffer) {
        try {
          require('./server/broadcaster').broadcastFrame(`outlook:${mailbox}`, `Outlook (${mailbox})`, openedShotBuffer);
        } catch (_) {}
      }
      return { mailbox, found: true, emails: activeIncidentEmails, coverage };
    }

    logger.success(`No recent (< ${windowMinutes} min) active incident emails in [${mailbox}].`);
    return { mailbox, found: false, emails: [], coverage };
  } catch (err) {
    logger.error(`Error checking emails in [${mailbox}]: ${err.message}`);
    throw err;
  }
}

async function checkIncidentEmails(windowMinutes = 15, maxRetries = 2, mailbox = null, { signal = null } = {}) {
  const targetMailbox = String(mailbox || getDefaultMonitoredMailbox()).trim().toLowerCase();
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new Error('Email check cancelled (shift stopped).');
    }
    try {
      if (attempt > 1) {
        logger.warn(`Retrying email check for [${targetMailbox}] (attempt ${attempt}/${maxRetries})...`);
        const page = await getOutlookMonitorPage(targetMailbox);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
        await sleep(3000, signal);
        if (signal?.aborted) {
          throw new Error('Email check cancelled (shift stopped).');
        }
      }
      return await _executeCheckIncidentEmails(windowMinutes, targetMailbox, { signal });
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
      logger.error(`Email check [${targetMailbox}] attempt ${attempt}/${maxRetries} failed: ${err.message}`);
    }
  }
  throw lastErr;
}

/**
 * Checks multiple monitored shared mailboxes concurrently in bounded batches to prevent RAM spikes.
 */
async function checkMultipleIncidentEmails(mailboxes = [], windowMinutes = 15, maxRetries = 2, { signal = null } = {}) {
  const uniqueMailboxes = [...new Set((mailboxes || []).map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))];
  const results = [];
  for (let i = 0; i < uniqueMailboxes.length; i += MAX_CONCURRENT_OUTLOOK_SCANS) {
    if (signal?.aborted) break;
    const batch = uniqueMailboxes.slice(i, i + MAX_CONCURRENT_OUTLOOK_SCANS);
    const settled = await Promise.allSettled(
      batch.map((mb) => checkIncidentEmails(windowMinutes, maxRetries, mb, { signal }))
    );
    settled.forEach((res, idx) => {
      const mailbox = batch[idx];
      if (res.status === 'fulfilled') {
        results.push({ mailbox, ok: true, result: res.value });
      } else {
        results.push({ mailbox, ok: false, error: res.reason });
      }
    });
  }
  return results;
}

/**
 * Extracts the 6-character OTP from Assertion verification email text.
 * Adapts to both the new email format (spaced plain text "z w 0 8 d i" inside a styled card)
 * and the legacy format ("Your verification code ... is 'xxxxxx'").
 *
 * @param {string} text - Raw or whitespace-collapsed text from the reading pane / message body
 * @returns {string|null} 6-character alphanumeric OTP or null
 */
function extractOtpFromEmailText(text) {
  if (!text || typeof text !== 'string') return null;

  const normalized = text.replace(/\u00A0/g, ' ');

  // Strategy 1: Contextual match in new format:
  // Text between "complete your sign-in" and "Tip" / "Triple-click" / instructions
  const afterSignInMatch = normalized.match(
    /(?:complete your sign-in|verification code below)[.:\s]+?([a-zA-Z0-9](?:[\s]*[a-zA-Z0-9]){5})\s*(?:Tip|Triple-click|the code above|\(or tap and hold\)|If you didn)/i
  );
  if (afterSignInMatch) {
    const code = afterSignInMatch[1].replace(/\s+/g, '');
    if (code.length === 6) return code;
  }

  // Strategy 2: Code immediately preceding "Tip: Triple-click" or "the code above"
  const beforeTipMatch = normalized.match(
    /([a-zA-Z0-9](?:[\s]*[a-zA-Z0-9]){5})\s*(?:Tip:?|Triple-click|the code above|\(or tap and hold\))/i
  );
  if (beforeTipMatch) {
    const code = beforeTipMatch[1].replace(/\s+/g, '');
    if (code.length === 6) return code;
  }

  // Strategy 3: 6 isolated single alphanumeric characters separated by whitespace (new email format)
  // e.g. "z w 0 8 d i" or "z  w  0  8  d  i" or "z\nw\n0\n8\nd\ni"
  const spacedMatch = normalized.match(
    /(?:^|\s)([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])(?=\s|$)/
  );
  if (spacedMatch) {
    const code = spacedMatch.slice(1, 7).join('');
    if (code.length === 6) return code;
  }

  // Strategy 4: Legacy format: "verification code to login to Assertion® SecureVoice™ is 'xxxxxx'" or "verification code: xxxxxx"
  const legacyMatch = normalized.match(
    /(?:verification code(?: to login to Assertion.*?)?\s+(?:is|:)|verification code:?)\s*['"‘“]?([a-zA-Z0-9]{6})['"’”]?/i
  );
  if (legacyMatch) {
    return legacyMatch[1];
  }

  // Strategy 5: 6-char alphanumeric code right after "complete your sign-in"
  const directAfterSignIn = normalized.match(
    /(?:complete your sign-in|verification code below)[.:\s]+([a-zA-Z0-9]{6})\b/i
  );
  if (directAfterSignIn) {
    return directAfterSignIn[1];
  }

  return null;
}

function extractAllOtpsFromEmailText(text) {
  if (!text || typeof text !== 'string') return [];
  const normalized = text.replace(/\u00A0/g, ' ');
  const found = [];
  const addCode = (code) => {
    const clean = String(code || '').trim();
    if (/^[a-zA-Z0-9]{6}$/.test(clean) && !found.some((c) => c.toLowerCase() === clean.toLowerCase())) {
      found.push(clean);
    }
  };

  const patterns = [
    /(?:complete your sign-in|verification code below)[.:\s]+?([a-zA-Z0-9](?:[\s]*[a-zA-Z0-9]){5})\s*(?:Tip|Triple-click|the code above|\(or tap and hold\)|If you didn)/gi,
    /([a-zA-Z0-9](?:[\s]*[a-zA-Z0-9]){5})\s*(?:Tip:?|Triple-click|the code above|\(or tap and hold\))/gi,
    /(?:verification code(?: to login to Assertion.*?)?\s+(?:is|:)|verification code:?)\s*['"‘“]?([a-zA-Z0-9]{6})['"’”]?/gi,
    /(?:complete your sign-in|verification code below)[.:\s]+([a-zA-Z0-9]{6})\b/gi,
  ];
  for (const re of patterns) {
    for (const m of normalized.matchAll(re)) {
      addCode(m[1].replace(/\s+/g, ''));
    }
  }
  const spacedRe = /(?:^|\s)([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])(?=\s|$)/g;
  for (const m of normalized.matchAll(spacedRe)) {
    addCode(m.slice(1, 7).join(''));
  }
  return found;
}

// Multiplexed single-tab OTP poller queue so simultaneous portal logins read their
// respective shared mailboxes sequentially on one lightweight Outlook tab without collisions.
const otpQueue = [];
let otpPollerRunning = false;
let otpGeneration = 0;

// Remember recently returned OTPs per mailbox (60m TTL) so retries/subsequent checks never reuse a stale code.
const USED_OTP_TTL_MS = 60 * 60 * 1000;
const usedOtpCodesByMailbox = new Map();

function pruneUsedOtps(mailbox, nowMs = Date.now()) {
  const key = String(mailbox || '').trim().toLowerCase();
  const list = usedOtpCodesByMailbox.get(key);
  if (!list) return [];
  const kept = list.filter((entry) => nowMs - entry.usedAt < USED_OTP_TTL_MS).slice(-30);
  if (kept.length > 0) usedOtpCodesByMailbox.set(key, kept);
  else usedOtpCodesByMailbox.delete(key);
  return kept;
}

function isOtpUsed(mailbox, code) {
  if (!code) return false;
  const clean = String(code).trim().toLowerCase();
  return pruneUsedOtps(mailbox).some((entry) => entry.code === clean);
}

function markOtpUsed(mailbox, code) {
  if (!code) return;
  const key = String(mailbox || '').trim().toLowerCase();
  const clean = String(code).trim().toLowerCase();
  if (!key || !clean) return;
  const list = pruneUsedOtps(key);
  if (!list.some((entry) => entry.code === clean)) {
    list.push({ code: clean, usedAt: Date.now() });
    usedOtpCodesByMailbox.set(key, list.slice(-30));
  }
}

function cancelPendingOtpPolls() {
  otpGeneration += 1;
  while (otpQueue.length > 0) {
    const job = otpQueue.shift();
    try { job.resolve(null); } catch (_) {}
  }
}

function isOtpRowRecentEnough(fullText, requestedAfterMs, nowMs = Date.now()) {
  const full = String(fullText || '');
  if (!/assertion|verification code|securevoice/i.test(full)) return false;

  const todayName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(nowMs).getDay()];
  const dayMatch = full.match(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun|Yesterday)\b/i);
  if (dayMatch && dayMatch[1].toLowerCase() !== todayName.toLowerCase()) {
    return false;
  }

  // Older emails without HH:MM (e.g. "Dec 18", "18/12/2026") cannot be from the last 2 minutes
  const timeMatch = full.match(/\b(\d{1,2}:\d{2}(?:\s*[AP]M)?)\b/i);
  if (!timeMatch) return false;

  const receivedMs = parseRelativeTime(timeMatch[1], full);
  const requestedMinuteStart = Math.floor((requestedAfterMs - 2000) / 60000) * 60000;
  return receivedMs >= requestedMinuteStart && receivedMs <= nowMs + 2 * 60 * 1000;
}

async function pollSingleMailboxForOtp(page, mailbox, requestedAfterMs, attempt, nowMs = Date.now()) {
  await maybeRefreshOutlookTab(page);
  await navigateToSharedMailboxInbox(page, mailbox);
  logger.info(`Polling [${mailbox}] for fresh verification email (attempt #${attempt})...`);

  const refreshBtn = page.locator('button[aria-label*="Refresh" i], button[title*="Refresh" i]').first();
  if (await refreshBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
    await refreshBtn.click();
    await page.waitForTimeout(2500);
  } else {
    await page.keyboard.press('Shift+F9').catch(() => {});
    await page.waitForTimeout(2000);
  }

  const emailRows = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[role="option"], [role="listitem"], [data-convid]'));
    return rows
      .filter((r) => !r.parentElement?.closest('[role="option"], [role="listitem"], [data-convid]'))
      .slice(0, 6)
      .map((r, i) => ({
        index: i,
        ariaLabel: r.getAttribute('aria-label') || '',
        text: r.innerText.trim().replace(/\s+/g, ' '),
      }));
  });

  const matchingRows = emailRows.filter((row) =>
    isOtpRowRecentEnough(`${row.ariaLabel} ${row.text}`, requestedAfterMs, nowMs)
  );
  if (matchingRows.length === 0) return null;

  for (const row of matchingRows) {
    logger.info(`Opening verification email in [${mailbox}] at index ${row.index}...`);
    await page.evaluate((targetIdx) => {
      document.querySelectorAll('[data-wd-otp-row]').forEach((el) => el.removeAttribute('data-wd-otp-row'));
      const rows = Array.from(document.querySelectorAll('[role="option"], [role="listitem"], [data-convid]'))
        .filter((r) => !r.parentElement?.closest('[role="option"], [role="listitem"], [data-convid]'));
      if (rows[targetIdx]) rows[targetIdx].setAttribute('data-wd-otp-row', '1');
    }, row.index);
    await page.locator('[data-wd-otp-row="1"]').first().click();
    await page.evaluate(() => {
      document.querySelectorAll('[data-wd-otp-row]').forEach((el) => el.removeAttribute('data-wd-otp-row'));
    }).catch(() => {});
    await page.waitForTimeout(2200);

    const extraction = await page.evaluate(() => {
      const blocks = [];
      const msgBodies = Array.from(document.querySelectorAll('[aria-label*="Message body" i], div[role="document"]'))
        .filter((el) => !el.parentElement?.closest('[aria-label*="Message body" i], div[role="document"]'));
      const containers = msgBodies.length > 0
        ? msgBodies
        : [document.querySelector('.ReadingPane, [aria-label*="Reading Pane" i], [role="main"]') || document.body];

      const collectDomCodes = (root) => {
        const codes = [];
        try {
          const elements = Array.from(root.querySelectorAll('p, div, span, td, font, b, strong'));
          for (const el of elements) {
            const t = (el.innerText || '').trim().replace(/\u00A0/g, ' ');
            const m = t.match(/^([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])\s+([a-zA-Z0-9])$/);
            if (m) codes.push(m.slice(1, 7).join(''));
          }
        } catch (_) {}
        return codes;
      };

      const domCodes = [];
      for (const el of containers) {
        const txt = el.innerText || '';
        if (txt) blocks.push(txt);
        domCodes.push(...collectDomCodes(el));
      }

      const iframes = Array.from(document.querySelectorAll('iframe'));
      for (const iframe of iframes) {
        try {
          const doc = iframe.contentDocument || iframe.contentWindow.document;
          if (doc && doc.body && doc.body.innerText) {
            blocks.push(doc.body.innerText);
            domCodes.push(...collectDomCodes(doc.body));
          }
        } catch (_) {}
      }

      const rawText = blocks.join('\n');
      return {
        domCodes,
        blocks,
        rawText,
        collapsedText: rawText.trim().replace(/\s+/g, ' '),
      };
    });

    const candidates = [];
    const pushCandidate = (c) => {
      if (c && !candidates.some((x) => x.toLowerCase() === c.toLowerCase())) {
        candidates.push(c);
      }
    };
    for (const c of extraction.domCodes || []) pushCandidate(c);
    for (const blk of extraction.blocks || []) {
      const c = extractOtpFromEmailText(blk);
      if (c) pushCandidate(c);
    }
    for (const c of extractAllOtpsFromEmailText(extraction.rawText)) pushCandidate(c);
    for (const c of extractAllOtpsFromEmailText(extraction.collapsedText)) pushCandidate(c);

    const freshCode = candidates.find((c) => !isOtpUsed(mailbox, c));
    if (freshCode) {
      markOtpUsed(mailbox, freshCode);
      logger.success(`Assertion verification code extracted from [${mailbox}]: ${freshCode}`);
      return freshCode;
    }
    if (candidates.length > 0) {
      logger.info(`Skipping already-used verification code(s) in [${mailbox}] row #${row.index}: ${candidates.join(', ')}`);
    } else {
      logger.warn(`Opened email in [${mailbox}] but could not parse verification code yet.`);
    }
  }

  return null;
}

async function drainOtpQueue() {
  if (otpPollerRunning) return;
  otpPollerRunning = true;
  const myGen = otpGeneration;

  const removeAndResolveJob = (job, value = null) => {
    const idx = otpQueue.indexOf(job);
    if (idx !== -1) otpQueue.splice(idx, 1);
    if (job.cleanupAbort) job.cleanupAbort();
    try { job.resolve(value); } catch (_) {}
  };

  try {
    const firstSignal = otpQueue[0]?.signal || null;
    if (firstSignal?.aborted) {
      while (otpQueue.length > 0) removeAndResolveJob(otpQueue[0], null);
      return;
    }

    const page = await getOtpOutlookPage();

    // Allow initial network delivery before first scan
    await sleep(4000, firstSignal);

    while (otpQueue.length > 0 && myGen === otpGeneration) {
      const batch = [...otpQueue];
      for (const job of batch) {
        if (myGen !== otpGeneration || job.signal?.aborted) {
          removeAndResolveJob(job, null);
          continue;
        }
        if (Date.now() >= job.deadline) {
          logger.warn(`Verification code not received in [${job.mailbox}] within timeout.`);
          removeAndResolveJob(job, null);
          continue;
        }

        job.attempt += 1;
        try {
          const code = await pollSingleMailboxForOtp(page, job.mailbox, job.requestedAfterMs, job.attempt);
          if (myGen !== otpGeneration || job.signal?.aborted) {
            removeAndResolveJob(job, null);
            continue;
          }
          if (code) {
            removeAndResolveJob(job, code);
          }
        } catch (err) {
          if (myGen !== otpGeneration || job.signal?.aborted) {
            removeAndResolveJob(job, null);
            continue;
          }
          // Abort immediately if the browser/page was closed (e.g., shift stopped) instead of spinning for 2 minutes
          if (/Target page, context or browser has been closed|Browser has been closed/i.test(String(err?.message || ''))) {
            removeAndResolveJob(job, null);
            continue;
          }
          logger.error(`Error retrieving OTP from [${job.mailbox}]: ${err.message}`);
        }
      }

      if (otpQueue.length > 0 && myGen === otpGeneration) {
        const waitMs = otpQueue.length === 1 ? 4500 : 2500;
        await sleep(waitMs, otpQueue[0]?.signal || null);
      }
    }
  } catch (err) {
    if (!/Target page, context or browser has been closed|Browser has been closed/i.test(String(err?.message || ''))) {
      logger.error(`OTP poller failed: ${err.message}`);
    }
    while (otpQueue.length > 0) {
      removeAndResolveJob(otpQueue[0], null);
    }
  } finally {
    otpPollerRunning = false;
    if (otpQueue.length > 0 && myGen === otpGeneration) {
      drainOtpQueue();
    }
  }
}

/**
 * Requests the 6-character Assertion verification OTP from the given shared mailbox.
 * Safe to invoke concurrently from multiple parallel portal logins.
 */
function requestOtpFromMailbox(mailbox, requestedAfterMs = Date.now() - 20000, waitSeconds = 120, { signal = null } = {}) {
  const cleanMailbox = String(mailbox || '').trim().toLowerCase();
  if (!cleanMailbox || signal?.aborted) return Promise.resolve(null);

  logger.info(
    `Queuing OTP poll for [${cleanMailbox}] (requested after ${new Date(requestedAfterMs).toLocaleTimeString()})...`
  );

  return new Promise((resolve) => {
    const job = {
      mailbox: cleanMailbox,
      requestedAfterMs,
      deadline: Date.now() + waitSeconds * 1000,
      attempt: 0,
      signal,
      cleanupAbort: null,
      resolve,
    };
    if (signal) {
      const onAbort = () => {
        const idx = otpQueue.indexOf(job);
        if (idx !== -1) otpQueue.splice(idx, 1);
        try { resolve(null); } catch (_) {}
      };
      signal.addEventListener('abort', onAbort, { once: true });
      job.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }
    otpQueue.push(job);
    drainOtpQueue();
  });
}

module.exports = {
  checkIncidentEmails,
  checkMultipleIncidentEmails,
  requestOtpFromMailbox,
  cancelPendingOtpPolls,
  getEmailIncidentKeys,
  navigateToSharedMailboxInbox,
  extractOtpFromEmailText,
  extractAllOtpsFromEmailText,
  extractIncidentReportRowsFromTables,
  parseEmailIncidentCreatedAtMs,
  isOtpRowRecentEnough,
  markOtpUsed,
  isTimeOrDateString,
  parseRelativeTime,
};
