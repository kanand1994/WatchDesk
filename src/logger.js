'use strict';

const COLORS = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
};

function timestamp() {
  return new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: true,
  });
}

const listeners = new Set();
const historyBuffer = [];
const MAX_HISTORY = 1000;
const RETENTION_MS = 24 * 3600 * 1000;

function pruneHistory(maxAgeMs = RETENTION_MS) {
  const cutoff = Date.now() - maxAgeMs;
  while (historyBuffer.length > 0 && historyBuffer[0].createdAt < cutoff) {
    historyBuffer.shift();
  }
}

function emit(level, msg, { recordHistory = true } = {}) {
  const entry = { timestamp: timestamp(), level, message: msg };
  Object.defineProperty(entry, 'createdAt', { value: Date.now() });
  if (recordHistory) {
    pruneHistory();
    historyBuffer.push(entry);
    if (historyBuffer.length > MAX_HISTORY) historyBuffer.shift();
  }
  for (const fn of listeners) {
    try { fn(entry); } catch (_) {}
  }
}

const logger = {
  info: (msg) => { console.log(`${COLORS.cyan}[${timestamp()}] ℹ️  INFO${COLORS.reset}  ${msg}`); emit('info', msg); },
  success: (msg) => { console.log(`${COLORS.green}[${timestamp()}] ✅ OK   ${COLORS.reset}  ${msg}`); emit('success', msg); },
  warn: (msg) => { console.log(`${COLORS.yellow}[${timestamp()}] ⚠️  WARN${COLORS.reset}  ${msg}`); emit('warn', msg); },
  error: (msg) => { console.log(`${COLORS.red}[${timestamp()}] ❌ ERR  ${COLORS.reset}  ${msg}`); emit('error', msg); },
  alarm: (msg) => { console.log(`${COLORS.bright}${COLORS.red}[${timestamp()}] 🚨🚨🚨 ALARM 🚨🚨🚨${COLORS.reset}  ${msg}`); emit('alarm', msg); },
  section: (msg) => { console.log(`\n${COLORS.magenta}${'─'.repeat(60)}\n  ${msg}\n${'─'.repeat(60)}${COLORS.reset}`); emit('section', msg); },
  ticker: (msg) => { emit('ticker', msg, { recordHistory: false }); },
  subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  unsubscribe: (fn) => { listeners.delete(fn); },
  getHistory: () => { pruneHistory(); return [...historyBuffer]; },
  pruneHistory,
};

module.exports = logger;
