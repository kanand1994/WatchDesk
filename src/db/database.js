'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function getDefaultDbPath() {
  return process.env.AUTOMATION_DB_PATH || path.join(DATA_DIR, 'automation.db');
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeAlarmVolume(value, fallback = 45) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(100, Math.max(15, Math.round(num)));
}

function validateStrongPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    return { valid: false, error: 'Password must be at least 8 characters and include at least 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special symbol.' };
  }
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9\s]/.test(password)) {
    return { valid: false, error: 'Password must include at least 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special symbol.' };
  }
  return { valid: true };
}

function validateTemporaryPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 20) {
    return { valid: false, error: 'Temporary password must be between 8 and 20 characters.' };
  }
  return { valid: true };
}

const ROSTER_SLOTS = [
  { slotIndex: 0, startTime: '12:00', endTime: '20:00', label: '12 noon – 8 PM' },
  { slotIndex: 1, startTime: '20:00', endTime: '04:00', label: '8 PM – 4 AM (overnight)' },
  { slotIndex: 2, startTime: '04:00', endTime: '12:00', label: '4 AM – 12 noon (next day)' },
];

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function getIstDateString(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function addDaysToIsoDate(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function getRosterSlotWindowAt(nowMs = Date.now()) {
  const istNow = new Date(nowMs + IST_OFFSET_MS);
  const istIsoDate = istNow.toISOString().slice(0, 10);
  const istHour = istNow.getUTCHours();
  const [y, m, d] = istIsoDate.split('-').map(Number);

  let shiftDate;
  let slotDef;
  let slotStartMs;
  let slotEndMs;

  if (istHour >= 12 && istHour < 20) {
    shiftDate = istIsoDate;
    slotDef = ROSTER_SLOTS[0];
    slotStartMs = Date.UTC(y, m - 1, d, 12, 0, 0) - IST_OFFSET_MS;
    slotEndMs = Date.UTC(y, m - 1, d, 20, 0, 0) - IST_OFFSET_MS;
  } else if (istHour >= 20) {
    shiftDate = istIsoDate;
    slotDef = ROSTER_SLOTS[1];
    slotStartMs = Date.UTC(y, m - 1, d, 20, 0, 0) - IST_OFFSET_MS;
    slotEndMs = slotStartMs + 8 * 3600000;
  } else if (istHour < 4) {
    shiftDate = addDaysToIsoDate(istIsoDate, -1);
    slotDef = ROSTER_SLOTS[1];
    slotEndMs = Date.UTC(y, m - 1, d, 4, 0, 0) - IST_OFFSET_MS;
    slotStartMs = slotEndMs - 8 * 3600000;
  } else {
    shiftDate = addDaysToIsoDate(istIsoDate, -1);
    slotDef = ROSTER_SLOTS[2];
    slotStartMs = Date.UTC(y, m - 1, d, 4, 0, 0) - IST_OFFSET_MS;
    slotEndMs = Date.UTC(y, m - 1, d, 12, 0, 0) - IST_OFFSET_MS;
  }

  const dayOfWeek = new Date(`${shiftDate}T00:00:00Z`).getUTCDay();
  return {
    shiftDate,
    dayOfWeek,
    slotIndex: slotDef.slotIndex,
    startTime: slotDef.startTime,
    endTime: slotDef.endTime,
    label: slotDef.label,
    slotStartMs,
    slotEndMs,
    handoverOpenMs: slotEndMs - 5 * 60000,
  };
}

function getMondayOfIsoDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  const diffToMonday = dow === 0 ? -6 : 1 - dow;
  dt.setUTCDate(dt.getUTCDate() + diffToMonday);
  return dt.toISOString().slice(0, 10);
}

function slugifyClientId(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function getDefaultMtConfig() {
  return {
    monitoredEmail: normalizeEmail(process.env.STATUS_MONITOR_EMAIL || 'status-monitor@assertion.cloud'),
    portalLoginEmail: normalizeEmail(process.env.PORTAL_LOGIN_EMAIL || process.env.POC_MT_EMAIL || 'poc_mt@assertion.cloud'),
    portalUrl: process.env.PORTAL_URL || 'https://portal.assertion.cloud/session/signin',
    incidentViewerUrl: process.env.INCIDENT_VIEWER_URL || 'https://portal.assertion.cloud/incident-viewer',
    emailCheckIntervalMinutes: parseInt(process.env.EMAIL_CHECK_INTERVAL_MINUTES || '2', 10) || 2,
    portalCheckIntervalMinutes: parseInt(process.env.PORTAL_CHECK_INTERVAL_MINUTES || '5', 10) || 5,
  };
}

function getDefaultSettings() {
  return {
    clients: [
      {
        id: 'mt',
        name: 'MT',
        supported: true,
        config: getDefaultMtConfig(),
      },
    ],
    teamsUrl: process.env.TEAMS_URL || 'https://teams.cloud.microsoft',
    shiftDurationHours: parseFloat(process.env.RUN_DURATION_HOURS || '8') || 8,
    smtpHost: process.env.SMTP_HOST || '',
    smtpPort: parseInt(process.env.SMTP_PORT || '587', 10) || 587,
    smtpSecure: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
    smtpUser: process.env.SMTP_USER || '',
    smtpPass: process.env.SMTP_PASS || '',
    smtpFrom: process.env.SMTP_FROM || '',
    graphTenantId: process.env.GRAPH_TENANT_ID || '',
    graphClientId: process.env.GRAPH_CLIENT_ID || '',
    graphClientSecret: process.env.GRAPH_CLIENT_SECRET || '',
    graphSenderEmail: normalizeEmail(process.env.GRAPH_SENDER_EMAIL || ''),
    voiceAttemptsPerPerson: parseInt(process.env.VOICE_ATTEMPTS_PER_PERSON || '2', 10) || 2,
    voiceAckWaitSeconds: parseInt(process.env.VOICE_ACK_WAIT_SEC || '75', 10) || 75,
    voiceRingSeconds: parseInt(process.env.VOICE_RING_SEC || '30', 10) || 30,
    voiceRounds: parseInt(process.env.VOICE_ROUNDS || '3', 10) || 3,
    voiceCallAdmins: String(process.env.VOICE_CALL_ADMINS || 'true').toLowerCase() !== 'false',
    voiceAckCooldownMinutes: Math.max(0, parseInt(process.env.VOICE_ACK_COOLDOWN_MIN ?? '15', 10) || 0),
  };
}

function normalizeMtConfig(raw, fallback = getDefaultMtConfig()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = fallback && typeof fallback === 'object' ? fallback : getDefaultMtConfig();
  const monitored = normalizeEmail(src.monitoredEmail);
  const portalLogin = normalizeEmail(src.portalLoginEmail);
  const portalUrl = String(src.portalUrl || '').trim();
  const incidentUrl = String(src.incidentViewerUrl || '').trim();
  const emailInt = parseInt(src.emailCheckIntervalMinutes, 10);
  const portalInt = parseInt(src.portalCheckIntervalMinutes, 10);

  return {
    monitoredEmail: monitored && monitored.includes('@') ? monitored : base.monitoredEmail,
    portalLoginEmail: portalLogin && portalLogin.includes('@') ? portalLogin : base.portalLoginEmail,
    portalUrl: /^https?:\/\//i.test(portalUrl) ? portalUrl : base.portalUrl,
    incidentViewerUrl: /^https?:\/\//i.test(incidentUrl) ? incidentUrl : base.incidentViewerUrl,
    emailCheckIntervalMinutes: !isNaN(emailInt) && emailInt >= 1 ? emailInt : base.emailCheckIntervalMinutes,
    portalCheckIntervalMinutes: !isNaN(portalInt) && portalInt >= 1 ? portalInt : base.portalCheckIntervalMinutes,
  };
}

function normalizeClients(list, fallbackList) {
  const fallback = Array.isArray(fallbackList) && fallbackList.length > 0
    ? fallbackList
    : getDefaultSettings().clients;
  const fallbackMt = fallback.find((c) => c.id === 'mt') || getDefaultSettings().clients[0];
  const source = Array.isArray(list) ? list : fallback;

  const mtEntry = source.find((c) => {
    const cid = slugifyClientId(c?.id || c?.name);
    return cid === 'mt';
  });

  const result = [
    {
      id: 'mt',
      name: 'MT',
      supported: true,
      config: normalizeMtConfig(mtEntry?.config, fallbackMt.config),
    },
  ];
  const seenIds = new Set(['mt']);

  for (const entry of source) {
    const name = String(entry?.name || '').trim();
    const id = slugifyClientId(entry?.id || name);
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);
    // Only MT is currently configurable; all additional clients remain Coming Soon
    result.push({
      id,
      name,
      supported: false,
      config: null,
    });
  }

  return result;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}

function verifyPassword(password, hash, salt) {
  const candidateHash = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(candidateHash, 'hex'), Buffer.from(hash, 'hex'));
}

class AutomationDb {
  constructor(dbPath = getDefaultDbPath()) {
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
    this.seedDefaultUsers();
    this.seedDefaultSettings();
    this.pruneOldRecords(24);
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('ADMIN', 'DUTY_ENGINEER')),
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        totp_secret TEXT,
        totp_pending_secret TEXT,
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        oncall_webhook_url TEXT,
        alarm_volume_percent INTEGER NOT NULL DEFAULT 45,
        microsoft_connected INTEGER NOT NULL DEFAULT 0,
        microsoft_email TEXT,
        microsoft_verified_at TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day_of_week INTEGER NOT NULL CHECK(day_of_week BETWEEN 0 AND 6),
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id),
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS shift_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shift_id INTEGER,
        duty_engineer_id INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL CHECK(status IN ('RUNNING', 'HANDOVER_PENDING', 'COMPLETED', 'HALTED', 'FORCE_STOPPED')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        handover_to_user_id INTEGER REFERENCES users(id),
        handover_at TEXT,
        halt_reason TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        action TEXT NOT NULL,
        details TEXT,
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by INTEGER REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS roster_overrides (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shift_date TEXT NOT NULL,
        day_of_week INTEGER NOT NULL CHECK(day_of_week BETWEEN 0 AND 6),
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        user_id INTEGER REFERENCES users(id),
        original_user_id INTEGER REFERENCES users(id),
        reason TEXT,
        is_reassignment INTEGER NOT NULL DEFAULT 1,
        manual_override_at TEXT,
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL,
        UNIQUE(shift_date, start_time)
      );

      CREATE TABLE IF NOT EXISTS portal_incidents (
        portal_email TEXT NOT NULL,
        event_id TEXT NOT NULL,
        incident_name TEXT,
        state TEXT,
        created_ms INTEGER,
        recent_ms INTEGER,
        first_detected_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        oncall_alerted INTEGER NOT NULL DEFAULT 0,
        resolved_at TEXT,
        resolved_alerted INTEGER NOT NULL DEFAULT 0,
        missing_scans INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (portal_email, event_id)
      );

      CREATE TABLE IF NOT EXISTS voice_escalations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        alert_keys TEXT NOT NULL,
        reasons TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('OPEN', 'ACKED', 'UNACKED', 'CANCELLED')),
        round INTEGER NOT NULL DEFAULT 0,
        acked_by_user_id INTEGER,
        acked_by_name TEXT,
        acked_via TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS voice_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        escalation_id INTEGER,
        user_id INTEGER,
        user_name TEXT,
        tier TEXT NOT NULL,
        endpoint TEXT,
        round INTEGER,
        attempt INTEGER,
        channel_id TEXT,
        result TEXT NOT NULL,
        detail TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
    `);

    // Graceful column migrations for existing databases
    try { this.db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN totp_pending_secret TEXT'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN oncall_webhook_url TEXT'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN alarm_volume_percent INTEGER NOT NULL DEFAULT 45'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN microsoft_connected INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN microsoft_email TEXT'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN microsoft_verified_at TEXT'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN voice_endpoint TEXT'); } catch (_) {}
    try { this.db.exec('ALTER TABLE users ADD COLUMN voice_device TEXT'); } catch (_) {}
    try { this.db.exec('ALTER TABLE shift_executions ADD COLUMN backup_user_id INTEGER'); } catch (_) {}
    try { this.db.exec('ALTER TABLE roster_overrides ADD COLUMN is_reassignment INTEGER NOT NULL DEFAULT 1'); } catch (_) {}
    try { this.db.exec('ALTER TABLE roster_overrides ADD COLUMN manual_override_at TEXT'); } catch (_) {}
    try {
      this.db.prepare(`
        UPDATE shift_executions
        SET status = 'HALTED', ended_at = COALESCE(ended_at, ?), halt_reason = COALESCE(halt_reason, 'Server restarted')
        WHERE status IN ('RUNNING', 'HANDOVER_PENDING')
      `).run(new Date().toISOString());
    } catch (_) {}
  }

  seedDefaultUsers() {
    const existing = this.db.prepare('SELECT COUNT(*) as count FROM users').all();
    if (existing[0].count === 0) {
      const now = new Date().toISOString();
      const adminCreds = hashPassword('Admin@123');
      const eng1Creds = hashPassword('Engineer@123');
      const eng2Creds = hashPassword('Engineer@123');

      const insert = this.db.prepare(`
        INSERT INTO users (username, name, email, role, password_hash, password_salt, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      `);

      insert.run('admin', 'System Administrator', 'admin@assertion.cloud', 'ADMIN', adminCreds.hash, adminCreds.salt, now);
      insert.run('engineer1', 'Alex Rivera', 'alex.rivera@assertion.cloud', 'DUTY_ENGINEER', eng1Creds.hash, eng1Creds.salt, now);
      insert.run('engineer2', 'Priya Sharma', 'priya.sharma@assertion.cloud', 'DUTY_ENGINEER', eng2Creds.hash, eng2Creds.salt, now);

      this.logAudit(1, 'SYSTEM_INIT', 'Seeded default admin and duty engineer accounts');
    }

    // Align any legacy shifts with standard 24/7 rotation
    this.db.prepare("UPDATE shifts SET start_time = '12:00', end_time = '20:00' WHERE start_time = '06:00'").run();
    this.db.prepare("UPDATE shifts SET start_time = '20:00', end_time = '04:00' WHERE start_time = '14:00'").run();
    this.db.prepare("UPDATE shifts SET start_time = '04:00', end_time = '12:00' WHERE start_time = '22:00'").run();
  }

  getUserByUsername(username) {
    const stmt = this.db.prepare('SELECT * FROM users WHERE username = ?');
    const rows = stmt.all(username.trim().toLowerCase());
    return rows.length > 0 ? rows[0] : null;
  }

  getUserById(id) {
    const stmt = this.db.prepare('SELECT id, username, name, email, role, totp_enabled, must_change_password, oncall_webhook_url, alarm_volume_percent, microsoft_connected, microsoft_email, microsoft_verified_at, voice_endpoint, voice_device, active, created_at FROM users WHERE id = ?');
    const rows = stmt.all(id);
    return rows.length > 0 ? rows[0] : null;
  }

  listUsers() {
    const stmt = this.db.prepare('SELECT id, username, name, email, role, totp_enabled, must_change_password, oncall_webhook_url, alarm_volume_percent, microsoft_connected, microsoft_email, microsoft_verified_at, voice_endpoint, voice_device, active, created_at FROM users ORDER BY id ASC');
    return stmt.all();
  }

  createUser(username, name, email, role, password, mustChangePassword = 1, oncallWebhookUrl = '', alarmVolumePercent = 45) {
    const { hash, salt } = hashPassword(password);
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO users (username, name, email, role, password_hash, password_salt, totp_enabled, must_change_password, oncall_webhook_url, alarm_volume_percent, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, ?)
    `);
    const result = stmt.run(
      username.trim().toLowerCase(),
      name.trim(),
      email.trim().toLowerCase(),
      role,
      hash,
      salt,
      mustChangePassword ? 1 : 0,
      String(oncallWebhookUrl || '').trim(),
      normalizeAlarmVolume(alarmVolumePercent),
      now
    );
    return result.lastInsertRowid;
  }

  setUserOncallWebhook(id, webhookUrl) {
    this.db.prepare('UPDATE users SET oncall_webhook_url = ? WHERE id = ?').run(String(webhookUrl || '').trim(), id);
  }

  setUserVoiceEndpoint(id, endpoint) {
    this.db.prepare('UPDATE users SET voice_endpoint = ? WHERE id = ?').run(String(endpoint || '').trim(), id);
  }

  /** Phone platform the engineer runs Linphone on: 'android' | 'ios' | '' (unknown). */
  setUserVoiceDevice(id, device) {
    const clean = ['android', 'ios'].includes(device) ? device : '';
    this.db.prepare('UPDATE users SET voice_device = ? WHERE id = ?').run(clean, id);
  }

  setUserAlarmVolume(id, volumePercent) {
    const normalized = normalizeAlarmVolume(volumePercent);
    this.db.prepare('UPDATE users SET alarm_volume_percent = ? WHERE id = ?').run(normalized, id);
    return normalized;
  }

  setUserMicrosoftSession(id, { connected, email = null } = {}) {
    const isConnected = connected ? 1 : 0;
    const cleanEmail = email ? normalizeEmail(email) : null;
    const verifiedAt = isConnected ? new Date().toISOString() : null;
    this.db.prepare(`
      UPDATE users
      SET microsoft_connected = ?,
          microsoft_email = CASE WHEN ? = 1 THEN COALESCE(?, microsoft_email) ELSE NULL END,
          microsoft_verified_at = ?
      WHERE id = ?
    `).run(isConnected, isConnected, cleanEmail, verifiedAt, id);
    return this.getUserById(id);
  }

  setPassword(id, newPassword) {
    const { hash, salt } = hashPassword(newPassword);
    this.db.prepare(`
      UPDATE users SET password_hash = ?, password_salt = ?, must_change_password = 0 WHERE id = ?
    `).run(hash, salt, id);
  }

  setTotpSecret(id, secret) {
    const existing = this.db.prepare('SELECT totp_enabled, totp_secret FROM users WHERE id = ?').all(id)[0];
    if (existing && existing.totp_enabled && existing.totp_secret) {
      // Preserve active verified totp_secret until the new secret is verified
      this.db.prepare('UPDATE users SET totp_pending_secret = ? WHERE id = ?').run(secret, id);
    } else {
      this.db.prepare('UPDATE users SET totp_secret = ?, totp_pending_secret = ? WHERE id = ?').run(secret, secret, id);
    }
  }

  enableTotp(id, verifiedSecret = null) {
    if (verifiedSecret) {
      this.db.prepare('UPDATE users SET totp_enabled = 1, totp_secret = ?, totp_pending_secret = NULL WHERE id = ?').run(verifiedSecret, id);
    } else {
      this.db.prepare('UPDATE users SET totp_enabled = 1, totp_secret = COALESCE(totp_pending_secret, totp_secret), totp_pending_secret = NULL WHERE id = ?').run(id);
    }
  }

  disableTotp(id) {
    this.db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_pending_secret = NULL WHERE id = ?').run(id);
  }

  resetPasswordWithMustChange(id, tempPassword) {
    const { hash, salt } = hashPassword(tempPassword);
    this.db.prepare(`
      UPDATE users SET password_hash = ?, password_salt = ?, must_change_password = 1 WHERE id = ?
    `).run(hash, salt, id);
  }

  updateUser(id, { name, email, role, active, password, oncallWebhookUrl } = {}) {
    const current = this.getUserById(id);
    if (!current) throw new Error('User not found');

    const nextOncall = oncallWebhookUrl !== undefined
      ? String(oncallWebhookUrl || '').trim()
      : (current.oncall_webhook_url || '');

    if (password) {
      const { hash, salt } = hashPassword(password);
      this.db.prepare(`
        UPDATE users SET name = ?, email = ?, role = ?, active = ?, oncall_webhook_url = ?, password_hash = ?, password_salt = ? WHERE id = ?
      `).run(name || current.name, email || current.email, role || current.role, active !== undefined ? (active ? 1 : 0) : current.active, nextOncall, hash, salt, id);
    } else {
      this.db.prepare(`
        UPDATE users SET name = ?, email = ?, role = ?, active = ?, oncall_webhook_url = ? WHERE id = ?
      `).run(name || current.name, email || current.email, role || current.role, active !== undefined ? (active ? 1 : 0) : current.active, nextOncall, id);
    }
  }

  deleteUser(id) {
    // Soft delete
    this.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(id);
  }

  permanentlyDeleteUser(id) {
    const existing = this.getUserById(id);
    if (!existing) return false;

    this.db.exec('BEGIN TRANSACTION');
    try {
      this.db.prepare('DELETE FROM shifts WHERE user_id = ?').run(id);
      this.db.prepare('UPDATE roster_overrides SET original_user_id = NULL WHERE original_user_id = ?').run(id);
      this.db.prepare('UPDATE roster_overrides SET updated_by = NULL WHERE updated_by = ?').run(id);
      this.db.prepare('DELETE FROM roster_overrides WHERE user_id = ?').run(id);
      this.db.prepare('UPDATE shift_executions SET handover_to_user_id = NULL WHERE handover_to_user_id = ?').run(id);
      this.db.prepare('DELETE FROM shift_executions WHERE duty_engineer_id = ?').run(id);
      this.db.prepare('UPDATE system_settings SET updated_by = NULL WHERE updated_by = ?').run(id);
      const res = this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      return Number(res.changes || 0) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listShifts(userId = null) {
    if (userId) {
      const stmt = this.db.prepare(`
        SELECT s.id, s.day_of_week, s.start_time, s.end_time, s.user_id, s.active,
               u.name as user_name, u.username, u.role, u.active as user_active
        FROM shifts s
        JOIN users u ON s.user_id = u.id
        WHERE s.active = 1 AND s.user_id = ?
        ORDER BY s.day_of_week ASC, s.start_time ASC
      `);
      return stmt.all(userId);
    }
    const stmt = this.db.prepare(`
      SELECT s.id, s.day_of_week, s.start_time, s.end_time, s.user_id, s.active,
             u.name as user_name, u.username, u.role, u.active as user_active
      FROM shifts s
      JOIN users u ON s.user_id = u.id
      WHERE s.active = 1
      ORDER BY s.day_of_week ASC, s.start_time ASC
    `);
    return stmt.all();
  }

  createShift({ dayOfWeek, startTime, endTime, userId }) {
    const stmt = this.db.prepare(`
      INSERT INTO shifts (day_of_week, start_time, end_time, user_id, active)
      VALUES (?, ?, ?, ?, 1)
    `);
    const res = stmt.run(dayOfWeek, startTime, endTime, userId);
    return res.lastInsertRowid;
  }

  assignShiftSlot({ dayOfWeek, startTime, endTime, userId }) {
    this.db.prepare(`
      UPDATE shifts SET active = 0 WHERE day_of_week = ? AND start_time = ? AND active = 1
    `).run(dayOfWeek, startTime);

    if (userId) {
      const stmt = this.db.prepare(`
        INSERT INTO shifts (day_of_week, start_time, end_time, user_id, active)
        VALUES (?, ?, ?, ?, 1)
      `);
      const res = stmt.run(dayOfWeek, startTime, endTime, userId);
      return res.lastInsertRowid;
    }
    return null;
  }

  batchAssignShifts(assignments) {
    const deactivateStmt = this.db.prepare(`
      UPDATE shifts SET active = 0 WHERE day_of_week = ? AND start_time = ? AND active = 1
    `);
    const insertStmt = this.db.prepare(`
      INSERT INTO shifts (day_of_week, start_time, end_time, user_id, active)
      VALUES (?, ?, ?, ?, 1)
    `);

    this.db.exec('BEGIN TRANSACTION');
    try {
      for (const item of assignments) {
        deactivateStmt.run(item.dayOfWeek, item.startTime);
        if (item.userId) {
          insertStmt.run(item.dayOfWeek, item.startTime, item.endTime, item.userId);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteShift(id) {
    this.db.prepare('UPDATE shifts SET active = 0 WHERE id = ?').run(id);
  }

  getRosterForWeek(weekStartInput = null) {
    const baseDate = weekStartInput ? String(weekStartInput).trim() : getIstDateString();
    if (!isValidIsoDate(baseDate)) {
      throw new Error('Invalid weekStart date. Expected YYYY-MM-DD.');
    }
    const weekStart = getMondayOfIsoDate(baseDate);
    const weekEnd = addDaysToIsoDate(weekStart, 7);
    const todayIst = getIstDateString();

    const templateShifts = this.listShifts();
    const overrideRows = this.db.prepare(`
      SELECT ro.id, ro.shift_date, ro.day_of_week, ro.start_time, ro.end_time,
             ro.user_id, ro.original_user_id, ro.reason, ro.is_reassignment, ro.updated_at,
             u.name as user_name, u.username, u.active as user_active,
             ou.name as original_user_name, ou.username as original_username
      FROM roster_overrides ro
      LEFT JOIN users u ON ro.user_id = u.id
      LEFT JOIN users ou ON ro.original_user_id = ou.id
      WHERE ro.shift_date >= ? AND ro.shift_date < ?
    `).all(weekStart, weekEnd);

    const overrideMap = new Map();
    for (const row of overrideRows) {
      overrideMap.set(`${row.shift_date}|${row.start_time}`, row);
    }

    const dayIndices = [1, 2, 3, 4, 5, 6, 0];
    const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const days = [];
    const slots = [];

    for (let i = 0; i < 7; i++) {
      const shiftDate = addDaysToIsoDate(weekStart, i);
      const nextDate = addDaysToIsoDate(shiftDate, 1);
      const dayOfWeek = dayIndices[i];
      const dayName = dayNames[i];

      const dayObj = {
        shiftDate,
        nextDate,
        dayOfWeek,
        dayName,
        isToday: shiftDate === todayIst,
        slots: [],
      };

      for (const slot of ROSTER_SLOTS) {
        const override = overrideMap.get(`${shiftDate}|${slot.startTime}`);
        const template = templateShifts.find(
          (s) => s.day_of_week === dayOfWeek && String(s.start_time || '').startsWith(slot.startTime)
        );

        let entry;
        if (override) {
          const isReassignment = Boolean(override.is_reassignment) && Boolean(override.original_user_id) && override.original_user_id !== (override.user_id || null);
          entry = {
            shiftDate,
            dayOfWeek,
            slotIndex: slot.slotIndex,
            startTime: slot.startTime,
            endTime: slot.endTime,
            userId: override.user_id || null,
            userName: override.user_name || null,
            username: override.username || null,
            userActive: override.user_id ? Boolean(override.user_active) : false,
            isOverride: isReassignment,
            originalUserId: isReassignment ? (override.original_user_id || null) : null,
            originalUserName: isReassignment ? (override.original_user_name || null) : null,
            reason: isReassignment ? (override.reason || '') : '',
            updatedAt: override.updated_at || null,
          };
        } else if (template) {
          entry = {
            shiftDate,
            dayOfWeek,
            slotIndex: slot.slotIndex,
            startTime: slot.startTime,
            endTime: slot.endTime,
            userId: template.user_id,
            userName: template.user_name,
            username: template.username,
            userActive: Boolean(template.user_active),
            isOverride: false,
            originalUserId: null,
            originalUserName: null,
            reason: '',
            updatedAt: null,
          };
        } else {
          entry = {
            shiftDate,
            dayOfWeek,
            slotIndex: slot.slotIndex,
            startTime: slot.startTime,
            endTime: slot.endTime,
            userId: null,
            userName: null,
            username: null,
            userActive: false,
            isOverride: false,
            originalUserId: null,
            originalUserName: null,
            reason: '',
            updatedAt: null,
          };
        }

        dayObj.slots.push(entry);
        slots.push(entry);
      }

      days.push(dayObj);
    }

    return { weekStart, weekEnd, todayIst, days, slots };
  }

  getRosterSlotAt(nowMs = Date.now()) {
    const win = getRosterSlotWindowAt(nowMs);
    const override = this.db.prepare(`
      SELECT ro.user_id, ro.is_reassignment, ro.manual_override_at, ro.updated_at, u.name as user_name, u.username, u.active as user_active
      FROM roster_overrides ro
      LEFT JOIN users u ON ro.user_id = u.id
      WHERE ro.shift_date = ? AND ro.start_time = ?
      LIMIT 1
    `).all(win.shiftDate, win.startTime)[0];

    if (override) {
      const activeUser = override.user_id && override.user_active ? {
        userId: override.user_id,
        userName: override.user_name,
        username: override.username,
      } : { userId: null, userName: null, username: null };
      return {
        ...win,
        ...activeUser,
        isOverride: Boolean(override.is_reassignment),
        manualOverrideAt: override.manual_override_at || null,
        updatedAt: override.updated_at || null,
      };
    }

    const template = this.db.prepare(`
      SELECT s.user_id, u.name as user_name, u.username, u.active as user_active
      FROM shifts s
      JOIN users u ON s.user_id = u.id
      WHERE s.day_of_week = ? AND s.start_time = ? AND s.active = 1
      ORDER BY s.id DESC LIMIT 1
    `).all(win.dayOfWeek, win.startTime)[0];

    if (template && template.user_active) {
      return {
        ...win,
        userId: template.user_id,
        userName: template.user_name,
        username: template.username,
        isOverride: false,
        manualOverrideAt: null,
        updatedAt: null,
      };
    }

    return { ...win, userId: null, userName: null, username: null, isOverride: false, manualOverrideAt: null, updatedAt: null };
  }

  getNextRosterSlotAt(nowMs = Date.now()) {
    const current = this.getRosterSlotAt(nowMs);
    return this.getRosterSlotAt(current.slotEndMs + 1000);
  }

  assignRosterOverride({ shiftDate, dayOfWeek, startTime, endTime, userId, reason = '', updatedBy = null, isReassignment = true, nowIso = null }) {
    if (!isValidIsoDate(shiftDate)) {
      throw new Error('Invalid shiftDate. Expected YYYY-MM-DD.');
    }
    const derivedDow = new Date(`${shiftDate}T00:00:00Z`).getUTCDay();
    const effectiveDow = dayOfWeek !== undefined && dayOfWeek !== null ? Number(dayOfWeek) : derivedDow;
    if (effectiveDow !== derivedDow) {
      throw new Error('dayOfWeek does not match shiftDate.');
    }

    const existingOverride = this.db.prepare(
      'SELECT original_user_id, is_reassignment FROM roster_overrides WHERE shift_date = ? AND start_time = ?'
    ).all(shiftDate, startTime)[0];
    const template = this.db.prepare(
      'SELECT user_id FROM shifts WHERE day_of_week = ? AND start_time = ? AND active = 1 ORDER BY id DESC LIMIT 1'
    ).all(effectiveDow, startTime)[0];

    const normalizedUserId = userId || null;
    const originalUserId = isReassignment
      ? (existingOverride?.original_user_id ?? template?.user_id ?? null)
      : null;
    const effectiveReassignment = Boolean(isReassignment && originalUserId && originalUserId !== normalizedUserId) ? 1 : 0;
    const now = nowIso || new Date().toISOString();
    const manualOverrideAt = isReassignment ? now : null;

    this.db.prepare(`
      INSERT INTO roster_overrides (shift_date, day_of_week, start_time, end_time, user_id, original_user_id, reason, is_reassignment, manual_override_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shift_date, start_time) DO UPDATE SET
        day_of_week = excluded.day_of_week,
        end_time = excluded.end_time,
        user_id = excluded.user_id,
        original_user_id = CASE
          WHEN excluded.is_reassignment = 0 THEN NULL
          ELSE COALESCE(roster_overrides.original_user_id, excluded.original_user_id)
        END,
        reason = excluded.reason,
        is_reassignment = excluded.is_reassignment,
        manual_override_at = excluded.manual_override_at,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `).run(shiftDate, effectiveDow, startTime, endTime, normalizedUserId, originalUserId, String(reason || '').trim(), effectiveReassignment, manualOverrideAt, updatedBy || null, now);
  }

  clearRosterOverride(shiftDate, startTime) {
    if (!isValidIsoDate(shiftDate)) {
      throw new Error('Invalid shiftDate. Expected YYYY-MM-DD.');
    }
    const res = this.db.prepare('DELETE FROM roster_overrides WHERE shift_date = ? AND start_time = ?').run(shiftDate, startTime);
    return Number(res.changes || 0) > 0;
  }

  batchAssignRosterWeek(assignments, updatedBy = null, { isReassignment = false } = {}) {
    this.db.exec('BEGIN TRANSACTION');
    try {
      for (const item of assignments) {
        this.assignRosterOverride({
          shiftDate: item.shiftDate,
          dayOfWeek: item.dayOfWeek,
          startTime: item.startTime,
          endTime: item.endTime,
          userId: item.userId || null,
          reason: isReassignment ? (item.reason || '') : '',
          updatedBy,
          isReassignment,
        });
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  logAudit(userId, action, details) {
    const stmt = this.db.prepare(`
      INSERT INTO audit_logs (user_id, action, details, timestamp)
      VALUES (?, ?, ?, ?)
    `);
    stmt.run(userId || null, action, details || '', new Date().toISOString());
  }

  getRecentAudits(limit = 100) {
    const stmt = this.db.prepare(`
      SELECT a.id, a.user_id, a.action, a.details, a.timestamp, u.username, u.name
      FROM audit_logs a
      LEFT JOIN users u ON a.user_id = u.id
      ORDER BY a.id DESC LIMIT ?
    `);
    return stmt.all(limit);
  }

  recordShiftStart(dutyEngineerId, shiftId = null, startedAtIso = new Date().toISOString(), backupUserId = null) {
    const stmt = this.db.prepare(`
      INSERT INTO shift_executions (shift_id, duty_engineer_id, status, started_at, backup_user_id)
      VALUES (?, ?, 'RUNNING', ?, ?)
    `);
    const res = stmt.run(shiftId, dutyEngineerId, startedAtIso, backupUserId || null);
    return res.lastInsertRowid;
  }

  hasServerRestartedExecutionInSlot(userId, slotStartMs, slotEndMs) {
    if (!userId) return false;
    const startIso = new Date(slotStartMs).toISOString();
    const endIso = new Date(slotEndMs).toISOString();
    const rows = this.db.prepare(`
      SELECT id FROM shift_executions
      WHERE duty_engineer_id = ?
        AND started_at >= ?
        AND started_at < ?
        AND status = 'HALTED'
        AND halt_reason = 'Server restarted'
      LIMIT 1
    `).all(userId, startIso, endIso);
    return rows.length > 0;
  }

  recordShiftHandover(executionId, toUserId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE shift_executions
      SET status = 'COMPLETED', ended_at = ?, handover_to_user_id = ?, handover_at = ?
      WHERE id = ?
    `).run(now, toUserId, now, executionId);
  }

  recordShiftComplete(executionId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE shift_executions
      SET status = 'COMPLETED', ended_at = ?
      WHERE id = ?
    `).run(now, executionId);
  }

  recordShiftHalt(executionId, reason) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE shift_executions
      SET status = 'HALTED', ended_at = ?, halt_reason = ?
      WHERE id = ?
    `).run(now, reason, executionId);
  }

  pruneOldRecords(retentionHours = 24) {
    const cutoff = new Date(Date.now() - retentionHours * 3600000).toISOString();
    const resolvedCutoff = new Date(Date.now() - 7 * 24 * 3600000).toISOString();
    const audits = this.db.prepare('DELETE FROM audit_logs WHERE timestamp < ?').run(cutoff);
    const shifts = this.db.prepare(
      "DELETE FROM shift_executions WHERE status NOT IN ('RUNNING', 'HANDOVER_PENDING') AND COALESCE(ended_at, started_at) < ?"
    ).run(cutoff);
    try {
      this.db.prepare(
        'DELETE FROM portal_incidents WHERE resolved_at IS NOT NULL AND resolved_alerted = 1 AND resolved_at < ?'
      ).run(resolvedCutoff);
    } catch (_) {}
    try {
      const voiceCutoff = new Date(Date.now() - 30 * 24 * 3600000).toISOString();
      this.db.prepare('DELETE FROM voice_calls WHERE started_at < ?').run(voiceCutoff);
      this.db.prepare("DELETE FROM voice_escalations WHERE status != 'OPEN' AND created_at < ?").run(voiceCutoff);
    } catch (_) {}
    return {
      deletedAudits: Number(audits.changes || 0),
      deletedExecutions: Number(shifts.changes || 0),
    };
  }

  getPortalIncident(portalEmail, eventId) {
    const cleanEmail = normalizeEmail(portalEmail);
    const cleanId = String(eventId || '').trim();
    if (!cleanEmail || !cleanId) return null;
    const rows = this.db.prepare(
      'SELECT * FROM portal_incidents WHERE portal_email = ? AND event_id = ? LIMIT 1'
    ).all(cleanEmail, cleanId);
    return rows.length > 0 ? rows[0] : null;
  }

  getUnresolvedPortalIncidents(portalEmail = null) {
    if (portalEmail) {
      return this.db.prepare(
        'SELECT * FROM portal_incidents WHERE portal_email = ? AND resolved_at IS NULL ORDER BY first_detected_at ASC'
      ).all(normalizeEmail(portalEmail));
    }
    return this.db.prepare(
      'SELECT * FROM portal_incidents WHERE resolved_at IS NULL ORDER BY first_detected_at ASC'
    ).all();
  }

  getPendingResolvedPortalIncidents(portalEmail, maxAgeMs = 30 * 60 * 1000, nowMs = Date.now()) {
    const cleanEmail = normalizeEmail(portalEmail);
    if (!cleanEmail) return [];
    const rows = this.db.prepare(
      'SELECT * FROM portal_incidents WHERE portal_email = ? AND resolved_at IS NOT NULL AND resolved_alerted = 0 ORDER BY resolved_at ASC'
    ).all(cleanEmail);
    const cutoff = nowMs - maxAgeMs;
    return rows.filter((r) => {
      const ts = Date.parse(r.resolved_at);
      return Number.isFinite(ts) && ts >= cutoff;
    });
  }

  upsertActivePortalIncident({ portalEmail, eventId, name = '', state = '', createdMs = null, recentMs = null, nowIso = new Date().toISOString() }) {
    const cleanEmail = normalizeEmail(portalEmail);
    const cleanId = String(eventId || '').trim();
    if (!cleanEmail || !cleanId) return;
    this.db.prepare(`
      INSERT INTO portal_incidents (portal_email, event_id, incident_name, state, created_ms, recent_ms, first_detected_at, last_seen_at, oncall_alerted, resolved_at, resolved_alerted, missing_scans)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, 0)
      ON CONFLICT(portal_email, event_id) DO UPDATE SET
        incident_name = COALESCE(NULLIF(excluded.incident_name, ''), portal_incidents.incident_name),
        state = excluded.state,
        created_ms = COALESCE(portal_incidents.created_ms, excluded.created_ms),
        recent_ms = COALESCE(excluded.recent_ms, portal_incidents.recent_ms),
        last_seen_at = excluded.last_seen_at,
        resolved_at = NULL,
        resolved_alerted = 0,
        missing_scans = 0
    `).run(cleanEmail, cleanId, String(name || ''), String(state || ''), createdMs || null, recentMs || null, nowIso, nowIso);
  }

  markPortalIncidentOncallAlerted(portalEmail, eventId) {
    const cleanEmail = normalizeEmail(portalEmail);
    const cleanId = String(eventId || '').trim();
    if (!cleanEmail || !cleanId) return;
    this.db.prepare(
      'UPDATE portal_incidents SET oncall_alerted = 1 WHERE portal_email = ? AND event_id = ?'
    ).run(cleanEmail, cleanId);
  }

  markPortalIncidentResolved({ portalEmail, eventId, name = '', state = 'RESOLVED', createdMs = null, recentMs = null, nowIso = new Date().toISOString(), resolvedAlerted = false }) {
    const cleanEmail = normalizeEmail(portalEmail);
    const cleanId = String(eventId || '').trim();
    if (!cleanEmail || !cleanId) return;
    const alertedInt = resolvedAlerted ? 1 : 0;
    this.db.prepare(`
      INSERT INTO portal_incidents (portal_email, event_id, incident_name, state, created_ms, recent_ms, first_detected_at, last_seen_at, oncall_alerted, resolved_at, resolved_alerted, missing_scans)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0)
      ON CONFLICT(portal_email, event_id) DO UPDATE SET
        incident_name = COALESCE(NULLIF(excluded.incident_name, ''), portal_incidents.incident_name),
        state = excluded.state,
        recent_ms = COALESCE(excluded.recent_ms, portal_incidents.recent_ms),
        last_seen_at = excluded.last_seen_at,
        resolved_at = COALESCE(portal_incidents.resolved_at, excluded.resolved_at),
        resolved_alerted = MAX(portal_incidents.resolved_alerted, excluded.resolved_alerted),
        missing_scans = 0
    `).run(cleanEmail, cleanId, String(name || ''), String(state || 'RESOLVED'), createdMs || null, recentMs || null, nowIso, nowIso, nowIso, alertedInt);
  }

  markPortalIncidentsResolvedAlerted(portalEmail, eventIds = []) {
    const cleanEmail = normalizeEmail(portalEmail);
    if (!cleanEmail || !Array.isArray(eventIds) || eventIds.length === 0) return;
    const stmt = this.db.prepare(
      'UPDATE portal_incidents SET resolved_alerted = 1 WHERE portal_email = ? AND event_id = ?'
    );
    for (const id of eventIds) {
      if (id) stmt.run(cleanEmail, String(id));
    }
  }

  recordPortalIncidentMissingScan(portalEmail, eventId, { nowIso = new Date().toISOString(), staleAfterScans = 2 } = {}) {
    const cleanEmail = normalizeEmail(portalEmail);
    const cleanId = String(eventId || '').trim();
    if (!cleanEmail || !cleanId) return false;
    const existing = this.getPortalIncident(cleanEmail, cleanId);
    if (!existing || existing.resolved_at) return false;
    const nextMissing = Number(existing.missing_scans || 0) + 1;
    if (nextMissing >= staleAfterScans) {
      this.db.prepare(`
        UPDATE portal_incidents
        SET missing_scans = ?, resolved_at = ?, resolved_alerted = 1, state = COALESCE(NULLIF(state, ''), 'GONE')
        WHERE portal_email = ? AND event_id = ?
      `).run(nextMissing, nowIso, cleanEmail, cleanId);
      return true;
    }
    this.db.prepare(
      'UPDATE portal_incidents SET missing_scans = ? WHERE portal_email = ? AND event_id = ?'
    ).run(nextMissing, cleanEmail, cleanId);
    return false;
  }

  _parseVoiceEscalation(row) {
    if (!row) return null;
    let alertKeys = [];
    let reasons = [];
    try { alertKeys = JSON.parse(row.alert_keys); } catch (_) {}
    try { reasons = JSON.parse(row.reasons); } catch (_) {}
    return { ...row, alert_keys: alertKeys, reasons };
  }

  createVoiceEscalation({ alertKey, reason, nowIso = new Date().toISOString() }) {
    const res = this.db.prepare(`
      INSERT INTO voice_escalations (alert_keys, reasons, status, round, created_at, updated_at)
      VALUES (?, ?, 'OPEN', 0, ?, ?)
    `).run(JSON.stringify([alertKey]), JSON.stringify([reason]), nowIso, nowIso);
    return Number(res.lastInsertRowid);
  }

  getVoiceEscalation(id) {
    return this._parseVoiceEscalation(this.db.prepare('SELECT * FROM voice_escalations WHERE id = ?').all(id)[0]);
  }

  listOpenVoiceEscalations() {
    return this.db.prepare("SELECT * FROM voice_escalations WHERE status = 'OPEN' ORDER BY id ASC").all()
      .map((r) => this._parseVoiceEscalation(r));
  }

  /** Most recent ack time (ISO) of an escalation that contained `alertKey`, if acked at/after `sinceIso`. */
  getLastVoiceAckForKey(alertKey, sinceIso) {
    const row = this.db.prepare(`
      SELECT closed_at FROM voice_escalations
      WHERE status = 'ACKED' AND closed_at >= ?
        AND EXISTS (SELECT 1 FROM json_each(voice_escalations.alert_keys) WHERE value = ?)
      ORDER BY closed_at DESC LIMIT 1
    `).all(sinceIso, alertKey)[0];
    return row ? row.closed_at : null;
  }

  listRecentVoiceEscalations(limit = 10) {
    return this.db.prepare('SELECT * FROM voice_escalations ORDER BY id DESC LIMIT ?').all(limit)
      .map((r) => this._parseVoiceEscalation(r));
  }

  updateVoiceEscalation(id, { alertKeys, reasons, status, round, ackedByUserId, ackedByName, ackedVia, closedAt } = {}) {
    const cur = this.getVoiceEscalation(id);
    if (!cur) return null;
    this.db.prepare(`
      UPDATE voice_escalations
      SET alert_keys = ?, reasons = ?, status = ?, round = ?, acked_by_user_id = ?, acked_by_name = ?, acked_via = ?, updated_at = ?, closed_at = ?
      WHERE id = ?
    `).run(
      JSON.stringify(alertKeys || cur.alert_keys),
      JSON.stringify(reasons || cur.reasons),
      status || cur.status,
      round !== undefined ? round : cur.round,
      ackedByUserId !== undefined ? ackedByUserId : cur.acked_by_user_id,
      ackedByName !== undefined ? ackedByName : cur.acked_by_name,
      ackedVia !== undefined ? ackedVia : cur.acked_via,
      new Date().toISOString(),
      closedAt !== undefined ? closedAt : cur.closed_at,
      id
    );
    return this.getVoiceEscalation(id);
  }

  createVoiceCall({ escalationId = null, userId = null, userName = '', tier, endpoint = '', round = null, attempt = null, result = 'calling', detail = null, nowIso = new Date().toISOString() }) {
    const res = this.db.prepare(`
      INSERT INTO voice_calls (escalation_id, user_id, user_name, tier, endpoint, round, attempt, result, detail, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(escalationId, userId, userName, tier, endpoint, round, attempt, result, detail, nowIso);
    return Number(res.lastInsertRowid);
  }

  updateVoiceCall(id, { channelId, result, detail, ended = false } = {}) {
    const cur = this.db.prepare('SELECT * FROM voice_calls WHERE id = ?').all(id)[0];
    if (!cur) return;
    this.db.prepare('UPDATE voice_calls SET channel_id = ?, result = ?, detail = ?, ended_at = ? WHERE id = ?').run(
      channelId !== undefined ? channelId : cur.channel_id,
      result || cur.result,
      detail !== undefined ? detail : cur.detail,
      ended ? new Date().toISOString() : cur.ended_at,
      id
    );
  }

  getVoiceCall(id) {
    return this.db.prepare('SELECT * FROM voice_calls WHERE id = ?').all(id)[0] || null;
  }

  listVoiceCalls({ escalationId = null, limit = 50 } = {}) {
    if (escalationId) {
      return this.db.prepare('SELECT * FROM voice_calls WHERE escalation_id = ? ORDER BY id DESC LIMIT ?').all(escalationId, limit);
    }
    return this.db.prepare('SELECT * FROM voice_calls ORDER BY id DESC LIMIT ?').all(limit);
  }

  _migrateLegacySettingsToClients(map, defaults) {
    let legacyPortal = '';
    if (map.portalLoginEmails) {
      try {
        const parsed = JSON.parse(map.portalLoginEmails);
        if (Array.isArray(parsed) && parsed[0]) legacyPortal = normalizeEmail(parsed[0]);
      } catch (_) {}
    } else if (map.portalLoginEmail || map.pocMtEmail) {
      legacyPortal = normalizeEmail(map.portalLoginEmail || map.pocMtEmail);
    }

    let legacyMonitored = '';
    if (map.monitoredMailboxes) {
      try {
        const parsed = JSON.parse(map.monitoredMailboxes);
        const first = Array.isArray(parsed) ? parsed[0] : null;
        legacyMonitored = normalizeEmail(typeof first === 'string' ? first : first?.email);
      } catch (_) {}
    } else if (map.statusMonitorEmail) {
      legacyMonitored = normalizeEmail(map.statusMonitorEmail);
    }

    const baseMt = defaults.clients[0].config;
    return [
      {
        id: 'mt',
        name: 'MT',
        supported: true,
        config: normalizeMtConfig({
          monitoredEmail: legacyMonitored || baseMt.monitoredEmail,
          portalLoginEmail: legacyPortal || baseMt.portalLoginEmail,
          portalUrl: map.portalUrl || baseMt.portalUrl,
          incidentViewerUrl: map.incidentViewerUrl || baseMt.incidentViewerUrl,
          emailCheckIntervalMinutes: map.emailCheckIntervalMinutes || baseMt.emailCheckIntervalMinutes,
          portalCheckIntervalMinutes: map.portalCheckIntervalMinutes || baseMt.portalCheckIntervalMinutes,
        }, baseMt),
      },
    ];
  }

  seedDefaultSettings() {
    const defaults = getDefaultSettings();
    const insertOrIgnore = this.db.prepare(`
      INSERT OR IGNORE INTO system_settings (key, value, updated_at, updated_by)
      VALUES (?, ?, ?, 1)
    `);

    const now = new Date().toISOString();
    const rows = this.db.prepare('SELECT key, value FROM system_settings').all();
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));

    if (!map.clients) {
      const migratedClients = this._migrateLegacySettingsToClients(map, defaults);
      insertOrIgnore.run('clients', JSON.stringify(migratedClients), now);
    }

    for (const [key, val] of Object.entries(defaults)) {
      if (key === 'clients') continue;
      const serialized = Array.isArray(val) || (val && typeof val === 'object') ? JSON.stringify(val) : String(val);
      insertOrIgnore.run(key, serialized, now);
    }
  }

  getSettings() {
    const defaults = getDefaultSettings();
    const rows = this.db.prepare('SELECT key, value FROM system_settings').all();
    const map = {};
    for (const r of rows) {
      map[r.key] = r.value;
    }

    let parsedClients = null;
    if (map.clients) {
      try { parsedClients = JSON.parse(map.clients); } catch (_) {}
    } else {
      parsedClients = this._migrateLegacySettingsToClients(map, defaults);
    }
    const clients = normalizeClients(parsedClients, defaults.clients);

    return {
      clients,
      teamsUrl: map.teamsUrl || defaults.teamsUrl,
      shiftDurationHours: parseFloat(map.shiftDurationHours) || defaults.shiftDurationHours,
      smtpHost: map.smtpHost ?? defaults.smtpHost,
      smtpPort: parseInt(map.smtpPort, 10) || defaults.smtpPort,
      smtpSecure: map.smtpSecure !== undefined ? String(map.smtpSecure).toLowerCase() === 'true' : defaults.smtpSecure,
      smtpUser: map.smtpUser ?? defaults.smtpUser,
      smtpPass: map.smtpPass ?? defaults.smtpPass,
      smtpFrom: map.smtpFrom ?? defaults.smtpFrom,
      graphTenantId: map.graphTenantId ?? defaults.graphTenantId,
      graphClientId: map.graphClientId ?? defaults.graphClientId,
      graphClientSecret: map.graphClientSecret ?? defaults.graphClientSecret,
      graphSenderEmail: map.graphSenderEmail ?? defaults.graphSenderEmail,
      voiceAttemptsPerPerson: parseInt(map.voiceAttemptsPerPerson, 10) || defaults.voiceAttemptsPerPerson,
      voiceAckWaitSeconds: parseInt(map.voiceAckWaitSeconds, 10) || defaults.voiceAckWaitSeconds,
      voiceRingSeconds: parseInt(map.voiceRingSeconds, 10) || defaults.voiceRingSeconds,
      voiceRounds: parseInt(map.voiceRounds, 10) || defaults.voiceRounds,
      voiceCallAdmins: map.voiceCallAdmins !== undefined ? String(map.voiceCallAdmins).toLowerCase() === 'true' : defaults.voiceCallAdmins,
      voiceAckCooldownMinutes: map.voiceAckCooldownMinutes !== undefined && Number.isFinite(parseInt(map.voiceAckCooldownMinutes, 10))
        ? parseInt(map.voiceAckCooldownMinutes, 10)
        : defaults.voiceAckCooldownMinutes,
    };
  }

  updateSettings(settingsObj, userId = null) {
    const now = new Date().toISOString();
    const current = this.getSettings();
    const nextClients = settingsObj.clients !== undefined
      ? normalizeClients(settingsObj.clients, current.clients)
      : current.clients;

    const upsert = this.db.prepare(`
      INSERT INTO system_settings (key, value, updated_at, updated_by)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `);

    for (const [key, val] of Object.entries(settingsObj)) {
      if (val === undefined || val === null) continue;
      if (key === 'clients') continue;
      upsert.run(key, String(val).trim(), now, userId);
    }

    if (settingsObj.clients !== undefined) {
      upsert.run('clients', JSON.stringify(nextClients), now, userId);
    }

    return this.getSettings();
  }

  close() {
    this.db.close();
  }
}

let instance = null;
let currentPath = null;
function getDb(dbPath = getDefaultDbPath()) {
  if (!instance || currentPath !== dbPath) {
    if (instance) {
      try { instance.close(); } catch (_) {}
    }
    instance = new AutomationDb(dbPath);
    currentPath = dbPath;
  }
  return instance;
}

module.exports = {
  getDb,
  getDefaultSettings,
  getDefaultMtConfig,
  AutomationDb,
  hashPassword,
  verifyPassword,
  validateStrongPassword,
  validateTemporaryPassword,
  normalizeAlarmVolume,
  normalizeEmail,
  slugifyClientId,
  normalizeMtConfig,
  normalizeClients,
  ROSTER_SLOTS,
  getRosterSlotWindowAt,
  isValidIsoDate,
  getIstDateString,
  addDaysToIsoDate,
  getMondayOfIsoDate,
};
