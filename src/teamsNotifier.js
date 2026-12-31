'use strict';

/**
 * teamsNotifier.js
 *
 * Sends hourly status updates to the logged-in operator's personal "(You)" Teams chat
 * (matching both "Name (You)" and "Name (CTR) (You)") using Playwright.
 */

const { getTeamsPage, newPage } = require('./browserSession');
const logger = require('./logger');
const { getSettings } = require('./config');

const PERSONAL_CHAT_END_REGEX = /\(\s*You\s*\)\s*$/i;
const PERSONAL_CHAT_HEADER_REGEX = /\(\s*You\s*\)/i;
const HEADER_SELECTOR = '[data-tid="chat-header-title"], [data-tid="chat-title"], [data-tid="chat-header"] [role="heading"], [data-tid="chat-header"] h1, [data-tid="chat-header"] h2';

function getTeamsUrl() {
  return getSettings().teamsUrl || 'https://teams.cloud.microsoft';
}

function isPersonalChatName(text) {
  return PERSONAL_CHAT_END_REGEX.test(String(text || '').trim());
}

/**
 * Formats the Teams hourly status message.
 * - Legacy / global: "01:00AM, 10 Oct 26 No Incident reported"
 * - Per-client (0):  "01:00AM, 10 Oct 26 No Incident reported (MT)"
 * - Per-client (n):  "01:00AM, 10 Oct 26 2 Incidents reported (MT)"
 */
function formatStatusMessage(dt = new Date(), options = {}) {
  const timeStr = dt
    .toLocaleString('en-US', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
    .replace(/\s+/g, '')
    .toUpperCase();

  const dateParts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: '2-digit',
  }).formatToParts(dt);
  const dateStr = dateParts.filter(part => part.type !== 'literal').map(part => part.value).join(' ');

  const count = Number(options?.incidentCount) || 0;
  const bodyText = count > 0
    ? `${count} ${count === 1 ? 'Incident' : 'Incidents'} reported`
    : 'No Incident reported';
  const label = options?.clientName || options?.targetEmail || '';
  const suffix = label ? ` (${label})` : '';

  return `${timeStr}, ${dateStr} ${bodyText}${suffix}`;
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

function activeChatHeader(page, name = null) {
  const locator = page.locator(HEADER_SELECTOR);
  if (name) {
    const label = new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
    return locator.filter({ hasText: label });
  }
  return locator.filter({ hasText: PERSONAL_CHAT_HEADER_REGEX });
}

async function openPersonalYouChat(page) {
  const header = activeChatHeader(page);
  if (await header.first().isVisible().catch(() => false)) {
    return header.first();
  }

  const nav = page.locator('[data-tid="app-bar-chat"], nav [aria-label="Chat"]').first();
  if (await nav.isVisible({ timeout: 3000 }).catch(() => false)) {
    await nav.click();
    await page.waitForTimeout(1500);
  }

  // Locate personal "(You)" self-chat across Favourites and Chats
  const chatLocator = page.locator('[data-tid="chat-list-item"], [role="treeitem"], [role="listitem"], [role="option"]');
  const count = await chatLocator.count();
  let clicked = false;

  for (let i = 0; i < count; i++) {
    const item = chatLocator.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const rawText = await item.innerText().catch(() => '');
    const ariaText = await item.getAttribute('aria-label').catch(() => '');
    const firstLine = (rawText || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
    if (isPersonalChatName(firstLine) || PERSONAL_CHAT_HEADER_REGEX.test(firstLine) || PERSONAL_CHAT_HEADER_REGEX.test(ariaText || '')) {
      logger.info(`Selecting personal Teams chat: "${firstLine || ariaText}"`);
      await item.click({ timeout: 8000 });
      clicked = true;
      break;
    }
  }

  if (!clicked) {
    throw new Error('Could not find personal "(You)" chat in Teams sidebar');
  }

  await header.first().waitFor({ state: 'visible', timeout: 10000 });
  return header.first();
}

async function findTeamsComposeBox(page) {
  const composeSelectors = [
    'div[contenteditable="true"][data-testid*="compose"]',
    'div[contenteditable="true"][aria-label*="message" i]',
    'div[contenteditable="true"][role="textbox"]',
    '[data-testid="ckeditor-composer"] div[contenteditable="true"]',
    '[aria-label*="Type a message" i]',
    'div[contenteditable="true"]',
  ];

  for (const sel of composeSelectors) {
    const el = page.locator(sel).last();
    if (await el.isVisible({ timeout: 3000 }).catch(() => false)) {
      logger.info(`Compose box found: ${sel}`);
      return el;
    }
  }
  return null;
}

function normalizeText(value) {
  return String(value || '')
    .replace(/\u200B/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SEND_FAILURE_REGEX = /\b(failed to send|message wasn['’]t sent|couldn['’]t send|unable to send|not sent)\b/i;
const TEAMS_MSG_POST_URL_REGEX = /(\/messages(?:\b|\?|$)|chatsvc|asyncgw\.teams\.microsoft\.com|msgapi)/i;

async function readChatPaneMessages(page) {
  return page.evaluate(() => {
    const main = document.querySelector('[role="main"]') || document.body;
    const nodes = Array.from(main.querySelectorAll(
      '[data-tid="chat-pane-message"], [data-tid="message-body"], [data-tid="messageBodyContent"], [data-testid="message-wrapper"], [role="listitem"]'
    ));
    const hasAnyMid = Boolean(main.querySelector('[data-mid]'));
    const failRegex = /\b(failed|not sent|couldn['’]t send|unable to send|retry)\b/i;
    const sendingRegex = /\b(sending|pending|queued)\b/i;
    const deliveredRegex = /\b(sent|delivered|read|seen)\b/i;

    const inspectRowState = (row, text) => {
      const attrsText = Array.from(row.querySelectorAll('[aria-label], [title], [data-tid], [data-testid]'))
        .map((n) => [
          n.getAttribute('aria-label') || '',
          n.getAttribute('title') || '',
          n.getAttribute('data-tid') || '',
          n.getAttribute('data-testid') || '',
        ].join(' '))
        .join(' | ');

      const failed = failRegex.test(attrsText)
        || /\b(failed to send|message wasn['’]t sent|couldn['’]t send|not sent)\b/i.test(text);
      const hasProgress = Boolean(row.querySelector('[role="progressbar"]'));
      const hasSendingAttr = hasProgress || sendingRegex.test(attrsText);
      const hasDeliveredAttr = !failRegex.test(attrsText) && deliveredRegex.test(attrsText);

      // Catch Teams v2 unlabelled hollow circle SVG inside status indicator
      let hasEmptyStatusCircle = false;
      if (!failed && !hasSendingAttr && !hasDeliveredAttr) {
        const statusEl = row.querySelector('[data-tid*="status" i], [data-testid*="status" i], [class*="status" i]');
        if (statusEl) {
          const svg = statusEl.querySelector('svg');
          if (svg) {
            const hasCheckStroke = Boolean(svg.querySelector('polyline, [data-icon-name*="Check" i], [class*="check" i]'));
            const circleOnly = Boolean(svg.querySelector('circle, ellipse')) && !svg.querySelector('path') && !hasCheckStroke;
            if (circleOnly) hasEmptyStatusCircle = true;
          }
        }
      }

      const midMissing = hasAnyMid && row.hasAttribute('data-tid') && !row.hasAttribute('data-mid');
      const pending = !failed && (hasSendingAttr || midMissing || hasEmptyStatusCircle);
      const delivered = !failed && !pending && hasDeliveredAttr;
      return { pending, failed, delivered };
    };

    return nodes
      .filter((el) => {
        const parent = el.parentElement?.closest('[data-tid="chat-pane-message"], [data-testid="message-wrapper"]');
        return !parent || parent === el;
      })
      .slice(-30)
      .map((el) => {
        const text = (el.innerText || '').trim();
        if (!text) return null;
        const row = el.closest('[role="listitem"], [data-testid="message-wrapper"], [data-tid*="message-item"]') || el.parentElement || el;
        const state = inspectRowState(row, text);
        return { text, ...state };
      })
      .filter(Boolean);
  }).catch(() => []);
}

function getEntryText(entry) {
  return typeof entry === 'string' ? entry : (entry?.text || '');
}

function countMessageOccurrences(entries = [], message = '', { excludePending = false } = {}) {
  const target = normalizeText(message);
  if (!target) return 0;
  let count = 0;
  for (const raw of entries) {
    const text = normalizeText(getEntryText(raw));
    if (!text.includes(target)) continue;
    if (excludePending && typeof raw === 'object' && raw && (raw.pending || raw.failed)) continue;
    count += 1;
  }
  return count;
}

function getLatestMatchingMessageState(entries = [], message = '') {
  const target = normalizeText(message);
  let latest = null;
  for (const raw of entries) {
    const text = normalizeText(getEntryText(raw));
    if (target && !text.includes(target)) continue;
    latest = typeof raw === 'object' && raw ? raw : { text, pending: false, failed: false, delivered: false };
  }
  return latest;
}

function hasSendFailureForMessage(entries = [], message = '') {
  const target = normalizeText(message);
  for (const raw of entries) {
    const text = normalizeText(getEntryText(raw));
    if (typeof raw === 'object' && raw?.failed && (!target || text.includes(target))) {
      return true;
    }
    if (SEND_FAILURE_REGEX.test(text) && (!target || text.includes(target))) {
      return true;
    }
  }
  return false;
}

async function verifyTeamsMessageDelivered(
  page,
  composeBox,
  message,
  baselineCount,
  { timeoutMs = 30000, settleMs = 2500, signal = null, getNetworkState = null, baselinePostCount = 0 } = {}
) {
  const normMessage = normalizeText(message);
  const deadline = Date.now() + timeoutMs;
  const hasNetTracker = typeof getNetworkState === 'function';
  let firstSeenSettledAt = null;
  let lastPendingObserved = false;

  const evaluateReady = (entries, composeText) => {
    const net = hasNetTracker ? getNetworkState() : null;
    if (net?.failedError) {
      throw new Error(`Microsoft Teams network send failed for "${message}": ${net.failedError}`);
    }
    if (hasSendFailureForMessage(entries, message)) {
      throw new Error(`Microsoft Teams reported a send failure for "${message}"`);
    }

    const clearedCompose = !composeText.includes(normMessage);
    const totalCount = countMessageOccurrences(entries, message, { excludePending: false });
    const confirmedCount = countMessageOccurrences(entries, message, { excludePending: true });
    const latestState = getLatestMatchingMessageState(entries, message);
    const isPendingDom = Boolean(totalCount > baselineCount && latestState?.pending);
    lastPendingObserved = isPendingDom;

    if (!clearedCompose || totalCount <= baselineCount) {
      firstSeenSettledAt = null;
      return false;
    }
    if (isPendingDom || confirmedCount <= baselineCount) {
      firstSeenSettledAt = null;
      return false;
    }

    if (!hasNetTracker) {
      return true;
    }

    if (net.inFlightCount > 0) {
      firstSeenSettledAt = null;
      return false;
    }

    // Confirmed via DOM checkmark/Sent aria-label OR completed HTTP 2xx POST OR settled clean without pending/error
    if (latestState?.delivered || net.confirmedCount > baselinePostCount) {
      return true;
    }
    if (!firstSeenSettledAt) firstSeenSettledAt = Date.now();
    return (Date.now() - firstSeenSettledAt) >= settleMs;
  };

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');
    const entries = await readChatPaneMessages(page);
    const composeText = normalizeText(await composeBox.innerText().catch(() => ''));
    if (evaluateReady(entries, composeText)) {
      return true;
    }
    await sleep(500, signal);
  }

  const finalEntries = await readChatPaneMessages(page);
  const finalCompose = normalizeText(await composeBox.innerText().catch(() => ''));
  if (evaluateReady(finalEntries, finalCompose)) {
    return true;
  }

  if (lastPendingObserved) {
    throw new Error(`Teams message remained in "Sending" (empty circle) state without delivery confirmation after ${Math.round(timeoutMs / 1000)}s: "${message}"`);
  }
  throw new Error(`Teams message stuck or unverified after ${Math.round(timeoutMs / 1000)}s: "${message}"`);
}

async function _executeSendTeamsMessages(messages, { signal = null, deliveredSet = null, initialCounts = null, forceReload = false } = {}) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [messages].filter(Boolean);
  if (list.length === 0) return true;
  if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');

  const usingPersistentTab = typeof getTeamsPage === 'function';
  const page = usingPersistentTab ? await getTeamsPage() : await newPage(false);
  const onAbort = () => { page.close().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const teamsUrl = getTeamsUrl();

  const inFlightPosts = new Set();
  let confirmedPostCount = 0;
  let failedPostError = null;
  const hasPageEvents = typeof page.on === 'function';

  const onRequest = (req) => {
    try {
      if (req.method() === 'POST' && TEAMS_MSG_POST_URL_REGEX.test(req.url())) {
        inFlightPosts.add(req);
      }
    } catch (_) {}
  };
  const onResponse = (resp) => {
    try {
      const req = resp.request();
      if (!inFlightPosts.has(req)) return;
      if (resp.status() >= 400) {
        failedPostError = `HTTP ${resp.status()}`;
      } else {
        confirmedPostCount += 1;
      }
    } catch (_) {}
  };
  const onRequestFinished = (req) => { inFlightPosts.delete(req); };
  const onRequestFailed = (req) => {
    if (inFlightPosts.has(req)) {
      inFlightPosts.delete(req);
      failedPostError = req.failure()?.errorText || 'network request failed';
    }
  };

  if (hasPageEvents) {
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfinished', onRequestFinished);
    page.on('requestfailed', onRequestFailed);
  }

  try {
    const currentUrl = typeof page.url === 'function' ? String(page.url() || '') : '';
    const alreadyOnTeams = !forceReload && currentUrl.includes('teams.') && !currentUrl.includes('login.microsoftonline.com');

    if (alreadyOnTeams) {
      await page.bringToFront?.().catch(() => {});
      const readyAlready = await activeChatHeader(page).first().isVisible({ timeout: 2500 }).catch(() => false);
      if (!readyAlready) {
        await page.goto(teamsUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
        await page.waitForSelector(
          'div[contenteditable="true"], [data-tid="app-bar-chat"], [aria-label="Chat"], [role="main"]',
          { timeout: 30000 }
        );
        await page.waitForTimeout(2500);
      }
    } else {
      await page.goto(teamsUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
      logger.info('Waiting for Teams Web application to load...');
      await page.waitForSelector(
        'div[contenteditable="true"], [data-tid="app-bar-chat"], [aria-label="Chat"], [role="main"]',
        { timeout: 30000 }
      );
      await page.waitForTimeout(3000);
    }

    if (page.url().includes('login.microsoftonline.com') || page.url().includes('login.live.com')) {
      throw new Error('Microsoft Teams session expired — redirected to login page');
    }

    const header = await openPersonalYouChat(page);

    const composeBox = await findTeamsComposeBox(page);
    if (!composeBox) {
      throw new Error('Could not find Teams message compose box in personal "(You)" chat');
    }

    const sendBtnSelectors = [
      'button[data-testid*="send"]',
      'button[aria-label*="Send"]',
      'button[title*="Send"]',
      '[data-tid="send-button"]',
    ];

    for (const message of list) {
      if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');
      if (deliveredSet?.has(message)) continue;

      const beforeEntries = await readChatPaneMessages(page);
      const currentConfirmedCount = countMessageOccurrences(beforeEntries, message, { excludePending: true });
      if (initialCounts && !initialCounts.has(message)) {
        initialCounts.set(message, currentConfirmedCount);
      } else if (initialCounts && currentConfirmedCount > initialCounts.get(message)) {
        logger.success(`✅ Teams personal "(You)" message confirmed delivered on check: "${message}"`);
        deliveredSet?.add(message);
        continue;
      }

      const baselinePostCount = confirmedPostCount;
      failedPostError = null;

      await composeBox.click();
      await page.waitForTimeout(300);
      if (!(await header.isVisible().catch(() => false))) {
        throw new Error('Active Teams chat changed before typing');
      }
      await composeBox.fill(message);
      await page.waitForTimeout(250);
      const typedText = normalizeText(await composeBox.innerText().catch(() => ''));
      if (!typedText.includes(normalizeText(message))) {
        await composeBox.click();
        await page.keyboard.insertText(message);
      }
      await page.waitForTimeout(350);

      let sent = false;
      for (const sel of sendBtnSelectors) {
        const btn = page.locator(sel).first();
        if (await btn.isVisible({ timeout: 1500 }).catch(() => false)) {
          if (!(await header.isVisible().catch(() => false))) {
            throw new Error('Active Teams chat changed before sending');
          }
          await btn.click();
          sent = true;
          break;
        }
      }

      if (!sent) {
        if (!(await header.isVisible().catch(() => false))) {
          throw new Error('Active Teams chat changed before sending');
        }
        await composeBox.press('Enter');
      }

      await verifyTeamsMessageDelivered(page, composeBox, message, currentConfirmedCount, {
        timeoutMs: 30000,
        settleMs: 2500,
        signal,
        baselinePostCount,
        getNetworkState: hasPageEvents
          ? () => ({
              inFlightCount: inFlightPosts.size,
              confirmedCount: confirmedPostCount,
              failedError: failedPostError,
            })
          : null,
      });
      deliveredSet?.add(message);
      logger.success(`✅ Teams personal "(You)" message verified delivered: "${message}"`);
      await page.waitForTimeout(1000);
    }

    await page.waitForTimeout(1500);
    const shotBuffer = typeof page.screenshot === 'function'
      ? await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null)
      : null;
    if (shotBuffer) {
      try {
        require('./server/broadcaster').broadcastFrame('teams:personal', 'Microsoft Teams (Personal You)', shotBuffer);
      } catch (_) {}
    }
    return true;
  } catch (err) {
    if (!signal?.aborted) {
      logger.error(`Teams delivery attempt error: ${err.message}`);
      await page.screenshot({ path: 'teams_error.png' }).catch(() => {});
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (hasPageEvents && typeof page.off === 'function') {
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfinished', onRequestFinished);
      page.off('requestfailed', onRequestFailed);
    }
    if (!usingPersistentTab) {
      await page.close().catch(() => {});
    }
  }
}

/**
 * Sends one or more messages to the personal "(You)" Teams chat in a persistent browser tab,
 * verifying each message actually clears "Sending" (empty circle) and finishes server delivery.
 */
async function sendTeamsMessages(messages, maxRetries = 2, { signal = null } = {}) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [messages].filter(Boolean);
  if (list.length === 0) return true;

  const deliveredSet = new Set();
  const initialCounts = new Map();
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');
    try {
      if (attempt > 1) {
        logger.warn(`Retrying Teams personal "(You)" delivery with fresh Teams reload (attempt ${attempt}/${maxRetries})...`);
        await sleep(4000, signal);
        if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');
      }
      logger.info(`Sending ${list.length - deliveredSet.size} Teams message(s) to personal "(You)" chat (attempt ${attempt}/${maxRetries})`);
      return await _executeSendTeamsMessages(list, {
        signal,
        deliveredSet,
        initialCounts,
        forceReload: attempt > 1,
      });
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
      logger.error(`Teams attempt ${attempt}/${maxRetries} failed: ${err.message}`);
    }
  }

  throw (lastErr || new Error(`Failed to deliver Teams message after ${maxRetries} attempts`));
}

async function sendTeamsMessage(message, maxRetries = 2) {
  return sendTeamsMessages([message], maxRetries);
}

async function sendHourlyStatusUpdate(hourTimestamp = new Date(), options = {}) {
  const message = formatStatusMessage(hourTimestamp, options);
  return sendTeamsMessages([message]);
}

module.exports = {
  activeChatHeader,
  isPersonalChatName,
  sendTeamsMessages,
  sendTeamsMessage,
  sendHourlyStatusUpdate,
  formatStatusMessage,
  verifyTeamsMessageDelivered,
  countMessageOccurrences,
  hasSendFailureForMessage,
};
