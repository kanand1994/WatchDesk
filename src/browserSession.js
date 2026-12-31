'use strict';

/**
 * browserSession.js
 *
 * Manages a single persistent Playwright browser context that saves
 * login cookies/sessions to disk.
 *
 * Keeps tabs open and visible on screen:
 *   - getOutlookPage()  → persistent Outlook Web tab
 *   - getPortalPage()   → persistent Assertion Cloud portal tab
 */

const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('path');
const logger = require('./logger');

const ROOT_DIR = path.join(__dirname, '..');
const LEGACY_SESSION_DIR = path.join(ROOT_DIR, 'browser-session');

function getSessionsRoot() {
  return process.env.BROWSER_SESSIONS_DIR
    ? path.resolve(process.env.BROWSER_SESSIONS_DIR)
    : path.join(ROOT_DIR, 'browser-sessions');
}

function sanitizeUsername(username) {
  const clean = String(username || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') return '';
  return clean;
}

function getEngineerSessionDir(username) {
  const clean = sanitizeUsername(username);
  if (!clean) {
    throw new Error('A valid Duty Engineer username is required for browser session isolation.');
  }
  const root = getSessionsRoot();
  const dir = path.resolve(root, clean);
  if (dir !== root && !dir.startsWith(`${root}${path.sep}`)) {
    throw new Error('Invalid Duty Engineer session path.');
  }
  return dir;
}

function hasSavedSessionFiles(username) {
  let dir;
  try {
    dir = getEngineerSessionDir(username);
  } catch (_) {
    return false;
  }
  if (!fs.existsSync(dir)) return false;
  const candidates = [
    path.join(dir, 'Default', 'Cookies'),
    path.join(dir, 'Default', 'Network', 'Cookies'),
    path.join(dir, 'Default', 'Local Storage', 'leveldb'),
  ];
  return candidates.some((target) => {
    if (!fs.existsSync(target)) return false;
    try {
      const stat = fs.statSync(target);
      if (stat.isDirectory()) return fs.readdirSync(target).length > 0;
      return stat.size > 0;
    } catch (_) {
      return false;
    }
  });
}

const HAS_DISPLAY = process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
const HEADLESS = process.env.HEADLESS === 'true' || !HAS_DISPLAY; // visible on desktop, headless on headless Linux/Docker
const SLOW_MO = process.env.SLOW_MO ? parseInt(process.env.SLOW_MO, 10) : 100;

const CACHE_SUBDIRS = [
  'BrowserMetrics',
  'GraphiteDawnCache',
  'GPUPersistentCache',
  'ShaderCache',
  'GrShaderCache',
  'Crashpad',
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'GPUCache'),
  path.join('Default', 'DawnGraphiteCache'),
  path.join('Default', 'DawnWebGPUCache'),
  path.join('Default', 'Service Worker', 'CacheStorage'),
  path.join('Default', 'Service Worker', 'ScriptCache'),
  path.join('Default', 'File System'),
  path.join('Default', 'Shared Dictionary'),
  path.join('Default', 'blob_storage'),
  path.join('Default', 'Sessions'),
  path.join('Default', 'Sessions_Encrypted'),
  path.join('Default', 'VideoDecodeStats'),
];

const SCREENSHOT_FILES = [
  'outlook_inbox_results.png',
  'portal_incident_results.png',
  'portal_check_error.png',
  'teams_delivery.png',
  'teams_error.png',
];

let _context = null;
let _contextSessionDir = null;
let _activeUsername = null;
let _portalPage = null;
let _outlookPage = null;
let _monitorPages = new Map();
let _otpPage = null;
let _teamsPage = null;
let _portalBrowser = null;

function setActiveSessionUser(username) {
  const next = username ? sanitizeUsername(username) : null;
  _activeUsername = next || null;
  return _activeUsername;
}

function getActiveSessionUser() {
  return _activeUsername;
}

function prunePathOlderThan(targetPath, cutoffMs, keepRoot = false) {
  if (!fs.existsSync(targetPath)) return 0;
  let removed = 0;
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(targetPath)) {
        removed += prunePathOlderThan(path.join(targetPath, entry), cutoffMs, false);
      }
      if (!keepRoot && fs.readdirSync(targetPath).length === 0 && stat.mtimeMs < cutoffMs) {
        fs.rmdirSync(targetPath);
      }
    } else if (stat.mtimeMs < cutoffMs) {
      fs.unlinkSync(targetPath);
      removed++;
    }
  } catch (_) {}
  return removed;
}

function pruneSingleSessionDir(sessionDir, cutoffMs) {
  let removedFiles = 0;
  for (const rel of CACHE_SUBDIRS) {
    removedFiles += prunePathOlderThan(path.join(sessionDir, rel), cutoffMs, true);
  }

  // Prune unrelated IndexedDB origins (keep microsoft/office/live/sharepoint/assertion auth & app state)
  const idbDir = path.join(sessionDir, 'Default', 'IndexedDB');
  if (fs.existsSync(idbDir)) {
    try {
      for (const entry of fs.readdirSync(idbDir)) {
        if (!/microsoft|office|live|sharepoint|assertion/i.test(entry)) {
          removedFiles += prunePathOlderThan(path.join(idbDir, entry), cutoffMs, false);
        }
      }
    } catch (_) {}
  }
  return removedFiles;
}

/**
 * Removes Chromium cache/telemetry files and debug screenshots older than maxAgeMs (default 24h)
 * while strictly preserving Cookies, Local Storage, Session Storage, Login Data, and Microsoft/Assertion IndexedDB.
 */
function pruneBrowserCache(maxAgeMs = 24 * 3600 * 1000, sessionDir = null, rootDir = ROOT_DIR) {
  const cutoffMs = Date.now() - maxAgeMs;
  let removedFiles = 0;

  if (sessionDir) {
    removedFiles += pruneSingleSessionDir(sessionDir, cutoffMs);
  } else {
    const sessionsRoot = getSessionsRoot();
    if (fs.existsSync(sessionsRoot)) {
      try {
        for (const entry of fs.readdirSync(sessionsRoot)) {
          const full = path.join(sessionsRoot, entry);
          if (fs.statSync(full).isDirectory()) {
            removedFiles += pruneSingleSessionDir(full, cutoffMs);
          }
        }
      } catch (_) {}
    }
    if (fs.existsSync(LEGACY_SESSION_DIR)) {
      removedFiles += pruneSingleSessionDir(LEGACY_SESSION_DIR, cutoffMs);
    }
  }

  for (const file of SCREENSHOT_FILES) {
    removedFiles += prunePathOlderThan(path.join(rootDir, file), cutoffMs, false);
  }

  try {
    for (const entry of fs.readdirSync(rootDir)) {
      if (entry.startsWith('.incident-alarm-')) {
        removedFiles += prunePathOlderThan(path.join(rootDir, entry), cutoffMs, false);
      }
    }
  } catch (_) {}

  return removedFiles;
}

const DEFAULT_BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-blink-features=AutomationControlled', // avoid bot detection
];

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Safari/537.36';

/**
 * Returns (or launches) a persistent Chromium context isolated to the active Duty Engineer.
 *
 * @param {boolean} [headless] - Run headless (invisible) or visible
 * @param {string|null} [usernameOverride] - Explicit Duty Engineer username
 */
async function getBrowserContext(headless = HEADLESS, usernameOverride = null) {
  const targetUser = usernameOverride
    ? sanitizeUsername(usernameOverride)
    : (_activeUsername || sanitizeUsername(process.env.DUTY_ENGINEER_SESSION_USER));

  if (!targetUser) {
    throw new Error('No Duty Engineer Microsoft session selected. Start a shift or connect Microsoft first.');
  }

  const targetSessionDir = getEngineerSessionDir(targetUser);
  fs.mkdirSync(targetSessionDir, { recursive: true });

  if (_context && _contextSessionDir === targetSessionDir) {
    try {
      _context.pages();
      return _context;
    } catch (_) {
      _context = null;
      _contextSessionDir = null;
      _portalPage = null;
      _outlookPage = null;
    }
  } else if (_context && _contextSessionDir !== targetSessionDir) {
    // Switching engineer profiles: close previous engineer's context first to guarantee isolation
    await closeBrowser();
  }

  const effectiveHeadless = headless || !HAS_DISPLAY;
  logger.info(`Launching isolated browser for ${targetUser} (session: ${targetSessionDir}, visible: ${!effectiveHeadless})`);

  _contextSessionDir = targetSessionDir;
  _context = await chromium.launchPersistentContext(targetSessionDir, {
    headless: effectiveHeadless,
    timezoneId: 'Asia/Kolkata',
    slowMo: SLOW_MO,
    viewport: { width: 1400, height: 900 },
    args: DEFAULT_BROWSER_ARGS,
    userAgent: DEFAULT_USER_AGENT,
  });

  _context.on('close', () => {
    _context = null;
    _contextSessionDir = null;
    _portalPage = null;
    _outlookPage = null;
    _otpPage = null;
    _teamsPage = null;
    _monitorPages.clear();
  });

  logger.success(`Browser context ready for ${targetUser}.`);
  return _context;
}

/**
 * Launches a standalone headless persistent browser context for interactive Microsoft sign-in
 * without touching the active shift's browser context.
 */
async function launchIsolatedConnectContext(username) {
  const sessionDir = getEngineerSessionDir(username);
  fs.mkdirSync(sessionDir, { recursive: true });
  return chromium.launchPersistentContext(sessionDir, {
    headless: true,
    slowMo: 40,
    timezoneId: 'Asia/Kolkata',
    viewport: { width: 1400, height: 900 },
    args: DEFAULT_BROWSER_ARGS,
    userAgent: DEFAULT_USER_AGENT,
  });
}

/**
 * Returns a dedicated Outlook Web page for a monitored shared mailbox.
 * Reuses the open tab per email to prevent folder-switching races and limit memory.
 */
async function getOutlookMonitorPage(mailboxEmail) {
  const key = String(mailboxEmail || 'default').trim().toLowerCase();
  const existing = _monitorPages.get(key);
  if (existing && !existing.isClosed()) {
    return existing;
  }

  const ctx = await getBrowserContext();
  let page = null;
  const openPages = ctx.pages();
  // Reuse blank initial tab if no monitor or OTP page has claimed it yet
  if (_monitorPages.size === 0 && !_otpPage && !_portalPage && openPages.length > 0 && openPages[0].url() === 'about:blank') {
    page = openPages[0];
  } else {
    page = await ctx.newPage();
  }
  _monitorPages.set(key, page);
  page.on('close', () => {
    if (_monitorPages.get(key) === page) _monitorPages.delete(key);
  });
  return page;
}

/**
 * Returns the single dedicated Outlook Web page used exclusively for OTP polling.
 */
async function getOtpOutlookPage() {
  if (_otpPage && !_otpPage.isClosed()) {
    return _otpPage;
  }
  const ctx = await getBrowserContext();
  _otpPage = await ctx.newPage();
  _otpPage.on('close', () => {
    _otpPage = null;
  });
  return _otpPage;
}

/**
 * Returns a single persistent Microsoft Teams page so WebSocket/IndexedDB sends
 * are never aborted by closing the tab right after clicking Send.
 */
async function getTeamsPage() {
  if (_teamsPage && !_teamsPage.isClosed()) {
    return _teamsPage;
  }
  const ctx = await getBrowserContext();
  _teamsPage = await ctx.newPage();
  _teamsPage.on('close', () => {
    _teamsPage = null;
  });
  return _teamsPage;
}

async function getPortalBrowser() {
  if (_portalBrowser && _portalBrowser.isConnected()) {
    return _portalBrowser;
  }
  logger.info(`Launching isolated portal browser (visible: ${!HEADLESS})`);
  _portalBrowser = await chromium.launch({
    headless: HEADLESS,
    slowMo: SLOW_MO,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
    ],
  });
  _portalBrowser.on('disconnected', () => {
    _portalBrowser = null;
  });
  return _portalBrowser;
}

/**
 * Creates a fresh isolated BrowserContext for a single Assertion Portal check so
 * simultaneous logins with different portal emails never share cookies or localStorage.
 */
async function createIsolatedPortalContext() {
  const browser = await getPortalBrowser();
  return browser.newContext({
    timezoneId: 'Asia/Kolkata',
    viewport: { width: 1400, height: 900 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/120.0.0.0 Safari/537.36',
  });
}

/**
 * Returns the persistent Outlook Web page.
 * Keeps tab alive and brings to front.
 */
async function getOutlookPage() {
  const ctx = await getBrowserContext();
  if (!_outlookPage || _outlookPage.isClosed()) {
    // If context already has an initial empty page, reuse it
    const existingPages = ctx.pages();
    if (existingPages.length > 0 && !_portalPage && existingPages[0] !== _portalPage) {
      _outlookPage = existingPages[0];
    } else {
      _outlookPage = await ctx.newPage();
    }
  }
  await _outlookPage.bringToFront().catch(() => {});
  return _outlookPage;
}

/**
 * Returns the persistent Assertion Portal page.
 * Keeps tab alive and brings to front.
 */
async function getPortalPage() {
  const ctx = await getBrowserContext();
  if (!_portalPage || _portalPage.isClosed()) {
    _portalPage = await ctx.newPage();
  }
  await _portalPage.bringToFront().catch(() => {});
  return _portalPage;
}

/**
 * Opens an ephemeral new page in the shared browser context.
 * @param {boolean} [headless]
 */
async function newPage(headless = HEADLESS) {
  const ctx = await getBrowserContext(headless);
  const page = await ctx.newPage();
  return page;
}

/**
 * Closes the shared browser context (call on shutdown).
 */
async function closeBrowser() {
  for (const page of _monitorPages.values()) {
    await page.close().catch(() => {});
  }
  _monitorPages.clear();
  if (_otpPage && !_otpPage.isClosed()) {
    await _otpPage.close().catch(() => {});
  }
  _otpPage = null;
  if (_teamsPage && !_teamsPage.isClosed()) {
    await _teamsPage.close().catch(() => {});
  }
  _teamsPage = null;

  if (_portalBrowser) {
    await _portalBrowser.close().catch(() => {});
    _portalBrowser = null;
  }

  if (_context) {
    _portalPage = null;
    _outlookPage = null;
    await _context.close().catch(() => {});
    _context = null;
    _contextSessionDir = null;
    logger.info('Browser closed.');
  }
  pruneBrowserCache();
}

module.exports = {
  getSessionsRoot,
  getEngineerSessionDir,
  hasSavedSessionFiles,
  setActiveSessionUser,
  getActiveSessionUser,
  getBrowserContext,
  launchIsolatedConnectContext,
  getOutlookPage,
  getOutlookMonitorPage,
  getOtpOutlookPage,
  getTeamsPage,
  getPortalPage,
  createIsolatedPortalContext,
  newPage,
  closeBrowser,
  pruneBrowserCache,
};
