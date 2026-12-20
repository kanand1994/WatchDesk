'use strict';

process.env.TZ = process.env.TZ || 'Asia/Kolkata';

const logger = require('../logger');
const { checkMultipleIncidentEmails, getEmailIncidentKeys, cancelPendingOtpPolls } = require('../emailMonitor');
const { checkMultiplePortalIncidents } = require('../portalChecker');
const { triggerFullAlarm, stopAlarm } = require('../alarmPlayer');
const { sendTeamsMessages, formatStatusMessage } = require('../teamsNotifier');
const { closeBrowser, setActiveSessionUser } = require('../browserSession');
const { isInternetAvailable } = require('../networkMonitor');
const broadcaster = require('./broadcaster');
const { getSettings, getClientById, normalizeClientSelection } = require('../config');
const { getDb, getIstDateString } = require('../db/database');

function isResolvedPortalState(state) {
  return String(state || '').trim().toUpperCase() === 'RESOLVED';
}

function getDefaultEmailInterval() {
  return getClientById('mt')?.config?.emailCheckIntervalMinutes || 2;
}

function getDefaultPortalInterval() {
  return getClientById('mt')?.config?.portalCheckIntervalMinutes || 5;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function msToDuration(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${h}h ${m}m ${s}s`;
}

function getSlotKey(d = new Date(), interval = 2) {
  const slotMin = Math.floor(d.getMinutes() / interval) * interval;
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${slotMin}`;
}

function getNextSlot(fromTime = new Date(), interval = 2) {
  const d = new Date(fromTime);
  d.setSeconds(0, 0);
  d.setMinutes((Math.floor(d.getMinutes() / interval) + 1) * interval);
  return d;
}

const getEmailSlotKey = (d = new Date(), interval = getDefaultEmailInterval()) => getSlotKey(d, interval);
const getNextEmailSlot = (fromTime = new Date(), interval = getDefaultEmailInterval()) => getNextSlot(fromTime, interval);
const getPortalSlotKey = (d = new Date(), interval = getDefaultPortalInterval()) => getSlotKey(d, interval);
const getNextPortalSlot = (fromTime = new Date(), interval = getDefaultPortalInterval()) => getNextSlot(fromTime, interval);

function getHourKey(d = new Date()) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`;
}

function getNextHourBoundary(fromTime = new Date()) {
  const d = new Date(fromTime);
  d.setSeconds(0, 0);
  d.setMinutes(0);
  d.setHours(d.getHours() + 1);
  return d;
}

class AutomationWorker {
  constructor() {
    this.running = false;
    this.runId = 0;
    this.alertedEmails = new Set();
    this.alertedPortalEvents = new Set();
    this.hourlyBuckets = new Map();
    this.selection = {
      clientIds: [],
      clientNames: [],
      clients: [],
    };
    this.clientIdByMonitoredEmail = new Map();
    this.clientIdByPortalEmail = new Map();
    this.state = {
      startTime: null,
      endTime: null,
      lastEmailCheck: null,
      lastEmailSlotKey: null,
      lastPortalCheck: null,
      lastPortalSlotKey: null,
      lastHourlyReportKey: null,
      emailCheckCount: 0,
      portalCheckCount: 0,
      teamsMsgCount: 0,
      alarmCount: 0,
      isInternetDown: false,
      lastInternetCheck: null,
      dutyEngineer: null,
    };
    this.activeRunPromise = null;
    this.abortController = null;
    this.dbOverride = null;
    this._sleepTimer = null;
    this._sleepResolve = null;
  }

  _getDb() {
    return this.dbOverride || getDb();
  }

  _syncActivePortalIncidentsToBroadcaster() {
    try {
      const targetEmails = this._getPortalTargets().map((t) => t.portalEmail.toLowerCase());
      const rows = this._getDb().getUnresolvedPortalIncidents();
      const filtered = targetEmails.length > 0
        ? rows.filter((r) => targetEmails.includes(String(r.portal_email || '').toLowerCase()))
        : rows;
      broadcaster.updateStatus({
        activePortalIncidents: filtered.map((r) => ({
          portalEmail: r.portal_email,
          eventId: r.event_id,
          name: r.incident_name || 'Security Incident',
          state: r.state || 'OPEN',
          firstDetectedAt: r.first_detected_at,
          lastSeenAt: r.last_seen_at,
        })),
      });
    } catch (_) {}
  }

  _createAbortController() {
    if (typeof AbortController === 'function') return new AbortController();
    const listeners = new Set();
    const signal = {
      aborted: false,
      addEventListener(evt, fn) { if (evt === 'abort') listeners.add(fn); },
      removeEventListener(evt, fn) { if (evt === 'abort') listeners.delete(fn); },
    };
    return {
      signal,
      abort() {
        if (signal.aborted) return;
        signal.aborted = true;
        for (const fn of [...listeners]) { try { fn(); } catch (_) {} }
        listeners.clear();
      },
    };
  }

  _sleepInterruptible(ms) {
    if (!this.running || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      this._sleepResolve = resolve;
      this._sleepTimer = setTimeout(() => {
        this._sleepResolve = null;
        this._sleepTimer = null;
        resolve();
      }, ms);
    });
  }

  _wakeSleep() {
    if (this._sleepTimer) {
      clearTimeout(this._sleepTimer);
      this._sleepTimer = null;
    }
    if (this._sleepResolve) {
      const res = this._sleepResolve;
      this._sleepResolve = null;
      res();
    }
  }

  _getTargetBucket(hourKey, targetEmail) {
    const cleanTarget = String(targetEmail || '').trim().toLowerCase();
    if (!this.hourlyBuckets.has(hourKey)) {
      this.hourlyBuckets.set(hourKey, new Map());
    }
    const hourMap = this.hourlyBuckets.get(hourKey);
    if (!hourMap.has(cleanTarget)) {
      hourMap.set(cleanTarget, {
        portalEvents: new Map(),   // eventId -> epochMs
        emailIncidents: [],        // { keys: string[], epochMs: number }
      });
    }
    return hourMap.get(cleanTarget);
  }

  recordEmailIncident(mailbox, emailObj) {
    const cleanMailbox = String(mailbox || '').trim().toLowerCase();
    const targetKey = this.clientIdByMonitoredEmail.get(cleanMailbox) || cleanMailbox;
    const epochMs = Number.isFinite(Number(emailObj?.receivedMs)) ? Number(emailObj.receivedMs) : Date.now();
    const hourKey = getHourKey(new Date(epochMs));
    const bucket = this._getTargetBucket(hourKey, targetKey);
    const keys = getEmailIncidentKeys(emailObj, cleanMailbox);

    const alreadyInHour = bucket.emailIncidents.some((entry) => entry.keys.some((k) => keys.includes(k)));
    if (!alreadyInHour) {
      bucket.emailIncidents.push({ keys, epochMs });
    }
  }

  recordPortalIncident(portalEmail, item) {
    const cleanPortal = String(portalEmail || '').trim().toLowerCase();
    const targetKey = this.clientIdByPortalEmail.get(cleanPortal) || cleanPortal;
    const epochMs = Number.isFinite(Number(item?.epochMs)) ? Number(item.epochMs) : Date.now();
    const hourKey = getHourKey(new Date(epochMs));
    const bucket = this._getTargetBucket(hourKey, targetKey);
    const eventKey = String(item?.id || `row:${epochMs}`);
    if (!bucket.portalEvents.has(eventKey)) {
      bucket.portalEvents.set(eventKey, epochMs);
    }
  }

  /**
   * Computes exact genuine incident count for a client/target in a completed hour.
   * Correlates email alerts within +/- 5 min of a portal Event ID so the same real
   * incident is strictly counted once.
   */
  getHourIncidentCount(hourKey, targetKey) {
    const cleanTarget = String(targetKey || '').trim().toLowerCase();
    const hourMap = this.hourlyBuckets.get(hourKey);
    if (!hourMap || !hourMap.has(cleanTarget)) return 0;

    const bucket = hourMap.get(cleanTarget);
    const portalTimes = [...bucket.portalEvents.values()];
    let count = bucket.portalEvents.size;

    for (const em of bucket.emailIncidents) {
      const matchedByPortal = portalTimes.some((pt) => Math.abs(pt - em.epochMs) <= 5 * 60 * 1000);
      if (!matchedByPortal) {
        count += 1;
      }
    }
    return count;
  }

  _pruneOldBuckets() {
    if (this.hourlyBuckets.size <= 4) return;
    const keys = [...this.hourlyBuckets.keys()];
    for (let i = 0; i < keys.length - 4; i++) {
      this.hourlyBuckets.delete(keys[i]);
    }
  }

  async triggerAlarm(reason, options = {}) {
    if (this.abortController?.signal?.aborted) return;
    this.state.alarmCount += 1;
    const alarmType = options.alarmType === 'resolved' ? 'resolved' : 'incident';
    const broadcastSeq = typeof broadcaster.getStatus === 'function' ? (broadcaster.getStatus().alarmSequence || 0) : 0;
    const nextSeq = Math.max(this.state.alarmSequence || 0, broadcastSeq) + 1;
    this.state.alarmSequence = nextSeq;
    const userId = options.userId || (this.state.dutyEngineer ? this.state.dutyEngineer.id : undefined);
    broadcaster.updateStatus({
      alarmActive: true,
      alarmType,
      alarmSequence: nextSeq,
      alarmReason: reason,
      alarmTargetUserId: userId || null,
      alarmCount: this.state.alarmCount,
    });
    return triggerFullAlarm(reason, { ...options, userId, alarmType });
  }

  _getMonitoredMailboxes() {
    return [...new Set((this.selection.clients || []).map((c) => c.config?.monitoredEmail).filter(Boolean))];
  }

  _getPortalTargets() {
    const db = this._getDb();
    const todayIst = getIstDateString();
    let unresolvedRows = [];
    try { unresolvedRows = db.getUnresolvedPortalIncidents(); } catch (_) {}

    const seen = new Set();
    const out = [];
    for (const c of this.selection.clients || []) {
      const email = c.config?.portalLoginEmail;
      if (!email || seen.has(email)) continue;
      seen.add(email);
      const lowerEmail = email.toLowerCase();
      const hasPriorDayUnresolved = unresolvedRows.some((r) => {
        if (String(r.portal_email || '').toLowerCase() !== lowerEmail) return false;
        const refMs = Number(r.created_ms) || Date.parse(r.first_detected_at) || Date.now();
        return getIstDateString(refMs) < todayIst;
      });
      out.push({
        portalEmail: email,
        portalUrl: c.config.portalUrl,
        incidentViewerUrl: c.config.incidentViewerUrl,
        includeYesterday: hasPriorDayUnresolved,
      });
    }
    return out;
  }

  _getEmailInterval() {
    const intervals = (this.selection.clients || []).map((c) => c.config?.emailCheckIntervalMinutes).filter((n) => Number.isFinite(n) && n >= 1);
    return intervals.length ? Math.min(...intervals) : getDefaultEmailInterval();
  }

  _getPortalInterval() {
    const intervals = (this.selection.clients || []).map((c) => c.config?.portalCheckIntervalMinutes).filter((n) => Number.isFinite(n) && n >= 1);
    return intervals.length ? Math.min(...intervals) : getDefaultPortalInterval();
  }

  shouldRunEmailCheck() {
    if (this._getMonitoredMailboxes().length === 0) return false;
    const currentKey = getEmailSlotKey(new Date(), this._getEmailInterval());
    if (this.state.lastEmailSlotKey === currentKey) return false;
    if (this.state.lastEmailCheck && Date.now() - this.state.lastEmailCheck < 30 * 1000) return false;
    return true;
  }

  shouldRunPortalCheck() {
    if (this._getPortalTargets().length === 0) return false;
    const currentKey = getPortalSlotKey(new Date(), this._getPortalInterval());
    if (this.state.lastPortalSlotKey === currentKey) return false;
    if (this.state.lastPortalCheck && Date.now() - this.state.lastPortalCheck < 30 * 1000) return false;
    return true;
  }

  shouldRunHourlyTeamsReport(reportTime) {
    const currentKey = getHourKey(reportTime);
    if (this.state.lastHourlyReportKey === currentKey) return false;
    return true;
  }

  async runEmailCheck(myRunId = this.runId) {
    if (!this.running || this.runId !== myRunId) return false;
    const mailboxes = this._getMonitoredMailboxes();
    if (mailboxes.length === 0) return true;

    const interval = this._getEmailInterval();
    const elapsedMins = this.state.lastEmailCheck
      ? Math.ceil((Date.now() - this.state.lastEmailCheck) / 60000) + 1
      : Math.max(interval, 15);
    const lookbackMins = Math.min(60, Math.max(interval, elapsedMins));
    this.state.emailCheckCount++;
    logger.section(`EMAIL CHECK #${this.state.emailCheckCount} (${mailboxes.join(', ')}, lookback ${lookbackMins}m)`);

    const online = await isInternetAvailable();
    if (!this.running || this.runId !== myRunId) return false;
    if (!online) {
      this.state.isInternetDown = true;
      logger.alarm('🚨 Internet connection is DOWN! Cannot perform email check.');
      broadcaster.updateStatus({ internetStatus: 'DOWN' });
      await this.triggerAlarm('INTERNET CONNECTION LOST — Internet is interrupted or disconnected! Unable to check emails.');
      return false;
    }

    const myAbortSignal = this.abortController?.signal || null;

    try {
      const scanResults = await checkMultipleIncidentEmails(mailboxes, lookbackMins, 2, { signal: myAbortSignal });
      if (!this.running || this.runId !== myRunId || myAbortSignal?.aborted) return false;

      this.state.lastEmailCheck = Date.now();
      this.state.lastEmailSlotKey = getEmailSlotKey(new Date(), interval);
      broadcaster.updateStatus({
        lastEmailCheck: this.state.lastEmailCheck,
        emailCheckCount: this.state.emailCheckCount,
      });

      const failedBoxes = [];
      const newIncidentSummaries = [];
      const newIncidentKeys = [];

      for (const item of scanResults) {
        if (!item.ok) {
          failedBoxes.push(`${item.mailbox}: ${item.error?.message || 'Scan failed'}`);
          continue;
        }
        const res = item.result;
        if (res.found) {
          for (const e of res.emails || []) {
            this.recordEmailIncident(item.mailbox, e);
            const keys = getEmailIncidentKeys(e, item.mailbox);
            const alreadyAlerted = keys.some((k) => this.alertedEmails.has(k));
            if (!alreadyAlerted) {
              for (const k of keys) this.alertedEmails.add(k);
              newIncidentSummaries.push(`[${item.mailbox}] ${e.subject}`);
              newIncidentKeys.push(`email:${keys[0]}`);
            } else {
              logger.info(`Suppressing duplicate buzzer for already-alerted email in [${item.mailbox}]: "${e.subject}"`);
            }
          }
        }
      }

      if (newIncidentSummaries.length > 0) {
        const detail = newIncidentSummaries.join(' | ');
        await this.triggerAlarm(`Incident email detected! ${detail}`, { alertKey: newIncidentKeys });
      }

      if (failedBoxes.length > 0) {
        const errDetail = failedBoxes.join(' | ');
        this._flagMicrosoftDisconnectedIfExpired(errDetail);
        logger.error(`Email check failure(s): ${errDetail}`);
        const stillOnline = await isInternetAvailable();
        if (!this.running || this.runId !== myRunId) return false;
        if (!stillOnline) {
          this.state.isInternetDown = true;
          broadcaster.updateStatus({ internetStatus: 'DOWN' });
          await this.triggerAlarm(`INTERNET CONNECTION LOST during email check: ${errDetail}`);
        } else {
          await this.triggerAlarm(`EMAIL MONITOR FAILURE: ${errDetail}`);
        }
        return false;
      }

      return true;
    } catch (err) {
      if (!this.running || this.runId !== myRunId) return false;
      this._flagMicrosoftDisconnectedIfExpired(err?.message);
      logger.error(`Email check failed: ${err.message}`);
      this.state.lastEmailCheck = Date.now();
      this.state.lastEmailSlotKey = getEmailSlotKey(new Date(), this._getEmailInterval());
      broadcaster.updateStatus({
        lastEmailCheck: this.state.lastEmailCheck,
        emailCheckCount: this.state.emailCheckCount,
      });
      await this.triggerAlarm(`EMAIL MONITOR FAILURE: ${err.message}`);
      return false;
    }
  }

  _flagMicrosoftDisconnectedIfExpired(message) {
    if (!this.state.dutyEngineer?.id) return;
    if (/session expired|requires microsoft sign-in|signed out/i.test(String(message || ''))) {
      try {
        getDb().setUserMicrosoftSession(this.state.dutyEngineer.id, { connected: false });
      } catch (_) {}
    }
  }

  /**
   * Reconciles portal scan results against persistent `portal_incidents` tracking:
   * - Rings incident buzzer on initial detection AND repeats every 5-min check until RESOLVED
   * - Fires Grafana Cloud OnCall phone alert ONCE per incident (on initial detection only)
   * - Rings a distinct Resolved buzzer strictly ONCE when an Event ID is RESOLVED
   */
  async processPortalScanResults(scanResults = [], nowMs = Date.now()) {
    const db = this._getDb();
    const nowIso = new Date(nowMs).toISOString();
    const failedPortals = [];
    const activeIncidentAlerts = [];
    const resolvedAlerts = [];
    const resolvedToMarkAlerted = new Map(); // portalEmail -> string[]
    const phoneTriggers = []; // { portalEmail, eventId }
    let needsPhoneAlert = false;

    for (const item of scanResults) {
      if (!item.ok) {
        failedPortals.push(`${item.portalEmail}: ${item.error?.message || 'Portal check failed'}`);
        continue;
      }
      const portalEmail = String(item.portalEmail || '').trim().toLowerCase();
      const res = item.result || {};
      const recentItems = Array.isArray(res.incidentItems) ? res.incidentItems : [];
      const allTable = Array.isArray(res.allTableIncidents)
        ? res.allTableIncidents
        : recentItems.filter((i) => i.isTableRow !== false && !String(i.id || '').startsWith('timeline:'));
      const allById = new Map(allTable.map((i) => [i.id, i]));
      const handledIds = new Set();

      // 1. Process items matching the current lookback window
      for (const inc of recentItems) {
        this.recordPortalIncident(portalEmail, inc);

        // Timeline-only markers lack an Event ID and Incident State -> keep one-shot behavior
        if (inc.isTableRow === false || String(inc.id || '').startsWith('timeline:')) {
          const occTs = inc.recentMs || inc.createdMs || inc.epochMs || 0;
          const alertKey = `${portalEmail}|${inc.id}|${Math.floor(occTs / 60000)}`;
          if (!this.alertedPortalEvents.has(alertKey)) {
            this.alertedPortalEvents.add(alertKey);
            activeIncidentAlerts.push(`[${portalEmail}] ${inc.summary}`);
            needsPhoneAlert = true;
          }
          continue;
        }

        const eventId = String(inc.id || '').trim();
        if (!eventId) continue;
        handledIds.add(eventId);

        const resolvedNow = isResolvedPortalState(inc.state);
        const existing = db.getPortalIncident(portalEmail, eventId);
        const createdMs = inc.createdMs || inc.epochMs || nowMs;
        const recentMs = inc.recentMs || inc.epochMs || nowMs;

        if (!existing) {
          if (resolvedNow) {
            db.markPortalIncidentResolved({
              portalEmail,
              eventId,
              name: inc.name,
              state: inc.state,
              createdMs,
              recentMs,
              nowIso,
              resolvedAlerted: false,
            });
          } else {
            db.upsertActivePortalIncident({
              portalEmail,
              eventId,
              name: inc.name,
              state: inc.state,
              createdMs,
              recentMs,
              nowIso,
            });
            activeIncidentAlerts.push(`[${portalEmail}] ${inc.summary}`);
            phoneTriggers.push({ portalEmail, eventId });
            needsPhoneAlert = true;
          }
        } else if (!existing.resolved_at) {
          if (resolvedNow) {
            db.markPortalIncidentResolved({
              portalEmail,
              eventId,
              name: inc.name,
              state: inc.state,
              createdMs,
              recentMs,
              nowIso,
              resolvedAlerted: false,
            });
          } else {
            db.upsertActivePortalIncident({
              portalEmail,
              eventId,
              name: inc.name,
              state: inc.state,
              createdMs,
              recentMs,
              nowIso,
            });
            activeIncidentAlerts.push(`[${portalEmail}] ${inc.summary}`);
            if (!existing.oncall_alerted) {
              phoneTriggers.push({ portalEmail, eventId });
              needsPhoneAlert = true;
            }
          }
        } else if (!resolvedNow) {
          // Incident reverted from RESOLVED back to active
          db.upsertActivePortalIncident({
            portalEmail,
            eventId,
            name: inc.name,
            state: inc.state,
            createdMs,
            recentMs,
            nowIso,
          });
          activeIncidentAlerts.push(`[${portalEmail}] ${inc.summary}`);
          if (!existing.oncall_alerted) {
            phoneTriggers.push({ portalEmail, eventId });
            needsPhoneAlert = true;
          }
        }
      }

      // 2. Check all previously tracked unresolved Event IDs across full table (even >5 min old)
      const unresolvedRows = db.getUnresolvedPortalIncidents(portalEmail);
      for (const row of unresolvedRows) {
        if (handledIds.has(row.event_id)) continue;
        const tableRow = allById.get(row.event_id);
        if (tableRow) {
          if (isResolvedPortalState(tableRow.state)) {
            db.markPortalIncidentResolved({
              portalEmail,
              eventId: row.event_id,
              name: tableRow.name,
              state: tableRow.state,
              createdMs: tableRow.createdMs,
              recentMs: tableRow.recentMs,
              nowIso,
              resolvedAlerted: false,
            });
          } else {
            db.upsertActivePortalIncident({
              portalEmail,
              eventId: row.event_id,
              name: tableRow.name,
              state: tableRow.state,
              createdMs: tableRow.createdMs,
              recentMs: tableRow.recentMs,
              nowIso,
            });
            activeIncidentAlerts.push(
              `[${portalEmail}] ${tableRow.summary || `${row.incident_name || 'Incident'} (${row.event_id}) [${tableRow.state || 'OPEN'}]`}`
            );
            if (!row.oncall_alerted) {
              phoneTriggers.push({ portalEmail, eventId: row.event_id });
              needsPhoneAlert = true;
            }
          }
        } else {
          db.recordPortalIncidentMissingScan(portalEmail, row.event_id, { nowIso, staleAfterScans: 2 });
        }
      }

      // 3. Collect any resolved Event IDs awaiting their single resolved notification
      const pendingResolved = db.getPendingResolvedPortalIncidents(portalEmail, 30 * 60 * 1000, nowMs);
      for (const r of pendingResolved) {
        if (!resolvedToMarkAlerted.has(portalEmail)) {
          resolvedToMarkAlerted.set(portalEmail, []);
        }
        resolvedToMarkAlerted.get(portalEmail).push(r.event_id);
        resolvedAlerts.push(`[${portalEmail}] ${r.incident_name || 'Incident'} (${r.event_id}) — RESOLVED`);
      }
    }

    this._syncActivePortalIncidentsToBroadcaster();

    if (activeIncidentAlerts.length > 0) {
      const incidentList = activeIncidentAlerts.slice(0, 4).join(' | ');
      const resolvedSuffix = resolvedAlerts.length > 0
        ? ` | Recently resolved: ${resolvedAlerts.slice(0, 2).join(', ')}`
        : '';
      for (const pt of phoneTriggers) {
        db.markPortalIncidentOncallAlerted(pt.portalEmail, pt.eventId);
      }
      await this.triggerAlarm(`INCIDENT FOUND ON PORTAL! Details: ${incidentList}${resolvedSuffix}`, {
        alarmType: 'incident',
        skipPhoneAlert: !needsPhoneAlert,
        alertKey: phoneTriggers.map((pt) => `portal:${pt.portalEmail}:${pt.eventId}`),
      });
    } else if (resolvedAlerts.length > 0) {
      // Mark resolved_alerted = 1 right when triggering so subsequent checks never re-ring for these Event IDs
      for (const [portalEmail, eventIds] of resolvedToMarkAlerted.entries()) {
        db.markPortalIncidentsResolvedAlerted(portalEmail, eventIds);
      }
      const resolvedList = resolvedAlerts.slice(0, 4).join(' | ');
      await this.triggerAlarm(`INCIDENT RESOLVED ON PORTAL: ${resolvedList}`, {
        alarmType: 'resolved',
        skipPhoneAlert: true,
      });
    }

    return { failedPortals, activeIncidentAlerts, resolvedAlerts };
  }

  async runPortalCheck(myRunId = this.runId) {
    if (!this.running || this.runId !== myRunId) return false;
    const portalTargets = this._getPortalTargets();
    if (portalTargets.length === 0) return true;

    const interval = this._getPortalInterval();
    this.state.portalCheckCount++;
    logger.section(`PORTAL CHECK #${this.state.portalCheckCount} (${portalTargets.map((t) => t.portalEmail).join(', ')}, Every ${interval} mins)`);

    const online = await isInternetAvailable();
    if (!this.running || this.runId !== myRunId) return false;
    if (!online) {
      this.state.isInternetDown = true;
      logger.alarm('🚨 Internet connection is DOWN! Cannot perform portal check.');
      broadcaster.updateStatus({ internetStatus: 'DOWN' });
      await this.triggerAlarm('INTERNET CONNECTION LOST during portal check.');
      return false;
    }

    const myAbortSignal = this.abortController?.signal || null;

    try {
      const scanResults = await checkMultiplePortalIncidents(portalTargets, interval, 2, { signal: myAbortSignal });
      if (!this.running || this.runId !== myRunId || myAbortSignal?.aborted) return false;

      this.state.lastPortalCheck = Date.now();
      this.state.lastPortalSlotKey = getPortalSlotKey(new Date(), interval);
      broadcaster.updateStatus({
        lastPortalCheck: this.state.lastPortalCheck,
        portalCheckCount: this.state.portalCheckCount,
      });

      const { failedPortals } = await this.processPortalScanResults(scanResults);

      if (failedPortals.length > 0) {
        const errDetail = failedPortals.join(' | ');
        this._flagMicrosoftDisconnectedIfExpired(errDetail);
        logger.error(`Portal check failure(s): ${errDetail}`);
        const stillOnline = await isInternetAvailable();
        if (!this.running || this.runId !== myRunId) return false;
        if (!stillOnline) {
          this.state.isInternetDown = true;
          broadcaster.updateStatus({ internetStatus: 'DOWN' });
          await this.triggerAlarm(`INTERNET CONNECTION LOST during portal check: ${errDetail}`);
        } else {
          await this.triggerAlarm(`PORTAL FAILURE: ${errDetail}`);
        }
        return false;
      }

      return true;
    } catch (err) {
      if (!this.running || this.runId !== myRunId) return false;
      this._flagMicrosoftDisconnectedIfExpired(err?.message);
      logger.error(`Portal check failed: ${err.message}`);
      this.state.lastPortalCheck = Date.now();
      this.state.lastPortalSlotKey = getPortalSlotKey(new Date(), this._getPortalInterval());
      broadcaster.updateStatus({
        lastPortalCheck: this.state.lastPortalCheck,
        portalCheckCount: this.state.portalCheckCount,
      });
      await this.triggerAlarm(`PORTAL FAILURE: ${err.message}`);
      return false;
    }
  }

  async runHourlyTeamsReport(reportTime, myRunId = this.runId) {
    if (!this.running || this.runId !== myRunId) return;
    logger.section(`HOURLY TEAMS PERSONAL REPORT (Clock Hour Boundary :00)`);

    const online = await isInternetAvailable();
    if (!this.running || this.runId !== myRunId) return;
    if (!online) {
      this.state.isInternetDown = true;
      this.state.lastHourlyReportKey = getHourKey(reportTime);
      broadcaster.updateStatus({ internetStatus: 'DOWN' });
      await this.triggerAlarm('INTERNET CONNECTION LOST — Unable to send Teams hourly report.');
      return;
    }

    // Completed hour bucket ends right before reportTime (:00)
    const completedHourKey = getHourKey(new Date(reportTime.getTime() - 1));
    const clients = this.selection.clients || [];
    const messages = clients.map((client) => {
      const incidentCount = this.getHourIncidentCount(completedHourKey, client.id);
      return formatStatusMessage(reportTime, { clientName: client.name, incidentCount });
    });

    if (messages.length === 0) {
      this.state.lastHourlyReportKey = getHourKey(reportTime);
      return;
    }

    const myAbortSignal = this.abortController?.signal || null;
    try {
      await sendTeamsMessages(messages, 2, { signal: myAbortSignal });
      if (!this.running || this.runId !== myRunId || myAbortSignal?.aborted) return;
      this.state.teamsMsgCount += messages.length;
      broadcaster.updateStatus({
        teamsMsgCount: this.state.teamsMsgCount,
        lastHourlyReport: Date.now(),
      });
    } catch (err) {
      if (!this.running || this.runId !== myRunId || myAbortSignal?.aborted) return;
      this._flagMicrosoftDisconnectedIfExpired(err?.message);
      logger.error(`Teams message delivery failed: ${err.message}`);
      const stillOnline = await isInternetAvailable();
      if (!this.running || this.runId !== myRunId) return;
      if (!stillOnline) {
        this.state.isInternetDown = true;
        broadcaster.updateStatus({ internetStatus: 'DOWN' });
        await this.triggerAlarm(`INTERNET CONNECTION LOST during Teams delivery: ${err.message}`);
      } else {
        await this.triggerAlarm(
          `TEAMS MESSAGE FAILED: Unable to send hourly status update! Details: ${err.message}`
        );
      }
    }

    this.state.lastHourlyReportKey = getHourKey(reportTime);
    this._pruneOldBuckets();
  }

  async startWorker({ endTime, dutyEngineer, selectedClients, preserveHourlyBuckets = false } = {}) {
    if (this.running) {
      if (endTime) this.state.endTime = endTime;
      if (dutyEngineer !== undefined) this.state.dutyEngineer = dutyEngineer;
      return this.activeRunPromise;
    }

    if (this.abortController) {
      this.abortController.abort();
    }
    this.abortController = this._createAbortController();
    this.runId += 1;
    const myRunId = this.runId;
    this.running = true;
    this.alertedEmails = new Set();
    this.alertedPortalEvents = new Set();
    if (!preserveHourlyBuckets) {
      this.hourlyBuckets = new Map();
    } else {
      this._pruneOldBuckets();
    }

    const settings = getSettings(true);
    const requestedClients = selectedClients !== undefined
      ? selectedClients
      : (settings.clients || []).filter((c) => c.supported && c.config).slice(0, 1).map((c) => c.id);
    this.selection = normalizeClientSelection(requestedClients, settings);
    this.clientIdByMonitoredEmail = new Map();
    this.clientIdByPortalEmail = new Map();
    for (const c of this.selection.clients) {
      if (c.config?.monitoredEmail) this.clientIdByMonitoredEmail.set(c.config.monitoredEmail, c.id);
      if (c.config?.portalLoginEmail) this.clientIdByPortalEmail.set(c.config.portalLoginEmail, c.id);
    }

    this.state.startTime = Date.now();
    this.state.endTime = endTime || (this.state.startTime + (settings.shiftDurationHours || 8) * 3600000);
    this.state.dutyEngineer = dutyEngineer || null;
    setActiveSessionUser(this.state.dutyEngineer?.username || null);
    this.state.lastEmailCheck = null;
    this.state.lastPortalCheck = null;
    this.state.emailCheckCount = 0;
    this.state.portalCheckCount = 0;
    this.state.teamsMsgCount = 0;
    this.state.alarmCount = 0;
    this.state.isInternetDown = false;
    this.state.lastInternetCheck = null;

    broadcaster.clearFrames();
    broadcaster.updateStatus({
      emailCheckCount: 0,
      portalCheckCount: 0,
      teamsMsgCount: 0,
      alarmCount: 0,
      lastEmailCheck: null,
      lastPortalCheck: null,
      selectedClients: this.selection.clientIds,
    });

    const emailInterval = this._getEmailInterval();
    const portalInterval = this._getPortalInterval();
    this.state.lastEmailSlotKey = getEmailSlotKey(new Date(), emailInterval);
    this.state.lastPortalSlotKey = getPortalSlotKey(new Date(), portalInterval);
    this.state.lastHourlyReportKey = getHourKey(new Date());
    this._syncActivePortalIncidentsToBroadcaster();

    const monitoredList = this._getMonitoredMailboxes();
    const portalList = this._getPortalTargets().map((t) => t.portalEmail);
    logger.section('INCIDENT AUTOMATION ENGINE INITIALIZED (Cloud Runner)');
    logger.info(`Selected Clients      : ${this.selection.clientNames.length ? this.selection.clientNames.join(', ') : 'None'}`);
    logger.info(`Monitored Emails      : ${monitoredList.length ? monitoredList.join(', ') : 'None'}`);
    logger.info(`Portal & OTP Emails   : ${portalList.length ? portalList.join(', ') : 'None'}`);
    logger.info(`Email Check Interval  : Every ${emailInterval} minutes`);
    logger.info(`Portal Check Interval : Every ${portalInterval} minutes`);
    logger.info(`Teams Report Cadence  : Hourly at :00 to Personal "(You)" chat`);
    logger.info(`Shift End Time        : ${new Date(this.state.endTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`);

    const runPromise = this._executeShiftLifecycle(myRunId);
    this.activeRunPromise = runPromise;
    runPromise.finally(() => {
      if (this.activeRunPromise === runPromise) {
        this.activeRunPromise = null;
      }
    });
    return runPromise;
  }

  async _executeShiftLifecycle(myRunId) {
    // Initial baseline verification
    logger.info('Verifying baseline connectivity...');
    const online = await isInternetAvailable();
    if (!this.running || this.runId !== myRunId) return;
    if (!online) {
      this.state.isInternetDown = true;
      broadcaster.updateStatus({ internetStatus: 'DOWN' });
      await this.triggerAlarm('INTERNET CONNECTION LOST at startup — Please check network!');
    } else {
      logger.success('✅ Internet connectivity verified: ONLINE.');
    }

    if (!this.running || this.runId !== myRunId) return;
    if (this._getMonitoredMailboxes().length > 0) {
      logger.info('Performing startup baseline email check(s)...');
      await this.runEmailCheck(myRunId).catch(() => {});
    }

    if (!this.running || this.runId !== myRunId) return;
    if (this._getPortalTargets().length > 0) {
      logger.info('Performing startup baseline portal check(s)...');
      await this.runPortalCheck(myRunId).catch(() => {});
    }

    if (!this.running || this.runId !== myRunId) return;
    await this.runLoop(myRunId);
  }

  async runLoop(myRunId) {
    while (this.running && this.runId === myRunId && Date.now() < this.state.endTime) {
      // Continuous internet check (every 15s)
      if (!this.state.lastInternetCheck || Date.now() - this.state.lastInternetCheck >= 15000) {
        this.state.lastInternetCheck = Date.now();
        const online = await isInternetAvailable();
        if (!this.running || this.runId !== myRunId) break;
        if (!online) {
          if (!this.state.isInternetDown) {
            this.state.isInternetDown = true;
            logger.alarm('🚨 INTERNET CONNECTION INTERRUPTED! TRIGGERING EMERGENCY ALARM!');
            broadcaster.updateStatus({ internetStatus: 'DOWN' });
            await this.triggerAlarm('INTERNET CONNECTION LOST while monitoring!');
          }
        } else if (this.state.isInternetDown) {
          logger.success('✅ Internet connection has been RESTORED!');
          this.state.isInternetDown = false;
          broadcaster.updateStatus({ internetStatus: 'OK' });
        }
      }

      if (!this.running || this.runId !== myRunId || Date.now() >= this.state.endTime) break;

      // 1. Email check (every 2 mins)
      if (this.shouldRunEmailCheck()) {
        await this.runEmailCheck(myRunId);
      }
      if (!this.running || this.runId !== myRunId || Date.now() >= this.state.endTime) break;

      // 2. Portal check (every 5 mins)
      if (this.shouldRunPortalCheck()) {
        await this.runPortalCheck(myRunId);
      }
      if (!this.running || this.runId !== myRunId || Date.now() >= this.state.endTime) break;

      // 3. Hourly Teams check (fires on each new clock hour boundary, even if email+portal checks pushed past minute :00)
      const tick = new Date();
      if (this.shouldRunHourlyTeamsReport(tick)) {
        const hourBoundary = new Date(tick);
        hourBoundary.setMinutes(0, 0, 0);
        await this.runHourlyTeamsReport(hourBoundary, myRunId);
      }
      if (!this.running || this.runId !== myRunId || Date.now() >= this.state.endTime) break;

      // Ticker broadcast
      const remainingMs = Math.max(0, this.state.endTime - Date.now());
      const nextEmailStr = this._getMonitoredMailboxes().length > 0
        ? new Date(Math.min(getNextEmailSlot(new Date(), this._getEmailInterval()).getTime(), this.state.endTime)).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
        : 'N/A';
      const nextPortalStr = this._getPortalTargets().length > 0
        ? new Date(Math.min(getNextPortalSlot(new Date(), this._getPortalInterval()).getTime(), this.state.endTime)).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
        : 'N/A';
      const nextHourSlot = new Date(Math.min(getNextHourBoundary().getTime(), this.state.endTime));

      const tickerMsg = `Left: ${msToDuration(remainingMs)} | Next Email: ${nextEmailStr} | Next Portal: ${nextPortalStr} | Next Teams: ${nextHourSlot.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} | Net: ${this.state.isInternetDown ? '❌ OFFLINE' : '🌐 OK'}`;

      logger.ticker(tickerMsg);

      await this._sleepInterruptible(Math.min(5000, remainingMs));
    }

    if (this.running && this.runId === myRunId) {
      logger.section('SHIFT END TIME REACHED');
      this.running = false;
    }
  }

  async stopWorker() {
    this.runId += 1;
    this.running = false;
    this.state.dutyEngineer = null;
    this._wakeSleep();
    if (this.abortController) {
      this.abortController.abort();
    }
    if (typeof cancelPendingOtpPolls === 'function') {
      cancelPendingOtpPolls();
    }
    stopAlarm();
    // Clear active user & close browsers immediately to unblock and lock out any in-flight Playwright calls
    await closeBrowser().catch(() => {});
    setActiveSessionUser(null);
    const pendingRun = this.activeRunPromise;
    if (pendingRun) {
      await Promise.race([pendingRun.catch(() => {}), sleep(5000)]);
    }
    setActiveSessionUser(null);
    logger.info('Automation worker stopped.');
  }
}

let workerInstance = null;
function getWorker() {
  if (!workerInstance) {
    workerInstance = new AutomationWorker();
  }
  return workerInstance;
}

module.exports = {
  AutomationWorker,
  getWorker,
};
