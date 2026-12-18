'use strict';

/**
 * teamsNotifier.js
 *
 * Sends hourly status updates to the logged-in operator's personal "(You)" Teams chat
 * (matching both "Name (You)" and "Name (CTR) (You)") using Playwright.
 */

const { newPage } = require('./browserSession');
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

const SEND_FAILURE_REGEX = /\b(failed to send|message wasn['’]t sent|couldn['’]t send|not sent)\b/i;

async function readChatPaneMessages(page) {
  return page.evaluate(() => {
    const main = document.querySelector('[role="main"]') || document.body;
    const nodes = Array.from(main.querySelectorAll(
      '[data-tid="chat-pane-message"], [data-tid="message-body"], [data-tid="messageBodyContent"], [data-testid="message-wrapper"], [role="listitem"]'
    ));
    return nodes
      .filter((el) => {
        const parent = el.parentElement?.closest('[data-tid="chat-pane-message"], [data-testid="message-wrapper"]');
        return !parent || parent === el;
      })
      .slice(-30)
      .map((el) => (el.innerText || '').trim())
      .filter(Boolean);
  }).catch(() => []);
}

function countMessageOccurrences(entries = [], message = '') {
  const target = normalizeText(message);
  if (!target) return 0;
  let count = 0;
  for (const raw of entries) {
    if (normalizeText(raw).includes(target)) count += 1;
  }
  return count;
}

function hasSendFailureForMessage(entries = [], message = '') {
  const target = normalizeText(message);
  for (const raw of entries) {
    const norm = normalizeText(raw);
    if (SEND_FAILURE_REGEX.test(norm) && (!target || norm.includes(target))) {
      return true;
    }
  }
  return false;
}

async function verifyTeamsMessageDelivered(page, composeBox, message, baselineCount, { timeoutMs = 15000, signal = null } = {}) {
  const normMessage = normalizeText(message);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');

    const entries = await readChatPaneMessages(page);
    if (hasSendFailureForMessage(entries, message)) {
      throw new Error(`Microsoft Teams reported a send failure for "${message}"`);
    }

    const composeText = normalizeText(await composeBox.innerText().catch(() => ''));
    const clearedCompose = !composeText.includes(normMessage);
    const currentCount = countMessageOccurrences(entries, message);

    if (clearedCompose && currentCount > baselineCount) {
      return true;
    }

    await sleep(500, signal);
  }

  const finalEntries = await readChatPaneMessages(page);
  if (hasSendFailureForMessage(finalEntries, message)) {
    throw new Error(`Microsoft Teams failed to deliver message: "${message}"`);
  }
  const finalCompose = normalizeText(await composeBox.innerText().catch(() => ''));
  const finalCount = countMessageOccurrences(finalEntries, message);
  if (!finalCompose.includes(normMessage) && finalCount > baselineCount) {
    return true;
  }

  throw new Error(`Teams message stuck or unverified after ${Math.round(timeoutMs / 1000)}s: "${message}"`);
}

async function _executeSendTeamsMessages(messages, { signal = null, deliveredSet = null, initialCounts = null } = {}) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [messages].filter(Boolean);
  if (list.length === 0) return true;
  if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');

  const page = await newPage(false);
  const onAbort = () => { page.close().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const teamsUrl = getTeamsUrl();
  try {
    await page.goto(teamsUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });

    logger.info('Waiting for Teams Web application to load...');
    await page.waitForSelector(
      'div[contenteditable="true"], [data-tid="app-bar-chat"], [aria-label="Chat"], [role="main"]',
      { timeout: 30000 }
    );
    await page.waitForTimeout(3000);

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
      const currentCount = countMessageOccurrences(beforeEntries, message);
      if (initialCounts && !initialCounts.has(message)) {
        initialCounts.set(message, currentCount);
      } else if (initialCounts && currentCount > initialCounts.get(message)) {
        logger.success(`✅ Teams personal "(You)" message confirmed delivered on check: "${message}"`);
        deliveredSet?.add(message);
        continue;
      }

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

      await verifyTeamsMessageDelivered(page, composeBox, message, currentCount, { timeoutMs: 15000, signal });
      deliveredSet?.add(message);
      logger.success(`✅ Teams personal "(You)" message verified delivered: "${message}"`);
      await page.waitForTimeout(500);
    }

    await page.waitForTimeout(1000);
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
    await page.close().catch(() => {});
  }
}

/**
 * Sends one or more messages to the personal "(You)" Teams chat in a single browser visit,
 * verifying each message actually cleared the compose box and rendered in the chat pane.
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
        logger.warn(`Retrying Teams personal "(You)" delivery (attempt ${attempt}/${maxRetries})...`);
        await sleep(4000, signal);
        if (signal?.aborted) throw new Error('Teams send cancelled (shift stopped).');
      }
      logger.info(`Sending ${list.length - deliveredSet.size} Teams message(s) to personal "(You)" chat (attempt ${attempt}/${maxRetries})`);
      return await _executeSendTeamsMessages(list, { signal, deliveredSet, initialCounts });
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
