'use strict';

const fs = require('node:fs');
const { getDb, getPatchResumeMarkerPath, isOperationalEngineerRole } = require('../db/database');
const broadcaster = require('./broadcaster');
const logger = require('../logger');
const { sendPhoneAlarm, stopAlarm, resolvePhoneAlarms, isValidHttpUrl } = require('../alarmPlayer');
const { getSettings, normalizeClientSelection } = require('../config');
const { getShiftLogStore } = require('../shiftLogStore');
const { hasSavedSessionFiles } = require('../browserSession');

const HANDOVER_WINDOW_MS = 5 * 60 * 1000;     // 11:55–12:00, 19:55–20:00, 03:55–04:00 IST
const MISSED_START_GRACE_MS = 5 * 60 * 1000;  // 12:05, 20:05, 04:05 IST
const HANDOVER_NOTIF_TTL_MS = 15 * 60 * 1000;

function formatIstClock(ms) {
  return new Date(ms).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

class HandoverManager {
  constructor(db = getDb(), logStore = getShiftLogStore()) {
    this.db = db;
    this.logStore = logStore;
    this.now = () => Date.now();
    this.activeSession = null;
    this.pendingHandover = null;
    this.handoverNotifications = new Map();
    this.handoverTimer = null;
    this.overlapWindowTimer = null;
    this.missedStartTimer = null;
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

  getPendingHandover() {
    return this.pendingHandover ? { ...this.pendingHandover } : null;
  }

  getUserNotification(userId) {
    const notif = this.handoverNotifications.get(userId) || null;
    if (!notif) return null;
    if (notif.expiresAt && Date.now() > notif.expiresAt) {
      this.handoverNotifications.delete(userId);
      return null;
    }
    return notif;
  }

  dismissUserNotification(userId) {
    this.handoverNotifications.delete(userId);
  }

  isAutomationRunning() {
    return this.activeSession !== null;
  }

  getRosterSnapshot(nowMs = this.now()) {
    const currentSlot = this.db.getRosterSlotAt(nowMs);
    const nextSlot = this.db.getNextRosterSlotAt(nowMs);
    const targetUser = currentSlot?.userId ? { id: currentSlot.userId } : null;
    const startEligibility = this.getShiftStartEligibility(targetUser, nowMs, currentSlot);
    return {
      currentSlot,
      nextSlot,
      currentRosterEngineerId: currentSlot?.userId || null,
      nextRosterEngineerId: nextSlot?.userId || null,
      startWindowClosed: Boolean(startEligibility.missedDeadline),
      startWindowReason: startEligibility.missedDeadline ? startEligibility.reason : null,
    };
  }

  syncRosterToStatus(nowMs = this.now()) {
    const snap = this.getRosterSnapshot(nowMs);
    broadcaster.updateStatus({
      currentRosterEngineerId: snap.currentRosterEngineerId,
      nextRosterEngineerId: snap.nextRosterEngineerId,
      startWindowClosed: snap.startWindowClosed,
      startWindowReason: snap.startWindowReason,
    });
    return snap;
  }

  getShiftStartEligibility(user = null, nowMs = this.now(), currentSlotOverride = null) {
    const currentSlot = currentSlotOverride || this.db.getRosterSlotAt(nowMs);
    if (!currentSlot || !currentSlot.userId) {
      return {
        allowed: false,
        missedDeadline: false,
        reason: `No Duty Engineer is assigned to the current shift slot (${currentSlot?.label || 'current slot'}) in the Weekly Roster.`,
        currentSlot,
      };
    }
    if (user && currentSlot.userId !== user.id) {
      return {
        allowed: false,
        missedDeadline: false,
        reason: `Only the Duty Engineer assigned to the current shift (${currentSlot.userName} @${currentSlot.username} for ${currentSlot.label}) can start or run this shift.`,
        currentSlot,
      };
    }
    const graceEndMs = currentSlot.slotStartMs + MISSED_START_GRACE_MS;
    if (nowMs <= graceEndMs) {
      return { allowed: true, missedDeadline: false, graceEndMs, reason: null, currentSlot };
    }

    const manualOverrideMs = currentSlot.manualOverrideAt ? Date.parse(currentSlot.manualOverrideAt) : NaN;
    if (Number.isFinite(manualOverrideMs) && manualOverrideMs > graceEndMs) {
      return { allowed: true, missedDeadline: false, graceEndMs, exception: 'admin_reassigned', reason: null, currentSlot };
    }
    if (this.db.hasServerRestartedExecutionInSlot(currentSlot.userId, currentSlot.slotStartMs, currentSlot.slotEndMs)) {
      return { allowed: true, missedDeadline: false, graceEndMs, exception: 'server_restarted', reason: null, currentSlot };
    }

    return {
      allowed: false,
      missedDeadline: true,
      graceEndMs,
      reason: `Shift start window closed at ${formatIstClock(graceEndMs)} IST. You did not take handover or start your shift within 5 minutes of ${formatIstClock(currentSlot.slotStartMs)} IST. An Admin must reassign this slot.`,
      currentSlot,
    };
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
    if (!user || !isOperationalEngineerRole(user.role)) {
      throw new Error('Only a Duty Engineer or Backup Engineer can start or accept a shift.');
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

  _assertCurrentRosterEngineer(user, nowMs = Date.now()) {
    const elig = this.getShiftStartEligibility(user, nowMs);
    if (!elig.allowed) {
      throw new Error(elig.reason);
    }
    return elig.currentSlot;
  }

  /**
   * Starts a shift aligned to the current Weekly Roster boundary (12:00 PM, 8:00 PM, 4:00 AM IST).
   * Enforces strict single-runner mutual exclusion and roster assignment.
   */
  startShift(user, options = {}) {
    if (this.activeSession) {
      throw new Error(`Automation is already running under ${this.activeSession.dutyEngineer.name} (${this.activeSession.dutyEngineer.username})`);
    }
    const readyUser = this._validateEngineerReadiness(user);
    user = readyUser;

    const now = options.nowMs || this.now();
    const currentSlot = this._assertCurrentRosterEngineer(user, now);
    const nextSlot = this.db.getNextRosterSlotAt(now);

    const endTime = options.endTime || currentSlot.slotEndMs;
    const overlapStartTime = endTime - HANDOVER_WINDOW_MS;
    const durationHours = Number(((endTime - now) / 3600000).toFixed(2));

    // Clear any missed-shift-start grace timer/alarm & stale handover notice when shift starts
    this.clearMissedStartTimer();
    const currentBroadcast = broadcaster.getStatus();
    if (currentBroadcast.alarmActive && !this.activeSession) {
      stopAlarm();
      resolvePhoneAlarms(user.name).catch(() => {});
    }
    this.handoverNotifications.delete(user.id);

    return this._beginRunningSession(user, {
      ...options,
      mode: 'roster_slot',
      durationHours,
      endTime,
      overlapStartTime,
      startedAt: now,
      currentSlot,
      nextSlot,
    });
  }

  _beginRunningSession(user, options = {}) {
    const now = options.startedAt || Date.now();
    const currentSlot = options.currentSlot || this.db.getRosterSlotAt(now);
    const nextSlot = options.nextSlot || this.db.getNextRosterSlotAt(now);
    const endTime = options.endTime || currentSlot.slotEndMs;
    const overlapStartTime = options.overlapStartTime !== undefined
      ? options.overlapStartTime
      : (endTime - HANDOVER_WINDOW_MS);
    const durationHours = options.durationHours || Number(((endTime - now) / 3600000).toFixed(2));
    const handoverWindowActive = now >= overlapStartTime && now < endTime;

    const selection = this._resolveSelectionForStart(options);
    const monitoredEmails = selection.clients.map((c) => c.config?.monitoredEmail).filter(Boolean);
    const portalEmails = selection.clients.map((c) => c.config?.portalLoginEmail).filter(Boolean);
    const executionId = this.db.recordShiftStart(user.id, options.shiftId || null, new Date(now).toISOString(), {
      selectedClients: selection.clientIds,
      plannedEndAt: new Date(endTime).toISOString(),
    });
    this.db.logAudit(user.id, 'SHIFT_START', `Shift started by ${user.name} (slot=${currentSlot.label}, clients=${selection.clientNames.join(',')})`);

    this.activeSession = {
      executionId,
      mode: options.mode || 'roster_slot',
      dutyEngineer: { id: user.id, username: user.username, name: user.name },
      startedAt: now,
      endTime,
      durationHours,
      overlapStartTime,
      handoverWindowActive,
      selectedClients: selection.clientIds,
    };
    this.pendingHandover = null;

    const logPath = this.logStore.openShiftLog({
      dutyEngineer: this.activeSession.dutyEngineer,
      startedAt: now,
      plannedEndAt: endTime,
      executionId,
      selectedClients: selection.clientNames,
      monitoredEmails,
      portalEmails,
    });
    if (logPath) this.db.updateShiftLogPath(executionId, logPath);

    logger.section(`SHIFT STARTED BY ${user.name.toUpperCase()}`);
    logger.info(`Duty Engineer : ${user.name} (@${user.username})`);
    logger.info(`Roster Slot   : ${currentSlot.label}`);
    logger.info(`Clients       : ${selection.clientNames.join(', ')}`);
    logger.info(`Shift Ends At : ${formatIstClock(endTime)} IST`);
    logger.info(`Handover Opens: ${formatIstClock(overlapStartTime)} IST (5-minute window before shift end)`);

    broadcaster.updateStatus({
      state: handoverWindowActive ? 'HANDOVER' : 'RUNNING',
      activeEngineer: this.activeSession.dutyEngineer,
      shiftId: options.shiftId || null,
      startTime: now,
      endTime,
      nextHandoverTime: overlapStartTime,
      handoverWindowActive,
      pendingHandover: null,
      selectedClients: selection.clientIds,
      currentRosterEngineerId: currentSlot?.userId || null,
      nextRosterEngineerId: nextSlot?.userId || null,
      startWindowClosed: false,
      startWindowReason: null,
      alarmActive: false,
      alarmType: null,
      alarmReason: null,
      alarmTargetUserId: null,
    });

    this.scheduleHandoverTimers(now);
    this.logOncallReadiness(user);

    if (this.onStartAutomation) {
      try {
        this.onStartAutomation({
          endTime,
          dutyEngineer: this.activeSession.dutyEngineer,
          selectedClients: selection.clientIds,
          preserveHourlyBuckets: Boolean(options.preserveHourlyBuckets),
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

  scheduleHandoverTimers(nowMs = Date.now()) {
    this.clearShiftTimers();
    if (!this.activeSession) return;

    const overlapDelay = Math.max(0, this.activeSession.overlapStartTime - nowMs);
    const endDelay = Math.max(0, this.activeSession.endTime - nowMs);

    // Timer 1: Open the 5-minute handover window (11:55, 19:55, 03:55 IST)
    this.overlapWindowTimer = setTimeout(() => {
      if (!this.activeSession) return;
      this.activeSession.handoverWindowActive = true;
      const minsLeft = Math.max(1, Math.round((this.activeSession.endTime - Date.now()) / 60000));
      const endClockIst = formatIstClock(this.activeSession.endTime);
      const nextSlot = this.db.getNextRosterSlotAt(this.activeSession.overlapStartTime + 1000);

      logger.section('⏰ HANDOVER WINDOW OPEN (5 MIN REMAINING)');
      logger.warn(`Current shift for ${this.activeSession.dutyEngineer.name} ends at ${endClockIst} IST (in ~${minsLeft} min).`);
      if (nextSlot?.userId) {
        logger.info(`Next roster-assigned engineer: ${nextSlot.userName} (@${nextSlot.username}).`);
      } else {
        logger.warn('Next roster slot is currently unassigned.');
      }

      broadcaster.updateStatus({
        state: 'HANDOVER',
        handoverWindowActive: true,
        nextRosterEngineerId: nextSlot?.userId || null,
      });
      broadcaster.broadcast('handover_window_opened', {
        dutyEngineer: this.activeSession.dutyEngineer,
        nextEngineer: nextSlot?.userId
          ? { id: nextSlot.userId, username: nextSlot.username, name: nextSlot.userName }
          : null,
        endTime: this.activeSession.endTime,
        minutesRemaining: minsLeft,
        endClockIst,
      });
    }, overlapDelay);
    if (this.overlapWindowTimer.unref) this.overlapWindowTimer.unref();

    // Timer 2: At 12:00 / 20:00 / 04:00 IST, if handover wasn't accepted -> clean auto-stop + 5-min grace check
    this.handoverTimer = setTimeout(() => {
      if (!this.activeSession) return;
      this.autoStopAtSlotBoundary();
    }, endDelay);
    if (this.handoverTimer.unref) this.handoverTimer.unref();
  }

  /**
   * Cleanly stops automation at shift boundary (12:00 PM / 8:00 PM / 4:00 AM IST)
   * without triggering an alarm, so the next assigned Duty Engineer can press Start Shift.
   * Schedules a 5-minute grace check (12:05 / 20:05 / 04:05 IST) to ring buzzer + OnCall
   * if the next assigned engineer still hasn't started.
   */
  async autoStopAtSlotBoundary() {
    this.clearShiftTimers();
    if (!this.activeSession) return;

    const outgoing = this.activeSession.dutyEngineer;
    const boundaryMs = this.activeSession.endTime;
    const endClockIst = formatIstClock(boundaryMs);
    const executionId = this.activeSession.executionId;
    const stopMessage = `Shift boundary reached (${endClockIst} IST) — automation automatically stopped for next shift.`;

    logger.section(`SHIFT BOUNDARY (${endClockIst} IST) — AUTO-STOPPING`);
    logger.info(`${stopMessage} Outgoing engineer: ${outgoing.name} (@${outgoing.username}).`);

    this.logStore.closeShiftLog(Date.now(), stopMessage);
    this.db.recordShiftComplete(executionId);
    this.db.logAudit(outgoing.id, 'SHIFT_BOUNDARY_STOP', stopMessage);

    this.activeSession = null;
    this.pendingHandover = null;
    this.handoverNotifications.delete(outgoing.id);

    stopAlarm();
    if (this.onStopAutomation) {
      try {
        await this.onStopAutomation();
      } catch (_) {}
    }

    const newSlot = this.db.getRosterSlotAt(boundaryMs + 1000);
    const upcomingSlot = this.db.getNextRosterSlotAt(boundaryMs + 1000);

    broadcaster.updateStatus({
      state: 'IDLE',
      activeEngineer: null,
      shiftId: null,
      startTime: null,
      endTime: null,
      nextHandoverTime: null,
      handoverWindowActive: false,
      pendingHandover: null,
      selectedClients: [],
      currentRosterEngineerId: newSlot?.userId || null,
      nextRosterEngineerId: upcomingSlot?.userId || null,
      startWindowClosed: false,
      startWindowReason: null,
      alarmActive: false,
      alarmType: null,
      alarmReason: null,
      alarmTargetUserId: null,
    });

    broadcaster.broadcast('shift_boundary_stopped', {
      previousEngineer: outgoing,
      boundaryIst: endClockIst,
      nextEngineer: newSlot?.userId
        ? { id: newSlot.userId, username: newSlot.username, name: newSlot.userName }
        : null,
    });

    // Schedule 5-minute grace check at 12:05 / 20:05 / 04:05 IST
    this.clearMissedStartTimer();
    if (newSlot?.userId) {
      const graceAtMs = boundaryMs + MISSED_START_GRACE_MS;
      const graceDelay = Math.max(0, graceAtMs - Date.now());
      this.missedStartTimer = setTimeout(() => {
        this.missedStartTimer = null;
        this.triggerMissedShiftStartAlarm(boundaryMs + 1000);
      }, graceDelay);
      if (this.missedStartTimer.unref) this.missedStartTimer.unref();
    }
  }

  /**
   * Fires at +5 minutes past boundary (12:05, 20:05, 04:05 IST) if no handover occurred
   * and the assigned Duty Engineer for the new slot has not pressed Start Shift.
   */
  async triggerMissedShiftStartAlarm(slotLookupMs = Date.now()) {
    if (this.activeSession) return false;
    const currentSlot = this.db.getRosterSlotAt(slotLookupMs);
    if (!currentSlot || !currentSlot.userId) return false;

    const nextSlot = this.db.getNextRosterSlotAt(slotLookupMs);
    const reason = `MISSED SHIFT START: ${currentSlot.userName} (@${currentSlot.username}) has not started the ${currentSlot.label} shift within 5 minutes of boundary.`;

    logger.alarm(`🚨 ${reason}`);
    this.db.logAudit(currentSlot.userId, 'MISSED_SHIFT_START', reason);

    const nextStatus = broadcaster.getStatus();
    const nextAlarmCount = (nextStatus.alarmCount || 0) + 1;
    const nextAlarmSeq = (nextStatus.alarmSequence || 0) + 1;
    const snap = this.getRosterSnapshot(slotLookupMs);
    broadcaster.updateStatus({
      state: 'IDLE',
      activeEngineer: null,
      currentRosterEngineerId: currentSlot.userId,
      nextRosterEngineerId: nextSlot?.userId || null,
      startWindowClosed: snap.startWindowClosed,
      startWindowReason: snap.startWindowReason,
      alarmActive: true,
      alarmType: 'incident',
      alarmSequence: nextAlarmSeq,
      alarmReason: reason,
      alarmTargetUserId: currentSlot.userId,
      alarmCount: nextAlarmCount,
    });

    await sendPhoneAlarm(
      `🚨 ${reason}`,
      '🚨 MISSED SHIFT START — WAKE UP!',
      { userId: currentSlot.userId }
    ).catch(() => {});
    return true;
  }

  _validateHandoverWindowAndRoster(nowMs = Date.now()) {
    if (!this.activeSession) {
      throw new Error('No active shift is currently running to handover.');
    }
    if (nowMs < this.activeSession.overlapStartTime || nowMs >= this.activeSession.endTime) {
      const openIst = formatIstClock(this.activeSession.overlapStartTime);
      const endIst = formatIstClock(this.activeSession.endTime);
      throw new Error(
        `Handover is only allowed during the 5-minute handover window (${openIst} – ${endIst} IST).`
      );
    }
    const currentSlot = this.db.getRosterSlotAt(nowMs);
    if (!currentSlot?.userId || currentSlot.userId !== this.activeSession.dutyEngineer.id) {
      throw new Error('Only the Duty Engineer assigned to the current shift slot in the Weekly Roster can participate in handover.');
    }
    const nextSlot = this.db.getNextRosterSlotAt(nowMs);
    if (!nextSlot?.userId) {
      throw new Error('No Duty Engineer is assigned to the next shift slot in the Weekly Roster.');
    }
    return { currentSlot, nextSlot };
  }

  /**
   * Phase 1 of Handover: Active roster-assigned Duty Engineer A requests handover
   * to the next roster-assigned Duty Engineer B during the 5-minute window.
   */
  requestHandover(fromUser, toUser, options = {}) {
    if (!this.activeSession) {
      throw new Error('No active shift is currently running to handover.');
    }
    if (!fromUser || !isOperationalEngineerRole(fromUser.role) || this.activeSession.dutyEngineer.id !== fromUser.id) {
      throw new Error(`Only the active Duty Engineer (${this.activeSession.dutyEngineer.name}) can request a handover.`);
    }
    if (!toUser || !isOperationalEngineerRole(toUser.role)) {
      throw new Error('Handover target must be an active Duty Engineer or Backup Engineer.');
    }
    if (this.activeSession.dutyEngineer.id === toUser.id) {
      throw new Error(`Cannot handover shift: ${toUser.name} is already the active duty engineer.`);
    }

    const now = options.nowMs || this.now();
    const { nextSlot } = this._validateHandoverWindowAndRoster(now);
    if (toUser.id !== nextSlot.userId) {
      throw new Error(
        `Handover can only be requested to the next roster-assigned Duty Engineer: ${nextSlot.userName} (@${nextSlot.username}).`
      );
    }

    const durationHours = Number(((nextSlot.slotEndMs - now) / 3600000).toFixed(2));
    this.pendingHandover = {
      id: `ho_${now}`,
      fromUser: { ...this.activeSession.dutyEngineer },
      toUser: { id: toUser.id, username: toUser.username, name: toUser.name },
      requestedBy: { id: fromUser.id, username: fromUser.username, name: fromUser.name },
      mode: 'roster_slot',
      durationHours,
      nextSlotEndMs: nextSlot.slotEndMs,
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
      nextRosterEngineerId: nextSlot.userId,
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
    if (!isFrom && !isTo) {
      throw new Error('Only the active engineer or target incoming engineer can cancel or decline this handover request.');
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
      const now = Date.now();
      this.handoverNotifications.set(prev.fromUser.id, {
        id: `ho_dec_${now}`,
        type: 'warning',
        title: 'Handover Request Declined',
        message: `${prev.toUser.name} (@${prev.toUser.username}) declined the handover request. Your automation is still running.`,
        previousEngineer: prev.fromUser,
        targetEngineer: prev.toUser,
        timestamp: now,
        expiresAt: now + HANDOVER_NOTIF_TTL_MS,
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
   * Phase 2 of Handover: Next roster-assigned Duty Engineer B accepts the handover
   * during the 5-minute window. Stops automation on A's side, starts on B's side
   * aligned to the upcoming roster slot's end time, and notifies ONLY A and B.
   */
  async acceptHandover(acceptingUser, options = {}) {
    if (!this.activeSession) {
      throw new Error('No active shift is currently running to accept handover for.');
    }
    const readyUser = this._validateEngineerReadiness(acceptingUser);
    acceptingUser = readyUser;

    const now = options.nowMs || this.now();
    const { nextSlot } = this._validateHandoverWindowAndRoster(now);

    if (acceptingUser.id !== nextSlot.userId) {
      throw new Error(
        `Only the Duty Engineer assigned to the next shift (${nextSlot.userName} @${nextSlot.username}) can accept this handover.`
      );
    }
    if (this.pendingHandover && this.pendingHandover.toUser.id !== acceptingUser.id) {
      throw new Error(`This handover request is assigned to ${this.pendingHandover.toUser.name} (@${this.pendingHandover.toUser.username}).`);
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
    const targetUser = { id: acceptingUser.id, username: acceptingUser.username, name: acceptingUser.name };
    const wasRequested = Boolean(this.pendingHandover && this.pendingHandover.toUser.id === acceptingUser.id);
    const shiftId = (this.pendingHandover && this.pendingHandover.shiftId) || null;

    // 1. Stop automation on Engineer A's side
    this.clearShiftTimers();
    this.clearMissedStartTimer();
    this.pendingHandover = null;

    logger.section('HANDOVER ACCEPTED — TRANSFERRING AUTOMATION');
    logger.info(`${targetUser.name} ${wasRequested ? 'accepted handover from' : 'self-claimed handover from'} ${previousEngineer.name}. Stopping automation on ${previousEngineer.name}'s side...`);

    if (this.onStopAutomation) {
      try {
        await this.onStopAutomation();
      } catch (err) {
        logger.warn(`Error stopping previous automation worker during handover: ${err.message}`);
      }
    }

    this.logStore.closeShiftLog(Date.now(), `Handed over to ${targetUser.name} (@${targetUser.username})`);

    // 2. Mark previous shift completed in DB & record audit trail (including explicit notice if outgoing didn't initiate)
    this.db.recordShiftHandover(previousExecutionId, targetUser.id);
    if (!wasRequested) {
      this.db.logAudit(
        previousEngineer.id,
        'HANDOVER_NOT_GIVEN',
        `${previousEngineer.name} (@${previousEngineer.username}) did not give handover to incoming engineer ${targetUser.name} (@${targetUser.username}); ${targetUser.name} took handover directly.`
      );
      this.db.logAudit(
        targetUser.id,
        'HANDOVER_SELF_CLAIMED',
        `${targetUser.name} (@${targetUser.username}) self-claimed shift handover because ${previousEngineer.name} (@${previousEngineer.username}) did not give handover.`
      );
    } else {
      this.db.logAudit(
        targetUser.id,
        'HANDOVER_ACCEPTED',
        `Handover accepted by ${targetUser.name}; automation stopped for ${previousEngineer.name} and started for ${targetUser.name}`
      );
    }

    // 3. Start new shift session under Engineer B aligned to the upcoming slot's end time
    const startedAt = options.nowMs || this.now();
    const newEndTime = options.endTime || nextSlot.slotEndMs;
    const newOverlapStart = newEndTime - HANDOVER_WINDOW_MS;
    const afterNextSlot = this.db.getNextRosterSlotAt(nextSlot.slotStartMs + 1000);

    const newExecutionId = this.db.recordShiftStart(targetUser.id, shiftId, new Date(startedAt).toISOString(), {
      selectedClients: selection.clientIds,
      plannedEndAt: new Date(newEndTime).toISOString(),
    });

    this.activeSession = {
      executionId: newExecutionId,
      mode: 'roster_slot',
      dutyEngineer: targetUser,
      startedAt,
      endTime: newEndTime,
      durationHours: Number(((newEndTime - startedAt) / 3600000).toFixed(2)),
      overlapStartTime: newOverlapStart,
      handoverWindowActive: false,
      selectedClients: selection.clientIds,
    };

    const newLogPath = this.logStore.openShiftLog({
      dutyEngineer: this.activeSession.dutyEngineer,
      startedAt,
      plannedEndAt: newEndTime,
      executionId: newExecutionId,
      selectedClients: selection.clientNames,
      monitoredEmails,
      portalEmails,
    });
    if (newLogPath) this.db.updateShiftLogPath(newExecutionId, newLogPath);

    logger.section('HANDOVER COMPLETE — SHIFT TRANSFERRED');
    logger.success(`Control successfully transferred from ${previousEngineer.name} to ${targetUser.name}`);
    logger.info(`Automation stopped on ${previousEngineer.name}'s side and started on ${targetUser.name}'s side.`);
    logger.info(`New active Duty Engineer: ${targetUser.name} (@${targetUser.username})`);
    logger.info(`Next handover window at: ${formatIstClock(newOverlapStart)} IST`);

    // Store Handover Successful notifications strictly for Engineer A and Engineer B
    const notifId = `ho_ok_${startedAt}`;
    const expiresAt = Date.now() + HANDOVER_NOTIF_TTL_MS;
    this.handoverNotifications.set(previousEngineer.id, {
      id: notifId,
      type: wasRequested ? 'success' : 'warning',
      title: wasRequested ? 'Handover Successful' : 'Handover Taken Over',
      message: wasRequested
        ? `${targetUser.name} (@${targetUser.username}) accepted the handover. Automation has been stopped on your side and started under ${targetUser.name}.`
        : `${targetUser.name} (@${targetUser.username}) took the handover directly because you did not send a handover request. Automation has been stopped on your side.`,
      previousEngineer,
      activeEngineer: targetUser,
      selfClaimed: !wasRequested,
      timestamp: startedAt,
      expiresAt,
    });
    this.handoverNotifications.set(targetUser.id, {
      id: notifId,
      type: 'success',
      title: wasRequested ? 'Handover Successful' : 'Handover Self-Claimed',
      message: wasRequested
        ? `You accepted the handover from ${previousEngineer.name} (@${previousEngineer.username}). Automation has been stopped on ${previousEngineer.name}'s side and is now running under your control.`
        : `You took handover directly from ${previousEngineer.name} (@${previousEngineer.username}) because they did not send a handover request. Automation has been stopped on their side and is now running under your control.`,
      previousEngineer,
      activeEngineer: targetUser,
      selfClaimed: !wasRequested,
      timestamp: startedAt,
      expiresAt,
    });

    this.scheduleHandoverTimers(startedAt);

    broadcaster.updateStatus({
      state: 'RUNNING',
      activeEngineer: this.activeSession.dutyEngineer,
      shiftId,
      startTime: startedAt,
      endTime: newEndTime,
      nextHandoverTime: newOverlapStart,
      handoverWindowActive: false,
      pendingHandover: null,
      selectedClients: selection.clientIds,
      currentRosterEngineerId: nextSlot.userId,
      nextRosterEngineerId: afterNextSlot?.userId || null,
      startWindowClosed: false,
      startWindowReason: null,
      alarmActive: false,
      alarmType: null,
      alarmReason: null,
      alarmTargetUserId: null,
    });

    broadcaster.broadcast('handover_complete', {
      id: notifId,
      previousEngineer,
      activeEngineer: this.activeSession.dutyEngineer,
      selfClaimed: !wasRequested,
      newEndTime,
      completedAt: startedAt,
    });

    // 4. Start automation on Engineer B's side
    this.logOncallReadiness(targetUser);
    if (this.onStartAutomation) {
      try {
        this.onStartAutomation({
          endTime: newEndTime,
          dutyEngineer: this.activeSession.dutyEngineer,
          selectedClients: selection.clientIds,
          preserveHourlyBuckets: true,
        });
      } catch (err) {
        logger.error(`Error starting automation worker for incoming engineer ${targetUser.name}: ${err.message}`);
      }
    }

    return { ...this.activeSession, selfClaimed: !wasRequested };
  }

  /**
   * Stops the active automation shift manually (Duty Engineer).
   */
  async stopShift(user, reason = 'Manually stopped by operator') {
    if (!this.activeSession) return;

    const executionId = this.activeSession.executionId;
    this.db.recordShiftHalt(executionId, reason);
    this.db.logAudit(user.id, 'SHIFT_STOP', `${reason} by ${user.name}`);

    logger.warn(`Shift stopped by ${user.name}: ${reason}`);
    this.logStore.closeShiftLog(Date.now(), `Stopped by ${user.name}: ${reason}`);

    this.activeSession = null;
    this.pendingHandover = null;
    this.clearShiftTimers();
    this.clearMissedStartTimer();

    const snap = this.getRosterSnapshot(this.now());
    broadcaster.updateStatus({
      state: 'IDLE',
      activeEngineer: null,
      shiftId: null,
      startTime: null,
      endTime: null,
      nextHandoverTime: null,
      handoverWindowActive: false,
      pendingHandover: null,
      selectedClients: [],
      currentRosterEngineerId: snap.currentRosterEngineerId,
      nextRosterEngineerId: snap.nextRosterEngineerId,
      startWindowClosed: snap.startWindowClosed,
      startWindowReason: snap.startWindowReason,
      alarmActive: false,
      alarmType: null,
      alarmReason: null,
      alarmTargetUserId: null,
    });

    if (this.onStopAutomation) {
      try {
        await this.onStopAutomation();
      } catch (_) {}
    }
  }

  async handleAdminSlotReassignment({ shiftDate, startTime, newUser = null, reason = '', actor = null, nowMs = this.now() } = {}) {
    const currentSlot = this.db.getRosterSlotAt(nowMs);
    const isCurrentSlot = Boolean(currentSlot && currentSlot.shiftDate === shiftDate && currentSlot.startTime === startTime);

    if (isCurrentSlot) {
      const targetName = newUser ? `${newUser.name} (@${newUser.username})` : 'Unassigned';
      const cleanReason = String(reason || '').trim();
      if (this.activeSession && this.activeSession.dutyEngineer.id !== (newUser ? newUser.id : null)) {
        const prevId = this.activeSession.dutyEngineer.id;
        const stopReason = `Shift reassigned by Admin to ${targetName}${cleanReason ? ` (${cleanReason})` : ''}`;
        this.handoverNotifications.delete(prevId);
        await this.stopShift(actor || this.activeSession.dutyEngineer, stopReason);
      } else if (!this.activeSession) {
        this.clearMissedStartTimer();
        const st = broadcaster.getStatus();
        if (st.alarmActive) {
          stopAlarm();
          resolvePhoneAlarms(actor?.name || 'Admin').catch(() => {});
        }
      }
    }

    return this.syncRosterToStatus(nowMs);
  }

  /**
   * Resumes a running shift automatically ONLY when Watch Desk was restarted via `patch.sh`
   * (indicated by the one-shot `.patch-resume` marker), appending to the existing shift log.
   */
  resumeFromPatchUpdate({ patchMarkerPath = getPatchResumeMarkerPath(this.db?.dbPath), nowMs = this.now() } = {}) {
    if (!patchMarkerPath || !fs.existsSync(patchMarkerPath)) {
      return { resumed: false, reason: 'no_marker' };
    }

    let patchVersion = '';
    try { patchVersion = fs.readFileSync(patchMarkerPath, 'utf8').trim(); } catch (_) {}
    try { fs.rmSync(patchMarkerPath, { force: true }); } catch (_) {}

    const row = this.db.getLatestRunningShiftExecution();
    if (!row) {
      this.db.haltStaleRunningExecutions(null, 'Server restarted');
      this.syncRosterToStatus(nowMs);
      return { resumed: false, reason: 'no_running_shift' };
    }

    this.db.haltStaleRunningExecutions(row.id, 'Server restarted');

    const plannedEndMs = row.planned_end_at ? Date.parse(row.planned_end_at) : NaN;
    const currentSlot = this.db.getRosterSlotAt(nowMs);
    const effectiveEndMs = Number.isFinite(plannedEndMs) ? plannedEndMs : currentSlot?.slotEndMs;
    const user = this.db.getUserById(row.duty_engineer_id);

    if (!user || !user.active || !isOperationalEngineerRole(user.role)) {
      this.db.recordShiftHalt(row.id, 'Patch restart: engineer unavailable');
      this.syncRosterToStatus(nowMs);
      return { resumed: false, reason: 'engineer_unavailable' };
    }
    if (!Number.isFinite(effectiveEndMs) || nowMs >= effectiveEndMs) {
      this.db.recordShiftComplete(row.id);
      this.syncRosterToStatus(nowMs);
      return { resumed: false, reason: 'shift_ended' };
    }
    if (!currentSlot || currentSlot.userId !== user.id) {
      this.db.recordShiftHalt(row.id, 'Patch restart: roster reassigned');
      this.syncRosterToStatus(nowMs);
      return { resumed: false, reason: 'roster_changed' };
    }

    try {
      this._validateEngineerReadiness(user);
    } catch (err) {
      this.db.recordShiftHalt(row.id, `Patch restart: ${err.message}`);
      this.syncRosterToStatus(nowMs);
      return { resumed: false, reason: 'not_ready' };
    }

    let parsedClients;
    try {
      parsedClients = row.selected_clients ? JSON.parse(row.selected_clients) : undefined;
    } catch (_) {
      parsedClients = undefined;
    }
    let selection;
    try {
      selection = this._resolveSelectionForStart({ selectedClients: parsedClients });
    } catch (err) {
      this.db.recordShiftHalt(row.id, `Patch restart: ${err.message}`);
      this.syncRosterToStatus(nowMs);
      return { resumed: false, reason: 'invalid_clients' };
    }

    const startedAt = Date.parse(row.started_at) || nowMs;
    const overlapStartTime = effectiveEndMs - HANDOVER_WINDOW_MS;
    const handoverWindowActive = nowMs >= overlapStartTime && nowMs < effectiveEndMs;
    const nextSlot = this.db.getNextRosterSlotAt(nowMs);
    const monitoredEmails = selection.clients.map((c) => c.config?.monitoredEmail).filter(Boolean);
    const portalEmails = selection.clients.map((c) => c.config?.portalLoginEmail).filter(Boolean);

    this.activeSession = {
      executionId: row.id,
      mode: 'roster_slot',
      dutyEngineer: { id: user.id, username: user.username, name: user.name },
      startedAt,
      endTime: effectiveEndMs,
      durationHours: Number(((effectiveEndMs - startedAt) / 3600000).toFixed(2)),
      overlapStartTime,
      handoverWindowActive,
      selectedClients: selection.clientIds,
    };
    this.pendingHandover = null;

    const resumedLogPath = this.logStore.resumeShiftLog({
      filePath: row.log_file_path,
      dutyEngineer: this.activeSession.dutyEngineer,
      startedAt,
      plannedEndAt: effectiveEndMs,
      executionId: row.id,
      selectedClients: selection.clientNames,
      monitoredEmails,
      portalEmails,
      patchVersion,
    });
    if (resumedLogPath && resumedLogPath !== row.log_file_path) {
      this.db.updateShiftLogPath(row.id, resumedLogPath);
    }

    this.db.logAudit(
      user.id,
      'SHIFT_RESUMED_AFTER_PATCH',
      `Shift auto-resumed for ${user.name} after patch update${patchVersion ? ` (${patchVersion})` : ''}`
    );

    logger.section(`SHIFT AUTO-RESUMED AFTER PATCH (${user.name.toUpperCase()})`);
    logger.info(`Duty Engineer : ${user.name} (@${user.username})`);
    logger.info(`Roster Slot   : ${currentSlot.label}`);
    logger.info(`Clients       : ${selection.clientNames.join(', ')}`);
    logger.info(`Shift Ends At : ${formatIstClock(effectiveEndMs)} IST`);

    broadcaster.updateStatus({
      state: handoverWindowActive ? 'HANDOVER' : 'RUNNING',
      activeEngineer: this.activeSession.dutyEngineer,
      shiftId: row.shift_id || null,
      startTime: startedAt,
      endTime: effectiveEndMs,
      nextHandoverTime: overlapStartTime,
      handoverWindowActive,
      pendingHandover: null,
      selectedClients: selection.clientIds,
      currentRosterEngineerId: currentSlot.userId,
      nextRosterEngineerId: nextSlot?.userId || null,
      startWindowClosed: false,
      startWindowReason: null,
      alarmActive: false,
      alarmType: null,
      alarmReason: null,
      alarmTargetUserId: null,
    });

    this.scheduleHandoverTimers(nowMs);
    this.logOncallReadiness(user);

    if (this.onStartAutomation) {
      try {
        this.onStartAutomation({
          endTime: effectiveEndMs,
          dutyEngineer: this.activeSession.dutyEngineer,
          selectedClients: selection.clientIds,
          preserveHourlyBuckets: false,
        });
      } catch (err) {
        logger.error(`Error resuming automation worker after patch: ${err.message}`);
      }
    }

    return { resumed: true, session: this.getActiveSession() };
  }

  clearMissedStartTimer() {
    if (this.missedStartTimer) {
      clearTimeout(this.missedStartTimer);
      this.missedStartTimer = null;
    }
  }

  clearShiftTimers() {
    if (this.overlapWindowTimer) {
      clearTimeout(this.overlapWindowTimer);
      this.overlapWindowTimer = null;
    }
    if (this.handoverTimer) {
      clearTimeout(this.handoverTimer);
      this.handoverTimer = null;
    }
  }

  clearTimers() {
    this.clearShiftTimers();
    this.clearMissedStartTimer();
  }
}

let instance = null;
function getHandoverManager(db, logStore) {
  if (!instance || db) {
    instance = new HandoverManager(db, logStore);
  }
  return instance;
}

module.exports = {
  HandoverManager,
  getHandoverManager,
  HANDOVER_WINDOW_MS,
  MISSED_START_GRACE_MS,
};