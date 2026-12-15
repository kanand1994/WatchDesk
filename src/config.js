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

module.exports = {
  getSettings,
  updateSettings,
  getClientById,
  normalizeClientSelection,
};
