'use strict';

const logger = require('../logger');

const clients = new Set();
let currentStatus = {
  state: 'IDLE', // IDLE, RUNNING, HANDOVER, HALTED, INCIDENT
  activeEngineer: null,
  shiftId: null,
  startTime: null,
  endTime: null,
  nextHandoverTime: null,
  handoverWindowActive: false,
  pendingHandover: null,
  selectedClients: [],
  currentRosterEngineerId: null,
  nextRosterEngineerId: null,
  startWindowClosed: false,
  startWindowReason: null,
  versionInfo: null,
  alarmActive: false,
  alarmType: null, // 'incident' | 'resolved' | null
  alarmSequence: 0,
  alarmReason: null,
  alarmTargetUserId: null,
  activePortalIncidents: [],
  lastEmailCheck: null,
  lastPortalCheck: null,
  lastHourlyReport: null,
  emailCheckCount: 0,
  portalCheckCount: 0,
  teamsMsgCount: 0,
  alarmCount: 0,
  internetStatus: 'OK',
  voiceEndpointWarning: null, // { userId, name, state, since, message } while on-shift phone is offline
  voiceSystemDown: null, // { since, message } while Asterisk/ARI is unreachable (nobody can be called)
};

const framesByTarget = new Map();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      client.write(payload);
    } catch (_) {
      clients.delete(client);
    }
  }
}

function updateStatus(patch) {
  currentStatus = { ...currentStatus, ...patch };
  broadcast('status', currentStatus);
}

function getStatus() {
  return { ...currentStatus };
}

function broadcastFrame(targetIdOrPageName, pageNameOrBuffer, maybeBuffer) {
  const targetId = String(targetIdOrPageName);
  const pageName = maybeBuffer !== undefined ? String(pageNameOrBuffer) : String(targetIdOrPageName);
  const imageBuffer = maybeBuffer !== undefined ? maybeBuffer : pageNameOrBuffer;

  if (!imageBuffer) return;
  const base64 = imageBuffer.toString('base64');
  const frame = {
    targetId,
    pageName,
    image: `data:image/jpeg;base64,${base64}`,
    timestamp: Date.now(),
  };
  framesByTarget.set(targetId, frame);
  if (framesByTarget.size > 24) {
    const oldestKey = framesByTarget.keys().next().value;
    framesByTarget.delete(oldestKey);
  }
  broadcast('screencast', frame);
}

function getFrames() {
  return [...framesByTarget.values()];
}

function clearFrames() {
  framesByTarget.clear();
  broadcast('screencast_clear', {});
}

function addClient(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.write(': keepalive\n\n');

  clients.add(res);

  // Send initial snapshot to newly connected client
  res.write(`event: init\ndata: ${JSON.stringify({
    status: currentStatus,
    history: logger.getHistory(),
    frames: getFrames(),
  })}\n\n`);

  const keepAliveTimer = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch (_) {
      clearInterval(keepAliveTimer);
      clients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepAliveTimer);
    clients.delete(res);
  });
}

// Subscribe to all logger events
logger.subscribe((entry) => {
  broadcast('log', entry);
});

module.exports = {
  addClient,
  broadcast,
  updateStatus,
  getStatus,
  broadcastFrame,
  getFrames,
  clearFrames,
};
