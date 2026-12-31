'use strict';

const {
  launchIsolatedConnectContext,
  hasSavedSessionFiles,
  getEngineerSessionDir,
} = require('../browserSession');
const { getSettings } = require('../config');
const { isOperationalEngineerRole } = require('../db/database');
const logger = require('../logger');

const OUTLOOK_URL = 'https://outlook.cloud.microsoft/mail/';
const TEAMS_URL_FALLBACK = 'https://teams.cloud.microsoft';
const VIEWPORT = { width: 1400, height: 900 };
const SESSION_TTL_MS = 10 * 60 * 1000;

const ALLOWED_KEYS = new Set([
  'Enter',
  'Tab',
  'Backspace',
  'Escape',
  'Space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Delete',
]);

function isMicrosoftAuthUrl(url) {
  const lower = String(url || '').toLowerCase();
  if (!lower || lower === 'about:blank') return true;
  return (
    lower.includes('login.microsoftonline.com') ||
    lower.includes('login.live.com') ||
    lower.includes('login.microsoft.com') ||
    lower.includes('/oauth2/authorize') ||
    lower.includes('/saml2')
  );
}

function isOutlookAppUrl(url) {
  const lower = String(url || '').toLowerCase();
  return !isMicrosoftAuthUrl(lower) && (
    lower.includes('outlook.cloud.microsoft') ||
    lower.includes('outlook.office.com') ||
    lower.includes('outlook.office365.com')
  );
}

function isTeamsAppUrl(url) {
  const lower = String(url || '').toLowerCase();
  return !isMicrosoftAuthUrl(lower) && (
    lower.includes('teams.cloud.microsoft') ||
    lower.includes('teams.microsoft.com')
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAppSettled(page, checkFn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const url = page.url();
    if (checkFn(url)) {
      const hasPasswordField = await page.locator('input[type="password"], input[name="loginfmt"]').first().isVisible().catch(() => false);
      if (!hasPasswordField) return true;
    }
    await sleep(600);
  }
  return false;
}

async function detectSignedInEmail(page) {
  if (!page || page.isClosed()) return '';
  try {
    return await page.evaluate(() => {
      const emailRegex = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
      const candidates = [
        document.querySelector('#O365_MainLink_Me')?.getAttribute('aria-label'),
        document.querySelector('[id*="meControl" i]')?.getAttribute('aria-label'),
        document.querySelector('[aria-label*="Account manager" i]')?.getAttribute('aria-label'),
        document.querySelector('[aria-label*="@"]')?.getAttribute('aria-label'),
      ];
      for (const text of candidates) {
        if (!text) continue;
        const m = String(text).match(emailRegex);
        if (m) return m[0].toLowerCase();
      }
      return '';
    });
  } catch (_) {
    return '';
  }
}

class MicrosoftConnectManager {
  constructor() {
    this._sessions = new Map(); // userId -> session
    this._cleanupTimer = setInterval(() => {
      this._pruneExpiredSessions().catch(() => {});
    }, 60 * 1000);
    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
  }

  _getActivePage(session) {
    if (!session) return null;
    if (session.activeTab === 'teams' && session.teamsPage && !session.teamsPage.isClosed()) {
      return session.teamsPage;
    }
    if (session.outlookPage && !session.outlookPage.isClosed()) {
      return session.outlookPage;
    }
    return session.teamsPage && !session.teamsPage.isClosed() ? session.teamsPage : null;
  }

  _formatStatus(session) {
    if (!session) {
      return { active: false, activeTab: 'outlook', url: '', viewport: VIEWPORT };
    }
    const page = this._getActivePage(session);
    return {
      active: true,
      activeTab: session.activeTab,
      url: page && !page.isClosed() ? page.url() : '',
      viewport: VIEWPORT,
      lastActivityAt: new Date(session.lastActivityAt).toISOString(),
    };
  }

  async _pruneExpiredSessions() {
    const now = Date.now();
    for (const [userId, session] of this._sessions.entries()) {
      if (now - session.lastActivityAt > SESSION_TTL_MS) {
        logger.info(`Closing idle Microsoft Connect session for ${session.username}`);
        await this.closeSession(userId);
      }
    }
  }

  async startSession(user, { isActiveShiftOwner = false } = {}) {
    if (!user || !isOperationalEngineerRole(user.role)) {
      throw new Error('Only Duty or Backup Engineers can connect a personal Microsoft session.');
    }
    if (isActiveShiftOwner) {
      throw new Error('Cannot open Microsoft setup while your own shift is actively running. Stop or hand over your shift first.');
    }

    const existing = this._sessions.get(user.id);
    if (existing) {
      try {
        existing.context.pages();
        existing.lastActivityAt = Date.now();
        return this._formatStatus(existing);
      } catch (_) {
        this._sessions.delete(user.id);
      }
    }

    logger.info(`Starting isolated Microsoft Connect browser for ${user.username} (${getEngineerSessionDir(user.username)})`);
    const context = await launchIsolatedConnectContext(user.username);
    const pages = context.pages();
    const outlookPage = pages.length > 0 ? pages[0] : await context.newPage();

    const session = {
      userId: user.id,
      username: user.username,
      context,
      outlookPage,
      teamsPage: null,
      activeTab: 'outlook',
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
    };

    context.on('close', () => {
      if (this._sessions.get(user.id) === session) {
        this._sessions.delete(user.id);
      }
    });

    this._sessions.set(user.id, session);
    await outlookPage.goto(OUTLOOK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return this._formatStatus(session);
  }

  async navigateTab(userId, target, { reload = false } = {}) {
    const session = this._sessions.get(userId);
    if (!session) {
      throw new Error('No active Microsoft Connect window. Click "Connect Microsoft" first.');
    }
    session.lastActivityAt = Date.now();

    const normalized = String(target || '').trim().toLowerCase();
    if (normalized !== 'outlook' && normalized !== 'teams') {
      throw new Error('Invalid target tab. Expected "outlook" or "teams".');
    }

    if (normalized === 'outlook') {
      if (!session.outlookPage || session.outlookPage.isClosed()) {
        session.outlookPage = await session.context.newPage();
      }
      session.activeTab = 'outlook';
      if (reload || session.outlookPage.url() === 'about:blank') {
        await session.outlookPage.goto(OUTLOOK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }
      await session.outlookPage.bringToFront().catch(() => {});
    } else {
      const teamsUrl = getSettings().teamsUrl || TEAMS_URL_FALLBACK;
      const isNew = !session.teamsPage || session.teamsPage.isClosed();
      if (isNew) {
        session.teamsPage = await session.context.newPage();
      }
      session.activeTab = 'teams';
      if (isNew || reload || session.teamsPage.url() === 'about:blank') {
        await session.teamsPage.goto(teamsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }
      await session.teamsPage.bringToFront().catch(() => {});
    }

    return this._formatStatus(session);
  }

  async getFrame(userId) {
    const session = this._sessions.get(userId);
    if (!session) {
      throw new Error('No active Microsoft Connect window.');
    }
    const page = this._getActivePage(session);
    if (!page || page.isClosed()) {
      throw new Error('Microsoft Connect tab is closed.');
    }
    const buffer = await page.screenshot({ type: 'jpeg', quality: 75 });
    return {
      buffer,
      status: this._formatStatus(session),
    };
  }

  async sendInput(userId, action = {}) {
    const session = this._sessions.get(userId);
    if (!session) {
      throw new Error('No active Microsoft Connect window.');
    }
    session.lastActivityAt = Date.now();
    const page = this._getActivePage(session);
    if (!page || page.isClosed()) {
      throw new Error('Microsoft Connect tab is closed.');
    }

    const type = String(action.type || '').trim();
    if (type === 'click') {
      const x = Math.max(0, Math.min(VIEWPORT.width - 1, Math.round(Number(action.x) || 0)));
      const y = Math.max(0, Math.min(VIEWPORT.height - 1, Math.round(Number(action.y) || 0)));
      await page.mouse.click(x, y);
    } else if (type === 'type') {
      const text = String(action.text || '');
      if (text.length > 500) {
        throw new Error('Input text too long (max 500 chars per request).');
      }
      if (text.length > 0) {
        await page.keyboard.insertText(text);
      }
    } else if (type === 'key') {
      const key = String(action.key || '');
      if (!ALLOWED_KEYS.has(key)) {
        throw new Error(`Unsupported key: ${key}`);
      }
      await page.keyboard.press(key);
    } else if (type === 'wheel') {
      const deltaY = Math.max(-1200, Math.min(1200, Math.round(Number(action.deltaY) || 0)));
      await page.mouse.wheel(0, deltaY);
    } else {
      throw new Error(`Unsupported input action: ${type}`);
    }

    return this._formatStatus(session);
  }

  async verifyAndComplete(user, { db, isActiveShiftOwner = false } = {}) {
    if (!user || !isOperationalEngineerRole(user.role)) {
      throw new Error('Only Duty or Backup Engineers can verify a Microsoft session.');
    }
    if (isActiveShiftOwner) {
      throw new Error('Cannot verify interactive setup while your own shift is actively running.');
    }

    let session = this._sessions.get(user.id);
    let ephemeralContext = null;

    try {
      if (!session) {
        if (!hasSavedSessionFiles(user.username)) {
          throw new Error('No active Microsoft sign-in session found. Open "Connect Microsoft" and sign in first.');
        }
        ephemeralContext = await launchIsolatedConnectContext(user.username);
        const pages = ephemeralContext.pages();
        session = {
          userId: user.id,
          username: user.username,
          context: ephemeralContext,
          outlookPage: pages.length > 0 ? pages[0] : await ephemeralContext.newPage(),
          teamsPage: null,
          activeTab: 'outlook',
          lastActivityAt: Date.now(),
        };
      }

      session.lastActivityAt = Date.now();
      if (!session.outlookPage || session.outlookPage.isClosed()) {
        session.outlookPage = await session.context.newPage();
      }
      if (!isOutlookAppUrl(session.outlookPage.url())) {
        await session.outlookPage.goto(OUTLOOK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }
      const outlookOk = await waitForAppSettled(session.outlookPage, isOutlookAppUrl, 12000);
      if (!outlookOk) {
        session.activeTab = 'outlook';
        throw new Error('Outlook Web sign-in is not complete yet. Finish logging into Outlook Web first, then click Verify & Save.');
      }

      const detectedEmail = await detectSignedInEmail(session.outlookPage);

      const teamsUrl = getSettings().teamsUrl || TEAMS_URL_FALLBACK;
      if (!session.teamsPage || session.teamsPage.isClosed()) {
        session.teamsPage = await session.context.newPage();
      }
      if (!isTeamsAppUrl(session.teamsPage.url())) {
        await session.teamsPage.goto(teamsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }
      const teamsOk = await waitForAppSettled(session.teamsPage, isTeamsAppUrl, 15000);
      if (!teamsOk) {
        session.activeTab = 'teams';
        throw new Error('Outlook is signed in, but Microsoft Teams still needs sign-in/consent. Complete sign-in on the Teams tab, then click Verify & Save.');
      }

      const updatedUser = db.setUserMicrosoftSession(user.id, {
        connected: true,
        email: detectedEmail || user.email || '',
      });

      // Close the connect browser context so Chromium flushes cookies cleanly and releases SingletonLock before shift start
      if (ephemeralContext) {
        await ephemeralContext.close().catch(() => {});
        ephemeralContext = null;
      } else {
        await this.closeSession(user.id);
      }

      logger.success(`Verified & saved Microsoft session for Duty Engineer ${user.username} (${updatedUser?.microsoft_email || 'email undetected'})`);
      return updatedUser;
    } finally {
      if (ephemeralContext) {
        await ephemeralContext.close().catch(() => {});
      }
    }
  }

  async closeSession(userId) {
    const session = this._sessions.get(userId);
    if (!session) return false;
    this._sessions.delete(userId);
    await session.context.close().catch(() => {});
    return true;
  }

  async closeAll() {
    for (const userId of [...this._sessions.keys()]) {
      await this.closeSession(userId);
    }
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }
}

module.exports = {
  MicrosoftConnectManager,
  isMicrosoftAuthUrl,
  isOutlookAppUrl,
  isTeamsAppUrl,
};
