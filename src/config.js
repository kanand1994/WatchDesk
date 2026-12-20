'use strict';

require('dotenv').config({ quiet: true });
const { getDb, getDefaultSettings, slugifyClientId } = require('./db/database');

let cachedSettings = null;

function getSettings(forceRefresh = false) {
  if (!cachedSettings || forceRefresh) {
    try {
      cachedSettings = getDb().getSettings();
    } catch (_) {
      if (!cachedSettings) cachedSettings = getDefaultSettings();
    }
  }
  return cachedSettings;
}

function updateSettings(patch, userId = null) {
  cachedSettings = getDb().updateSettings(patch, userId);
  return cachedSettings;
}

function getClientById(clientId = 'mt', settings = getSettings()) {
  const cleanId = slugifyClientId(clientId);
  return (settings?.clients || []).find((c) => c.id === cleanId) || null;
}

/**
 * Resolves and validates a Duty Engineer's selected clients against Admin-configured clients.
 * Rejects unknown or Coming Soon (unsupported) clients cleanly.
 */
function normalizeClientSelection(selectedClientIds = [], settings = getSettings()) {
  const allClients = settings?.clients || [];
  const clientById = new Map(allClients.map((c) => [c.id, c]));
  const selected = [];
  const seen = new Set();

  for (const raw of Array.isArray(selectedClientIds) ? selectedClientIds : []) {
    const id = slugifyClientId(typeof raw === 'string' ? raw : raw?.id || raw?.name);
    if (!id || seen.has(id)) continue;
    const client = clientById.get(id);
    if (!client) {
      throw new Error(`Unknown client "${raw}".`);
    }
    if (!client.supported || !client.config) {
      throw new Error(`Client "${client.name}" is Coming Soon and cannot be monitored yet.`);
    }
    seen.add(id);
    selected.push(client);
  }

  return {
    clientIds: selected.map((c) => c.id),
    clientNames: selected.map((c) => c.name),
    clients: selected,
  };
}

/**
 * Phone-alert provider + self-hosted Asterisk wiring (infrastructure/secrets stay in .env).
 * Escalation timings live in system_settings (seeded from VOICE_* env on first boot).
 */
function getVoiceConfig(settings = getSettings()) {
  const env = process.env;
  const provider = String(env.ALERT_PHONE_PROVIDER || 'asterisk').trim().toLowerCase();
  return {
    provider: ['asterisk', 'grafana', 'none'].includes(provider) ? provider : 'asterisk',
    ariUrl: String(env.ALERT_ARI_URL || 'http://127.0.0.1:8088/ari').replace(/\/+$/, ''),
    ariUser: env.ALERT_ARI_USER || '',
    ariPassword: env.ALERT_ARI_PASSWORD || '',
    ackPort: parseInt(env.ALERT_VOICE_ACK_PORT || '3001', 10) || 3001,
    soundsDir: env.ALERT_VOICE_SOUNDS_DIR || '/var/lib/asterisk/sounds/watchdesk',
    tts: String(env.ALERT_VOICE_TTS || 'espeak-ng').trim().toLowerCase(),
    piperModel: env.ALERT_VOICE_PIPER_MODEL || '',
    callerId: env.ALERT_VOICE_CALLER_ID || 'Watch Desk <9000>',
    attemptsPerPerson: Math.max(1, settings.voiceAttemptsPerPerson || 2),
    ackWaitSeconds: Math.max(10, settings.voiceAckWaitSeconds || 75),
    ringSeconds: Math.max(5, settings.voiceRingSeconds || 30),
    rounds: Math.max(1, settings.voiceRounds || 3),
    callAdmins: settings.voiceCallAdmins !== false,
    ackCooldownMinutes: Math.max(0, Number(settings.voiceAckCooldownMinutes ?? 15)),
  };
}

module.exports = {
  getVoiceConfig,
  getSettings,
  updateSettings,
  getClientById,
  normalizeClientSelection,
};
