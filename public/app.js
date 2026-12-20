'use strict';

// ── State ────────────────────────────────────────────────────────────────────
let currentUser = null;
let authToken = localStorage.getItem('incident_auth_token');
let eventSource = null;
let autoScroll = true;
let isAudioPlaying = false;
let latestStatus = null;
let shownIncomingHandoverId = null;
let shownResultNotifId = null;
let shownOverlapPromptKey = null;
let originalSettings = null;
let currentSettings = null;
let currentWeekOffset = 0;
let isRosterEditMode = false;
let currentRosterData = null;
let activeEditingSlot = null;
let cachedActiveEngineers = [];
const cachedUsersById = new Map();
const framesByTarget = new Map();
let shiftTargetPicker = null;
let handoverTargetPicker = null;
let adminAutoRefreshTimer = null;
let adminAutoRefreshPaused = false;
let adminAutoRefreshInFlight = false;

function updateSettingsVersionBadge(versionInfo) {
  const el = document.getElementById('settingsVersionBadge');
  if (!el || !versionInfo) return;
  const label = versionInfo.label || (versionInfo.version ? `v${versionInfo.version}${versionInfo.patchNumber ? ` (Patch #${versionInfo.patchNumber})` : ''}` : null);
  if (label) el.textContent = label;
}

const alarmAudio = document.getElementById('alarmAudio');
if (alarmAudio) alarmAudio.volume = 0.45;

function clampAlarmVolume(val, fallback = 45) {
  const n = parseInt(val, 10);
  if (isNaN(n)) return fallback;
  return Math.min(100, Math.max(15, n));
}

function getMyAlarmVolume() {
  return clampAlarmVolume(currentUser?.alarmVolumePercent, 45);
}

function syncBuzzerVolumeUi(vol) {
  const v = clampAlarmVolume(vol, 45);
  const gainVal = v / 100;
  if (alarmAudio) alarmAudio.volume = gainVal;
  if (alarmGainNode && audioCtx) {
    try { alarmGainNode.gain.setValueAtTime(gainVal, audioCtx.currentTime); } catch (_) {}
  }
  const slider = document.getElementById('engineerVolumeSlider');
  const readout = document.getElementById('engineerVolumeReadout');
  const headerTag = document.getElementById('headerVolTag');
  const metricTag = document.getElementById('metricBuzzerTag');
  const metricSub = document.getElementById('metricBuzzerSub');
  const enableBtn = document.getElementById('enableAudioBtn');
  if (slider) slider.value = v;
  if (readout) readout.textContent = `${v}%`;
  if (headerTag) headerTag.textContent = `${v}%`;
  if (metricTag) metricTag.textContent = `Buzzer ${v}%`;
  if (metricSub) metricSub.textContent = `Calibrated at ${v}% personal volume`;
  if (enableBtn) enableBtn.title = `Arm & test audio buzzer at ${v}% volume`;
  const audioBadge = document.getElementById('engSettingAudioBadge');
  if (audioBadge) audioBadge.textContent = `${v}% • ${isSoundArmed ? 'Armed' : 'Standby'}`;
}

// ── Clock ────────────────────────────────────────────────────────────────────
function updateClock() {
  const clockEl = document.getElementById('istClock');
  if (clockEl) {
    clockEl.textContent = new Date().toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
    }) + ' IST';
  }
}
setInterval(updateClock, 1000);
updateClock();

// ── API Fetch Helper ─────────────────────────────────────────────────────────
async function apiRequest(endpoint, method = 'GET', body = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  const res = await fetch(endpoint, {
    method,
    headers,
    body: body ? JSON.stringify(body) : null,
  });

  const data = await res.json().catch(() => ({}));
  const isCredentialEndpoint =
    endpoint === '/api/auth/login' ||
    endpoint === '/api/auth/forgot-password' ||
    endpoint === '/api/auth/totp/disable';

  if (!res.ok) {
    if (res.status === 401 && authToken && !isCredentialEndpoint) {
      handleLogout();
    }
    const err = new Error(data.error || `HTTP error ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/**
 * Shift start / handover accept: if the server's voice readiness check finds problems,
 * show them and retry only after an explicit "I understand, continue" (audited server-side).
 */
function confirmVoiceReadiness(readiness) {
  const modal = document.getElementById('voiceReadinessModal');
  const list = document.getElementById('voiceReadinessList');
  if (!modal || !list) return Promise.resolve(false);
  list.innerHTML = (readiness?.warnings || []).map((w) => `<li>${escapeHtml(w)}</li>`).join('');
  modal.classList.remove('hidden');
  return new Promise((resolve) => {
    const okBtn = document.getElementById('voiceReadinessContinueBtn');
    const cancelBtn = document.getElementById('voiceReadinessCancelBtn');
    const done = (ok) => {
      modal.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      resolve(ok);
    };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
  });
}

async function apiRequestWithVoiceReadiness(endpoint, body) {
  try {
    return await apiRequest(endpoint, 'POST', body);
  } catch (err) {
    if (err.data?.code !== 'VOICE_NOT_READY') throw err;
    if (!(await confirmVoiceReadiness(err.data.voiceReadiness))) return null;
    return apiRequest(endpoint, 'POST', { ...body, voiceOfflineAcknowledged: true });
  }
}

// ── Auth Handling ────────────────────────────────────────────────────────────
const DEFAULT_LOGIN_BTN_HTML = `
  <span>Authenticate & Enter Console</span>
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <polyline points="9 18 15 12 9 6"></polyline>
  </svg>
`;

function resetLoginTotpStep() {
  const totpGroup = document.getElementById('totpLoginGroup');
  const totpInput = document.getElementById('totpCode');
  const submitBtn = document.getElementById('loginSubmitBtn');
  if (totpGroup) totpGroup.classList.add('hidden');
  if (totpInput) totpInput.value = '';
  if (submitBtn) submitBtn.innerHTML = DEFAULT_LOGIN_BTN_HTML;
}

function resetLoginForm() {
  const form = document.getElementById('loginForm');
  if (form) form.reset();
  const userEl = document.getElementById('username');
  const passEl = document.getElementById('password');
  const errEl = document.getElementById('loginError');
  if (userEl) userEl.value = '';
  if (passEl) passEl.value = '';
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  resetLoginTotpStep();
}

async function initAuth() {
  if (!authToken) {
    showLoginModal();
    return;
  }

  try {
    const data = await apiRequest('/api/auth/me');
    currentUser = data.user;
    if (data.versionInfo) updateSettingsVersionBadge(data.versionInfo);
    onAuthenticated();
  } catch (_) {
    localStorage.removeItem('incident_auth_token');
    authToken = null;
    currentUser = null;
    showLoginModal();
  }
}

function showLoginModal() {
  resetLoginForm();
  document.getElementById('loginModal').classList.remove('hidden');
  document.getElementById('appContainer').classList.add('hidden');
  document.getElementById('username')?.focus();
}

function update2faHeaderButton() {
  if (!currentUser) return;
  const enabled = Boolean(currentUser.totpEnabled);
  const adminBadge = document.getElementById('adminSetting2faBadge');
  const engBadge = document.getElementById('engSetting2faBadge');
  if (adminBadge) {
    adminBadge.textContent = enabled ? 'Enabled' : 'Not Setup';
    adminBadge.className = `badge ${enabled ? 'badge-ok' : 'badge-idle'}`;
  }
  if (engBadge) {
    engBadge.textContent = enabled ? '2FA Armed' : 'Setup Pending';
    engBadge.className = `badge ${enabled ? 'badge-ok' : 'badge-warning'}`;
  }
}

function onAuthenticated() {
  document.getElementById('loginModal').classList.add('hidden');
  document.getElementById('appContainer').classList.remove('hidden');

  const displayName = (currentUser.name || currentUser.username || 'Operator').trim();
  const shortName = displayName.split(/\s+/)[0] || displayName;
  document.getElementById('headerUserName').textContent = shortName;
  document.getElementById('headerUserRole').textContent = currentUser.role;
  const railUser = document.querySelector('.rail-user');
  if (railUser) railUser.title = `${displayName} (${currentUser.role})`;

  const avatar = document.getElementById('userAvatar');
  if (avatar) avatar.textContent = displayName.charAt(0).toUpperCase();

  // Toggle admin-only vs engineer-only elements using .role-hidden so .hidden remains solely for state visibility
  document.querySelectorAll('.admin-only').forEach((el) => {
    el.classList.toggle('role-hidden', currentUser.role !== 'ADMIN');
  });

  document.querySelectorAll('.engineer-only').forEach((el) => {
    el.classList.toggle('role-hidden', currentUser.role === 'ADMIN');
  });

  // Always start conditional banners hidden until /api/status or SSE explicitly enables them
  ['handoverBanner', 'handoverResultBanner', 'alarmBanner', 'alarmAudioUnlockBtn', 'runningControls', 'otherEngineerRunningNotice'].forEach((id) => {
    document.getElementById(id)?.classList.add('hidden');
  });

  update2faHeaderButton();
  updateReadinessUI();

  if (currentUser.role === 'ADMIN') {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    switchTab('adminDashboardTab');
    startAdminAutoRefresh();
  } else {
    stopAdminAutoRefresh();
    syncBuzzerVolumeUi(getMyAlarmVolume());
    setAudioButtonUI(isAudioUnlocked && audioCtx?.state === 'running', getMyAlarmVolume());
    ensureAudioGraph();
    initTargetPickers();
    loadOperationalSettingsForEngineer();
    initEventStream();
    switchTab('liveTab');
    updateOncallHeaderButton();
    checkHandoverNotifications();
  }

  loadUsersForSelects();
  loadWeeklyShifts();
}

function updateReadinessUI() {
  const banner = document.getElementById('engineerReadinessBanner');
  if (!currentUser || currentUser.role !== 'DUTY_ENGINEER') {
    banner?.classList.add('hidden');
    return;
  }
  const has2fa = Boolean(currentUser.totpEnabled);
  const hasMs = Boolean(currentUser.microsoftConnected);

  const msBtn = document.getElementById('openMicrosoftConnectBtn');
  const msBtnText = document.getElementById('headerMsConnectText');
  const engMsBadge = document.getElementById('engSettingMsBadge');
  const msSubStatus = document.getElementById('msSubpageStatusText');
  const msSubEmail = document.getElementById('msSubpageEmailText');
  if (engMsBadge) {
    engMsBadge.textContent = hasMs ? 'Connected' : 'Connection Required';
    engMsBadge.className = `badge ${hasMs ? 'badge-ok' : 'badge-warning'}`;
  }
  if (msSubStatus) msSubStatus.textContent = hasMs ? 'Connected' : 'Not Connected';
  if (msSubEmail) msSubEmail.textContent = currentUser.microsoftEmail || '—';

  if (msBtn && msBtnText) {
    if (hasMs) {
      msBtnText.textContent = 'Reconnect / Manage Microsoft';
      msBtn.classList.add('btn-success');
      msBtn.classList.remove('btn-warning');
      msBtn.title = currentUser.microsoftEmail
        ? `Connected as ${currentUser.microsoftEmail}`
        : 'Microsoft Outlook & Teams connected';
    } else {
      msBtnText.textContent = 'Connect Microsoft';
      msBtn.classList.remove('btn-success');
      msBtn.classList.add('btn-warning');
      msBtn.title = 'Connect your personal Microsoft Outlook Web & Teams account';
    }
  }

  const badge2fa = document.getElementById('readiness2faBadge');
  const badgeMs = document.getElementById('readinessMsBadge');
  if (badge2fa) {
    badge2fa.textContent = has2fa ? '2FA: Ready' : '2FA: Required';
    badge2fa.classList.toggle('tag-ok', has2fa);
  }
  if (badgeMs) {
    badgeMs.textContent = hasMs
      ? `Microsoft: Connected${currentUser.microsoftEmail ? ` (${currentUser.microsoftEmail})` : ''}`
      : 'Microsoft: Connection Required';
    badgeMs.classList.toggle('tag-ok', hasMs);
  }
  if (banner) {
    banner.classList.toggle('hidden', has2fa && hasMs);
  }

  const handoverAlert = document.getElementById('handoverReadinessAlert');
  const handoverText = document.getElementById('handoverReadinessText');
  if (handoverAlert && handoverText) {
    const missing = [];
    if (!has2fa) missing.push('Microsoft Authenticator (2FA)');
    if (!hasMs) missing.push('Microsoft Outlook & Teams login');
    if (missing.length > 0) {
      handoverText.textContent = `Mandatory prerequisite missing: ${missing.join(' and ')}. Complete setup before accepting handover.`;
      handoverAlert.classList.remove('hidden');
    } else {
      handoverAlert.classList.add('hidden');
    }
  }
}

function updateOncallHeaderButton() {
  if (!currentUser || currentUser.role !== 'DUTY_ENGINEER') return;
  const armed = currentUser.phoneProvider === 'asterisk'
    ? Boolean(currentUser.voiceConfigured)
    : Boolean(currentUser.oncallConfigured || currentUser.oncallWebhookUrl);
  const badge = document.getElementById('engSettingOncallBadge');
  if (badge) {
    badge.textContent = armed ? 'Configured' : 'Not Set';
    badge.className = `badge ${armed ? 'badge-ok' : 'badge-warning'}`;
  }
}

function handleLogout() {
  stopAdminAutoRefresh();
  stopMicrosoftConnectPolling(true);
  localStorage.removeItem('incident_auth_token');
  authToken = null;
  currentUser = null;
  latestStatus = null;
  shownIncomingHandoverId = null;
  shownResultNotifId = null;
  shownOverlapPromptKey = null;
  originalSettings = null;
  currentSettings = null;
  currentWeekOffset = 0;
  isRosterEditMode = false;
  currentRosterData = null;
  activeEditingSlot = null;
  lastAcknowledgedAlarmSequence = 0;
  currentPlayingAlarmType = null;
  cachedActiveEngineers = [];
  cachedUsersById.clear();
  framesByTarget.clear();
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  stopBuzzer();
  clearClientDisconnectGuard();
  resetSoundButtonUI();
  ['handoverBanner', 'handoverResultBanner', 'alarmBanner', 'alarmAudioUnlockBtn'].forEach((id) => {
    document.getElementById(id)?.classList.add('hidden');
  });
  document.querySelectorAll('.modal-overlay').forEach((m) => {
    if (m.id !== 'loginModal') m.classList.add('hidden');
  });
  showLoginModal();
}

document.getElementById('logoutBtn')?.addEventListener('click', handleLogout);

// Reset 2FA step if operator changes username or password during login
['username', 'password'].forEach((fieldId) => {
  document.getElementById(fieldId)?.addEventListener('input', () => {
    const totpGroup = document.getElementById('totpLoginGroup');
    const errorEl = document.getElementById('loginError');
    if (errorEl) errorEl.classList.add('hidden');
    if (totpGroup && !totpGroup.classList.contains('hidden')) {
      resetLoginTotpStep();
    }
  });
});

// ── Login Form (Supports Password + Microsoft Authenticator 2FA) ─────────────
document.getElementById('loginForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  primeAudioFromGesture({ preview: false });
  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;
  const totpInput = document.getElementById('totpCode');
  const totpGroup = document.getElementById('totpLoginGroup');
  const submitBtn = document.getElementById('loginSubmitBtn');
  const errorEl = document.getElementById('loginError');
  errorEl.classList.add('hidden');

  const isTotpStep = Boolean(totpGroup && !totpGroup.classList.contains('hidden'));
  if (!isTotpStep && totpInput) {
    totpInput.value = '';
  }
  const totpCode = isTotpStep ? (totpInput?.value?.trim() || '') : '';

  try {
    const data = await apiRequest('/api/auth/login', 'POST', { username, password, totpCode });

    // Step 2: Microsoft Authenticator code required
    if (data.totpRequired) {
      if (totpInput) totpInput.value = '';
      totpGroup.classList.remove('hidden');
      totpInput?.focus();
      if (submitBtn) submitBtn.textContent = 'Verify Authenticator & Enter Console';
      return;
    }

    authToken = data.token;
    localStorage.setItem('incident_auth_token', authToken);
    currentUser = data.user;
    resetLoginForm();

    // Check if first-time login requires setting a new permanent password
    if (data.mustChangePassword) {
      document.getElementById('loginModal').classList.add('hidden');
      document.getElementById('firstLoginModal').classList.remove('hidden');
      return;
    }

    onAuthenticated();
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove('hidden');
    if (isTotpStep && totpInput) {
      totpInput.value = '';
      totpInput.focus();
    }
  }
});

// ── Password Policy Helpers ──────────────────────────────────────────────────
function validateStrongPasswordClient(pw) {
  if (!pw || pw.length < 8) {
    return 'Password must be at least 8 characters and include at least 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special symbol.';
  }
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[0-9]/.test(pw) || !/[^A-Za-z0-9\s]/.test(pw)) {
    return 'Password must include at least 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special symbol.';
  }
  return null;
}

function validateTempPasswordClient(pw) {
  if (!pw || pw.length < 8 || pw.length > 20) {
    return 'Temporary password must be between 8 and 20 characters.';
  }
  return null;
}

// ── First-Time Login Password Reset ──────────────────────────────────────────
document.getElementById('firstLoginForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  primeAudioFromGesture({ preview: false });
  const newPass = document.getElementById('firstNewPassword').value;
  const confirmPass = document.getElementById('firstConfirmPassword').value;
  const errEl = document.getElementById('firstLoginError');
  errEl.classList.add('hidden');

  if (newPass !== confirmPass) {
    errEl.textContent = 'Passwords do not match.';
    errEl.classList.remove('hidden');
    return;
  }
  const pwErr = validateStrongPasswordClient(newPass);
  if (pwErr) {
    errEl.textContent = pwErr;
    errEl.classList.remove('hidden');
    return;
  }

  try {
    await apiRequest('/api/auth/change-password', 'POST', { newPassword: newPass });
    document.getElementById('firstLoginModal').classList.add('hidden');
    alert('Permanent password saved successfully! Welcome to the Watch Desk console.');
    onAuthenticated();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ── Forgot Password Modal ────────────────────────────────────────────────────
document.getElementById('openForgotPasswordLink')?.addEventListener('click', (e) => {
  e.preventDefault();
  document.getElementById('forgotPasswordModal').classList.remove('hidden');
});

document.getElementById('forgotPasswordForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = document.getElementById('forgotUsername').value.trim();
  const email = document.getElementById('forgotEmail').value.trim();
  const totpCode = document.getElementById('forgotTotp').value.trim();
  const newPassword = document.getElementById('forgotNewPassword').value;
  const errEl = document.getElementById('forgotPasswordError');
  errEl.classList.add('hidden');

  const pwErr = validateStrongPasswordClient(newPassword);
  if (pwErr) {
    errEl.textContent = pwErr;
    errEl.classList.remove('hidden');
    return;
  }

  try {
    const data = await apiRequest('/api/auth/forgot-password', 'POST', { username, email, totpCode, newPassword });
    alert(data.message || 'Password reset successfully. You may now log in.');
    document.getElementById('forgotPasswordModal').classList.add('hidden');
    document.getElementById('forgotPasswordForm').reset();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ── Personal Grafana Cloud OnCall Setup (Per-Engineer) ───────────────────────
function populateMyOncallForm() {
  const isAsterisk = currentUser?.phoneProvider === 'asterisk';
  document.getElementById('myVoiceCard')?.classList.toggle('hidden', !isAsterisk);
  document.getElementById('myOncallCard')?.classList.toggle('hidden', currentUser?.phoneProvider !== 'grafana');
  document.getElementById('myVoiceSuccess')?.classList.add('hidden');
  document.getElementById('myVoiceError')?.classList.add('hidden');
  const epEl = document.getElementById('myVoiceEndpoint');
  if (epEl) epEl.textContent = currentUser?.voiceEndpoint || 'Not assigned — ask an Admin';
  const devEl = document.getElementById('myVoiceDevice');
  if (devEl) devEl.value = currentUser?.voiceDevice || '';
  document.getElementById('myVoiceIosNote')?.classList.toggle('hidden', currentUser?.voiceDevice !== 'ios');
  const input = document.getElementById('myOncallWebhookInput');
  const errEl = document.getElementById('myOncallError');
  const okEl = document.getElementById('myOncallSuccess');
  if (errEl) errEl.classList.add('hidden');
  if (okEl) okEl.classList.add('hidden');
  if (input && currentUser) {
    input.value = currentUser.oncallWebhookUrl || '';
  }
}

document.getElementById('myOncallForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const webhookUrl = document.getElementById('myOncallWebhookInput').value.trim();
  const errEl = document.getElementById('myOncallError');
  const okEl = document.getElementById('myOncallSuccess');
  if (errEl) errEl.classList.add('hidden');
  if (okEl) okEl.classList.add('hidden');

  try {
    const res = await apiRequest('/api/auth/oncall', 'PUT', { oncallWebhookUrl: webhookUrl });
    if (currentUser) {
      currentUser.oncallWebhookUrl = res.oncallWebhookUrl;
      currentUser.oncallConfigured = res.oncallConfigured;
    }
    updateOncallHeaderButton();
    if (okEl) {
      okEl.textContent = res.oncallConfigured
        ? 'Personal Grafana Cloud OnCall webhook saved! Your phone will ring for alerts during your shift.'
        : 'Personal Grafana Cloud OnCall webhook cleared.';
      okEl.classList.remove('hidden');
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  }
});

document.getElementById('testMyOncallBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('testMyOncallBtn');
  const webhookUrl = document.getElementById('myOncallWebhookInput').value.trim();
  const errEl = document.getElementById('myOncallError');
  const okEl = document.getElementById('myOncallSuccess');
  if (errEl) errEl.classList.add('hidden');
  if (okEl) okEl.classList.add('hidden');

  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Sending Test...'; }
    const res = await apiRequest('/api/oncall/test', 'POST', { webhookUrl });
    if (okEl) {
      okEl.textContent = res.message || 'Test alert sent to Grafana Cloud OnCall!';
      okEl.classList.remove('hidden');
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Send Test Phone Alert'; }
  }
});

// ── Self-hosted Voice Escalation (Asterisk) ─────────────────────────────────
const VOICE_RESULT_BADGE = {
  acked: 'badge-ok', answered: 'badge-ok', calling: 'badge-idle', ringing: 'badge-idle',
  no_answer: 'badge-warning', no_ack: 'badge-warning', stopped: 'badge-idle', cancelled: 'badge-idle',
  no_endpoint: 'badge-warning', originate_failed: 'badge-down',
};
const VOICE_RESULT_LABEL = {
  acked: 'Acknowledged', answered: 'Answered', calling: 'Dialing', ringing: 'Ringing', no_answer: 'No answer',
  no_ack: 'Answered, no ack', stopped: 'Stopped', cancelled: 'Cancelled', no_endpoint: 'No extension',
  originate_failed: 'Call failed',
};
let lastVoiceCallsVersion = null;

function formatIstTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
}

function renderVoicePanel(el, data) {
  if (!el) return;
  const open = data.summary?.open;
  const last = (data.recentEscalations || [])[0];
  let statusTag = '<span class="badge badge-ok"><span class="status-dot green"></span>No open escalation</span>';
  if (open) statusTag = '<span class="badge badge-down"><span class="status-dot red"></span>CALLING</span>';
  else if (last && last.status === 'UNACKED') statusTag = '<span class="badge badge-down"><span class="status-dot red"></span>LAST ESCALATION UNACKNOWLEDGED</span>';

  const openHtml = open ? `
    <div class="voice-open-summary">
      <span><strong>Escalation #${open.id}</strong></span>
      <span>Round ${open.round || 1} / ${open.rounds}</span>
      <span>${open.current ? `Calling <strong>${escapeHtml(open.current.name)}</strong> (${escapeHtml(open.current.tier)}, attempt ${open.current.attempt})` : 'Waiting for next call'}</span>
      <button type="button" class="btn btn-success btn-sm" data-voice-ack="${open.id}">Acknowledge &amp; Stop Calls</button>
    </div>
    ${open.noDialable ? `<div class="alert-error" style="margin-bottom:0.75rem;">${escapeHtml(open.noDialable.message)}</div>` : ''}
    <div class="voice-keys" style="margin-bottom:0.75rem;">
      ${open.alertKeys.map((k, i) => `<span class="tag" title="${escapeHtml(open.reasons[i] || '')}">${escapeHtml(k)}</span>`).join('')}
    </div>` : (last ? `<p class="subtitle" style="margin:0 0 0.75rem;">Last: #${last.id} ${escapeHtml(last.status)}${last.acked_by_name ? ` by ${escapeHtml(last.acked_by_name)} via ${escapeHtml(last.acked_via || '')}` : ''} · ${escapeHtml(formatIstTime(last.closed_at || last.created_at))} IST · ${escapeHtml((last.alert_keys || []).join(', '))}</p>` : '');

  const rows = (data.calls || []).slice(0, 15).map((c) => `
    <tr>
      <td style="font-family:var(--font-mono);font-size:0.75rem;">${escapeHtml(formatIstTime(c.started_at))}</td>
      <td>${c.escalation_id ? `#${c.escalation_id}` : 'Test'}</td>
      <td>${escapeHtml(c.user_name || '—')}</td>
      <td>${escapeHtml(c.tier)}${c.round ? ` · R${c.round}${c.attempt ? `/A${c.attempt}` : ''}` : ''}</td>
      <td><span class="badge ${VOICE_RESULT_BADGE[c.result] || 'badge-idle'}">${escapeHtml(VOICE_RESULT_LABEL[c.result] || c.result)}</span></td>
      <td style="color:var(--text-secondary);font-size:0.78rem;">${escapeHtml(c.detail || '')}</td>
    </tr>`).join('');

  el.innerHTML = `
    <div class="panel-header" style="margin-bottom:0.75rem;">
      <div>
        <h3>Voice Escalation</h3>
        <p class="subtitle">Self-hosted phone calls: on-shift engineer &rarr; backup &rarr; admins. Press 1 on the call or acknowledge here.</p>
      </div>
      ${statusTag}
    </div>
    ${openHtml}
    <div class="table-responsive">
      <table class="data-table">
        <thead><tr><th>Time (IST)</th><th>Escalation</th><th>Called</th><th>Tier</th><th>Result</th><th>Detail</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" style="text-align:center;color:var(--text-tertiary);">No calls yet.</td></tr>'}</tbody>
      </table>
    </div>`;
}

async function loadVoiceStatus() {
  if (!currentUser || currentUser.phoneProvider !== 'asterisk') return;
  try {
    const data = await apiRequest('/api/voice/status');
    lastVoiceCallsVersion = data.summary?.callsVersion ?? lastVoiceCallsVersion;
    const el = document.getElementById(currentUser.role === 'ADMIN' ? 'adminVoiceEscalationPanel' : 'voiceEscalationPanel');
    el?.classList.remove('hidden');
    renderVoicePanel(el, data);
  } catch (_) { }
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-voice-ack]');
  if (!btn) return;
  btn.disabled = true;
  try {
    await apiRequest('/api/voice/ack', 'POST', { escalationId: parseInt(btn.getAttribute('data-voice-ack'), 10) });
  } catch (err) {
    alert(`Could not acknowledge: ${err.message}`);
  } finally {
    btn.disabled = false;
    loadVoiceStatus();
  }
});

async function placeTestCall(userId, okEl, errEl) {
  okEl?.classList.add('hidden');
  errEl?.classList.add('hidden');
  try {
    const res = await apiRequest('/api/voice/test-call', 'POST', userId ? { userId } : {});
    if (okEl) { okEl.textContent = res.message; okEl.classList.remove('hidden'); } else alert(res.message);
    setTimeout(loadVoiceStatus, 1500);
  } catch (err) {
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); } else alert(`Test call failed: ${err.message}`);
  }
}

document.getElementById('testMyVoiceBtn')?.addEventListener('click', () => {
  placeTestCall(null, document.getElementById('myVoiceSuccess'), document.getElementById('myVoiceError'));
});

document.getElementById('myVoiceDevice')?.addEventListener('change', async (e) => {
  const errEl = document.getElementById('myVoiceError');
  errEl?.classList.add('hidden');
  try {
    const res = await apiRequest('/api/auth/voice-device', 'PUT', { device: e.target.value });
    if (currentUser) currentUser.voiceDevice = res.voiceDevice;
    document.getElementById('myVoiceIosNote')?.classList.toggle('hidden', res.voiceDevice !== 'ios');
  } catch (err) {
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
  }
});

const VOICE_STATE_BADGE = {
  online: ['badge-ok', 'green', 'Online'],
  offline: ['badge-down', 'red', 'Offline'],
  not_provisioned: ['badge-down', 'red', 'Not provisioned'],
  unknown: ['badge-warning', 'amber', 'Unknown'],
  error: ['badge-warning', 'amber', 'Asterisk unreachable'],
};

function voiceStateBadge(state) {
  const b = VOICE_STATE_BADGE[state];
  if (!b) return '';
  return `<br><span class="badge ${b[0]}" style="font-size:0.62rem;margin-top:2px;"><span class="status-dot ${b[1]}"></span>${b[2]}</span>`;
}

function renderVoiceEndpointWarning(warning, systemDown) {
  ['voiceEndpointWarning', 'adminVoiceEndpointWarning'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = warning ? `📵 ${warning.message}` : '';
    el.classList.toggle('hidden', !warning);
  });
  // Shown to every role, Admins included: while Asterisk is down nobody can be phoned.
  ['voiceSystemDownWarning', 'adminVoiceSystemDownWarning'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = systemDown
      ? `<strong>Voice system down</strong> since ${escapeHtml(formatIstTime(systemDown.since))} IST. ${escapeHtml(systemDown.message)}`
      : '';
    el.classList.toggle('hidden', !systemDown);
  });
}

// ── Microsoft Authenticator (TOTP) Setup ─────────────────────────────────────
async function loadTotpEnrollmentQr() {
  const data = await apiRequest('/api/auth/totp/setup', 'POST');
  const qrContainer = document.getElementById('totpQrContainer');
  const keyEl = document.getElementById('totpManualKey');
  const titleEl = document.getElementById('totpModalTitle');
  const subEl = document.getElementById('totpModalSubtitle');

  if (qrContainer) qrContainer.innerHTML = data.qrSvg;
  if (keyEl) keyEl.textContent = data.formattedKey;
  if (titleEl) titleEl.textContent = 'Enroll Microsoft Authenticator';
  if (subEl) subEl.textContent = 'Scan the QR code or enter the key manually into Microsoft Authenticator.';

  document.getElementById('totpActivePanel')?.classList.add('hidden');
  document.getElementById('totpEnrollPanel')?.classList.remove('hidden');
  document.getElementById('totpSetupError')?.classList.add('hidden');
  document.getElementById('verifyTotpSetupForm')?.reset();
  document.getElementById('totpSetupCode')?.focus();
}

async function renderSecurity2faView() {
  try {
    if (currentUser?.totpEnabled) {
      const titleEl = document.getElementById('totpModalTitle');
      const subEl = document.getElementById('totpModalSubtitle');
      if (titleEl) titleEl.textContent = 'Microsoft Authenticator Active';
      if (subEl) subEl.textContent = 'Manage your two-factor authentication enrollment.';
      document.getElementById('totpActivePanel')?.classList.remove('hidden');
      document.getElementById('totpEnrollPanel')?.classList.add('hidden');
      document.getElementById('totpDisableError')?.classList.add('hidden');
      document.getElementById('disableTotpForm')?.reset();
      return;
    }
    await loadTotpEnrollmentQr();
  } catch (err) {
    alert(`Failed to initialize Authenticator setup: ${err.message}`);
  }
}

document.getElementById('startTotpRotateBtn')?.addEventListener('click', async () => {
  try {
    await loadTotpEnrollmentQr();
  } catch (err) {
    alert(`Failed to load new Authenticator QR: ${err.message}`);
  }
});

document.getElementById('disableTotpForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = document.getElementById('disableTotpPassword')?.value || '';
  const errEl = document.getElementById('totpDisableError');
  errEl?.classList.add('hidden');

  try {
    const res = await apiRequest('/api/auth/totp/disable', 'POST', { password });
    if (currentUser) currentUser.totpEnabled = false;
    update2faHeaderButton();
    updateReadinessUI();
    document.getElementById('disableTotpForm')?.reset();
    if (currentUser?.role === 'ADMIN') loadUsersTable();
    await renderSecurity2faView();
    alert(res.message || 'Microsoft Authenticator disabled.');
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  }
});

document.getElementById('verifyTotpSetupForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = document.getElementById('totpSetupCode').value.trim();
  const errEl = document.getElementById('totpSetupError');
  errEl.classList.add('hidden');

  try {
    const res = await apiRequest('/api/auth/totp/verify', 'POST', { code });
    if (currentUser) currentUser.totpEnabled = true;
    update2faHeaderButton();
    updateReadinessUI();
    document.getElementById('verifyTotpSetupForm').reset();
    if (currentUser?.role === 'ADMIN') loadUsersTable();
    await renderSecurity2faView();
    alert(res.message || 'Microsoft Authenticator enrolled successfully!');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ── Audio Buzzer (Per-Engineer Volume 15%–100%, Safari & Chrome Resilient) ────
let isSoundArmed = false;
let isAudioUnlocked = false;
let audioPreviewTimer = null;
let audioCtx = null;
let alarmGainNode = null;
let decodedAlarmBuffer = null;
let alarmBufferLoading = false;
let alarmBufferSource = null;
let fallbackSirenTimer = null;
let activeAudioWatchdog = null;
let currentPlayingAlarmType = null;
let lastAcknowledgedAlarmSequence = 0;
let primeGeneration = 0;

function ensureAudioGraph() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return false;
  if (!audioCtx) {
    audioCtx = new Ctx();
    alarmGainNode = audioCtx.createGain();
    alarmGainNode.gain.setValueAtTime(getMyAlarmVolume() / 100, audioCtx.currentTime);
    alarmGainNode.connect(audioCtx.destination);
    audioCtx.addEventListener('statechange', () => {
      if (!audioCtx) return;
      if (audioCtx.state === 'running') {
        isAudioUnlocked = true;
        isSoundArmed = true;
        setAudioButtonUI(true, getMyAlarmVolume());
        if (isAudioPlaying) {
          if (currentPlayingAlarmType === 'resolved') {
            startResolvedChimeLoop();
          } else if (!alarmBufferSource) {
            if (!startBufferLoopPlayback()) startOscillatorSiren();
          }
        }
      } else {
        setAudioButtonUI(false, getMyAlarmVolume());
      }
    });
  }
  if (!decodedAlarmBuffer && !alarmBufferLoading) {
    alarmBufferLoading = true;
    fetch('/alarm.wav')
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('HTTP ' + r.status))))
      .then((buf) => audioCtx.decodeAudioData(buf))
      .then((decoded) => {
        decodedAlarmBuffer = decoded;
        // If emergency alarm is currently ringing via fallback, seamlessly upgrade to alarm.wav buffer
        if (isAudioPlaying && currentPlayingAlarmType !== 'resolved' && !alarmBufferSource && audioCtx?.state === 'running') {
          startBufferLoopPlayback();
        }
      })
      .catch(() => {})
      .finally(() => { alarmBufferLoading = false; });
  }
  return true;
}

function playSilentUnlockPulse() {
  if (!audioCtx) return;
  try {
    const buf = audioCtx.createBuffer(1, 1, 22050);
    const src = audioCtx.createBufferSource();
    src.buffer = buf;
    src.connect(audioCtx.destination);
    src.start(0);
  } catch (_) {}
}

function playOscillatorTone(vol, durationMs = 600) {
  if (!ensureAudioGraph() || !audioCtx) return false;
  try {
    const now = audioCtx.currentTime;
    const gain = audioCtx.createGain();
    gain.gain.setValueAtTime(Math.max(0.05, (vol / 100) * 0.45), now);
    gain.connect(audioCtx.destination);

    const osc = audioCtx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.setValueAtTime(660, now + durationMs / 2000);
    osc.connect(gain);
    osc.start(now);
    osc.stop(now + durationMs / 1000);
    return audioCtx.state === 'running';
  } catch (_) {
    return false;
  }
}

function stopFallbackSiren() {
  if (fallbackSirenTimer) {
    clearInterval(fallbackSirenTimer);
    fallbackSirenTimer = null;
  }
  if (activeAudioWatchdog) {
    clearTimeout(activeAudioWatchdog);
    activeAudioWatchdog = null;
  }
  if (alarmBufferSource) {
    try { alarmBufferSource.stop(); } catch (_) {}
    try { alarmBufferSource.disconnect(); } catch (_) {}
    alarmBufferSource = null;
  }
}

function startBufferLoopPlayback() {
  if (!audioCtx || !decodedAlarmBuffer || !alarmGainNode) return false;
  if (audioCtx.state !== 'running') return false;
  stopFallbackSiren();
  if (alarmAudio) {
    alarmAudio.pause();
    try { alarmAudio.currentTime = 0; } catch (_) {}
  }
  const src = audioCtx.createBufferSource();
  src.buffer = decodedAlarmBuffer;
  src.loop = true;
  alarmGainNode.gain.setValueAtTime(getMyAlarmVolume() / 100, audioCtx.currentTime);
  src.connect(alarmGainNode);
  src.start(0);
  alarmBufferSource = src;
  document.getElementById('alarmAudioUnlockBtn')?.classList.add('hidden');
  return true;
}

function startOscillatorSiren() {
  stopFallbackSiren();
  const vol = getMyAlarmVolume();
  playOscillatorTone(vol, 900);
  fallbackSirenTimer = setInterval(() => {
    if (!isAudioPlaying || currentPlayingAlarmType === 'resolved') return;
    if (startBufferLoopPlayback()) return;
    playOscillatorTone(getMyAlarmVolume(), 900);
  }, 1150);
}

function playResolvedChimeOnce(vol) {
  if (!ensureAudioGraph() || !audioCtx) return false;
  try {
    const now = audioCtx.currentTime;
    const notes = [523.25, 659.25, 783.99]; // C5 -> E5 -> G5 bright resolution chord
    const peakGain = Math.max(0.08, (vol / 100) * 0.45);
    notes.forEach((freq, idx) => {
      const startAt = now + idx * 0.16;
      const gain = audioCtx.createGain();
      gain.gain.setValueAtTime(0.001, startAt);
      gain.gain.exponentialRampToValueAtTime(peakGain, startAt + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, startAt + 0.55);
      gain.connect(audioCtx.destination);

      const osc = audioCtx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, startAt);
      osc.connect(gain);
      osc.start(startAt);
      osc.stop(startAt + 0.58);
    });
    return audioCtx.state === 'running';
  } catch (_) {
    return false;
  }
}

function startResolvedChimeLoop() {
  stopFallbackSiren();
  if (alarmAudio) {
    alarmAudio.pause();
    try { alarmAudio.currentTime = 0; } catch (_) {}
  }
  const running = playResolvedChimeOnce(getMyAlarmVolume());
  const unlockBtn = document.getElementById('alarmAudioUnlockBtn');
  if (running) {
    unlockBtn?.classList.add('hidden');
  } else {
    unlockBtn?.classList.remove('hidden');
  }
  fallbackSirenTimer = setInterval(() => {
    if (isAudioPlaying && currentPlayingAlarmType === 'resolved') {
      playResolvedChimeOnce(getMyAlarmVolume());
    }
  }, 2200);
}

function setAudioButtonUI(armed, vol = getMyAlarmVolume()) {
  const btn = document.getElementById('enableAudioBtn');
  if (!btn) return;
  btn.classList.toggle('active', armed);
  btn.setAttribute('aria-pressed', armed ? 'true' : 'false');
  btn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
    </svg>
    <span>${armed ? 'Sound Armed' : 'Arm Sound'}</span>
    <span id="headerVolTag" class="vol-tag">${vol}%</span>
  `;
  const audioBadge = document.getElementById('engSettingAudioBadge');
  if (audioBadge) {
    audioBadge.textContent = `${vol}% • ${armed ? 'Armed' : 'Standby'}`;
    audioBadge.className = `badge ${armed ? 'badge-ok' : 'badge-idle'}`;
  }
  const topbarBtn = document.getElementById('topbarAudioArmBtn');
  if (topbarBtn) {
    topbarBtn.textContent = armed ? `${vol}% ARMED` : 'CLICK TO ARM';
    topbarBtn.className = `badge ${armed ? 'badge-ok' : 'badge-warning'}`;
  }
}

function resetSoundButtonUI() {
  isSoundArmed = false;
  isAudioUnlocked = false;
  if (audioPreviewTimer) {
    clearTimeout(audioPreviewTimer);
    audioPreviewTimer = null;
  }
  stopFallbackSiren();
  setAudioButtonUI(false, getMyAlarmVolume());
}

/**
 * Must be invoked SYNCHRONOUSLY inside a user gesture (before any `await`)
 * so Safari and Chrome permanently unlock Web Audio + HTMLAudioElement.
 */
function primeAudioFromGesture({ preview = false } = {}) {
  const myGen = ++primeGeneration;
  const vol = getMyAlarmVolume();
  syncBuzzerVolumeUi(vol);
  ensureAudioGraph();

  if (audioPreviewTimer) {
    clearTimeout(audioPreviewTimer);
    audioPreviewTimer = null;
  }

  if (audioCtx) {
    const resumePromise = audioCtx.state !== 'running' ? audioCtx.resume().catch(() => {}) : Promise.resolve();
    playSilentUnlockPulse();
    resumePromise.then(() => {
      if (audioCtx && audioCtx.state === 'running') {
        isAudioUnlocked = true;
        isSoundArmed = true;
        setAudioButtonUI(true, vol);
        if (isAudioPlaying) {
          if (currentPlayingAlarmType === 'resolved') {
            startResolvedChimeLoop();
          } else if (!alarmBufferSource) {
            if (!startBufferLoopPlayback()) startOscillatorSiren();
          }
        }
      }
    });
  }

  if (preview) {
    if (alarmAudio) {
      alarmAudio.muted = false;
      alarmAudio.volume = vol / 100;
      try { alarmAudio.currentTime = 0; } catch (_) {}
      const p = alarmAudio.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          isAudioUnlocked = true;
          isSoundArmed = true;
          setAudioButtonUI(true, vol);
          audioPreviewTimer = setTimeout(() => {
            audioPreviewTimer = null;
            if (!isAudioPlaying && myGen === primeGeneration) {
              alarmAudio.pause();
              try { alarmAudio.currentTime = 0; } catch (_) {}
            }
          }, 1200);
        }).catch(() => {
          if (playOscillatorTone(vol, 800)) {
            isAudioUnlocked = true;
            isSoundArmed = true;
            setAudioButtonUI(true, vol);
          } else {
            alert('Browser blocked audio playback. Please allow sound for this site in Safari/Chrome settings.');
          }
        });
      }
    } else if (playOscillatorTone(vol, 800)) {
      isAudioUnlocked = true;
      isSoundArmed = true;
      setAudioButtonUI(true, vol);
    }
    return;
  }

  // Silent synchronous prime for <audio> element (only unmutes cleanly without touching active alarms)
  if (alarmAudio && !isAudioPlaying) {
    alarmAudio.muted = true;
    alarmAudio.volume = vol / 100;
    const p = alarmAudio.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        isAudioUnlocked = true;
        isSoundArmed = true;
        setAudioButtonUI(true, vol);
        if (!isAudioPlaying && myGen === primeGeneration) {
          alarmAudio.pause();
          try { alarmAudio.currentTime = 0; } catch (_) {}
        }
        alarmAudio.muted = false;
      }).catch(() => {
        alarmAudio.muted = false;
      });
    }
  }
}

['pointerdown', 'keydown'].forEach((evtName) => {
  document.addEventListener(evtName, () => {
    if (currentUser && currentUser.role !== 'DUTY_ENGINEER') return;
    if (!isAudioUnlocked || !audioCtx || audioCtx.state !== 'running') {
      primeAudioFromGesture({ preview: false });
    }
  }, { passive: true });
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (currentUser?.role !== 'DUTY_ENGINEER') return;
  if (isAudioPlaying && audioCtx && audioCtx.state !== 'running') {
    audioCtx.resume().then(() => {
      if (!isAudioPlaying || audioCtx?.state !== 'running') return;
      if (currentPlayingAlarmType === 'resolved') startResolvedChimeLoop();
      else if (!alarmBufferSource && !startBufferLoopPlayback()) startOscillatorSiren();
    }).catch(() => {});
  }
});

document.getElementById('engineerVolumeSlider')?.addEventListener('input', (e) => {
  const vol = clampAlarmVolume(e.target.value, 45);
  syncBuzzerVolumeUi(vol);
});

document.getElementById('engineerVolumeSlider')?.addEventListener('change', async (e) => {
  const vol = clampAlarmVolume(e.target.value, 45);
  syncBuzzerVolumeUi(vol);
  try {
    const res = await apiRequest('/api/auth/alarm-volume', 'PUT', { alarmVolumePercent: vol });
    if (currentUser) currentUser.alarmVolumePercent = res.alarmVolumePercent;
    syncBuzzerVolumeUi(res.alarmVolumePercent);
  } catch (err) {
    alert(`Failed to save buzzer volume: ${err.message}`);
  }
});

document.getElementById('enableAudioBtn')?.addEventListener('click', () => {
  primeAudioFromGesture({ preview: true });
});

document.getElementById('topbarAudioArmBtn')?.addEventListener('click', () => {
  primeAudioFromGesture({ preview: true });
});

document.getElementById('alarmAudioUnlockBtn')?.addEventListener('click', () => {
  primeAudioFromGesture({ preview: false });
  if (isAudioPlaying) {
    if (currentPlayingAlarmType === 'resolved') {
      startResolvedChimeLoop();
    } else if (!startBufferLoopPlayback()) {
      startOscillatorSiren();
    }
  }
});

function isAssignedDutyEngineer() {
  return Boolean(currentUser && latestStatus?.activeEngineer && currentUser.id === latestStatus.activeEngineer.id);
}

function isAlarmTargetEngineer() {
  if (!currentUser || currentUser.role !== 'DUTY_ENGINEER' || !latestStatus) return false;
  if (latestStatus.activeEngineer?.id) {
    return currentUser.id === latestStatus.activeEngineer.id;
  }
  if (latestStatus.alarmTargetUserId) {
    return currentUser.id === latestStatus.alarmTargetUserId;
  }
  return false;
}

function playBuzzer(alarmType = 'incident') {
  if (!isAlarmTargetEngineer() && !clientDisconnectActive) return;
  const targetType = alarmType === 'resolved' ? 'resolved' : 'incident';
  const vol = getMyAlarmVolume();
  ensureAudioGraph();

  if (isAudioPlaying) {
    if (currentPlayingAlarmType === targetType) {
      if (alarmAudio) alarmAudio.volume = vol / 100;
      if (alarmGainNode && audioCtx) {
        try { alarmGainNode.gain.setValueAtTime(vol / 100, audioCtx.currentTime); } catch (_) {}
      }
      return;
    }
    stopBuzzer();
  }

  isAudioPlaying = true;
  currentPlayingAlarmType = targetType;
  if (audioCtx && audioCtx.state !== 'running') {
    audioCtx.resume().then(() => {
      if (!isAudioPlaying || audioCtx?.state !== 'running') return;
      if (currentPlayingAlarmType === 'resolved') {
        startResolvedChimeLoop();
      } else if (!alarmBufferSource) {
        if (!startBufferLoopPlayback()) startOscillatorSiren();
      }
    }).catch(() => {});
  }

  if (targetType === 'resolved') {
    startResolvedChimeLoop();
    return;
  }

  // Primary 1: Decoded Web Audio buffer loop (immune to Safari <audio> 206 stalls)
  if (startBufferLoopPlayback()) {
    return;
  }

  // Primary 2: HTMLAudioElement + watchdog + Web Audio oscillator fallback
  const triggerFallbackOrPrompt = () => {
    if (!isAudioPlaying) return;
    if (startBufferLoopPlayback()) return;
    if (audioCtx && audioCtx.state === 'running') {
      startOscillatorSiren();
      document.getElementById('alarmAudioUnlockBtn')?.classList.add('hidden');
    } else {
      startOscillatorSiren();
      document.getElementById('alarmAudioUnlockBtn')?.classList.remove('hidden');
    }
  };

  if (alarmAudio) {
    alarmAudio.muted = false;
    alarmAudio.volume = vol / 100;
    const startAtTime = alarmAudio.currentTime || 0;
    const p = alarmAudio.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (!isAudioPlaying) {
          alarmAudio.pause();
          return;
        }
        document.getElementById('alarmAudioUnlockBtn')?.classList.add('hidden');
        // Watchdog: if media stalls, stays muted, or makes no progress in Safari/Chrome, engage Web Audio siren
        activeAudioWatchdog = setTimeout(() => {
          if (!isAudioPlaying || alarmBufferSource) return;
          const stalled = alarmAudio.paused || alarmAudio.muted || alarmAudio.readyState < 2 || alarmAudio.currentTime <= startAtTime;
          if (stalled) {
            triggerFallbackOrPrompt();
          }
        }, 500);
      }).catch(() => {
        triggerFallbackOrPrompt();
      });
    } else {
      triggerFallbackOrPrompt();
    }
  } else {
    triggerFallbackOrPrompt();
  }
}

function stopBuzzer() {
  stopFallbackSiren();
  if (alarmAudio) {
    alarmAudio.pause();
    try { alarmAudio.currentTime = 0; } catch (_) {}
  }
  document.getElementById('alarmAudioUnlockBtn')?.classList.add('hidden');
  isAudioPlaying = false;
  currentPlayingAlarmType = null;
}

// ── Client Laptop Disconnect Guard ───────────────────────────────────────────
let clientDisconnectTimer = null;
let clientDisconnectActive = false;
let clientDisconnectSilenced = false;
let isPageUnloading = false;

function clearClientDisconnectGuard({ clearAlarm = true } = {}) {
  if (clientDisconnectTimer) {
    clearTimeout(clientDisconnectTimer);
    clientDisconnectTimer = null;
  }
  if (clearAlarm) {
    clientDisconnectActive = false;
    clientDisconnectSilenced = false;
  }
}

function triggerClientDisconnectAlarm() {
  clientDisconnectTimer = null;
  if (isPageUnloading || !authToken || !isAssignedDutyEngineer()) return;

  clientDisconnectActive = true;
  const netBadge = document.getElementById('internetStatusBadge');
  if (netBadge) {
    netBadge.innerHTML = '<span class="status-dot red-pulse"></span> OFFLINE (LAPTOP)';
    netBadge.className = 'badge badge-down';
  }
  const alarmBanner = document.getElementById('alarmBanner');
  const reasonEl = document.getElementById('alarmBannerReason');
  if (alarmBanner) alarmBanner.classList.remove('hidden');
  if (reasonEl) {
    reasonEl.textContent = 'LAPTOP CONNECTION LOST — Your laptop lost internet or connection to the Watch Desk server!';
  }
  if (!clientDisconnectSilenced) {
    playBuzzer();
  }
}

function scheduleClientDisconnectCheck(delayMs = 6000) {
  if (isPageUnloading || !authToken || !isAssignedDutyEngineer() || clientDisconnectActive) return;
  if (clientDisconnectTimer) clearTimeout(clientDisconnectTimer);
  clientDisconnectTimer = setTimeout(() => {
    const sseDisconnected = !eventSource || eventSource.readyState !== EventSource.OPEN;
    if (!navigator.onLine || sseDisconnected) {
      triggerClientDisconnectAlarm();
    } else {
      clientDisconnectTimer = null;
    }
  }, delayMs);
}

function handleSseConnected() {
  const wasDisconnected = clientDisconnectActive;
  clearClientDisconnectGuard({ clearAlarm: true });
  if (wasDisconnected && latestStatus) {
    applyStatus(latestStatus);
  }
}

window.addEventListener('beforeunload', () => {
  isPageUnloading = true;
  clearClientDisconnectGuard({ clearAlarm: true });
});

window.addEventListener('offline', () => {
  scheduleClientDisconnectCheck(2500);
});

window.addEventListener('online', () => {
  if (authToken && currentUser?.role === 'DUTY_ENGINEER' && (!eventSource || eventSource.readyState === EventSource.CLOSED)) {
    initEventStream();
  }
});

// ── Real-Time Event Stream (SSE) ─────────────────────────────────────────────
function initEventStream() {
  if (eventSource) eventSource.close();

  eventSource = new EventSource(`/api/stream?token=${encodeURIComponent(authToken)}`);

  eventSource.onopen = () => {
    handleSseConnected();
  };

  eventSource.addEventListener('init', (e) => {
    try {
      const data = JSON.parse(e.data);
      clearClientDisconnectGuard({ clearAlarm: true });
      if (data.status) applyStatus(data.status);
      if (data.history && Array.isArray(data.history)) {
        const body = document.getElementById('terminalBody');
        body.innerHTML = '';
        data.history.forEach((entry) => appendLog(entry));
      }
      framesByTarget.clear();
      if (Array.isArray(data.frames)) {
        data.frames.forEach((f) => {
          if (f && f.image) framesByTarget.set(f.targetId || f.pageName, f);
        });
      }
      renderScreencastGrid();
    } catch (_) { }
  });

  eventSource.addEventListener('log', (e) => {
    try {
      handleSseConnected();
      const entry = JSON.parse(e.data);
      if (entry.level === 'ticker') {
        updateTicker(entry.message);
      } else {
        appendLog(entry);
      }
    } catch (_) { }
  });

  eventSource.addEventListener('status', (e) => {
    try {
      clearClientDisconnectGuard({ clearAlarm: true });
      const status = JSON.parse(e.data);
      applyStatus(status);
    } catch (_) { }
  });

  eventSource.addEventListener('screencast', (e) => {
    try {
      const frame = JSON.parse(e.data);
      applyScreencastFrame(frame);
    } catch (_) { }
  });

  eventSource.addEventListener('screencast_clear', () => {
    framesByTarget.clear();
    renderScreencastGrid();
  });

  eventSource.addEventListener('settings_updated', (e) => {
    try {
      const updated = JSON.parse(e.data);
      currentSettings = updated;
      shiftTargetPicker?.setSettings(updated);
      handoverTargetPicker?.setSettings(updated);
    } catch (_) { }
  });

  eventSource.addEventListener('handover_window_opened', (e) => {
    try {
      const info = JSON.parse(e.data);
      const endClock = info.endClockIst || new Date(info.endTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
      appendLog({
        timestamp: new Date().toLocaleTimeString(),
        level: 'warn',
        message: `[ACTION REQUIRED] Shift ending at ${endClock} IST — ${info.dutyEngineer.name} must hand over to the next duty engineer.`,
      });
      if (currentUser && info.dutyEngineer && currentUser.id === info.dutyEngineer.id && info.nextEngineer) {
        const promptKey = `${info.dutyEngineer.id}:${info.endTime}`;
        showHandoverResultBanner({
          id: `ho_due_${info.endTime}`,
          type: 'warning',
          title: '5-Minute Handover Window Open',
          message: `Your shift ends at ${endClock} IST. Hand over to ${info.nextEngineer.name} (@${info.nextEngineer.username}) now.`,
        });
        if (shownOverlapPromptKey !== promptKey) {
          shownOverlapPromptKey = promptKey;
          openHandoverModal();
        }
      }
    } catch (_) { }
  });

  eventSource.addEventListener('shift_boundary_stopped', (e) => {
    try {
      const info = JSON.parse(e.data);
      document.getElementById('incomingHandoverModal')?.classList.add('hidden');
      document.getElementById('handoverModal')?.classList.add('hidden');
      document.getElementById('handoverResultBanner')?.classList.add('hidden');
      appendLog({
        timestamp: new Date().toLocaleTimeString(),
        level: 'info',
        message: `[SHIFT] Shift boundary (${info.boundaryIst} IST) reached — automation automatically stopped for ${info.previousEngineer?.name || 'outgoing engineer'}.`,
      });
    } catch (_) { }
  });

  eventSource.addEventListener('handover_requested', (e) => {
    try {
      const info = JSON.parse(e.data);
      appendLog({
        timestamp: new Date().toLocaleTimeString(),
        level: 'warn',
        message: `[HANDOVER] Handover requested from ${info.fromUser.name} to ${info.toUser.name}. Automation remains running until accepted.`,
      });
    } catch (_) { }
  });

  eventSource.addEventListener('handover_cancelled', (e) => {
    try {
      const info = JSON.parse(e.data);
      document.getElementById('incomingHandoverModal')?.classList.add('hidden');
      const verb = info.declined ? 'declined' : 'cancelled';
      appendLog({
        timestamp: new Date().toLocaleTimeString(),
        level: 'warn',
        message: `[HANDOVER] Handover request ${verb} by ${info.cancelledBy?.name || 'operator'}. Automation continues running.`,
      });
      if (info.declined && currentUser && info.previousRequest?.fromUser?.id === currentUser.id) {
        showHandoverResultBanner({
          id: `ho_dec_${Date.now()}`,
          type: 'warning',
          title: 'Handover Request Declined',
          message: `${info.previousRequest.toUser.name} (@${info.previousRequest.toUser.username}) declined the handover request. Your automation is still running.`,
        });
      }
    } catch (_) { }
  });

  eventSource.addEventListener('handover_complete', (e) => {
    try {
      const info = JSON.parse(e.data);
      document.getElementById('incomingHandoverModal')?.classList.add('hidden');
      document.getElementById('handoverModal')?.classList.add('hidden');

      appendLog({
        timestamp: new Date().toLocaleTimeString(),
        level: 'success',
        message: `[SUCCESS] Handover complete: automation stopped for ${info.previousEngineer?.name || 'previous engineer'} and started for ${info.activeEngineer.name}.`,
      });

      if (currentUser && info.previousEngineer && currentUser.id === info.previousEngineer.id) {
        // Engineer A: stop any local alarm buzzer and show Handover Successful message
        stopBuzzer();
        showHandoverResultBanner({
          id: info.id,
          type: 'success',
          title: 'Handover Successful',
          message: `${info.activeEngineer.name} (@${info.activeEngineer.username}) accepted the handover. Automation has been stopped on your side and started under ${info.activeEngineer.name}.`,
        });
      } else if (currentUser && info.activeEngineer && currentUser.id === info.activeEngineer.id) {
        // Engineer B: show Handover Successful message
        showHandoverResultBanner({
          id: info.id,
          type: 'success',
          title: 'Handover Successful',
          message: `You accepted the handover from ${info.previousEngineer.name} (@${info.previousEngineer.username}). Automation has been stopped on ${info.previousEngineer.name}'s side and is now running under your control.`,
        });
      }
    } catch (_) { }
  });

  eventSource.onerror = () => {
    // Wait briefly for native SSE reconnect; alarm locally if active Duty Engineer stays disconnected
    scheduleClientDisconnectCheck(6000);
  };
}

// ── Log Rendering ────────────────────────────────────────────────────────────
function appendLog(entry) {
  const terminal = document.getElementById('terminalBody');
  if (!terminal) return;

  const div = document.createElement('div');
  div.className = `log-entry log-${entry.level || 'info'}`;

  // Clean ANSI sequences
  const cleanMsg = (entry.message || '').replace(/\x1b\[[0-9;]*m/g, '');
  div.textContent = `[${entry.timestamp || ''}] ${cleanMsg}`;

  terminal.appendChild(div);

  if (autoScroll) {
    terminal.scrollTop = terminal.scrollHeight;
  }
}

document.getElementById('autoScrollCheck')?.addEventListener('change', (e) => {
  autoScroll = e.target.checked;
});

document.getElementById('clearLogsBtn')?.addEventListener('click', () => {
  const terminal = document.getElementById('terminalBody');
  if (terminal) terminal.innerHTML = '';
});

// ── Multi-Select Client Picker (Shared by Shift & Handover) ──────────────────
function createClientPicker({ containerId, onSelectionChange } = {}) {
  const state = {
    settings: null,
    selectedIds: new Set(),
    locked: false,
    open: false,
  };

  function getClients() {
    return state.settings?.clients || [];
  }

  function getSelection() {
    return getClients()
      .filter((c) => c.supported && state.selectedIds.has(c.id))
      .map((c) => c.id);
  }

  function render() {
    const container = document.getElementById(containerId);
    if (!container) return;

    const clients = getClients();
    const selectedClients = clients.filter((c) => c.supported && state.selectedIds.has(c.id));
    const labelText = selectedClients.length === 0
      ? 'Select client(s)...'
      : selectedClients.length === 1
        ? selectedClients[0].name
        : `${selectedClients.length} clients selected`;

    container.innerHTML = '';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'multiselect-trigger';
    trigger.disabled = state.locked;

    const span = document.createElement('span');
    span.className = 'multiselect-trigger-text';
    span.textContent = labelText;
    span.title = selectedClients.map((c) => c.name).join(', ');
    trigger.appendChild(span);

    const caret = document.createElement('span');
    caret.textContent = state.open ? '▴' : '▾';
    trigger.appendChild(caret);

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.locked) return;
      state.open = !state.open;
      render();
    });
    container.appendChild(trigger);

    if (state.open && !state.locked) {
      const menu = document.createElement('div');
      menu.className = 'multiselect-menu';
      menu.addEventListener('click', (e) => e.stopPropagation());

      if (clients.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'multiselect-empty';
        empty.textContent = 'No clients configured by Admin';
        menu.appendChild(empty);
      } else {
        for (const client of clients) {
          const isSupported = Boolean(client.supported && client.config);
          const row = document.createElement('label');
          row.className = `multiselect-option${isSupported ? '' : ' is-disabled'}`;

          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = isSupported && state.selectedIds.has(client.id);
          cb.disabled = !isSupported;
          if (isSupported) {
            cb.addEventListener('change', () => {
              if (cb.checked) state.selectedIds.add(client.id);
              else state.selectedIds.delete(client.id);
              render();
              if (onSelectionChange) onSelectionChange(getSelection());
            });
          }

          const textWrap = document.createElement('div');
          textWrap.className = 'multiselect-option-main';
          const titleEl = document.createElement('span');
          titleEl.textContent = client.name;
          const hintEl = document.createElement('span');
          hintEl.className = 'multiselect-option-hint';
          hintEl.textContent = isSupported ? 'Active • Portal & Email Check' : 'Coming Soon';

          textWrap.appendChild(titleEl);
          textWrap.appendChild(hintEl);
          row.appendChild(cb);
          row.appendChild(textWrap);
          menu.appendChild(row);
        }
      }
      container.appendChild(menu);
    }
  }

  document.addEventListener('click', () => {
    if (state.open) {
      state.open = false;
      render();
    }
  });

  return {
    setSettings(settings) {
      state.settings = settings;
      const validIds = new Set(getClients().filter((c) => c.supported).map((c) => c.id));
      for (const id of [...state.selectedIds]) {
        if (!validIds.has(id)) state.selectedIds.delete(id);
      }
      render();
    },
    setSelection(selectedIds = []) {
      const ids = Array.isArray(selectedIds) ? selectedIds : [];
      state.selectedIds = new Set(ids.map((id) => String(id).toLowerCase()));
      render();
    },
    resetBlank() {
      state.selectedIds.clear();
      state.open = false;
      render();
    },
    setLocked(locked) {
      state.locked = Boolean(locked);
      if (state.locked) state.open = false;
      render();
    },
    getSelection,
    render,
  };
}

function initTargetPickers() {
  if (!shiftTargetPicker) {
    shiftTargetPicker = createClientPicker({
      containerId: 'shiftClientDropdown',
    });
  }
  if (!handoverTargetPicker) {
    handoverTargetPicker = createClientPicker({
      containerId: 'handoverClientDropdown',
    });
  }
}

async function loadOperationalSettingsForEngineer() {
  try {
    const data = await apiRequest('/api/settings');
    currentSettings = data.settings;
    shiftTargetPicker?.setSettings(currentSettings);
    handoverTargetPicker?.setSettings(currentSettings);
  } catch (_) { }
}

// ── Multi-Target Screencast Rendering ────────────────────────────────────────
function applyScreencastFrame(frame) {
  if (!frame || !frame.image) return;
  const key = frame.targetId || frame.pageName || 'default';
  framesByTarget.set(key, frame);
  renderScreencastGrid();
}

function getScreencastTargetType(targetId, pageName) {
  const s = `${targetId || ''} ${pageName || ''}`.toLowerCase();
  if (s.includes('portal')) return { label: 'PORTAL', cls: 'badge-running' };
  if (s.includes('teams')) return { label: 'TEAMS', cls: 'badge-role' };
  return { label: 'OUTLOOK', cls: 'badge-handover' };
}

function renderScreencastGrid() {
  const grid = document.getElementById('screencastGrid');
  const placeholder = document.getElementById('screencastPlaceholder');
  const meta = document.getElementById('screencastMeta');
  const badge = document.getElementById('screencastBadge');
  if (!grid || !placeholder) return;

  const frames = [...framesByTarget.values()];
  if (frames.length === 0) {
    grid.classList.add('hidden');
    grid.innerHTML = '';
    placeholder.classList.remove('hidden');
    if (meta) meta.textContent = 'Simultaneous live captures across all active Outlook mailboxes, Assertion Portals, and Personal Teams';
    if (badge) {
      badge.textContent = 'Waiting for check execution...';
      badge.className = 'badge badge-idle';
    }
    return;
  }

  placeholder.classList.add('hidden');
  grid.classList.remove('hidden');
  grid.innerHTML = '';

  let latestTs = 0;
  for (const frame of frames) {
    if (frame.timestamp > latestTs) latestTs = frame.timestamp;
    const typeInfo = getScreencastTargetType(frame.targetId, frame.pageName);
    const timeStr = new Date(frame.timestamp).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });

    const card = document.createElement('div');
    card.className = 'browser-mockup';

    const bar = document.createElement('div');
    bar.className = 'browser-bar';

    const dots = document.createElement('div');
    dots.className = 'traffic-dots';
    dots.innerHTML = '<span class="traffic-dot red"></span><span class="traffic-dot yellow"></span><span class="traffic-dot green"></span>';

    const typeBadge = document.createElement('span');
    typeBadge.className = `badge ${typeInfo.cls}`;
    typeBadge.textContent = typeInfo.label;

    const addr = document.createElement('div');
    addr.className = 'browser-address';
    const addrText = document.createElement('span');
    addrText.textContent = frame.pageName || frame.targetId;
    addr.appendChild(addrText);

    const timeTag = document.createElement('span');
    timeTag.className = 'screencast-card-meta';
    timeTag.textContent = `${timeStr} IST`;

    bar.appendChild(dots);
    bar.appendChild(typeBadge);
    bar.appendChild(addr);
    bar.appendChild(timeTag);

    const viewer = document.createElement('div');
    viewer.className = 'screencast-card-viewer';
    const img = document.createElement('img');
    img.className = 'screencast-card-img';
    img.alt = frame.pageName || 'Live VM Browser Frame';
    img.src = frame.image;
    viewer.appendChild(img);

    card.appendChild(bar);
    card.appendChild(viewer);
    grid.appendChild(card);
  }

  if (meta) {
    const latestStr = latestTs ? new Date(latestTs).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }) : '';
    meta.textContent = `Showing ${frames.length} active browser panel(s)${latestStr ? ' • Last update ' + latestStr + ' IST' : ''}`;
  }
  if (badge) {
    badge.innerHTML = `<span class="status-dot green-pulse"></span> Live (${frames.length} Active)`;
    badge.className = 'badge badge-running';
  }
}

// ── Status Application ───────────────────────────────────────────────────────
function applyStatus(status) {
  latestStatus = status;
  const voiceVersion = status?.voiceEscalation?.callsVersion;
  if (voiceVersion !== undefined && voiceVersion !== lastVoiceCallsVersion && currentUser?.role === 'DUTY_ENGINEER') {
    lastVoiceCallsVersion = voiceVersion;
    loadVoiceStatus();
  }
  if (status?.versionInfo) updateSettingsVersionBadge(status.versionInfo);
  const isAsteriskProvider = currentUser?.phoneProvider === 'asterisk';
  renderVoiceEndpointWarning(isAsteriskProvider ? status?.voiceEndpointWarning : null, isAsteriskProvider ? status?.voiceSystemDown : null);
  const stateBadge = document.getElementById('globalStateBadge');
  const activeEng = document.getElementById('activeEngineerName');
  const netBadge = document.getElementById('internetStatusBadge');
  const idleCtrls = document.getElementById('idleControls');
  const runningCtrls = document.getElementById('runningControls');
  const otherEngNotice = document.getElementById('otherEngineerRunningNotice');
  const otherEngText = document.getElementById('otherEngineerRunningText');
  const handoverBanner = document.getElementById('handoverBanner');
  const alarmBanner = document.getElementById('alarmBanner');

  // Counters
  document.getElementById('metricEmailCount').textContent = status.emailCheckCount || 0;
  document.getElementById('metricPortalCount').textContent = status.portalCheckCount || 0;
  document.getElementById('metricTeamsCount').textContent = status.teamsMsgCount || 0;
  document.getElementById('metricAlarmCount').textContent = status.alarmCount || 0;

  if (status.lastEmailCheck) {
    document.getElementById('metricEmailLast').textContent = `Last scan: ${new Date(status.lastEmailCheck).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`;
  } else {
    document.getElementById('metricEmailLast').textContent = 'Last: Standby';
  }
  if (status.lastPortalCheck) {
    document.getElementById('metricPortalLast').textContent = `Last scan: ${new Date(status.lastPortalCheck).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`;
  } else {
    document.getElementById('metricPortalLast').textContent = 'Last: Standby';
  }

  // Network badge
  if (status.internetStatus === 'DOWN') {
    netBadge.innerHTML = '<span class="status-dot red-pulse"></span> OFFLINE';
    netBadge.className = 'badge badge-down';
  } else {
    netBadge.innerHTML = '<span class="status-dot green"></span> ONLINE';
    netBadge.className = 'badge badge-ok';
  }

  // State Badge & Role-Aware Shift Controls
  const isShiftActive = status.state === 'RUNNING' || status.state === 'HANDOVER';
  const isOwner = Boolean(
    currentUser && status.activeEngineer && status.activeEngineer.id === currentUser.id
  );
  const currentRosterId = status.currentRosterEngineerId ?? null;
  const nextRosterId = status.nextRosterEngineerId ?? null;
  const isCurrentRosterEngineer = Boolean(currentUser && currentRosterId && currentUser.id === currentRosterId);
  const isNextRosterEngineer = Boolean(currentUser && nextRosterId && currentUser.id === nextRosterId);

  if (status.state === 'RUNNING') {
    if (status.pendingHandover) {
      stateBadge.innerHTML = '<span class="status-dot amber-pulse"></span> RUNNING · HANDOVER PENDING';
      stateBadge.className = 'badge badge-handover';
    } else {
      stateBadge.innerHTML = '<span class="status-dot green-pulse"></span> RUNNING';
      stateBadge.className = 'badge badge-running';
    }
  } else if (status.state === 'HANDOVER') {
    stateBadge.innerHTML = '<span class="status-dot amber-pulse"></span> HANDOVER WINDOW';
    stateBadge.className = 'badge badge-handover';
  } else if (status.state === 'HALTED') {
    stateBadge.innerHTML = '<span class="status-dot red-pulse"></span> SAFETY HALTED';
    stateBadge.className = 'badge badge-halted';
  } else {
    stateBadge.innerHTML = '<span class="status-dot gray"></span> IDLE';
    stateBadge.className = 'badge badge-idle';
  }

  const startShiftBtn = document.getElementById('startShiftBtn');
  const startRosterNotice = document.getElementById('startShiftRosterNotice');
  const stopBtnSpan = document.querySelector('#stopShiftBtn span');
  const openHoBtn = document.getElementById('openHandoverModalBtn');
  const lockNote = document.getElementById('shiftSelectionLockNote');

  if (isShiftActive) {
    if (shiftTargetPicker) {
      shiftTargetPicker.setSelection(status.selectedClients || []);
      shiftTargetPicker.setLocked(true);
    }
    lockNote?.classList.remove('hidden');
    idleCtrls?.classList.add('hidden');
    startRosterNotice?.classList.add('hidden');
    if (isOwner) {
      runningCtrls?.classList.remove('hidden');
      otherEngNotice?.classList.add('hidden');
      if (stopBtnSpan) stopBtnSpan.textContent = 'Emergency Stop Shift';
      if (openHoBtn) {
        const canRequestHandover = Boolean(status.handoverWindowActive && isCurrentRosterEngineer && nextRosterId);
        openHoBtn.classList.toggle('hidden', !canRequestHandover);
        const hoBtnSpan = openHoBtn.querySelector('span');
        if (hoBtnSpan) {
          hoBtnSpan.textContent = status.pendingHandover ? 'Handover Pending...' : 'Shift Handover';
        }
      }
    } else {
      runningCtrls?.classList.add('hidden');
      otherEngNotice?.classList.remove('hidden');
      if (otherEngText && status.activeEngineer) {
        otherEngText.textContent = `Automation is actively running under ${status.activeEngineer.name} (@${status.activeEngineer.username}).`;
      }
    }
  } else {
    lockNote?.classList.add('hidden');
    idleCtrls?.classList.remove('hidden');
    runningCtrls?.classList.add('hidden');
    otherEngNotice?.classList.add('hidden');
    if (stopBtnSpan) stopBtnSpan.textContent = 'Emergency Stop Shift';
    openHoBtn?.classList.add('hidden');
    updateTicker(status.state === 'HALTED' ? 'Halted — Safety stop triggered.' : 'Standby — Automation idle.');

    const startWindowClosed = Boolean(status.startWindowClosed);
    const canStartRoster = Boolean(isCurrentRosterEngineer && !startWindowClosed);
    if (startShiftBtn) startShiftBtn.disabled = !canStartRoster;
    shiftTargetPicker?.setLocked(!canStartRoster);
    if (startRosterNotice) {
      if (canStartRoster) {
        startRosterNotice.classList.add('hidden');
      } else if (isCurrentRosterEngineer && startWindowClosed) {
        startRosterNotice.textContent = status.startWindowReason || 'Shift start window closed after 5 minutes. An Admin must reassign this slot.';
        startRosterNotice.classList.remove('hidden');
      } else {
        const assignedUser = currentRosterId ? cachedUsersById.get(currentRosterId) : null;
        startRosterNotice.textContent = assignedUser
          ? `Assigned to ${assignedUser.name} (@${assignedUser.username})`
          : (currentRosterId ? 'Assigned to another Duty Engineer' : 'No engineer assigned in Weekly Roster');
        startRosterNotice.classList.remove('hidden');
      }
    }
  }

  // Active Engineer
  if (status.activeEngineer) {
    activeEng.textContent = `${status.activeEngineer.name} (@${status.activeEngineer.username})`;
  } else {
    activeEng.textContent = 'None (Idle)';
  }

  // Mirror status on Admin Dashboard card when present
  const adminStateTag = document.getElementById('adminDashStateTag');
  const adminRunnerEl = document.getElementById('adminDashRunner');
  const adminRunnerSub = document.getElementById('adminDashRunnerSub');
  if (adminStateTag) adminStateTag.textContent = status.state || 'IDLE';
  if (adminRunnerEl) {
    adminRunnerEl.textContent = status.activeEngineer
      ? `${status.activeEngineer.name} (@${status.activeEngineer.username})`
      : 'None (Idle)';
  }
  if (adminRunnerSub) {
    const subMap = {
      RUNNING: 'Active shift automation running',
      HANDOVER: '5-minute handover window active',
      HALTED: 'Safety stop triggered',
    };
    adminRunnerSub.textContent = subMap[status.state] || 'No active monitoring shift';
  }

  // Handover Banner (Strict 5-minute window & roster-assigned engineers only)
  const bannerTitle = document.getElementById('handoverBannerTitle');
  const bannerDesc = document.getElementById('handoverBannerDesc');
  const selectContainer = document.getElementById('handoverSelectContainer');
  const cancelBtn = document.getElementById('cancelHandoverBtn');
  const declineBtn = document.getElementById('declineHandoverBtn');
  const acceptBtn = document.getElementById('acceptHandoverBtn');
  const claimBtn = document.getElementById('claimHandoverBtn');

  selectContainer?.classList.add('hidden');
  cancelBtn?.classList.add('hidden');
  declineBtn?.classList.add('hidden');
  acceptBtn?.classList.add('hidden');
  claimBtn?.classList.add('hidden');
  handoverBanner?.classList.remove('incoming-request');

  if (status.pendingHandover && isShiftActive && status.handoverWindowActive) {
    const pending = status.pendingHandover;

    if (currentUser && currentUser.id === pending.toUser.id && isNextRosterEngineer) {
      // Duty Engineer B (next roster-assigned): Incoming Handover Request!
      handoverBanner?.classList.remove('hidden');
      handoverBanner?.classList.add('incoming-request');
      if (bannerTitle) bannerTitle.textContent = `Incoming Shift Handover Request from ${pending.fromUser.name}`;
      if (bannerDesc) {
        bannerDesc.textContent = `${pending.fromUser.name} (@${pending.fromUser.username}) requested to hand over the shift to you. Accepting will automatically stop automation on ${pending.fromUser.name}'s side and start it under your control.`;
      }
      acceptBtn?.classList.remove('hidden');
      declineBtn?.classList.remove('hidden');

      if (shownIncomingHandoverId !== pending.id) {
        shownIncomingHandoverId = pending.id;
        openIncomingHandoverModal(pending);
      }
    } else if (currentUser && currentUser.id === pending.fromUser.id) {
      // Duty Engineer A: Request Sent, Automation Still Running
      handoverBanner?.classList.remove('hidden');
      if (bannerTitle) bannerTitle.textContent = 'Handover Requested — Automation Still Running';
      if (bannerDesc) {
        bannerDesc.textContent = `Handover request sent to ${pending.toUser.name} (@${pending.toUser.username}). Automation is still running under ${pending.fromUser.name} until ${pending.toUser.name} accepts.`;
      }
      cancelBtn?.classList.remove('hidden');
      document.getElementById('incomingHandoverModal')?.classList.add('hidden');
    } else {
      handoverBanner?.classList.add('hidden');
      document.getElementById('incomingHandoverModal')?.classList.add('hidden');
    }
  } else if (status.handoverWindowActive && isShiftActive && (isOwner || isNextRosterEngineer)) {
    // 5-minute handover window (11:55–12:00, 19:55–20:00, 03:55–04:00 IST)
    document.getElementById('incomingHandoverModal')?.classList.add('hidden');
    const endIst = status.endTime
      ? new Date(status.endTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true })
      : 'shortly';
    if (isNextRosterEngineer && !isOwner) {
      handoverBanner?.classList.remove('hidden');
      if (bannerTitle) bannerTitle.textContent = 'Shift Handover Window Open — Ready to Assume Duty';
      if (bannerDesc) {
        bannerDesc.textContent = `Current shift concludes at ${endIst} IST. You are assigned to the upcoming shift in the Weekly Roster.`;
      }
      claimBtn?.classList.remove('hidden');
    } else if (isOwner && isCurrentRosterEngineer && nextRosterId) {
      handoverBanner?.classList.remove('hidden');
      if (bannerTitle) bannerTitle.textContent = 'Shift Ending Soon — Hand Over to Next Engineer';
      if (bannerDesc) {
        bannerDesc.textContent = `Current shift concludes at ${endIst} IST. Request handover to the next roster-assigned duty engineer.`;
      }
      const hoSelect = document.getElementById('handoverTargetSelect');
      if (hoSelect && cachedUsersById.has(nextRosterId)) {
        const nextEng = cachedUsersById.get(nextRosterId);
        hoSelect.innerHTML = '';
        const opt = document.createElement('option');
        opt.value = nextEng.id;
        opt.textContent = `${nextEng.name} (@${nextEng.username})`;
        hoSelect.appendChild(opt);
        hoSelect.value = nextEng.id;
      }
      selectContainer?.classList.remove('hidden');
    } else {
      handoverBanner?.classList.add('hidden');
    }
  } else {
    handoverBanner?.classList.add('hidden');
    document.getElementById('incomingHandoverModal')?.classList.add('hidden');
  }

  // Alarm Banner & Audio Buzzer (Strictly ONLY for active/target Duty Engineer, never Admin or unassigned engineers)
  const alarmSeq = Number(status.alarmSequence || 0);
  const ackedThisSequence = alarmSeq > 0 && alarmSeq === lastAcknowledgedAlarmSequence;
  if (status.alarmActive && isAlarmTargetEngineer() && !ackedThisSequence) {
    const alarmType = status.alarmType === 'resolved' ? 'resolved' : 'incident';
    const titleEl = document.getElementById('alarmBannerTitle');
    const silenceBtn = document.getElementById('silenceAlarmBtn');
    alarmBanner?.classList.toggle('resolved-banner', alarmType === 'resolved');
    if (titleEl) {
      titleEl.textContent = alarmType === 'resolved'
        ? 'INCIDENT RESOLVED ON PORTAL'
        : 'EMERGENCY INCIDENT ALARM ACTIVE';
    }
    if (silenceBtn) {
      silenceBtn.textContent = alarmType === 'resolved'
        ? 'Acknowledge Resolution & Silence'
        : 'Silence Alarm & Acknowledge';
    }
    alarmBanner?.classList.remove('hidden');
    document.getElementById('alarmBannerReason').textContent = status.alarmReason || 'Active incident or critical failure detected!';
    playBuzzer(alarmType);
  } else if (!clientDisconnectActive) {
    alarmBanner?.classList.remove('resolved-banner');
    alarmBanner?.classList.add('hidden');
    stopBuzzer();
  }
}

// ── Handover Notification Helpers ────────────────────────────────────────────
function formatShiftDuration(hours) {
  const h = parseFloat(hours);
  if (!h || isNaN(h)) return '8 Hours';
  if (h < 1) {
    const mins = Math.max(1, Math.round(h * 60));
    return `${mins} Minute${mins === 1 ? '' : 's'}`;
  }
  return `${h} Hour${h === 1 ? '' : 's'}`;
}

async function openIncomingHandoverModal(pending) {
  const modal = document.getElementById('incomingHandoverModal');
  const fromEl = document.getElementById('incomingFromEngineer');
  const durEl = document.getElementById('incomingShiftDuration');
  const errEl = document.getElementById('incomingHandoverError');
  if (!modal) return;

  if (!currentSettings) {
    await loadOperationalSettingsForEngineer();
  }
  handoverTargetPicker?.setSettings(currentSettings);
  handoverTargetPicker?.resetBlank();

  if (fromEl) fromEl.textContent = `${pending.fromUser.name} (@${pending.fromUser.username})`;
  if (durEl) durEl.textContent = formatShiftDuration(pending.durationHours);
  if (errEl) errEl.classList.add('hidden');
  updateReadinessUI();

  modal.classList.remove('hidden');
}

function showHandoverResultBanner(notif) {
  if (!notif) return;
  if (notif.id && shownResultNotifId === notif.id) return;
  shownResultNotifId = notif.id || String(Date.now());

  const banner = document.getElementById('handoverResultBanner');
  const titleEl = document.getElementById('handoverResultTitle');
  const descEl = document.getElementById('handoverResultDesc');
  if (!banner) return;

  banner.classList.remove('warning');
  if (notif.type === 'warning') {
    banner.classList.add('warning');
  }

  if (titleEl) titleEl.textContent = notif.title || 'Handover Update';
  if (descEl) descEl.textContent = notif.message || '';
  banner.classList.remove('hidden');
}

async function checkHandoverNotifications() {
  try {
    const data = await apiRequest('/api/status');
    if (data.versionInfo) updateSettingsVersionBadge(data.versionInfo);
    if (data.status) applyStatus(data.status);
    if (data.handoverNotification) {
      showHandoverResultBanner(data.handoverNotification);
    }
  } catch (_) { }
}

document.getElementById('dismissHandoverResultBtn')?.addEventListener('click', async () => {
  document.getElementById('handoverResultBanner')?.classList.add('hidden');
  try {
    await apiRequest('/api/shift/handover/notification/dismiss', 'POST');
  } catch (_) { }
});

// ── Ticker Handler ───────────────────────────────────────────────────────────
function updateTicker(msg) {
  const el = document.getElementById('liveTickerText');
  if (el) el.textContent = msg;
}

// ── Shift Actions ────────────────────────────────────────────────────────────
document.getElementById('startShiftBtn')?.addEventListener('click', async () => {
  if (currentUser && !currentUser.totpEnabled) {
    alert('Microsoft Authenticator (2FA) is mandatory before starting a shift. Open Settings → Two-Factor Authentication (2FA) first.');
    return;
  }
  if (currentUser && !currentUser.microsoftConnected) {
    alert('Connecting your Microsoft Outlook & Teams session is mandatory before starting a shift. Open Settings → Microsoft Account first.');
    return;
  }
  const selectedClients = shiftTargetPicker ? shiftTargetPicker.getSelection() : [];
  if (selectedClients.length === 0) {
    alert('Please select at least one Client before starting the shift.');
    return;
  }
  // Synchronously prime audio within click gesture BEFORE await fetch (critical for Safari)
  primeAudioFromGesture({ preview: false });
  try {
    await apiRequestWithVoiceReadiness('/api/shift/start', {
      mode: 'roster_slot',
      selectedClients,
      backupUserId: getSelectedBackupUserId(),
    });
  } catch (err) {
    alert(`Could not start shift: ${err.message}`);
  }
});

document.getElementById('stopShiftBtn')?.addEventListener('click', async () => {
  if (!confirm('Are you sure you want to stop the incident monitoring shift?')) return;
  try {
    await apiRequest('/api/shift/stop', 'POST', {
      reason: 'Stopped by operator from UI',
    });
  } catch (err) {
    alert(`Could not stop shift: ${err.message}`);
  }
});

// ── Shift Handover Modal & Two-Phase Flow (Request -> Accept) ────────────────
async function openHandoverModal() {
  const modal = document.getElementById('handoverModal');
  const targetSelect = document.getElementById('modalHandoverTargetSelect');
  const activeRunnerDisplay = document.getElementById('modalActiveRunnerDisplay');
  const errBox = document.getElementById('handoverModalError');
  if (!modal || !targetSelect) return;

  if (errBox) errBox.classList.add('hidden');

  const activeEng = latestStatus?.activeEngineer;
  if (!activeEng && (!latestStatus || latestStatus.state === 'IDLE')) {
    alert('Automation is not currently running. Start an automation shift first before initiating a handover.');
    return;
  }

  if (activeRunnerDisplay) {
    if (activeEng) {
      activeRunnerDisplay.textContent = `${activeEng.name} (@${activeEng.username})`;
    } else {
      activeRunnerDisplay.textContent = 'None (Idle)';
    }
  }

  targetSelect.innerHTML = '<option value="">Loading eligible engineers...</option>';
  try {
    const data = await apiRequest('/api/users');
    const nextRosterId = latestStatus?.nextRosterEngineerId || null;
    const eligible = data.users.filter((u) => {
      if (!u.active || u.role !== 'DUTY_ENGINEER') return false;
      if (activeEng && u.id === activeEng.id) return false;
      return nextRosterId ? u.id === nextRosterId : false;
    });
    if (eligible.length === 0) {
      targetSelect.innerHTML = '<option value="">No next-shift Duty Engineer assigned in Weekly Roster</option>';
    } else {
      targetSelect.innerHTML = '';
      eligible.forEach((u) => {
        const opt = document.createElement('option');
        opt.value = u.id;
        opt.textContent = `${u.name} (@${u.username}) — Next Roster Shift`;
        targetSelect.appendChild(opt);
      });
      targetSelect.value = eligible[0].id;
    }
  } catch (err) {
    targetSelect.innerHTML = `<option value="">Error loading users: ${err.message}</option>`;
  }

  modal.classList.remove('hidden');
}

document.getElementById('openHandoverModalBtn')?.addEventListener('click', openHandoverModal);

document.getElementById('handoverModalForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const toUserId = document.getElementById('modalHandoverTargetSelect').value;
  const confirmBtn = document.getElementById('confirmHandoverBtn');
  const errBox = document.getElementById('handoverModalError');

  if (errBox) errBox.classList.add('hidden');

  if (!toUserId) {
    if (errBox) {
      errBox.textContent = 'Please select an incoming duty engineer.';
      errBox.classList.remove('hidden');
    }
    return;
  }

  try {
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Sending Handover Request...';
    }

    const res = await apiRequest('/api/shift/handover/request', 'POST', {
      toUserId: parseInt(toUserId, 10),
      mode: 'standard_8h',
    });

    document.getElementById('handoverModal').classList.add('hidden');
    document.getElementById('handoverResultBanner')?.classList.add('hidden');
    if (res.pendingHandover && latestStatus) {
      applyStatus({ ...latestStatus, pendingHandover: res.pendingHandover });
    }
  } catch (err) {
    if (errBox) {
      errBox.textContent = `Handover request failed: ${err.message}`;
      errBox.classList.remove('hidden');
    } else {
      alert(`Handover request failed: ${err.message}`);
    }
  } finally {
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width: 15px; height: 15px; margin-right: 6px;">
          <polyline points="23 4 23 10 17 10"></polyline>
          <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
        </svg>
        Request Shift Handover
      `;
    }
  }
});

// Phase 1 via 10-min overlap banner inline select
document.getElementById('executeHandoverBtn')?.addEventListener('click', async () => {
  const toUserId = document.getElementById('handoverTargetSelect').value;
  if (!toUserId) {
    alert('Please select a duty engineer to request handover to.');
    return;
  }
  try {
    const res = await apiRequest('/api/shift/handover/request', 'POST', { toUserId: parseInt(toUserId, 10) });
    document.getElementById('handoverResultBanner')?.classList.add('hidden');
    if (res.pendingHandover && latestStatus) {
      applyStatus({ ...latestStatus, pendingHandover: res.pendingHandover });
    }
  } catch (err) {
    alert(`Handover request failed: ${err.message}`);
  }
});

// Phase 2: Accept Handover (stops A's automation, starts B's automation, notifies both A & B)
async function handleAcceptHandover(triggerBtn) {
  const modal = document.getElementById('incomingHandoverModal');
  if (modal && modal.classList.contains('hidden')) {
    const pending = latestStatus?.pendingHandover || {
      fromUser: latestStatus?.activeEngineer || { name: 'Outgoing Engineer', username: '' },
      durationHours: 8,
    };
    await openIncomingHandoverModal(pending);
    return;
  }

  const origHtml = triggerBtn ? triggerBtn.innerHTML : '';
  const errEl = document.getElementById('incomingHandoverError');
  if (errEl) errEl.classList.add('hidden');

  const selectedClients = handoverTargetPicker ? handoverTargetPicker.getSelection() : [];
  if (selectedClients.length === 0) {
    if (errEl) {
      errEl.textContent = 'Please select at least one Client to monitor during your shift.';
      errEl.classList.remove('hidden');
    }
    return;
  }

  try {
    // Synchronously prime audio within click gesture BEFORE await fetch (critical for Safari)
    primeAudioFromGesture({ preview: false });
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'Stopping Previous & Starting Automation...';
    }

    const res = await apiRequestWithVoiceReadiness('/api/shift/handover/accept', {
      selectedClients,
      backupUserId: getSelectedBackupUserId(),
    });
    if (!res) return; // engineer chose not to continue after voice warnings
    modal?.classList.add('hidden');

    if (res.versionInfo) updateSettingsVersionBadge(res.versionInfo);
    showHandoverResultBanner({
      id: `ho_ok_${res.session?.startedAt || Date.now()}`,
      type: 'success',
      title: res.message && /self-claimed|directly/i.test(res.message) ? 'Handover Self-Claimed' : 'Handover Successful',
      message: res.message || 'Handover accepted! Automation has been stopped on the previous engineer\'s side and started under your control.',
    });
  } catch (err) {
    if (errEl && !modal?.classList.contains('hidden')) {
      errEl.textContent = `Failed to accept handover: ${err.message}`;
      errEl.classList.remove('hidden');
    } else {
      alert(`Failed to accept handover: ${err.message}`);
    }
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.innerHTML = origHtml;
    }
  }
}

document.getElementById('acceptHandoverBtn')?.addEventListener('click', (e) => {
  handleAcceptHandover(e.currentTarget);
});

document.getElementById('modalAcceptHandoverBtn')?.addEventListener('click', (e) => {
  handleAcceptHandover(e.currentTarget);
});

document.getElementById('claimHandoverBtn')?.addEventListener('click', (e) => {
  handleAcceptHandover(e.currentTarget);
});

// Cancel (by A/Admin) or Decline (by B) pending handover request
async function handleCancelOrDeclineHandover() {
  try {
    await apiRequest('/api/shift/handover/cancel', 'POST');
    document.getElementById('incomingHandoverModal')?.classList.add('hidden');
  } catch (err) {
    alert(`Failed to update handover request: ${err.message}`);
  }
}

document.getElementById('cancelHandoverBtn')?.addEventListener('click', handleCancelOrDeclineHandover);
document.getElementById('declineHandoverBtn')?.addEventListener('click', handleCancelOrDeclineHandover);
document.getElementById('modalDeclineHandoverBtn')?.addEventListener('click', handleCancelOrDeclineHandover);

// Silence alarm button
document.getElementById('silenceAlarmBtn')?.addEventListener('click', async () => {
  if (latestStatus?.alarmSequence) {
    lastAcknowledgedAlarmSequence = Number(latestStatus.alarmSequence);
  }
  if (clientDisconnectActive) {
    clientDisconnectSilenced = true;
    stopBuzzer();
    if (!latestStatus?.alarmActive) {
      document.getElementById('alarmBanner')?.classList.add('hidden');
      return;
    }
  }
  try {
    await apiRequest('/api/alarm/stop', 'POST');
    document.getElementById('alarmBanner')?.classList.remove('resolved-banner');
    document.getElementById('alarmBanner')?.classList.add('hidden');
    stopBuzzer();
  } catch (err) {
    if (!clientDisconnectActive) {
      alert(`Failed to silence alarm: ${err.message}`);
    }
  }
});

// ── Tabs Navigation & Settings Sub-Pages ─────────────────────────────────────
const SETTINGS_VIEW_MAP = {
  clients: { id: 'settingsViewClients', label: 'Client Monitoring' },
  users: { id: 'settingsViewUsers', label: 'User Management' },
  shiftDefaults: { id: 'settingsViewShiftDefaults', label: 'Shift Defaults' },
  emailConfig: { id: 'settingsViewEmailConfig', label: 'Email Configuration' },
  audits: { id: 'settingsViewAudits', label: 'Audit Trail' },
  engMicrosoft: { id: 'settingsViewEngMicrosoft', label: 'Microsoft Account' },
  engOncall: { id: 'settingsViewEngOncall', label: 'OnCall Phone Setup' },
  security2fa: { id: 'settingsViewSecurity2fa', label: 'Two-Factor Authentication' },
  engAudio: { id: 'settingsViewEngAudio', label: 'Buzzer & Audio Calibration' },
};

function openSettingsSubpage(viewName = 'main') {
  const mainMenu = document.getElementById('settingsMainMenu');
  const backBtn = document.getElementById('settingsBackBtn');
  const crumbCurrent = document.getElementById('settingsBreadcrumbCurrent');
  document.getElementById('settingsAlertSuccess')?.classList.add('hidden');
  document.getElementById('settingsAlertError')?.classList.add('hidden');

  document.querySelectorAll('.settings-subpage').forEach((sec) => {
    sec.classList.add('hidden');
  });

  const entry = SETTINGS_VIEW_MAP[viewName];
  if (!entry) {
    mainMenu?.classList.remove('hidden');
    backBtn?.classList.add('hidden');
    if (crumbCurrent) crumbCurrent.textContent = 'main';
    update2faHeaderButton();
    updateReadinessUI();
    updateOncallHeaderButton();
    return;
  }

  mainMenu?.classList.add('hidden');
  backBtn?.classList.remove('hidden');
  if (crumbCurrent) crumbCurrent.textContent = entry.label;
  document.getElementById(entry.id)?.classList.remove('hidden');

  if (viewName === 'clients' || viewName === 'shiftDefaults' || viewName === 'emailConfig') {
    loadSystemSettings();
  } else if (viewName === 'users') {
    loadUsersTable();
  } else if (viewName === 'audits') {
    loadAuditsTable();
  } else if (viewName === 'engMicrosoft') {
    updateReadinessUI();
  } else if (viewName === 'engOncall') {
    populateMyOncallForm();
  } else if (viewName === 'security2fa') {
    renderSecurity2faView();
  } else if (viewName === 'engAudio') {
    syncBuzzerVolumeUi(getMyAlarmVolume());
  }
}

function syncAdminAutoRefreshUi(lastUpdatedDate = null) {
  const paused = adminAutoRefreshPaused;
  document.querySelectorAll('.admin-refresh-status').forEach((el) => {
    el.className = `badge admin-refresh-status ${paused ? 'badge-warning' : 'badge-ok'}`;
    el.innerHTML = paused
      ? '<span class="status-dot amber"></span> Auto-refresh: Paused'
      : '<span class="status-dot green-pulse"></span> Auto-refresh: 5s';
  });
  document.querySelectorAll('.admin-refresh-toggle-btn').forEach((btn) => {
    btn.textContent = paused ? 'Resume' : 'Pause';
  });
  if (lastUpdatedDate) {
    const ts = lastUpdatedDate.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
    document.querySelectorAll('.admin-refresh-last').forEach((el) => {
      el.textContent = `Last: ${ts} IST`;
    });
  }
}

async function runAdminAutoRefreshTick() {
  if (!authToken || currentUser?.role !== 'ADMIN' || adminAutoRefreshPaused || adminAutoRefreshInFlight || document.hidden) {
    return;
  }
  const hasOpenModal = Array.from(document.querySelectorAll('.modal-overlay')).some((m) => !m.classList.contains('hidden'));
  if (hasOpenModal) return;

  adminAutoRefreshInFlight = true;
  try {
    const dashActive = document.getElementById('adminDashboardTab')?.classList.contains('active');
    const settingsActive = document.getElementById('settingsTab')?.classList.contains('active');
    const usersVisible = settingsActive && !document.getElementById('settingsViewUsers')?.classList.contains('hidden');
    const auditsVisible = settingsActive && !document.getElementById('settingsViewAudits')?.classList.contains('hidden');

    if (dashActive) {
      await loadAdminDashboard();
    } else if (usersVisible) {
      await loadUsersTable({ silent: true });
    } else if (auditsVisible) {
      await loadAuditsTable({ silent: true });
    }
  } finally {
    adminAutoRefreshInFlight = false;
  }
}

function startAdminAutoRefresh() {
  stopAdminAutoRefresh();
  adminAutoRefreshPaused = false;
  syncAdminAutoRefreshUi(new Date());
  adminAutoRefreshTimer = setInterval(runAdminAutoRefreshTick, 5000);
}

function stopAdminAutoRefresh() {
  if (adminAutoRefreshTimer) {
    clearInterval(adminAutoRefreshTimer);
    adminAutoRefreshTimer = null;
  }
  adminAutoRefreshInFlight = false;
}

document.querySelectorAll('.admin-refresh-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    adminAutoRefreshPaused = !adminAutoRefreshPaused;
    syncAdminAutoRefreshUi();
    if (!adminAutoRefreshPaused) {
      runAdminAutoRefreshTick();
    }
  });
});

async function loadAdminDashboard() {
  if (!currentUser || currentUser.role !== 'ADMIN') return;
  try {
    const [statusRes, usersRes, settingsRes, rosterRes, auditsRes] = await Promise.all([
      apiRequest('/api/status').catch(() => null),
      apiRequest('/api/users').catch(() => null),
      apiRequest('/api/settings').catch(() => null),
      apiRequest('/api/roster').catch(() => null),
      apiRequest('/api/audits').catch(() => null),
    ]);

    if (statusRes?.versionInfo) updateSettingsVersionBadge(statusRes.versionInfo);
    if (statusRes?.status) applyStatus(statusRes.status);
    loadVoiceStatus();

    if (usersRes?.users) {
      const engineers = usersRes.users.filter((u) => u.role === 'DUTY_ENGINEER' && u.active);
      const ready2fa = engineers.filter((u) => u.totp_enabled).length;
      const isVoice = currentUser.phoneProvider === 'asterisk';
      const readyOncall = engineers.filter((u) => (isVoice ? u.voice_configured : u.oncall_configured)).length;
      const countEl = document.getElementById('adminDashEngCount');
      const subEl = document.getElementById('adminDashEngSub');
      if (countEl) countEl.textContent = String(engineers.length);
      if (subEl) subEl.textContent = `${ready2fa} 2FA ready · ${readyOncall} ${isVoice ? 'voice ext. set' : 'OnCall set'}`;
    }

    if (settingsRes?.settings?.clients) {
      const clients = settingsRes.settings.clients;
      const activeNames = clients.filter((c) => c.supported).map((c) => c.name);
      const countEl = document.getElementById('adminDashClientCount');
      const tagEl = document.getElementById('adminDashClientTag');
      const subEl = document.getElementById('adminDashClientSub');
      if (countEl) countEl.textContent = String(clients.length);
      if (tagEl) tagEl.textContent = activeNames.length ? `${activeNames.join(', ')} Active` : 'None Active';
      if (subEl) subEl.textContent = `${activeNames.length} active · ${clients.length - activeNames.length} coming soon`;
    }

    if (rosterRes?.roster?.slots) {
      const assigned = rosterRes.roster.slots.filter((s) => Boolean(s.userId)).length;
      const covEl = document.getElementById('adminDashShiftCoverage');
      const subEl = document.getElementById('adminDashShiftSub');
      if (covEl) covEl.textContent = `${assigned} / 21`;
      if (subEl) subEl.textContent = `${21 - assigned} open slots this week`;
    }

    const tbody = document.getElementById('adminDashAuditsBody');
    if (tbody && auditsRes?.audits) {
      const rows = auditsRes.audits.slice(0, 8);
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--text-tertiary);">No recent operational audit events.</td></tr>';
      } else {
        tbody.innerHTML = '';
        rows.forEach((a) => {
          const tr = document.createElement('tr');
          const timeStr = new Date(a.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
          tr.innerHTML = `
            <td style="font-family:var(--font-mono);font-size:0.78rem;color:var(--text-tertiary);">${timeStr} IST</td>
            <td><strong>${escapeHtml(a.name || 'System')}</strong> <span style="color:var(--text-tertiary);font-size:0.78rem">(@${escapeHtml(a.username || 'sys')})</span></td>
            <td><span class="badge badge-idle">${escapeHtml(a.action)}</span></td>
            <td style="font-size:0.8rem;color:var(--text-secondary);">${escapeHtml(a.details || '')}</td>
          `;
          tbody.appendChild(tr);
        });
      }
    }
    syncAdminAutoRefreshUi(new Date());
  } catch (_) {}
}

document.querySelectorAll('.open-settings-view-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    openSettingsSubpage(btn.getAttribute('data-settings-view'));
  });
});

document.getElementById('settingsBackBtn')?.addEventListener('click', () => {
  openSettingsSubpage('main');
});

document.getElementById('adminDashOpenClientsBtn')?.addEventListener('click', () => {
  switchTab('settingsTab');
  openSettingsSubpage('clients');
});

document.getElementById('adminDashOpenAuditsBtn')?.addEventListener('click', () => {
  switchTab('settingsTab');
  openSettingsSubpage('audits');
});

function switchTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-tab') === tabId);
  });
  document.querySelectorAll('.tab-content').forEach((c) => {
    c.classList.toggle('active', c.id === tabId);
  });

  if (tabId === 'adminDashboardTab') loadAdminDashboard();
  if (tabId === 'scheduleTab') loadWeeklyShifts();
  if (tabId === 'settingsTab') openSettingsSubpage('main');
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchTab(btn.getAttribute('data-tab'));
  });
});

// ── User Management ──────────────────────────────────────────────────────────
function getSelectedBackupUserId() {
  const val = document.getElementById('shiftBackupSelect')?.value;
  return val ? parseInt(val, 10) : undefined;
}

function populateBackupSelect(users = []) {
  const group = document.getElementById('shiftBackupGroup');
  const sel = document.getElementById('shiftBackupSelect');
  if (!group || !sel) return;
  const show = currentUser?.role === 'DUTY_ENGINEER' && currentUser.phoneProvider === 'asterisk';
  group.classList.toggle('hidden', !show);
  if (!show) return;
  const prev = sel.value;
  const others = users.filter((u) => u.active && u.role === 'DUTY_ENGINEER' && u.id !== currentUser.id);
  sel.innerHTML = '<option value="">Auto (next roster engineer)</option>' + others
    .map((u) => `<option value="${u.id}">${escapeHtml(u.name)} (@${escapeHtml(u.username)})${u.voice_configured ? '' : ' — no ext.'}</option>`)
    .join('');
  if (others.some((u) => String(u.id) === prev)) sel.value = prev;
}

async function loadUsersForSelects() {
  try {
    const data = await apiRequest('/api/users');
    cachedUsersById.clear();
    (data.users || []).forEach((u) => cachedUsersById.set(u.id, u));
    populateBackupSelect(data.users || []);
    loadVoiceStatus();

    const handoverSelect = document.getElementById('handoverTargetSelect');
    const modalHandoverSelect = document.getElementById('modalHandoverTargetSelect');
    const activeId = latestStatus?.activeEngineer?.id;
    const nextRosterId = latestStatus?.nextRosterEngineerId || null;

    const eligible = data.users.filter((u) => {
      if (!u.active || u.role !== 'DUTY_ENGINEER' || u.id === activeId) return false;
      return nextRosterId ? u.id === nextRosterId : false;
    });
    for (const [sel, placeholder] of [
      [handoverSelect, 'No next-shift engineer assigned'],
      [modalHandoverSelect, 'No next-shift engineer assigned'],
    ]) {
      if (!sel) continue;
      if (eligible.length === 0) {
        sel.innerHTML = `<option value="">${placeholder}</option>`;
      } else {
        sel.innerHTML = '';
        eligible.forEach((u) => {
          const opt = document.createElement('option');
          opt.value = u.id;
          opt.textContent = `${u.name} (@${u.username})`;
          sel.appendChild(opt);
        });
        sel.value = eligible[0].id;
      }
    }
    if (latestStatus) applyStatus(latestStatus);
  } catch (_) { }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function loadUsersTable({ silent = false } = {}) {
  const tbody = document.getElementById('usersTableBody');
  if (!tbody) return;
  if (!silent) tbody.innerHTML = '<tr><td colspan="10">Loading users...</td></tr>';

  try {
    const [data, voiceStates] = await Promise.all([
      apiRequest('/api/users'),
      currentUser.phoneProvider === 'asterisk'
        ? apiRequest('/api/voice/endpoints').catch(() => ({ endpoints: [] }))
        : Promise.resolve({ endpoints: [] }),
    ]);
    const voiceStateById = new Map((voiceStates.endpoints || []).map((e) => [e.userId, e]));
    cachedUsersById.clear();
    tbody.innerHTML = '';
    data.users.forEach((u, index) => {
      cachedUsersById.set(u.id, u);
      const isEngineer = u.role === 'DUTY_ENGINEER';
      const oncallBadge = !isEngineer
        ? '<span style="color:var(--text-tertiary);font-size:0.78rem;">N/A</span>'
        : u.oncall_configured
          ? '<span class="badge badge-ok"><span class="status-dot green"></span>Configured</span>'
          : `<span class="badge ${u.active ? 'badge-warning' : 'badge-idle'}"><span class="status-dot ${u.active ? 'amber' : 'gray'}"></span>Not Set</span>`;
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td style="font-family:var(--font-mono);font-size:0.78rem;color:var(--text-tertiary);">${index + 1}</td>
        <td>
          <strong>${escapeHtml(u.username)}</strong>
          ${u.must_change_password ? '<br><span class="badge badge-warning" style="font-size:0.62rem;margin-top:2px;">PWD RESET REQ</span>' : ''}
        </td>
        <td>${escapeHtml(u.name)}</td>
        <td style="color:var(--text-secondary);">${escapeHtml(u.email)}</td>
        <td><span class="badge ${u.role === 'ADMIN' ? 'badge-role' : 'badge-ok'}">${escapeHtml(u.role)}</span></td>
        <td>
          <span class="badge ${u.totp_enabled ? 'badge-ok' : 'badge-idle'}">
            <span class="status-dot ${u.totp_enabled ? 'green' : 'gray'}"></span>
            ${u.totp_enabled ? 'Enabled' : 'Not Setup'}
          </span>
        </td>
        <td>${oncallBadge}</td>
        <td>${u.voice_endpoint
          ? `<span class="badge badge-ok" style="font-family:var(--font-mono);">${escapeHtml(u.voice_endpoint)}</span>${voiceStateBadge(voiceStateById.get(u.id)?.state)}${u.voice_device === 'ios' ? '<br><span class="badge badge-warning" style="font-size:0.62rem;margin-top:2px;" title="Phase 1: iOS relies on console/buzzer">iOS</span>' : ''}`
          : '<span class="badge badge-idle"><span class="status-dot gray"></span>Not Set</span>'}</td>
        <td>
          <span class="badge ${u.active ? 'badge-ok' : 'badge-down'}">
            <span class="status-dot ${u.active ? 'green' : 'red'}"></span>
            ${u.active ? 'ACTIVE' : 'INACTIVE'}
          </span>
        </td>
        <td>
          <div style="display:flex;gap:0.35rem;align-items:center;flex-wrap:wrap;">
            <button type="button" class="btn btn-xs btn-outline" data-user-action="reset-pwd" data-user-id="${u.id}" title="Reset temporary password">
              Reset Pwd
            </button>
            <button type="button" class="btn btn-xs btn-outline" data-user-action="set-voice" data-user-id="${u.id}" title="Set Asterisk voice extension (e.g. PJSIP/1001)">
              Set Ext.
            </button>
            ${u.voice_endpoint && currentUser.phoneProvider === 'asterisk' ? `
              <button type="button" class="btn btn-xs btn-warning" data-user-action="test-call" data-user-id="${u.id}" title="Ring this user's softphone once">
                Test Call
              </button>
            ` : ''}
            ${u.totp_enabled ? `
              <button type="button" class="btn btn-xs btn-outline" data-user-action="reset-2fa" data-user-id="${u.id}" title="Reset Microsoft Authenticator 2FA">
                Reset 2FA
              </button>
            ` : ''}
            ${u.id !== currentUser.id ? `
              <button type="button" class="btn btn-xs ${u.active ? 'btn-outline-danger' : 'btn-outline'}" data-user-action="toggle-active" data-user-id="${u.id}" data-next-active="${u.active ? 0 : 1}">
                ${u.active ? 'Deactivate' : 'Activate'}
              </button>
              <button type="button" class="btn btn-xs btn-danger" data-user-action="delete" data-user-id="${u.id}" title="Permanently delete user">
                Delete
              </button>
            ` : '<span class="text-muted" style="font-size:0.75rem">(You)</span>'}
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    });
    if (currentUser?.role === 'ADMIN') syncAdminAutoRefreshUi(new Date());
  } catch (err) {
    if (!silent) tbody.innerHTML = `<tr><td colspan="10" class="alert-error">${escapeHtml(err.message)}</td></tr>`;
  }
}

document.getElementById('usersTableBody')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-user-action]');
  if (!btn) return;
  const userId = parseInt(btn.getAttribute('data-user-id'), 10);
  const u = cachedUsersById.get(userId);
  if (!u) return;
  const action = btn.getAttribute('data-user-action');
  if (action === 'reset-pwd') {
    window.adminResetPassword(u.id, u.username);
  } else if (action === 'reset-2fa') {
    window.adminReset2fa(u.id, u.username);
  } else if (action === 'toggle-active') {
    const nextActive = parseInt(btn.getAttribute('data-next-active'), 10);
    window.toggleUserStatus(u.id, nextActive);
  } else if (action === 'delete') {
    window.adminDeleteUser(u.id, u.username, u.name);
  } else if (action === 'set-voice') {
    window.adminSetVoiceEndpoint(u);
  } else if (action === 'test-call') {
    placeTestCall(u.id, null, null);
  }
});

window.adminSetVoiceEndpoint = async function (u) {
  const value = prompt(`Asterisk voice extension for ${u.name} (@${u.username}).\nExample: PJSIP/1001 (leave blank to clear):`, u.voice_endpoint || '');
  if (value === null) return;
  try {
    await apiRequest(`/api/users/${u.id}`, 'PUT', { voiceEndpoint: value.trim() });
    loadUsersTable();
  } catch (err) {
    alert(`Failed to set voice extension: ${err.message}`);
  }
};

window.adminDeleteUser = async function (userId, username, name) {
  if (!confirm(`Permanently delete ${name} (@${username})?\n\nThis will remove their account, saved Microsoft browser session, and shift assignments. This action cannot be undone.`)) {
    return;
  }
  try {
    const res = await apiRequest(`/api/users/${userId}`, 'DELETE');
    cachedActiveEngineers = [];
    await loadUsersTable();
    loadUsersForSelects();
    loadWeeklyShifts();
    loadAdminDashboard();
    alert(res.message || `User ${username} deleted permanently.`);
  } catch (err) {
    alert(`Failed to delete user: ${err.message}`);
  }
};

window.adminResetPassword = async function (userId, username) {
  const tempPassword = prompt(`Enter temporary password (8–20 characters) for ${username} (or leave default "TempPass@123"):`, 'TempPass@123');
  if (tempPassword === null) return;
  const trimmed = tempPassword.trim();
  const finalTemp = trimmed === '' ? undefined : tempPassword;
  if (finalTemp !== undefined) {
    const pwErr = validateTempPasswordClient(finalTemp);
    if (pwErr) {
      alert(pwErr);
      return;
    }
  }
  try {
    const res = await apiRequest(`/api/users/${userId}/reset-password`, 'POST', {
      tempPassword: finalTemp,
    });
    alert(res.message || 'Password reset successfully.');
    loadUsersTable();
  } catch (err) {
    alert(`Failed to reset password: ${err.message}`);
  }
};

window.adminReset2fa = async function (userId, username) {
  if (!confirm(`Reset Microsoft Authenticator 2FA for ${username}? They will be able to log in with password and re-enroll 2FA.`)) return;
  try {
    const res = await apiRequest(`/api/users/${userId}/reset-2fa`, 'POST');
    if (currentUser && currentUser.id === userId) {
      currentUser.totpEnabled = false;
      update2faHeaderButton();
    }
    alert(res.message || '2FA reset successfully.');
    loadUsersTable();
  } catch (err) {
    alert(`Failed to reset 2FA: ${err.message}`);
  }
};

window.toggleUserStatus = async function (userId, newStatus) {
  try {
    await apiRequest(`/api/users/${userId}`, 'PUT', { active: newStatus });
    cachedActiveEngineers = [];
    loadUsersTable();
    loadUsersForSelects();
  } catch (err) {
    alert(`Failed to update user: ${err.message}`);
  }
};

// Create User Modal
document.getElementById('createUserModalBtn')?.addEventListener('click', () => {
  document.getElementById('createUserModal').classList.remove('hidden');
});

document.getElementById('createUserForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = document.getElementById('newUsername').value.trim();
  const name = document.getElementById('newName').value.trim();
  const email = document.getElementById('newEmail').value.trim();
  const role = document.getElementById('newRole').value;
  const password = document.getElementById('newPassword').value;
  const voiceEndpoint = document.getElementById('newVoiceEndpoint')?.value.trim() || '';
  const submitBtn = e.target.querySelector('button[type="submit"]');

  const tempErr = validateTempPasswordClient(password);
  if (tempErr) {
    alert(tempErr);
    return;
  }

  try {
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating & Sending Email...'; }
    const res = await apiRequest('/api/users', 'POST', { username, name, email, role, password, voiceEndpoint });
    document.getElementById('createUserModal').classList.add('hidden');
    document.getElementById('createUserForm').reset();
    cachedActiveEngineers = [];
    loadUsersTable();
    loadUsersForSelects();
    alert(res.message || 'User created successfully.');
  } catch (err) {
    alert(`Failed to create user: ${err.message}`);
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create User'; }
  }
});

// ── Weekly Schedule Matrix Planner ──────────────────────────────────────────
const SHIFT_SLOTS = [
  {
    slotIndex: 0,
    startTime: '12:00',
    endTime: '20:00',
    headerLabel: '12 noon – 8 PM',
  },
  {
    slotIndex: 1,
    startTime: '20:00',
    endTime: '04:00',
    headerLabel: '8 PM – 4 AM (overnight)',
  },
  {
    slotIndex: 2,
    startTime: '04:00',
    endTime: '12:00',
    headerLabel: '4 AM – 12 noon (next day)',
  },
];

function getIstTodayIso() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function addDaysIso(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function getMondayIso(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return dt.toISOString().slice(0, 10);
}

function formatMonthDayLong(isoDate) {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  return dt.toLocaleString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function formatMonthDayShort(isoDate) {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  return dt.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function getTargetWeekStart(offsetWeeks = 0) {
  const currentMonday = getMondayIso(getIstTodayIso());
  return addDaysIso(currentMonday, offsetWeeks * 7);
}

function showScheduleToast(msg) {
  const toast = document.getElementById('scheduleSaveToast');
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => {
    toast.classList.add('hidden');
  }, 2000);
}

async function loadActiveDutyEngineers(force = false) {
  if (force || !cachedActiveEngineers || cachedActiveEngineers.length === 0) {
    const uData = await apiRequest('/api/users');
    cachedActiveEngineers = (uData.users || []).filter((u) => u.active && u.role === 'DUTY_ENGINEER');
  }
  return cachedActiveEngineers;
}

function syncRosterEditControls() {
  const isAdmin = currentUser?.role === 'ADMIN';
  const table = document.getElementById('shiftMatrixTable');
  const editBtn = document.getElementById('schedEditModeBtn');
  const rotateBtn = document.getElementById('schedAutoRotateBtn');
  const clearBtn = document.getElementById('schedClearAllBtn');

  if (!isAdmin) {
    isRosterEditMode = false;
  }

  table?.classList.toggle('is-edit-mode', Boolean(isAdmin && isRosterEditMode));
  if (editBtn) {
    editBtn.textContent = isRosterEditMode ? '✓ Done Editing' : '✎ Edit Roster';
    editBtn.classList.toggle('btn-success', isRosterEditMode);
    editBtn.classList.toggle('btn-primary', !isRosterEditMode);
  }
  rotateBtn?.classList.toggle('hidden', !(isAdmin && isRosterEditMode));
  clearBtn?.classList.toggle('hidden', !(isAdmin && isRosterEditMode));
}

function renderRosterTable(roster, flashKey = null) {
  const tbody = document.getElementById('shiftMatrixBody');
  const banner = document.getElementById('scheduleWeekHeading');
  if (!roster) return;
  currentRosterData = roster;

  if (banner) {
    banner.textContent = `${formatMonthDayLong(roster.weekStart)} – ${formatMonthDayLong(roster.weekEnd)}`;
  }

  if (!tbody) return;
  tbody.innerHTML = '';

  const isAdmin = currentUser?.role === 'ADMIN';
  syncRosterEditControls();

  (roster.days || []).forEach((day) => {
    const tr = document.createElement('tr');
    if (day.isToday && currentWeekOffset === 0) {
      tr.className = 'today-row';
    }

    // 1. Monitoring period column: "Dec 14 – Dec 15" / "(Monday)"
    const tdPeriod = document.createElement('td');
    tdPeriod.className = 'period-cell';
    tdPeriod.innerHTML = `
      <div class="period-dates">${formatMonthDayShort(day.shiftDate)} – ${formatMonthDayShort(day.nextDate)}</div>
      <div class="period-day">(${escapeHtml(day.dayName)})</div>
    `;
    tr.appendChild(tdPeriod);

    // 2. 3 Shift slots
    SHIFT_SLOTS.forEach((slotDef) => {
      const slot = (day.slots || []).find((s) => s.startTime === slotDef.startTime) || {
        shiftDate: day.shiftDate,
        dayOfWeek: day.dayOfWeek,
        startTime: slotDef.startTime,
        endTime: slotDef.endTime,
        userId: null,
        userName: null,
        isOverride: false,
        originalUserName: null,
        reason: '',
      };

      const td = document.createElement('td');
      td.className = 'roster-cell';
      const cellKey = `${day.shiftDate}|${slotDef.startTime}`;
      if (flashKey && flashKey === cellKey) {
        td.classList.add('saved-flash');
        setTimeout(() => td.classList.remove('saved-flash'), 900);
      }

      const inner = document.createElement('div');
      inner.className = 'roster-cell-inner';

      const main = document.createElement('div');
      main.className = 'roster-cell-main';

      const assigneeSpan = document.createElement('span');
      const isSelf = Boolean(currentUser && slot.userId && slot.userId === currentUser.id);
      if (slot.userName) {
        assigneeSpan.className = `roster-assignee${isSelf ? ' is-self' : ''}`;
        assigneeSpan.textContent = slot.userName;
      } else {
        assigneeSpan.className = 'roster-assignee is-unassigned';
        assigneeSpan.textContent = '— Unassigned —';
      }
      main.appendChild(assigneeSpan);

      if (slot.isOverride) {
        const note = document.createElement('span');
        note.className = 'roster-override-note';
        if (slot.originalUserName && slot.originalUserName !== slot.userName) {
          note.textContent = slot.userName
            ? `Reassigned (was ${slot.originalUserName})`
            : `Unassigned (was ${slot.originalUserName})`;
        } else if (slot.reason) {
          note.textContent = slot.reason;
        } else {
          note.textContent = 'Reassigned';
        }
        main.appendChild(note);

        const tooltipParts = [];
        if (slot.originalUserName && slot.originalUserName !== slot.userName) {
          tooltipParts.push(`Originally scheduled: ${slot.originalUserName}`);
        }
        if (slot.reason) {
          tooltipParts.push(`Reason: ${slot.reason}`);
        }
        if (tooltipParts.length) td.title = tooltipParts.join(' · ');
      }

      inner.appendChild(main);

      if (isAdmin) {
        const editIcon = document.createElement('span');
        editIcon.className = 'roster-edit-icon';
        editIcon.textContent = '✎';
        editIcon.title = 'Reassign / Edit shift';
        inner.appendChild(editIcon);

        td.addEventListener('click', () => {
          if (!isRosterEditMode) return;
          openEditShiftModal(day, slot, slotDef);
        });
      }

      td.appendChild(inner);
      tr.appendChild(td);
    });

    tbody.appendChild(tr);
  });
}

async function openEditShiftModal(day, slot, slotDef) {
  const modal = document.getElementById('editShiftModal');
  if (!modal) return;

  await loadActiveDutyEngineers(true);
  activeEditingSlot = { day, slot, slotDef };

  const periodText = `${formatMonthDayShort(day.shiftDate)} – ${formatMonthDayShort(day.nextDate)} (${day.dayName})`;
  document.getElementById('editShiftPeriodText').textContent = periodText;
  document.getElementById('editShiftSlotText').textContent = slotDef.headerLabel;
  document.getElementById('editShiftCurrentText').textContent = slot.userName
    ? `${slot.userName}${slot.isOverride ? ' (Reassigned)' : ''}`
    : 'Unassigned';

  const engSelect = document.getElementById('editShiftEngineerSelect');
  engSelect.innerHTML = '<option value="">— Unassigned —</option>';
  cachedActiveEngineers.forEach((eng) => {
    const opt = document.createElement('option');
    opt.value = eng.id;
    opt.textContent = `${eng.name} (@${eng.username})`;
    if (slot.userId === eng.id) opt.selected = true;
    engSelect.appendChild(opt);
  });

  const scopeSelect = document.getElementById('editShiftScopeSelect');
  const dateOpt = document.getElementById('editShiftScopeDateOpt');
  const templateOpt = document.getElementById('editShiftScopeTemplateOpt');
  if (dateOpt) dateOpt.textContent = `This shift date only (${formatMonthDayShort(day.shiftDate)} – ${formatMonthDayShort(day.nextDate)})`;
  if (templateOpt) templateOpt.textContent = `Weekly recurring template (All ${day.dayName}s)`;
  if (scopeSelect) scopeSelect.value = 'date';

  const reasonGroup = document.getElementById('editShiftReasonGroup');
  const reasonInput = document.getElementById('editShiftReasonInput');
  if (reasonInput) reasonInput.value = slot.reason || '';
  if (reasonGroup) reasonGroup.classList.remove('hidden');

  const revertBtn = document.getElementById('revertShiftOverrideBtn');
  revertBtn?.classList.toggle('hidden', !slot.isOverride);

  document.getElementById('editShiftError')?.classList.add('hidden');
  modal.classList.remove('hidden');
}

document.getElementById('editShiftScopeSelect')?.addEventListener('change', (e) => {
  const reasonGroup = document.getElementById('editShiftReasonGroup');
  if (reasonGroup) {
    reasonGroup.classList.toggle('hidden', e.target.value !== 'date');
  }
});

document.getElementById('editShiftForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeEditingSlot) return;
  const { day, slotDef } = activeEditingSlot;
  const errEl = document.getElementById('editShiftError');
  const saveBtn = document.getElementById('saveEditShiftBtn');
  errEl?.classList.add('hidden');

  const rawUserId = document.getElementById('editShiftEngineerSelect')?.value;
  const userId = rawUserId ? parseInt(rawUserId, 10) : null;
  const scope = document.getElementById('editShiftScopeSelect')?.value || 'date';
  const reason = scope === 'date' ? (document.getElementById('editShiftReasonInput')?.value.trim() || '') : '';

  try {
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }
    const res = await apiRequest('/api/roster/slot', 'PUT', {
      shiftDate: day.shiftDate,
      dayOfWeek: day.dayOfWeek,
      startTime: slotDef.startTime,
      userId,
      scope,
      reason,
    });
    document.getElementById('editShiftModal')?.classList.add('hidden');
    activeEditingSlot = null;
    if (res.roster) {
      renderRosterTable(res.roster, `${day.shiftDate}|${slotDef.startTime}`);
    } else {
      await loadWeeklyShifts();
    }
    showScheduleToast(scope === 'template' ? '✓ Weekly template updated' : '✓ Shift reassigned');
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Assignment'; }
  }
});

document.getElementById('revertShiftOverrideBtn')?.addEventListener('click', async () => {
  if (!activeEditingSlot) return;
  const { day, slotDef } = activeEditingSlot;
  const errEl = document.getElementById('editShiftError');
  errEl?.classList.add('hidden');
  try {
    const res = await apiRequest('/api/roster/slot', 'PUT', {
      shiftDate: day.shiftDate,
      startTime: slotDef.startTime,
      revertToTemplate: true,
    });
    document.getElementById('editShiftModal')?.classList.add('hidden');
    activeEditingSlot = null;
    if (res.roster) {
      renderRosterTable(res.roster, `${day.shiftDate}|${slotDef.startTime}`);
    } else {
      await loadWeeklyShifts();
    }
    showScheduleToast('✓ Reverted to weekly template');
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  }
});

async function loadWeeklyShifts() {
  const tbody = document.getElementById('shiftMatrixBody');
  const titleEl = document.getElementById('scheduleTabTitle');
  const subEl = document.getElementById('scheduleTabSubtitle');
  const isAdmin = currentUser?.role === 'ADMIN';

  if (titleEl && subEl) {
    if (isAdmin) {
      titleEl.textContent = 'Weekly Shift Roster';
      subEl.textContent = isRosterEditMode
        ? 'Edit Mode active — click any shift cell to reassign an unavailable engineer or update the weekly template.'
        : '24/7 duty roster. Click "Edit Roster" to reassign a shift when a duty engineer is unavailable.';
    } else {
      titleEl.textContent = 'Weekly Shift Roster';
      subEl.textContent = '24/7 team monitoring roster. Your shifts are highlighted; 5-minute handover windows occur at 11:55–12:00, 19:55–20:00, and 03:55–04:00 IST.';
    }
  }

  if (!tbody) return;

  try {
    const targetWeekStart = getTargetWeekStart(currentWeekOffset);
    if (isAdmin) {
      await loadActiveDutyEngineers();
    }
    const data = await apiRequest(`/api/roster?weekStart=${encodeURIComponent(targetWeekStart)}`);
    renderRosterTable(data.roster);
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" class="alert-error" style="text-align:center;">Failed to load roster: ${escapeHtml(err.message)}</td></tr>`;
  }
}

document.getElementById('schedEditModeBtn')?.addEventListener('click', () => {
  if (currentUser?.role !== 'ADMIN') return;
  isRosterEditMode = !isRosterEditMode;
  syncRosterEditControls();
  const subEl = document.getElementById('scheduleTabSubtitle');
  if (subEl) {
    subEl.textContent = isRosterEditMode
      ? 'Edit Mode active — click any shift cell to reassign an unavailable engineer or update the weekly template.'
      : '24/7 duty roster. Click "Edit Roster" to reassign a shift when a duty engineer is unavailable.';
  }
});

// Week Navigation & Quick Actions
document.getElementById('schedPrevWeekBtn')?.addEventListener('click', () => {
  currentWeekOffset -= 1;
  loadWeeklyShifts();
});

document.getElementById('schedCurrentWeekBtn')?.addEventListener('click', () => {
  currentWeekOffset = 0;
  loadWeeklyShifts();
});

document.getElementById('schedNextWeekBtn')?.addEventListener('click', () => {
  currentWeekOffset += 1;
  loadWeeklyShifts();
});

document.getElementById('schedAutoRotateBtn')?.addEventListener('click', async () => {
  await loadActiveDutyEngineers(true);

  if (cachedActiveEngineers.length === 0) {
    alert('No active Duty Engineers found. Please create engineers under User Management first.');
    return;
  }

  const weekLabel = document.getElementById('scheduleWeekHeading')?.textContent || 'this week';
  const names = cachedActiveEngineers.map((e) => e.name).join(', ');
  if (!confirm(`Auto-assign active duty engineers (${names}) in rotation across all 21 shifts for ${weekLabel}?`)) {
    return;
  }

  const weekStart = currentRosterData?.weekStart || getTargetWeekStart(currentWeekOffset);
  const days = currentRosterData?.days || Array.from({ length: 7 }, (_, i) => ({
    shiftDate: addDaysIso(weekStart, i),
  }));

  const assignments = [];
  let engIdx = 0;
  for (const day of days) {
    for (const slot of SHIFT_SLOTS) {
      const eng = cachedActiveEngineers[engIdx % cachedActiveEngineers.length];
      assignments.push({
        shiftDate: day.shiftDate,
        startTime: slot.startTime,
        endTime: slot.endTime,
        userId: eng.id,
      });
      engIdx++;
    }
  }

  try {
    const res = await apiRequest('/api/roster/batch', 'POST', { weekStart, assignments, scope: 'week', isReassignment: false });
    showScheduleToast('✓ Week auto-rotated');
    if (res.roster) renderRosterTable(res.roster);
    else loadWeeklyShifts();
  } catch (err) {
    alert(`Failed to auto-rotate week: ${err.message}`);
  }
});

document.getElementById('schedClearAllBtn')?.addEventListener('click', async () => {
  const weekLabel = document.getElementById('scheduleWeekHeading')?.textContent || 'this week';
  if (!confirm(`Clear all shift assignments for ${weekLabel}?`)) return;

  const weekStart = currentRosterData?.weekStart || getTargetWeekStart(currentWeekOffset);
  const days = currentRosterData?.days || Array.from({ length: 7 }, (_, i) => ({
    shiftDate: addDaysIso(weekStart, i),
  }));

  const assignments = [];
  for (const day of days) {
    for (const slot of SHIFT_SLOTS) {
      assignments.push({
        shiftDate: day.shiftDate,
        startTime: slot.startTime,
        endTime: slot.endTime,
        userId: null,
      });
    }
  }

  try {
    const res = await apiRequest('/api/roster/batch', 'POST', { weekStart, assignments, scope: 'week', isReassignment: false });
    showScheduleToast('✓ Week cleared');
    if (res.roster) renderRosterTable(res.roster);
    else loadWeeklyShifts();
  } catch (err) {
    alert(`Failed to clear schedule: ${err.message}`);
  }
});


// ── Audit Trail ──────────────────────────────────────────────────────────────
async function loadAuditsTable({ silent = false } = {}) {
  const tbody = document.getElementById('auditsTableBody');
  if (!tbody) return;
  if (!silent) tbody.innerHTML = '<tr><td colspan="4">Loading audit logs...</td></tr>';

  try {
    const data = await apiRequest('/api/audits');
    tbody.innerHTML = '';
    data.audits.forEach((a) => {
      const tr = document.createElement('tr');
      const timeStr = new Date(a.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      tr.innerHTML = `
        <td style="font-family:var(--font-mono);font-size:0.78rem;color:var(--text-tertiary);">${timeStr} IST</td>
        <td><strong>${escapeHtml(a.name || 'System')}</strong> <span style="color:var(--text-tertiary);font-size:0.78rem">(@${escapeHtml(a.username || 'sys')})</span></td>
        <td><span class="badge badge-idle">${escapeHtml(a.action)}</span></td>
        <td style="font-size:0.8rem;color:var(--text-secondary);">${escapeHtml(a.details || '')}</td>
      `;
      tbody.appendChild(tr);
    });
    if (currentUser?.role === 'ADMIN') syncAdminAutoRefreshUi(new Date());
  } catch (err) {
    if (!silent) tbody.innerHTML = `<tr><td colspan="4" class="alert-error">${escapeHtml(err.message)}</td></tr>`;
  }
}

// Close Modals
document.querySelectorAll('.closeModalBtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.modal-overlay').forEach((m) => {
      if (m.id !== 'loginModal') m.classList.add('hidden');
    });
  });
});

// ── Operational System Configuration (Admin Only) ───────────────────────────
let draftClients = [];
let selectedAdminClientId = 'mt';

function slugifyClientIdClient(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function loadSystemSettings() {
  const successAlert = document.getElementById('settingsAlertSuccess');
  const errorAlert = document.getElementById('settingsAlertError');
  if (successAlert) successAlert.classList.add('hidden');
  if (errorAlert) errorAlert.classList.add('hidden');

  try {
    const data = await apiRequest('/api/settings');
    originalSettings = data.settings;
    populateSettingsForm(data.settings);
  } catch (err) {
    if (errorAlert) {
      errorAlert.textContent = `Failed to load settings: ${err.message}`;
      errorAlert.classList.remove('hidden');
    }
  }
}

function syncDraftMtFromInputs() {
  const mt = draftClients.find((c) => c.id === 'mt');
  if (!mt) return;
  mt.config = {
    portalUrl: document.getElementById('mtPortalUrl')?.value.trim() || '',
    portalLoginEmail: document.getElementById('mtPortalLoginEmail')?.value.trim().toLowerCase() || '',
    incidentViewerUrl: document.getElementById('mtIncidentViewerUrl')?.value.trim() || '',
    portalCheckIntervalMinutes: parseInt(document.getElementById('mtPortalInterval')?.value, 10) || 5,
    monitoredEmail: document.getElementById('mtMonitoredEmail')?.value.trim().toLowerCase() || '',
    emailCheckIntervalMinutes: parseInt(document.getElementById('mtEmailInterval')?.value, 10) || 2,
  };
}

function renderAdminClients() {
  const tabsEl = document.getElementById('adminClientTabs');
  const mtPanel = document.getElementById('mtClientConfigPanel');
  const comingPanel = document.getElementById('comingSoonClientPanel');
  const comingNameEl = document.getElementById('comingSoonClientName');

  if (!draftClients.some((c) => c.id === selectedAdminClientId)) {
    selectedAdminClientId = 'mt';
  }

  if (tabsEl) {
    tabsEl.innerHTML = '';
    draftClients.forEach((client) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `client-tab-pill${client.id === selectedAdminClientId ? ' active' : ''}`;

      const nameSpan = document.createElement('span');
      nameSpan.textContent = client.name;

      const statusBadge = document.createElement('span');
      statusBadge.className = client.supported ? 'badge badge-ok' : 'badge badge-warning';
      statusBadge.textContent = client.supported ? 'Active' : 'Coming Soon';

      btn.appendChild(nameSpan);
      btn.appendChild(statusBadge);
      btn.addEventListener('click', () => {
        if (selectedAdminClientId === 'mt') syncDraftMtFromInputs();
        selectedAdminClientId = client.id;
        renderAdminClients();
      });
      tabsEl.appendChild(btn);
    });
  }

  const activeClient = draftClients.find((c) => c.id === selectedAdminClientId);
  if (activeClient && activeClient.id === 'mt' && activeClient.supported) {
    mtPanel?.classList.remove('hidden');
    comingPanel?.classList.add('hidden');
    const cfg = activeClient.config || {};
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el && val !== undefined && val !== null) el.value = val;
    };
    setVal('mtPortalUrl', cfg.portalUrl || '');
    setVal('mtPortalLoginEmail', cfg.portalLoginEmail || '');
    setVal('mtIncidentViewerUrl', cfg.incidentViewerUrl || '');
    setVal('mtPortalInterval', cfg.portalCheckIntervalMinutes || 5);
    setVal('mtMonitoredEmail', cfg.monitoredEmail || '');
    setVal('mtEmailInterval', cfg.emailCheckIntervalMinutes || 2);
  } else if (activeClient) {
    mtPanel?.classList.add('hidden');
    comingPanel?.classList.remove('hidden');
    if (comingNameEl) comingNameEl.textContent = activeClient.name;
  }
}

function populateSettingsForm(s) {
  if (!s) return;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && val !== undefined && val !== null) el.value = val;
  };

  if (!Array.isArray(s.clients)) {
    const errorAlert = document.getElementById('settingsAlertError');
    if (errorAlert) {
      errorAlert.textContent = 'Running backend process is outdated — please restart Watch Desk server (npm start) to load and save Client Configuration.';
      errorAlert.classList.remove('hidden');
    }
  }

  draftClients = (s.clients || []).map((c) => ({
    id: c.id,
    name: c.name,
    supported: Boolean(c.supported),
    config: c.config ? { ...c.config } : null,
  }));
  if (!draftClients.some((c) => c.id === selectedAdminClientId)) {
    selectedAdminClientId = 'mt';
  }
  renderAdminClients();

  setVal('settingShiftDuration', s.shiftDurationHours);
  setVal('settingVoiceAttempts', s.voiceAttemptsPerPerson ?? 2);
  setVal('settingVoiceAckWait', s.voiceAckWaitSeconds ?? 75);
  setVal('settingVoiceRing', s.voiceRingSeconds ?? 30);
  setVal('settingVoiceRounds', s.voiceRounds ?? 3);
  setVal('settingVoiceCooldown', s.voiceAckCooldownMinutes ?? 15);
  const callAdminsEl = document.getElementById('settingVoiceCallAdmins');
  if (callAdminsEl) callAdminsEl.checked = s.voiceCallAdmins !== false;

  setVal('settingSmtpHost', s.smtpHost || '');
  setVal('settingSmtpPort', s.smtpPort || 587);
  const secureEl = document.getElementById('settingSmtpSecure');
  if (secureEl) secureEl.checked = Boolean(s.smtpSecure);
  setVal('settingSmtpUser', s.smtpUser || '');
  setVal('settingSmtpPass', '');
  setVal('settingSmtpFrom', s.smtpFrom || '');
  const smtpHint = document.getElementById('settingSmtpPassHint');
  if (smtpHint) smtpHint.textContent = s.smtpPassConfigured ? 'Password saved (leave blank to keep)' : 'Not configured';

  setVal('settingGraphTenantId', s.graphTenantId || '');
  setVal('settingGraphClientId', s.graphClientId || '');
  setVal('settingGraphClientSecret', '');
  setVal('settingGraphSenderEmail', s.graphSenderEmail || '');
  const graphHint = document.getElementById('settingGraphSecretHint');
  if (graphHint) graphHint.textContent = s.graphClientSecretConfigured ? 'Client secret saved (leave blank to keep)' : 'Not configured';
}

document.getElementById('createClientBtn')?.addEventListener('click', () => {
  const input = document.getElementById('newClientNameInput');
  const name = (input?.value || '').trim();
  const id = slugifyClientIdClient(name);
  if (!name || !id) {
    alert('Please enter a valid client name.');
    return;
  }
  if (draftClients.some((c) => c.id === id || c.name.toLowerCase() === name.toLowerCase())) {
    alert(`Client "${name}" already exists.`);
    return;
  }
  if (selectedAdminClientId === 'mt') syncDraftMtFromInputs();
  draftClients.push({
    id,
    name,
    supported: false,
    config: null,
  });
  if (input) input.value = '';
  selectedAdminClientId = id;
  renderAdminClients();
});

document.getElementById('deleteSelectedClientBtn')?.addEventListener('click', () => {
  if (selectedAdminClientId === 'mt') return;
  draftClients = draftClients.filter((c) => c.id !== selectedAdminClientId);
  selectedAdminClientId = 'mt';
  renderAdminClients();
});

document.querySelectorAll('.reset-settings-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (originalSettings) {
      populateSettingsForm(originalSettings);
      document.getElementById('settingsAlertSuccess')?.classList.add('hidden');
      document.getElementById('settingsAlertError')?.classList.add('hidden');
    }
  });
});

async function saveAdminSettingsPatch(payload, saveBtn, defaultLabel) {
  const successAlert = document.getElementById('settingsAlertSuccess');
  const errorAlert = document.getElementById('settingsAlertError');
  if (successAlert) successAlert.classList.add('hidden');
  if (errorAlert) errorAlert.classList.add('hidden');

  try {
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving Configuration...';
    }
    const res = await apiRequest('/api/settings', 'PUT', payload);
    originalSettings = res.settings;
    populateSettingsForm(res.settings);
    if (successAlert) {
      successAlert.textContent = 'Configuration saved and active in the monitoring engine!';
      successAlert.classList.remove('hidden');
    }
  } catch (err) {
    if (errorAlert) {
      errorAlert.textContent = `Failed to save configuration: ${err.message}`;
      errorAlert.classList.remove('hidden');
    }
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = defaultLabel;
    }
  }
}

document.getElementById('clientConfigForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  syncDraftMtFromInputs();
  await saveAdminSettingsPatch(
    { clients: draftClients },
    document.getElementById('saveClientsBtn'),
    'Save Client Monitoring',
  );
});

document.getElementById('shiftDefaultsForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await saveAdminSettingsPatch(
    {
      shiftDurationHours: parseFloat(document.getElementById('settingShiftDuration').value),
      voiceAttemptsPerPerson: parseInt(document.getElementById('settingVoiceAttempts').value, 10),
      voiceAckWaitSeconds: parseInt(document.getElementById('settingVoiceAckWait').value, 10),
      voiceRingSeconds: parseInt(document.getElementById('settingVoiceRing').value, 10),
      voiceRounds: parseInt(document.getElementById('settingVoiceRounds').value, 10),
      voiceAckCooldownMinutes: parseInt(document.getElementById('settingVoiceCooldown').value, 10),
      voiceCallAdmins: Boolean(document.getElementById('settingVoiceCallAdmins')?.checked),
    },
    document.getElementById('saveShiftDefaultsBtn'),
    'Save Shift Defaults',
  );
});

document.getElementById('emailConfigForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    smtpHost: document.getElementById('settingSmtpHost')?.value.trim() || '',
    smtpPort: parseInt(document.getElementById('settingSmtpPort')?.value || '587', 10) || 587,
    smtpSecure: Boolean(document.getElementById('settingSmtpSecure')?.checked),
    smtpUser: document.getElementById('settingSmtpUser')?.value.trim() || '',
    smtpFrom: document.getElementById('settingSmtpFrom')?.value.trim() || '',
    graphTenantId: document.getElementById('settingGraphTenantId')?.value.trim() || '',
    graphClientId: document.getElementById('settingGraphClientId')?.value.trim() || '',
    graphSenderEmail: document.getElementById('settingGraphSenderEmail')?.value.trim() || '',
  };
  const smtpPassVal = document.getElementById('settingSmtpPass')?.value || '';
  if (smtpPassVal) payload.smtpPass = smtpPassVal;
  const graphSecretVal = document.getElementById('settingGraphClientSecret')?.value || '';
  if (graphSecretVal) payload.graphClientSecret = graphSecretVal;

  await saveAdminSettingsPatch(
    payload,
    document.getElementById('saveEmailConfigBtn'),
    'Save Email Configuration',
  );
});

document.getElementById('testSystemEmailBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('testSystemEmailBtn');
  const statusEl = document.getElementById('testSystemEmailStatus');
  const to = document.getElementById('testSystemEmailAddress')?.value.trim() || currentUser?.email || '';
  if (statusEl) {
    statusEl.className = 'hidden';
    statusEl.textContent = '';
  }
  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }
    const res = await apiRequest('/api/settings/test-email', 'POST', { to });
    if (statusEl) {
      statusEl.className = 'alert-success';
      statusEl.textContent = res.message || `Test email sent to ${to}`;
    }
  } catch (err) {
    if (statusEl) {
      statusEl.className = 'alert-error';
      statusEl.textContent = err.message;
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Send Test Email'; }
  }
});

// ── Per-Engineer Interactive Microsoft Connect Modal ─────────────────────────
let msConnectTimer = null;
let msFrameInFlight = false;
let msObjectUrl = null;
let msActiveTab = 'outlook';

function setMsConnectTabUI(tab) {
  msActiveTab = tab === 'teams' ? 'teams' : 'outlook';
  const outlookBtn = document.getElementById('msTabOutlookBtn');
  const teamsBtn = document.getElementById('msTabTeamsBtn');
  if (outlookBtn) {
    outlookBtn.classList.toggle('btn-primary', msActiveTab === 'outlook');
    outlookBtn.classList.toggle('btn-outline', msActiveTab !== 'outlook');
  }
  if (teamsBtn) {
    teamsBtn.classList.toggle('btn-primary', msActiveTab === 'teams');
    teamsBtn.classList.toggle('btn-outline', msActiveTab !== 'teams');
  }
}

function stopMicrosoftConnectPolling(notifyBackend = false) {
  if (msConnectTimer) {
    clearTimeout(msConnectTimer);
    msConnectTimer = null;
  }
  if (msObjectUrl) {
    URL.revokeObjectURL(msObjectUrl);
    msObjectUrl = null;
  }
  if (notifyBackend && authToken) {
    fetch('/api/microsoft/connect/close', {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
    }).catch(() => {});
  }
}

async function fetchMicrosoftConnectFrame() {
  if (!authToken || msFrameInFlight) return;
  const modal = document.getElementById('microsoftConnectModal');
  if (!modal || modal.classList.contains('hidden')) return;

  msFrameInFlight = true;
  try {
    const resp = await fetch(`/api/microsoft/connect/frame?t=${Date.now()}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!resp.ok) return;
    const urlHeader = resp.headers.get('X-Microsoft-Url');
    const tabHeader = resp.headers.get('X-Microsoft-Tab');
    if (tabHeader) setMsConnectTabUI(tabHeader);
    const urlLabel = document.getElementById('msCurrentUrlLabel');
    if (urlLabel && urlHeader) urlLabel.textContent = urlHeader;

    const blob = await resp.blob();
    const img = document.getElementById('msViewportImg');
    if (img) {
      const nextUrl = URL.createObjectURL(blob);
      img.src = nextUrl;
      if (msObjectUrl) URL.revokeObjectURL(msObjectUrl);
      msObjectUrl = nextUrl;
    }
  } catch (_) {
  } finally {
    msFrameInFlight = false;
  }
}

function scheduleMicrosoftConnectPoll() {
  if (msConnectTimer) clearTimeout(msConnectTimer);
  const modal = document.getElementById('microsoftConnectModal');
  if (!modal || modal.classList.contains('hidden')) return;
  msConnectTimer = setTimeout(async () => {
    await fetchMicrosoftConnectFrame();
    scheduleMicrosoftConnectPoll();
  }, 650);
}

async function openMicrosoftConnectModal() {
  const modal = document.getElementById('microsoftConnectModal');
  const errEl = document.getElementById('msConnectError');
  const okEl = document.getElementById('msConnectSuccess');
  if (!modal) return;
  if (errEl) errEl.classList.add('hidden');
  if (okEl) okEl.classList.add('hidden');

  try {
    const res = await apiRequest('/api/microsoft/connect/start', 'POST');
    setMsConnectTabUI(res.activeTab || 'outlook');
    const urlLabel = document.getElementById('msCurrentUrlLabel');
    if (urlLabel) urlLabel.textContent = res.url || 'Opening Microsoft Outlook Web...';
    modal.classList.remove('hidden');
    await fetchMicrosoftConnectFrame();
    scheduleMicrosoftConnectPoll();
  } catch (err) {
    alert(`Cannot open Microsoft Connect: ${err.message}`);
  }
}

async function sendMicrosoftInput(payload) {
  await apiRequest('/api/microsoft/connect/input', 'POST', payload);
  await fetchMicrosoftConnectFrame();
}

document.getElementById('openMicrosoftConnectBtn')?.addEventListener('click', openMicrosoftConnectModal);
document.getElementById('readinessOpenMsBtn')?.addEventListener('click', openMicrosoftConnectModal);
document.getElementById('handoverConnectMsBtn')?.addEventListener('click', () => {
  document.getElementById('incomingHandoverModal')?.classList.add('hidden');
  openMicrosoftConnectModal();
});
document.getElementById('readinessOpen2faBtn')?.addEventListener('click', () => {
  switchTab('settingsTab');
  openSettingsSubpage('security2fa');
});
document.getElementById('handoverSetup2faBtn')?.addEventListener('click', () => {
  document.getElementById('incomingHandoverModal')?.classList.add('hidden');
  switchTab('settingsTab');
  openSettingsSubpage('security2fa');
});

document.getElementById('msTabOutlookBtn')?.addEventListener('click', async () => {
  const errEl = document.getElementById('msConnectError');
  if (errEl) errEl.classList.add('hidden');
  try {
    const res = await apiRequest('/api/microsoft/connect/navigate', 'POST', { target: 'outlook' });
    setMsConnectTabUI(res.activeTab);
    await fetchMicrosoftConnectFrame();
  } catch (err) {
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
  }
});

document.getElementById('msTabTeamsBtn')?.addEventListener('click', async () => {
  const errEl = document.getElementById('msConnectError');
  if (errEl) errEl.classList.add('hidden');
  try {
    const res = await apiRequest('/api/microsoft/connect/navigate', 'POST', { target: 'teams' });
    setMsConnectTabUI(res.activeTab);
    await fetchMicrosoftConnectFrame();
  } catch (err) {
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
  }
});

document.getElementById('msReloadTabBtn')?.addEventListener('click', async () => {
  try {
    await apiRequest('/api/microsoft/connect/navigate', 'POST', { target: msActiveTab, reload: true });
    await fetchMicrosoftConnectFrame();
  } catch (_) {}
});

document.getElementById('msViewportWrapper')?.addEventListener('click', async (e) => {
  const img = document.getElementById('msViewportImg');
  if (!img) return;
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.round(((e.clientX - rect.left) / rect.width) * 1400);
  const y = Math.round(((e.clientY - rect.top) / rect.height) * 900);
  try {
    await sendMicrosoftInput({ type: 'click', x, y });
  } catch (_) {}
});

document.getElementById('msViewportWrapper')?.addEventListener('wheel', async (e) => {
  e.preventDefault();
  try {
    await sendMicrosoftInput({ type: 'wheel', deltaY: e.deltaY });
  } catch (_) {}
}, { passive: false });

document.getElementById('msViewportWrapper')?.addEventListener('keydown', async (e) => {
  const specialKeys = ['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Delete'];
  if (specialKeys.includes(e.key)) {
    e.preventDefault();
    await sendMicrosoftInput({ type: 'key', key: e.key }).catch(() => {});
  } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    await sendMicrosoftInput({ type: 'type', text: e.key }).catch(() => {});
  }
});

async function submitMsTypeInput() {
  const input = document.getElementById('msTypeInput');
  const text = input?.value || '';
  if (!text) return;
  try {
    await sendMicrosoftInput({ type: 'type', text });
    input.value = '';
  } catch (err) {
    const errEl = document.getElementById('msConnectError');
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
  }
}

document.getElementById('msSendTextBtn')?.addEventListener('click', submitMsTypeInput);
document.getElementById('msTypeInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitMsTypeInput();
  }
});
document.getElementById('msSendEnterBtn')?.addEventListener('click', () => sendMicrosoftInput({ type: 'key', key: 'Enter' }).catch(() => {}));
document.getElementById('msSendBackspaceBtn')?.addEventListener('click', () => sendMicrosoftInput({ type: 'key', key: 'Backspace' }).catch(() => {}));
document.getElementById('msSendTabBtn')?.addEventListener('click', () => sendMicrosoftInput({ type: 'key', key: 'Tab' }).catch(() => {}));

document.getElementById('msCloseModalBtn')?.addEventListener('click', () => {
  stopMicrosoftConnectPolling(true);
  document.getElementById('microsoftConnectModal')?.classList.add('hidden');
});

document.getElementById('msVerifySaveBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('msVerifySaveBtn');
  const errEl = document.getElementById('msConnectError');
  const okEl = document.getElementById('msConnectSuccess');
  if (errEl) errEl.classList.add('hidden');
  if (okEl) okEl.classList.add('hidden');

  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Verifying Outlook & Teams...'; }
    const res = await apiRequest('/api/microsoft/connect/verify', 'POST');
    if (res.user) currentUser = res.user;
    updateReadinessUI();
    stopMicrosoftConnectPolling(false);
    if (okEl) {
      okEl.textContent = res.message || 'Microsoft Outlook & Teams connected!';
      okEl.classList.remove('hidden');
    }
    setTimeout(() => {
      document.getElementById('microsoftConnectModal')?.classList.add('hidden');
    }, 900);
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
    await fetchMicrosoftConnectFrame();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Verify & Save Connection'; }
  }
});

// ── Initialize App ───────────────────────────────────────────────────────────
initAuth();
