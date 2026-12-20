'use strict';

/**
 * Voice settings that come from .env. Node built-ins only: this file is also part of the
 * root-owned voice tools (/usr/local/lib/watch-desk/voice), which must never load code
 * from the service-owned /opt/watch-desk (node_modules included).
 */

const fs = require('node:fs');

function normalizeProvider(value) {
  const p = String(value || 'asterisk').trim().toLowerCase();
  return ['asterisk', 'grafana', 'none'].includes(p) ? p : 'asterisk';
}

function voiceEnvConfig(env = process.env) {
  return {
    provider: normalizeProvider(env.ALERT_PHONE_PROVIDER),
    ariUrl: String(env.ALERT_ARI_URL || 'http://127.0.0.1:8088/ari').replace(/\/+$/, ''),
    ariUser: env.ALERT_ARI_USER || '',
    ariPassword: env.ALERT_ARI_PASSWORD || '',
    ackPort: parseInt(env.ALERT_VOICE_ACK_PORT || '3001', 10) || 3001,
    soundsDir: env.ALERT_VOICE_SOUNDS_DIR || '/var/lib/asterisk/sounds/watchdesk',
    tts: String(env.ALERT_VOICE_TTS || 'espeak-ng').trim().toLowerCase(),
    piperModel: env.ALERT_VOICE_PIPER_MODEL || '',
    callerId: env.ALERT_VOICE_CALLER_ID || 'Watch Desk <9000>',
  };
}

/** Minimal KEY=VALUE .env reader (read as data, never executed). Missing file -> {}. */
function readEnvFile(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return {}; }
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, '');
    out[m[1]] = value;
  }
  return out;
}

module.exports = { normalizeProvider, voiceEnvConfig, readEnvFile };
