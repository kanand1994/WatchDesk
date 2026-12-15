'use strict';

const { getDb } = require('../db/database');
const broadcaster = require('./broadcaster');
const logger = require('../logger');
const { sendPhoneAlarm, isValidHttpUrl } = require('../alarmPlayer');
const { getSettings, normalizeClientSelection } = require('../config');
const { getShiftLogStore } = require('../shiftLogStore');
const { hasSavedSessionFiles } = require('../browserSession');

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function resolveNextIstClockTime(timeStr, nowMs = Date.now()) {
  if (!timeStr || typeof timeStr !== 'string') {
    throw new Error('Target time is required (e.g. 14:30)');
  }
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(am|pm))?$/i);
  if (!match) {
    throw new Error('Invalid time format. Expected HH:MM (e.g. 14:30)');
  }
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const meridiem = match[3] ? match[3].toLowerCase() : null;
  if (minutes < 0 || minutes > 59) throw new Error('Invalid minutes in target time');
  if (meridiem) {
    if (hours < 1 || hours > 12) throw new Error('Invalid hour in 12-hour time');
    if (meridiem === 'pm' && hours !== 12) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;
  } else if (hours < 0 || hours > 23) {
    throw new Error('Invalid hour in 24-hour time');
  }

  const istNow = new Date(nowMs + IST_OFFSET_MS);
  let targetMs = Date.UTC(
    istNow.getUTCFullYear(),
    istNow.getUTCMonth(),
    istNow.getUTCDate(),
    hours,
    minutes,
    0,
    0
  ) - IST_OFFSET_MS;

  if (targetMs <= nowMs + 15000) {
    targetMs += 24 * 60 * 60 * 1000;
  }

  const displayIst = new Date(targetMs).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  return { targetMs, displayIst };
}

function formatWaitDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function computeOverlapStart(startedAtMs, endTimeMs) {
  const totalMs = Math.max(0, endTimeMs - startedAtMs);
  return totalMs <= 15 * 60000
    ? (startedAtMs + Math.floor(totalMs / 2))
    : (endTimeMs - 10 * 60000);
}

class HandoverManager {
  constructor(db = getDb(), logStore = getShiftLogStore()) {
    this.db = db;
    this.logStore = logStore;
    this.activeSession = null;
    this.scheduledSession = null;
    this.pendingHandover = null;
    this.handoverNotifications = new Map();
    this.handoverTimer = null;
    this.overlapWindowTimer = null;
    this.scheduledStartTimer = null;
    this.scheduledTickerTimer = null;
    this.onStartAutomation = null;
    this.onStopAutomation = null;
  }

  setAutomationHooks({ start, stop }) {
    this.onStartAutomation = start;
    this.onStopAutomation = stop;
  }

  getActiveSession() {
    return this.activeSession ? { ...this.activeSession } : null;
  }

  getScheduledSession() {
    return this.scheduledSession ? { ...this.scheduledSession } : null;
  }

  getPendingHandover() {
    return this.pendingHandover ? { ...this.pendingHandover } : null;
  }

  getUserNotification(userId) {
    return this.handoverNotifications.get(userId) || null;
  }

  dismissUserNotification(userId) {
    this.handoverNotifications.delete(userId);
  }

  isAutomationRunning() {
    return this.activeSession !== null;
  }

  _resolveSelectionForStart(options = {}) {
    const settings = getSettings();
    const hasExplicit = options.selectedClients !== undefined;
    const requestedIds = hasExplicit
      ? options.selectedClients
      : (settings.clients || []).filter((c) => c.supported && c.config).slice(0, 1).map((c) => c.id);
    const normalized = normalizeClientSelection(requestedIds, settings);
    if (normalized.clientIds.length === 0) {
      throw new Error('Select at least one active Client before starting shift.');
    }
    return normalized;
  }

  _validateEngineerReadiness(user) {
    if (!user || user.role !== 'DUTY_ENGINEER') {
      throw new Error('Only a Duty Engineer can start or accept a shift.');
    }
    const activeDb = this.db || getDb();
    const freshUser = (user.id && activeDb ? activeDb.getUserById(user.id) : null) || user;
    if (!freshUser.totp_enabled) {
      throw new Error('Microsoft Authenticator (2FA) is mandatory before starting or accepting a shift. Open "Configure Authenticator" first.');
    }
    if (!freshUser.microsoft_connected || !hasSavedSessionFiles(freshUser.username)) {
      throw new Error('Connecting your Microsoft account (Outlook & Teams) is mandatory before starting or accepting a shift. Click "Connect Microsoft" first.');
    }
    return freshUser;
  }

  /**
   * Starts a new shift monitoring session (immediate 8h, start now until target time, or scheduled 8h).
   * Enforces strict single-runner mutual exclusion.
   */
  startShift(user, options = {}) {
    if (this.activeSession) {
      throw new Error(`Automation is already running under ${this.activeSession.dutyEngineer.name} (${this.activeSession.dutyEngineer.username})`);
    }
    if (this.scheduledSession) {
      throw new Error(`A shift is already scheduled under ${this.scheduledSession.dutyEngineer.name} (${this.scheduledSession.dutyEngineer.username})`);
    }
    const readyUser = this._validateEngineerReadiness(user);
    user = readyUser;

    const selection = this._resolveSelectionForStart(options);
    const now = Date.now();
    const mode = options.mode || 'standard_8h';

    if (mode === 'scheduled_start') {
      const { targetMs: scheduledStartAt, displayIst: startDisplayIst } = resolveNextIstClockTime(options.targetTime, now);
      const durationHours = options.durationHours || getSettings().shiftDurationHours || 8;
      const endTime = scheduledStartAt + durationHours * 3600000;
      const endDisplayIst = new Date(endTime).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });

      this.scheduledSession = {
        mode,
        dutyEngineer: { id: user.id, username: user.username, name: user.name },
        shiftId: options.shiftId || null,
        scheduledAt: now,
        scheduledStartAt,
        endTime,
        durationHours,
        selectedClients: selection.clientIds,
      };
      this.pendingHandover = null;

      this.db.logAudit(
        user.id,
        'SHIFT_SCHEDULED',
        `Scheduled ${durationHours}h shift by ${user.name} for [${selection.clientNames.join(', ')}] starting at ${startDisplayIst} IST (ends ${endDisplayIst} IST)`
      );

      logger.section(`SHIFT SCHEDULED BY ${user.name.toUpperCase()}`);
      logger.info(`Duty Engineer : ${user.name} (@${user.username})`);
      logger.info(`Clients       : ${selection.clientNames.join(', ')}`);
      logger.info(`Starts at     : ${startDisplayIst} IST (in ${formatWaitDuration(scheduledStartAt - now)})`);
      logger.info(`Runs for      : ${durationHours}h (Ends at ${endDisplayIst} IST — handover reminder fires before shift end)`);
      this.logOncallReadiness(user);

      broadcaster.updateStatus({
        state: 'SCHEDULED',
        activeEngineer: this.scheduledSession.dutyEngineer,
        shiftId: options.shiftId || null,
        startTime: scheduledStartAt,
        endTime,
        scheduledStartAt,
        nextHandoverTime: null,
        handoverWindowActive: false,
        pendingHandover: null,
        selectedClients: selection.clientIds,
        alarmActive: false,
        alarmReason: null,
      });

      this._scheduleStandbyStart(user);
      return { ...this.scheduledSession, scheduled: true };
    }

    let durationHours = options.durationHours || getSettings().shiftDurationHours || 8;
    let endTime = options.endTime || (now + durationHours * 3600000);

    if (mode === 'until_time') {
      const { targetMs } = resolveNextIstClockTime(options.targetTime, now);
      endTime = targetMs;
      durationHours = Number(((endTime - now) / 3600000).toFixed(2));
    }

    return this._beginRunningSession(user, {
      ...options,
      mode,
      durationHours,
      endTime,
      startedAt: now,
      selectedClients: selection.clientIds,
    });
  }

  _scheduleStandbyStart(user) {
    this.clearScheduledTimers();
    if (!this.scheduledSession) return;

    const targetStart = this.scheduledSession.scheduledStartAt;
    const delayMs = Math.max(0, targetStart - Date.now());
    const startClockIst = new Date(targetStart).toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    const emitStandbyTicker = () => {
      if (!this.scheduledSession) return;
      const leftMs = Math.max(0, this.scheduledSession.scheduledStartAt - Date.now());
      logger.ticker(`Scheduled Standby | Starts at ${startClockIst} IST (in ${formatWaitDuration(leftMs)}) | Runs for 8h`);
    };

    emitStandbyTicker();
    this.scheduledTickerTimer = setInterval(emitStandbyTicker, 1000);
    if (this.scheduledTickerTimer.unref) this.scheduledTickerTimer.unref();

    this.scheduledStartTimer = setTimeout(() => {
      const pending = this.scheduledSession;
      this.clearScheduledTimers();
      if (!pending) return;
      this.scheduledSession = null;
      logger.success(`🔔 SCHEDULED START TIME ARRIVED (${startClockIst} IST) — Starting ${pending.durationHours || getSettings().shiftDurationHours || 8}h shift for ${pending.dutyEngineer.name}!`);
      this._beginRunningSession(user, {
        shiftId: pending.shiftId,
        mode: pending.mode,
        durationHours: pending.durationHours,
        endTime: pending.endTime,
        startedAt: Date.now(),
        selectedClients: pending.selectedClients,
      });
    }, delayMs);
    if (this.scheduledStartTimer.unref) this.scheduledStartTimer.unref();
  }

  _beginRunningSession(user, options = {}) {
    const now = options.startedAt || Date.now();
    const durationHours = options.durationHours || getSettings().shiftDurationHours || 8;
    const endTime = options.endTime || (now + durationHours * 3600000);
    const overlapStartTime = computeOverlapStart(now, endTime);

    const selection = this._resolveSelectionForStart(options);
    const monitoredEmails = selection.clients.map((c) => c.config?.monitoredEmail).filter(Boolean);
    const portalEmails = selection.clients.map((c) => c.config?.portalLoginEmail).filter(Boolean);
    const executionId = this.db.recordShiftStart(user.id, options.shiftId || null);
    this.db.logAudit(user.id, 'SHIFT_START', `Shift started by ${user.name} (mode=${options.mode || 'standard_8h'}, clients=${selection.clientNames.join(',')})`);

    this.activeSession = {
      executionId,
      mode: options.mode || 'standard_8h',
      dutyEngineer: { id: user.id, username: user.username, name: user.name },
      startedAt: now,
      endTime,
      durationHours,
      overlapStartTime,
      handoverWindowActive: false,
      selectedClients: selection.clientIds,
    };
    this.pendingHandover = null;

    this.logStore.openShiftLog({
      dutyEngineer: this.activeSession.dutyEngineer,
      startedAt: now,
      plannedEndAt: endTime,
      executionId,
      selectedClients: selection.clientNames,
      monitoredEmails,
      portalEmails,
    });

    logger.section(`SHIFT STARTED BY ${user.name.toUpperCase()}`);
    logger.info(`Duty Engineer: ${user.name} (@${user.username})`);
    logger.info(`Clients      : ${selection.clientNames.join(', ')}`);
    logger.info(`Shift Duration: ${durationHours}h (Ends at ${new Date(endTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })})`);
    logger.info(`Handover notification & overlap begins at: ${new Date(overlapStartTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`);

    broadcaster.updateStatus({
      state: 'RUNNING',
      activeEngineer: this.activeSession.dutyEngineer,
      shiftId: options.shiftId || null,
      startTime: now,
      endTime,
      scheduledStartAt: null,
      nextHandoverTime: overlapStartTime,
      handoverWindowActive: false,
      pendingHandover: null,
      selectedClients: selection.clientIds,
      alarmActive: false,
      alarmReason: null,
    });

    this.scheduleHandoverTimers();
    this.logOncallReadiness(user);

    if (this.onStartAutomation) {
      try {
        this.onStartAutomation({
          endTime,
          dutyEngineer: this.activeSession.dutyEngineer,
          selectedClients: selection.clientIds,
        });
      } catch (err) {
        logger.error(`Error initiating automation worker: ${err.message}`);
      }
    }

    return this.activeSession;
  }

  logOncallReadiness(user) {
    try {
      const dbUser = this.db.getUserById(user.id);
      const hasPersonal = Boolean(dbUser && isValidHttpUrl(dbUser.oncall_webhook_url));
      if (hasPersonal) {
        logger.success(`📱 Grafana Cloud OnCall phone alerting armed for ${user.name} (@${user.username}).`);
      } else {
        logger.warn(`⚠️ No Grafana Cloud OnCall webhook configured for ${user.name} (@${user.username}). Phone alerts will NOT ring!`);
      }
    } catch (_) {}
  }

  scheduleHandoverTimers() {
    this.clearTimers();
    if (!this.activeSession) return;

    const now = Date.now();
    const overlapDelay = Math.max(0, this.activeSession.overlapStartTime - now);
    const haltDelay = Math.max(0, this.activeSession.endTime - now);

    // Timer 1: Open the handover overlap window & notify current engineer to hand over
    this.overlapWindowTimer = setTimeout(() => {
      if (!this.activeSession) return;
      this.activeSession.handoverWindowActive = true;
      const minsLeft = Math.max(1, Math.round((this.activeSession.endTime - Date.now()) / 60000));
      const endClockIst = new Date(this.activeSession.endTime).toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });

      logger.section('⏰ SHIFT ENDING SOON — HANDOVER ACTION REQUIRED');
      logger.warn(`Current shift for ${this.activeSession.dutyEngineer.name} ends at ${endClockIst} IST (in ~${minsLeft} min).`);
      logger.warn('Please initiate and complete handover to the next duty engineer to maintain monitoring continuity.');

      this.handoverNotifications.set(this.activeSession.dutyEngineer.id, {
        id: `ho_due_${this.activeSession.executionId}`,
        type: 'warning',
        title: 'Action Required: Hand Over Shift to Next Engineer',
        message: `Your shift ends at ${endClockIst} IST (in ~${minsLeft} min). Please select the next duty engineer and request handover now.`,
        timestamp: Date.now(),
      });

      broadcaster.updateStatus({
        state: 'HANDOVER',
        handoverWindowActive: true,
      });
      broadcaster.broadcast('handover_window_opened', {
        dutyEngineer: this.activeSession.dutyEngineer,
        endTime: this.activeSession.endTime,
        minutesRemaining: minsLeft,
        endClockIst,
        mode: this.activeSession.mode,
      });
    }, overlapDelay);

    // Timer 2: If handover window expires without incoming engineer taking over -> SAFETY HALT
    this.handoverTimer = setTimeout(() => {
      if (!this.activeSession) return;
      this.haltDueToMissedHandover();
    }, haltDelay);
  }

  /**
   * Safety Halt triggered when the incoming engineer fails to take handover during the 10-min overlap.
   */
  async haltDueToMissedHandover() {
    this.clearTimers();
    if (!this.activeSession) return;

    const engineer = this.activeSession.dutyEngineer;
    const haltReason = `MISSED HANDOVER: Next duty engineer failed to accept handover within the 10-minute overlap window. Shift for ${engineer.name} has concluded.`;

    logger.alarm(`🚨 ${haltReason}`);
    logger.alarm('AUTOMATION IS HALTING TO PREVENT UNATTENDED EXECUTION.');
    this.logStore.closeShiftLog(Date.now(), haltReason);

    this.db.recordShiftHalt(this.activeSession.executionId, haltReason);
    this.db.logAudit(engineer.id, 'SAFETY_HALT', haltReason);

    const nextAlarmCount = (broadcaster.getStatus().alarmCount || 0) + 1;
    broadcaster.updateStatus({
      state: 'HALTED',
      activeEngineer: null,
      handoverWindowActive: false,
      pendingHandover: null,
      selectedClients: [],
      alarmActive: true,
      alarmReason: haltReason,
      alarmCount: nextAlarmCount,
    });

    // Notify outgoing engineer and pending incoming engineer (if any) via Grafana Cloud OnCall
    const pendingTargetId = this.pendingHandover && this.pendingHandover.toUser ? this.pendingHandover.toUser.id : null;
    const escalationUserIds = [engineer.id, pendingTargetId].filter(Boolean);

    await sendPhoneAlarm(
      `🚨 SAFETY CRITICAL HALT: ${haltReason}`,
      '🚨 AUTOMATION HALTED — MISSED HANDOVER!',
      { userIds: escalationUserIds }
    ).catch(() => {});

    if (this.onStopAutomation) {
      try {
        await this.onStopAutomation();
      } catch (_) {}
    }

    this.activeSession = null;
    this.pendingHandover = null;
    this.clearTimers();
  }

  _validateHandoverParticipants(fromUser, toUser) {
    if (!this.activeSession) {
      throw new Error('No active shift is currently running to handover.');
    }
    if (this.activeSession.dutyEngineer.id !== fromUser.id && fromUser.role !== 'ADMIN') {
      throw new Error(`Only the active engineer (${this.activeSession.dutyEngineer.name}) or an Admin can request a handover.`);
    }
    if (this.activeSession.dutyEngineer.id === toUser.id) {
      throw new Error(`Cannot handover shift: ${toUser.name} is already the active duty engineer.`);
    }
    if (!toUser || toUser.role !== 'DUTY_ENGINEER') {
      throw new Error('Handover target must be an active Duty Engineer.');
    }
  }

  /**
   * Phase 1 of Handover: Active Duty Engineer A requests handover to Duty Engineer B.
   * Automation continues running on A's side until B explicitly accepts.
   */
  requestHandover(fromUser, toUser, options = {}) {
    this._validateHandoverParticipants(fromUser, toUser);

    const mode = options.mode || 'standard_8h';
    let durationHours = options.durationHours || getSettings().shiftDurationHours || 8;
    let targetTime = options.targetTime || null;
    if (mode === 'until_time') {
      const resolved = resolveNextIstClockTime(targetTime);
      durationHours = Number(((resolved.targetMs - Date.now()) / 3600000).toFixed(2));
    }
    const now = Date.now();

    this.pendingHandover = {
      id: `ho_${now}`,
      fromUser: { ...this.activeSession.dutyEngineer },
      toUser: { id: toUser.id, username: toUser.username, name: toUser.name },
      requestedBy: { id: fromUser.id, username: fromUser.username, name: fromUser.name },
      mode,
      targetTime,
      durationHours,
      shiftId: options.shiftId || null,
      requestedAt: now,
    };

    this.db.logAudit(
      fromUser.id,
      'HANDOVER_REQUESTED',
      `Handover requested from ${this.activeSession.dutyEngineer.name} to ${toUser.name} (awaiting acceptance)`
    );

    logger.section('HANDOVER REQUESTED — AWAITING ACCEPTANCE');
    logger.info(`Handover requested by ${fromUser.name} -> incoming engineer: ${toUser.name} (@${toUser.username})`);
    logger.info(`Automation remains RUNNING under ${this.activeSession.dutyEngineer.name} until ${toUser.name} accepts.`);

    broadcaster.updateStatus({
      pendingHandover: this.pendingHandover,
    });

    broadcaster.broadcast('handover_requested', this.pendingHandover);

    return { ...this.pendingHandover };
  }

  /**
   * Cancels or declines a pending handover request. Automation remains running on A's side.
   */
  cancelHandover(user) {
    if (!this.pendingHandover) {
      throw new Error('No pending handover request to cancel.');
    }

    const isFrom = user.id === this.pendingHandover.fromUser.id;
    const isTo = user.id === this.pendingHandover.toUser.id;
    const isAdmin = user.role === 'ADMIN';

    if (!isFrom && !isTo && !isAdmin) {
      throw new Error('Only the active engineer, target engineer, or an Admin can cancel or decline this handover request.');
    }

    const prev = { ...this.pendingHandover };
    this.pendingHandover = null;

    const declined = isTo && !isFrom;
    const actionLabel = declined ? 'HANDOVER_DECLINED' : 'HANDOVER_CANCELLED';
    const desc = declined
      ? `Handover request to ${prev.toUser.name} was declined by ${user.name}`
      : `Handover request to ${prev.toUser.name} was cancelled by ${user.name}`;

    this.db.logAudit(user.id, actionLabel, desc);
    logger.warn(`${desc}. Automation continues running under ${prev.fromUser.name}.`);

    if (declined) {
      this.handoverNotifications.set(prev.fromUser.id, {
        id: `ho_dec_${Date.now()}`,
        type: 'warning',
        title: 'Handover Request Declined',
        message: `${prev.toUser.name} (@${prev.toUser.username}) declined the handover request. Your automation is still running.`,
        previousEngineer: prev.fromUser,
        targetEngineer: prev.toUser,
        timestamp: Date.now(),
      });
    }

    broadcaster.updateStatus({
      pendingHandover: null,
    });

    broadcaster.broadcast('handover_cancelled', {
      previousRequest: prev,
      cancelledBy: { id: user.id, username: user.username, name: user.name },
      declined,
    });

    return prev;
  }

  /**
   * Phase 2 of Handover: Incoming Duty Engineer B accepts the handover.
   * Automatically stops automation on A's side and starts automation on B's side,
   * then notifies BOTH A and B that the handover succeeded.
   */
  async acceptHandover(acceptingUser, options = {}) {
    if (!this.activeSession) {
      throw new Error('No active shift is currently running to accept handover for.');
    }
    const readyUser = this._validateEngineerReadiness(acceptingUser);
    acceptingUser = readyUser;

    const hasPending = this.pendingHandover !== null;
    const isPendingTarget = hasPending && acceptingUser.id === this.pendingHandover.toUser.id;
    const isOverlapClaim = this.activeSession.handoverWindowActive && acceptingUser.id !== this.activeSession.dutyEngineer.id;

    if (!isPendingTarget && !isOverlapClaim) {
      if (hasPending) {
        throw new Error(`This handover request is assigned to ${this.pendingHandover.toUser.name} (@${this.pendingHandover.toUser.username}).`);
      }
      throw new Error('There is no pending handover request addressed to you.');
    }

    const selection = this._resolveSelectionForStart({
      selectedClients: options.selectedClients !== undefined
        ? options.selectedClients
        : this.activeSession.selectedClients,
    });
    const monitoredEmails = selection.clients.map((c) => c.config?.monitoredEmail).filter(Boolean);
    const portalEmails = selection.clients.map((c) => c.config?.portalLoginEmail).filter(Boolean);

    const previousExecutionId = this.activeSession.executionId;
    const previousEngineer = { ...this.activeSession.dutyEngineer };
    const targetUser = isPendingTarget
      ? { ...this.pendingHandover.toUser }
      : { id: acceptingUser.id, username: acceptingUser.username, name: acceptingUser.name };
    const pendingMode = (this.pendingHandover && this.pendingHandover.mode) || 'standard_8h';
    const pendingTargetTime = (this.pendingHandover && this.pendingHandover.targetTime) || null;
    const durationHours = (this.pendingHandover && this.pendingHandover.durationHours) || getSettings().shiftDurationHours || 8;
    const shiftId = (this.pendingHandover && this.pendingHandover.shiftId) || null;

    // 1. Stop automation on Engineer A's side
    this.clearTimers();
    this.pendingHandover = null;

    logger.section('HANDOVER ACCEPTED — TRANSFERRING AUTOMATION');
    logger.info(`${targetUser.name} accepted handover from ${previousEngineer.name}. Stopping automation on ${previousEngineer.name}'s side...`);

    if (this.onStopAutomation) {
      try {
        await this.onStopAutomation();
      } catch (err) {
        logger.warn(`Error stopping previous automation worker during handover: ${err.message}`);
      }
    }

    this.logStore.closeShiftLog(Date.now(), `Handed over to ${targetUser.name} (@${targetUser.username})`);

    // 2. Mark previous shift completed in DB
    this.db.recordShiftHandover(previousExecutionId, targetUser.id);
    this.db.logAudit(
      targetUser.id,
      'HANDOVER_ACCEPTED',
      `Handover accepted by ${targetUser.name}; automation stopped for ${previousEngineer.name} and started for ${targetUser.name}`
    );

    // 3. Start new shift session under Engineer B
    const now = Date.now();
    const newEndTime = pendingMode === 'until_time' && pendingTargetTime
      ? resolveNextIstClockTime(pendingTargetTime, now).targetMs
      : (now + durationHours * 3600000);
    const newOverlapStart = computeOverlapStart(now, newEndTime);

    const newExecutionId = this.db.recordShiftStart(targetUser.id, shiftId);

    this.activeSession = {
      executionId: newExecutionId,
      dutyEngineer: targetUser,
      startedAt: now,
      endTime: newEndTime,
      overlapStartTime: newOverlapStart,
      handoverWindowActive: false,
      selectedClients: selection.clientIds,
    };

    this.logStore.openShiftLog({
      dutyEngineer: this.activeSession.dutyEngineer,
      startedAt: now,
      plannedEndAt: newEndTime,
      executionId: newExecutionId,
      selectedClients: selection.clientNames,
      monitoredEmails,
      portalEmails,
    });

    logger.section('HANDOVER COMPLETE — SHIFT TRANSFERRED');
    logger.success(`Control successfully transferred from ${previousEngineer.name} to ${targetUser.name}`);
    logger.info(`Automation stopped on ${previousEngineer.name}'s side and started on ${targetUser.name}'s side.`);
    logger.info(`New active Duty Engineer: ${targetUser.name} (@${targetUser.username})`);
    logger.info(`Next handover overlap at: ${new Date(newOverlapStart).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`);

    // Persist handover success notifications for BOTH A and B (works live via SSE AND across logins)
    const notifId = `ho_ok_${now}`;
    this.handoverNotifications.set(previousEngineer.id, {
      id: notifId,
      type: 'success',
      title: 'Handover Successful',
      message: `${targetUser.name} (@${targetUser.username}) accepted the handover. Automation has been stopped on your side and started under ${targetUser.name}.`,
      previousEngineer,
      activeEngineer: targetUser,
      timestamp: now,
    });
    this.handoverNotifications.set(targetUser.id, {
      id: notifId,
      type: 'success',
      title: 'Handover Successful',
      message: `You accepted the handover from ${previousEngineer.name} (@${previousEngineer.username}). Automation has been stopped on ${previousEngineer.name}'s side and is now running under your control.`,
      previousEngineer,
      activeEngineer: targetUser,
      timestamp: now,
    });

    this.scheduleHandoverTimers();

    broadcaster.updateStatus({
      state: 'RUNNING',
      activeEngineer: this.activeSession.dutyEngineer,
      shiftId,
      startTime: now,
      endTime: newEndTime,
      nextHandoverTime: newOverlapStart,
      handoverWindowActive: false,
      pendingHandover: null,
      selectedClients: selection.clientIds,
      alarmActive: false,
      alarmReason: null,
    });

    broadcaster.broadcast('handover_complete', {
      id: notifId,
      previousEngineer,
      activeEngineer: this.activeSession.dutyEngineer,
      newEndTime,
      completedAt: now,
    });

    // 4. Start automation on Engineer B's side
    this.logOncallReadiness(targetUser);
    if (this.onStartAutomation) {
      try {
        this.onStartAutomation({
          endTime: newEndTime,
          dutyEngineer: this.activeSession.dutyEngineer,
          selectedClients: selection.clientIds,
        });
      } catch (err) {
        logger.error(`Error starting automation worker for incoming engineer ${targetUser.name}: ${err.message}`);
      }
    }

    return this.activeSession;
  }

  /**
   * Direct atomic transfer of shift control from Engineer A to Engineer B (used by Admin override or unit tests).
   */
  transferHandover(fromUser, toUser, options = {}) {
    this._validateHandoverParticipants(fromUser, toUser);

    const previousExecutionId = this.activeSession.executionId;
    const previousEngineer = this.activeSession.dutyEngineer;
    this.pendingHandover = null;
    this.logStore.closeShiftLog(Date.now(), `Handed over to ${toUser.name} (@${toUser.username})`);

    // 1. Mark previous shift completed
    this.db.recordShiftHandover(previousExecutionId, toUser.id);
    this.db.logAudit(toUser.id, 'HANDOVER_ACCEPTED', `Shift transferred from ${previousEngineer.name} to ${toUser.name}`);

    // 2. Set up new session under incoming engineer
    const durationHours = options.durationHours || getSettings().shiftDurationHours || 8;
    const now = Date.now();
    const newEndTime = now + durationHours * 3600000;
    const newOverlapStart = computeOverlapStart(now, newEndTime);

    const newExecutionId = this.db.recordShiftStart(toUser.id, options.shiftId || null);

    this.activeSession = {
      executionId: newExecutionId,
      dutyEngineer: { id: toUser.id, username: toUser.username, name: toUser.name },
      startedAt: now,
      endTime: newEndTime,
      overlapStartTime: newOverlapStart,
      handoverWindowActive: false,
    };

    this.logStore.openShiftLog({
      dutyEngineer: this.activeSession.dutyEngineer,
      startedAt: now,
      plannedEndAt: newEndTime,
      executionId: newExecutionId,
    });

    logger.section(`HANDOVER COMPLETE — SHIFT TRANSFERRED`);
    logger.success(`Control successfully transferred from ${previousEngineer.name} to ${toUser.name}`);
    logger.info(`New active Duty Engineer: ${toUser.name} (@${toUser.username})`);
    logger.info(`Next handover overlap at: ${new Date(newOverlapStart).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`);

    this.scheduleHandoverTimers();

    broadcaster.updateStatus({
      state: 'RUNNING',
      activeEngineer: this.activeSession.dutyEngineer,
      shiftId: options.shiftId || null,
      startTime: now,
      endTime: newEndTime,
      nextHandoverTime: newOverlapStart,
      handoverWindowActive: false,
      pendingHandover: null,
      alarmActive: false,
    });

    broadcaster.broadcast('handover_complete', {
      id: `ho_ok_${now}`,
      previousEngineer,
      activeEngineer: this.activeSession.dutyEngineer,
      newEndTime,
      completedAt: now,
    });

    if (this.onStartAutomation) {
      try {
        this.onStartAutomation({ endTime: newEndTime, dutyEngineer: this.activeSession.dutyEngineer });
      } catch (_) {}
    }

    return this.activeSession;
  }

  /**
   * Stops the active or scheduled automation shift manually (Admin or Duty Engineer).
   */
  async stopShift(user, reason = 'Manually stopped by operator') {
    if (this.scheduledSession && !this.activeSession) {
      this.clearScheduledTimers();
      const cancelled = this.scheduledSession;
      this.scheduledSession = null;
      this.db.logAudit(user.id, 'SHIFT_CANCELLED', `Scheduled shift for ${cancelled.dutyEngineer.name} cancelled by ${user.name}: ${reason}`);
      logger.warn(`Scheduled shift cancelled by ${user.name}: ${reason}`);
      broadcaster.updateStatus({
        state: 'IDLE',
        activeEngineer: null,
        shiftId: null,
        startTime: null,
        endTime: null,
        scheduledStartAt: null,
        handoverWindowActive: false,
        pendingHandover: null,
        selectedClients: [],
        alarmActive: false,
      });
      return;
    }

    if (!this.activeSession) return;

    const executionId = this.activeSession.executionId;
    this.db.recordShiftHalt(executionId, reason);
    this.db.logAudit(user.id, 'SHIFT_STOP', `${reason} by ${user.name}`);

    logger.warn(`Shift stopped by ${user.name}: ${reason}`);
    this.logStore.closeShiftLog(Date.now(), `Stopped by ${user.name}: ${reason}`);

    this.activeSession = null;
    this.pendingHandover = null;
    this.clearTimers();

    broadcaster.updateStatus({
      state: 'IDLE',
      activeEngineer: null,
      shiftId: null,
      scheduledStartAt: null,
      handoverWindowActive: false,
      pendingHandover: null,
      selectedClients: [],
      alarmActive: false,
    });

    if (this.onStopAutomation) {
      try {
        await this.onStopAutomation();
      } catch (_) {}
    }
  }

  clearScheduledTimers() {
    if (this.scheduledStartTimer) {
      clearTimeout(this.scheduledStartTimer);
      this.scheduledStartTimer = null;
    }
    if (this.scheduledTickerTimer) {
      clearInterval(this.scheduledTickerTimer);
      this.scheduledTickerTimer = null;
    }
  }

  clearTimers() {
    this.clearScheduledTimers();
    if (this.overlapWindowTimer) {
      clearTimeout(this.overlapWindowTimer);
      this.overlapWindowTimer = null;
    }
    if (this.handoverTimer) {
      clearTimeout(this.handoverTimer);
      this.handoverTimer = null;
    }
  }
}

let instance = null;
function getHandoverManager(db) {
  if (!instance || db) {
    instance = new HandoverManager(db);
  }
  return instance;
}

module.exports = {
  HandoverManager,
  getHandoverManager,
  resolveNextIstClockTime,
};
