'use strict';

const fs = require('node:fs');
const path = require('node:path');
const logger = require('./logger');
const { isOperationalEngineerRole } = require('./db/database');

const DEFAULT_LOGS_DIR = path.join(__dirname, '..', 'Logs');
const RETENTION_DAYS = 30;
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

function getLogsDir() {
  return process.env.SHIFT_LOGS_DIR || DEFAULT_LOGS_DIR;
}

function sanitizePathSegment(value, fallback = 'unknown') {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  return cleaned || fallback;
}

function formatIstDate(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function formatIstFileTime(ms) {
  return new Date(ms)
    .toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
    .replace(/:/g, '-')
    .replace(/\s+/g, ' ')
    .toUpperCase()
    .trim();
}

function formatIstReadable(ms) {
  return new Date(ms).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }) + ' IST';
}

function buildShiftFilename(startedAtMs, endAtMs, isActive = false) {
  const startDate = formatIstDate(startedAtMs);
  const startTime = formatIstFileTime(startedAtMs);
  const endDate = formatIstDate(endAtMs);
  const endTime = formatIstFileTime(endAtMs);
  const endPart = startDate === endDate ? endTime : `${endDate} ${endTime}`;
  const suffix = isActive ? ' (ACTIVE)' : '';
  return `${startDate}, ${startTime} to ${endPart}${suffix}.log`;
}

function resolveUniqueFilePath(dir, filename) {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${counter})${ext}`);
    counter += 1;
  }
  return candidate;
}

function getEngineerFolderName(user) {
  if (!user) return 'Unknown Engineer';
  const name = sanitizePathSegment(user.name || user.username, 'Engineer');
  const username = user.username ? sanitizePathSegment(user.username, '') : '';
  return username && username.toLowerCase() !== name.toLowerCase()
    ? `${name} (${username})`
    : name;
}

class ShiftLogStore {
  constructor(baseDir = null) {
    this.baseDir = baseDir;
    this.activeShift = null;
    this.unsubscribe = null;
  }

  _rootDir() {
    return this.baseDir || getLogsDir();
  }

  ensureBaseDir() {
    const root = this._rootDir();
    if (!fs.existsSync(root)) {
      fs.mkdirSync(root, { recursive: true });
    }
    return root;
  }

  ensureEngineerFolder(user) {
    if (!user || (user.role && !isOperationalEngineerRole(user.role))) return null;
    const root = this.ensureBaseDir();
    const folderPath = path.join(root, getEngineerFolderName(user));
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }
    return folderPath;
  }

  ensureAllEngineerFolders(users = []) {
    for (const u of users) {
      if (u && u.active && isOperationalEngineerRole(u.role)) {
        this.ensureEngineerFolder(u);
      }
    }
  }

  _ensureSubscribed() {
    if (this.unsubscribe) return;
    this.unsubscribe = logger.subscribe((entry) => {
      if (!this.activeShift || !entry || entry.level === 'ticker') return;
      const cleanMsg = String(entry.message || '').replace(ANSI_REGEX, '');
      const line = `[${entry.timestamp || formatIstReadable(Date.now())}] [${String(entry.level || 'info').toUpperCase()}] ${cleanMsg}\n`;
      try {
        fs.appendFileSync(this.activeShift.filePath, line, 'utf8');
      } catch (_) {}
    });
  }

  openShiftLog({ dutyEngineer, startedAt = Date.now(), plannedEndAt, executionId = null, selectedClients = [], monitoredEmails = [], portalEmails = [] }) {
    if (!dutyEngineer) return null;
    if (this.activeShift) {
      this.closeShiftLog(Date.now(), 'Replaced by new shift');
    }

    const folderPath = this.ensureEngineerFolder(dutyEngineer);
    if (!folderPath) return null;

    const plannedEnd = plannedEndAt || (startedAt + 8 * 3600000);
    const initialName = buildShiftFilename(startedAt, plannedEnd, true);
    const filePath = resolveUniqueFilePath(folderPath, initialName);

    const clientsLabel = Array.isArray(selectedClients) && selectedClients.length
      ? selectedClients.map((c) => (typeof c === 'string' ? c : c.name || c.id)).join(', ')
      : 'None';
    const header = [
      '========================================================================',
      `WATCH DESK SHIFT LOG`,
      `Duty Engineer    : ${dutyEngineer.name} (@${dutyEngineer.username})`,
      `Execution ID     : ${executionId ?? 'N/A'}`,
      `Shift Started    : ${formatIstReadable(startedAt)}`,
      `Planned End      : ${formatIstReadable(plannedEnd)}`,
      `Clients          : ${clientsLabel}`,
      `Monitored Emails : ${monitoredEmails.length ? monitoredEmails.join(', ') : 'None'}`,
      `Portal Emails    : ${portalEmails.length ? portalEmails.join(', ') : 'None'}`,
      '========================================================================',
      '',
    ].join('\n');

    fs.writeFileSync(filePath, header, 'utf8');
    this.activeShift = {
      executionId,
      dutyEngineer,
      folderPath,
      filePath,
      startedAt,
      plannedEndAt: plannedEnd,
    };
    this._ensureSubscribed();
    this.pruneOldLogs(RETENTION_DAYS);
    return filePath;
  }

  pauseShiftLogForPatch(pausedAt = Date.now(), targetVersion = '') {
    if (!this.activeShift) return null;
    const current = this.activeShift;
    this.activeShift = null;
    const versionNote = targetVersion ? ` (${targetVersion})` : '';
    const block = [
      '',
      '------------------------------------------------------------------------',
      `[PATCH] Watch Desk stopping for in-place update${versionNote} at ${formatIstReadable(pausedAt)}`,
      '[PATCH] Shift monitoring will resume automatically after restart.',
      '------------------------------------------------------------------------',
      '',
    ].join('\n');
    try {
      if (fs.existsSync(current.filePath)) {
        fs.appendFileSync(current.filePath, block, 'utf8');
      }
    } catch (_) {}
    return current.filePath;
  }

  resumeShiftLog({ filePath, dutyEngineer, startedAt = Date.now(), plannedEndAt, executionId = null, selectedClients = [], monitoredEmails = [], portalEmails = [], patchVersion = '' }) {
    if (!dutyEngineer) return null;
    if (!filePath || !fs.existsSync(filePath)) {
      return this.openShiftLog({
        dutyEngineer,
        startedAt,
        plannedEndAt,
        executionId,
        selectedClients,
        monitoredEmails,
        portalEmails,
      });
    }

    const plannedEnd = plannedEndAt || (startedAt + 8 * 3600000);
    const versionNote = patchVersion ? ` to ${patchVersion}` : '';
    const clientsLabel = Array.isArray(selectedClients) && selectedClients.length
      ? selectedClients.map((c) => (typeof c === 'string' ? c : c.name || c.id)).join(', ')
      : 'None';
    const block = [
      '',
      '------------------------------------------------------------------------',
      `[PATCH] Watch Desk updated${versionNote} — Shift auto-resumed at ${formatIstReadable(Date.now())}`,
      `Duty Engineer    : ${dutyEngineer.name} (@${dutyEngineer.username})`,
      `Execution ID     : ${executionId ?? 'N/A'}`,
      `Clients          : ${clientsLabel}`,
      '------------------------------------------------------------------------',
      '',
    ].join('\n');

    fs.appendFileSync(filePath, block, 'utf8');
    this.activeShift = {
      executionId,
      dutyEngineer,
      folderPath: path.dirname(filePath),
      filePath,
      startedAt,
      plannedEndAt: plannedEnd,
    };
    this._ensureSubscribed();
    this.pruneOldLogs(RETENTION_DAYS);
    return filePath;
  }

  closeShiftLog(endedAt = Date.now(), reason = 'Shift ended') {
    if (!this.activeShift) return null;
    const current = this.activeShift;
    this.activeShift = null;

    const footer = [
      '',
      '========================================================================',
      `Shift Ended      : ${formatIstReadable(endedAt)}`,
      `Outcome          : ${reason}`,
      '========================================================================',
      '',
    ].join('\n');

    try {
      if (fs.existsSync(current.filePath)) {
        fs.appendFileSync(current.filePath, footer, 'utf8');
      }
      const finalName = buildShiftFilename(current.startedAt, endedAt, false);
      const finalPath = resolveUniqueFilePath(current.folderPath, finalName);
      if (fs.existsSync(current.filePath) && finalPath !== current.filePath) {
        fs.renameSync(current.filePath, finalPath);
        return finalPath;
      }
      return current.filePath;
    } catch (_) {
      return current.filePath;
    }
  }

  pruneOldLogs(retentionDays = RETENTION_DAYS, nowMs = Date.now()) {
    const root = this._rootDir();
    if (!fs.existsSync(root)) return 0;
    const cutoffMs = nowMs - retentionDays * 24 * 3600 * 1000;
    let deletedCount = 0;

    try {
      const activePath = this.activeShift ? this.activeShift.filePath : null;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const engDir = path.join(root, entry.name);
        for (const fileEntry of fs.readdirSync(engDir, { withFileTypes: true })) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.log')) continue;
          const fullPath = path.join(engDir, fileEntry.name);
          if (activePath && path.resolve(fullPath) === path.resolve(activePath)) continue;
          try {
            const stat = fs.statSync(fullPath);
            if (stat.mtimeMs < cutoffMs) {
              fs.unlinkSync(fullPath);
              deletedCount += 1;
            }
          } catch (_) {}
        }
      }
    } catch (_) {}

    return deletedCount;
  }
}

let defaultStore = null;
function getShiftLogStore() {
  if (!defaultStore) {
    defaultStore = new ShiftLogStore();
  }
  return defaultStore;
}

module.exports = {
  ShiftLogStore,
  getShiftLogStore,
  getEngineerFolderName,
  buildShiftFilename,
  RETENTION_DAYS,
};
