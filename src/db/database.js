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

function getPatchResumeMarkerPath(dbPath = getDefaultDbPath()) {
  if (process.env.PATCH_RESUME_FILE) return process.env.PATCH_RESUME_FILE;
  if (!dbPath || dbPath === ':memory:') return path.join(DATA_DIR, '.patch-resume');
  return path.join(path.dirname(dbPath), '.patch-resume');
}

function hasPatchResumeMarker(dbPath = getDefaultDbPath()) {
  try {
    return fs.existsSync(getPatchResumeMarkerPath(dbPath));
  } catch (_) {
    return false;
  }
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

const VALID_USER_ROLES = ['ADMIN', 'DUTY_ENGINEER', 'BACKUP_ENGINEER'];

function isOperationalEngineerRole(role) {
  return role === 'DUTY_ENGINEER' || role === 'BACKUP_ENGINEER';
}

function normalizeIsBackup(role, isBackup) {
  if (role === 'BACKUP_ENGINEER') return 1;
  if (role === 'DUTY_ENGINEER') return isBackup ? 1 : 0;
  return 0;
}

function isBackupCapableUser(user) {
  if (!user || !user.active) return false;
  return user.role === 'BACKUP_ENGINEER' || (user.role === 'DUTY_ENGINEER' && Boolean(user.is_backup));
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
    aiProvider: 'openrouter',
    aiModel: process.env.AI_MODEL || 'openrouter/free',
    aiApiKey: process.env.AI_API_KEY || '',
    zohoDomain: process.env.ZOHO_DOMAIN || 'zoho.com',
    zohoOrgId: process.env.ZOHO_ORG_ID || '',
    zohoClientId: process.env.ZOHO_CLIENT_ID || '',
    zohoClientSecret: process.env.ZOHO_CLIENT_SECRET || '',
    zohoRefreshToken: process.env.ZOHO_REFRESH_TOKEN || '',
    zohoWebhookSecret: process.env.ZOHO_WEBHOOK_SECRET || '',
    zohoPollIntervalMinutes: parseInt(process.env.ZOHO_POLL_INTERVAL_MINUTES || '2', 10) || 2,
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
    this.dbPath = dbPath;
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
        role TEXT NOT NULL CHECK(role IN ('ADMIN', 'DUTY_ENGINEER', 'BACKUP_ENGINEER')),
        is_backup INTEGER NOT NULL DEFAULT 0,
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
        halt_reason TEXT,
        selected_clients TEXT,
        planned_end_at TEXT,
        log_file_path TEXT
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

      CREATE TABLE IF NOT EXISTS ai_roster_prompts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prompt TEXT NOT NULL,
        answers TEXT NOT NULL DEFAULT '',
        week_start TEXT,
        status TEXT NOT NULL DEFAULT 'ready',
        summary TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS incident_call_reports (
        id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL DEFAULT 'MT',
        mailbox TEXT NOT NULL DEFAULT '',
        portal_email TEXT NOT NULL DEFAULT '',
        event_id TEXT NOT NULL DEFAULT '',
        extension TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        calls_made INTEGER,
        called_numbers TEXT NOT NULL DEFAULT '[]',
        start_time_ist TEXT,
        end_time_ist TEXT,
        summary TEXT NOT NULL DEFAULT '',
        incident_created_at_ms INTEGER,
        incident_created_at_raw TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        checked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sop_document (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        title TEXT NOT NULL DEFAULT 'Standard Operating Procedure (SOP)',
        description TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '',
        file_ext TEXT NOT NULL DEFAULT '',
        mime_type TEXT NOT NULL DEFAULT '',
        file_size INTEGER NOT NULL DEFAULT 0,
        storage_path TEXT NOT NULL DEFAULT '',
        rendered_html TEXT NOT NULL DEFAULT '',
        updated_by INTEGER REFERENCES users(id),
        updated_by_name TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        zoho_ticket_id TEXT UNIQUE NOT NULL,
        ticket_number TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Open',
        priority TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT '',
        zoho_web_url TEXT NOT NULL DEFAULT '',
        assignee_email TEXT NOT NULL DEFAULT '',
        assignee_name TEXT NOT NULL DEFAULT '',
        assigned_user_id INTEGER REFERENCES users(id),
        assigned_seen_at TEXT,
        resolution_note TEXT NOT NULL DEFAULT '',
        closed_by_user_id INTEGER REFERENCES users(id),
        closed_at TEXT,
        zoho_created_time TEXT,
        zoho_modified_time TEXT,
        source TEXT NOT NULL DEFAULT 'zoho',
        raw_payload TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // Graceful column migrations for existing databases
    try { this.db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN totp_pending_secret TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN oncall_webhook_url TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN alarm_volume_percent INTEGER NOT NULL DEFAULT 45'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN microsoft_connected INTEGER NOT NULL DEFAULT 0'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN microsoft_email TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN microsoft_verified_at TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE users ADD COLUMN is_backup INTEGER NOT NULL DEFAULT 0'); } catch (_) { }
    this._migrateUsersRoleConstraint();
    try { this.db.exec('ALTER TABLE roster_overrides ADD COLUMN is_reassignment INTEGER NOT NULL DEFAULT 1'); } catch (_) { }
    try { this.db.exec('ALTER TABLE roster_overrides ADD COLUMN manual_override_at TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE shift_executions ADD COLUMN selected_clients TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE shift_executions ADD COLUMN planned_end_at TEXT'); } catch (_) { }
    try { this.db.exec('ALTER TABLE shift_executions ADD COLUMN log_file_path TEXT'); } catch (_) { }
    if (!hasPatchResumeMarker(this.dbPath)) {
      this.haltStaleRunningExecutions();
    }
  }

  haltStaleRunningExecutions(excludeExecutionId = null, reason = 'Server restarted') {
    const nowIso = new Date().toISOString();
    try {
      if (excludeExecutionId) {
        this.db.prepare(`
          UPDATE shift_executions
          SET status = 'HALTED', ended_at = COALESCE(ended_at, ?), halt_reason = COALESCE(halt_reason, ?)
          WHERE status IN ('RUNNING', 'HANDOVER_PENDING') AND id != ?
        `).run(nowIso, reason, excludeExecutionId);
      } else {
        this.db.prepare(`
          UPDATE shift_executions
          SET status = 'HALTED', ended_at = COALESCE(ended_at, ?), halt_reason = COALESCE(halt_reason, ?)
          WHERE status IN ('RUNNING', 'HANDOVER_PENDING')
        `).run(nowIso, reason);
      }
    } catch (_) { }
  }

  _migrateUsersRoleConstraint() {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").all()[0];
    if (!row || !row.sql || row.sql.includes('BACKUP_ENGINEER')) return;

    this.db.exec('PRAGMA foreign_keys = OFF');
    this.db.exec('BEGIN TRANSACTION');
    try {
      this.db.exec(`
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          email TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('ADMIN', 'DUTY_ENGINEER', 'BACKUP_ENGINEER')),
          is_backup INTEGER NOT NULL DEFAULT 0,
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
        INSERT INTO users_new (
          id, username, name, email, role, is_backup, password_hash, password_salt,
          totp_secret, totp_pending_secret, totp_enabled, must_change_password,
          oncall_webhook_url, alarm_volume_percent, microsoft_connected, microsoft_email,
          microsoft_verified_at, active, created_at
        )
        SELECT
          id, username, name, email, role, COALESCE(is_backup, 0), password_hash, password_salt,
          totp_secret, totp_pending_secret, totp_enabled, must_change_password,
          oncall_webhook_url, alarm_volume_percent, microsoft_connected, microsoft_email,
          microsoft_verified_at, active, created_at
        FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
      `);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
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
    const stmt = this.db.prepare('SELECT id, username, name, email, role, is_backup, totp_enabled, must_change_password, oncall_webhook_url, alarm_volume_percent, microsoft_connected, microsoft_email, microsoft_verified_at, active, created_at FROM users WHERE id = ?');
    const rows = stmt.all(id);
    return rows.length > 0 ? rows[0] : null;
  }

  listUsers() {
    const stmt = this.db.prepare('SELECT id, username, name, email, role, is_backup, totp_enabled, must_change_password, oncall_webhook_url, alarm_volume_percent, microsoft_connected, microsoft_email, microsoft_verified_at, active, created_at FROM users ORDER BY id ASC');
    return stmt.all();
  }

  createUser(username, name, email, role, password, mustChangePassword = 1, oncallWebhookUrl = '', alarmVolumePercent = 45, isBackup = false) {
    if (!VALID_USER_ROLES.includes(role)) {
      throw new Error(`Invalid role "${role}". Expected ADMIN, DUTY_ENGINEER, or BACKUP_ENGINEER.`);
    }
    const effectiveBackup = normalizeIsBackup(role, isBackup);
    const { hash, salt } = hashPassword(password);
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO users (username, name, email, role, is_backup, password_hash, password_salt, totp_enabled, must_change_password, oncall_webhook_url, alarm_volume_percent, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, ?)
    `);
    const result = stmt.run(
      username.trim().toLowerCase(),
      name.trim(),
      email.trim().toLowerCase(),
      role,
      effectiveBackup,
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

  updateUser(id, { name, email, role, active, password, oncallWebhookUrl, isBackup } = {}) {
    const current = this.getUserById(id);
    if (!current) throw new Error('User not found');

    const nextRole = role || current.role;
    if (!VALID_USER_ROLES.includes(nextRole)) {
      throw new Error(`Invalid role "${nextRole}". Expected ADMIN, DUTY_ENGINEER, or BACKUP_ENGINEER.`);
    }
    const nextIsBackup = isBackup !== undefined
      ? normalizeIsBackup(nextRole, isBackup)
      : normalizeIsBackup(nextRole, current.is_backup);

    const nextOncall = oncallWebhookUrl !== undefined
      ? String(oncallWebhookUrl || '').trim()
      : (current.oncall_webhook_url || '');

    if (password) {
      const { hash, salt } = hashPassword(password);
      this.db.prepare(`
        UPDATE users SET name = ?, email = ?, role = ?, is_backup = ?, active = ?, oncall_webhook_url = ?, password_hash = ?, password_salt = ? WHERE id = ?
      `).run(name || current.name, email || current.email, nextRole, nextIsBackup, active !== undefined ? (active ? 1 : 0) : current.active, nextOncall, hash, salt, id);
    } else {
      this.db.prepare(`
        UPDATE users SET name = ?, email = ?, role = ?, is_backup = ?, active = ?, oncall_webhook_url = ? WHERE id = ?
      `).run(name || current.name, email || current.email, nextRole, nextIsBackup, active !== undefined ? (active ? 1 : 0) : current.active, nextOncall, id);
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
      try {
        this.db.prepare('UPDATE tickets SET assigned_user_id = NULL WHERE assigned_user_id = ?').run(id);
        this.db.prepare('UPDATE tickets SET closed_by_user_id = NULL WHERE closed_by_user_id = ?').run(id);
      } catch (_) {}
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
             u.name as user_name, u.username, u.role as user_role, u.is_backup as user_is_backup, u.active as user_active,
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
          const isBackupAssignee = Boolean(override.user_id && (override.user_role === 'BACKUP_ENGINEER' || override.user_is_backup));
          entry = {
            shiftDate,
            dayOfWeek,
            slotIndex: slot.slotIndex,
            startTime: slot.startTime,
            endTime: slot.endTime,
            userId: override.user_id || null,
            userName: override.user_name || null,
            username: override.username || null,
            userRole: override.user_role || null,
            isBackup: isBackupAssignee,
            userActive: override.user_id ? Boolean(override.user_active) : false,
            isOverride: isReassignment,
            isBackupAssignment: Boolean(isReassignment && isBackupAssignee),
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
            userRole: template.role || 'DUTY_ENGINEER',
            isBackup: false,
            userActive: Boolean(template.user_active),
            isOverride: false,
            isBackupAssignment: false,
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
            userRole: null,
            isBackup: false,
            userActive: false,
            isOverride: false,
            isBackupAssignment: false,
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
      SELECT ro.user_id, ro.is_reassignment, ro.manual_override_at, ro.updated_at, u.name as user_name, u.username, u.role as user_role, u.is_backup as user_is_backup, u.active as user_active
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
        userRole: override.user_role,
        isBackup: Boolean(override.user_is_backup || override.user_role === 'BACKUP_ENGINEER'),
      } : { userId: null, userName: null, username: null, userRole: null, isBackup: false };
      return {
        ...win,
        ...activeUser,
        isOverride: Boolean(override.is_reassignment),
        manualOverrideAt: override.manual_override_at || null,
        updatedAt: override.updated_at || null,
      };
    }

    const template = this.db.prepare(`
      SELECT s.user_id, u.name as user_name, u.username, u.role as user_role, u.is_backup as user_is_backup, u.active as user_active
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
        userRole: template.user_role,
        isBackup: Boolean(template.user_is_backup || template.user_role === 'BACKUP_ENGINEER'),
        isOverride: false,
        manualOverrideAt: null,
        updatedAt: null,
      };
    }

    return { ...win, userId: null, userName: null, username: null, userRole: null, isBackup: false, isOverride: false, manualOverrideAt: null, updatedAt: null };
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
      'SELECT user_id, original_user_id, is_reassignment FROM roster_overrides WHERE shift_date = ? AND start_time = ?'
    ).all(shiftDate, startTime)[0];
    const template = this.db.prepare(
      'SELECT user_id FROM shifts WHERE day_of_week = ? AND start_time = ? AND active = 1 ORDER BY id DESC LIMIT 1'
    ).all(effectiveDow, startTime)[0];

    const normalizedUserId = userId || null;
    const originalUserId = isReassignment
      ? (existingOverride?.original_user_id ?? existingOverride?.user_id ?? template?.user_id ?? null)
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

  recordShiftStart(dutyEngineerId, shiftId = null, startedAtIso = new Date().toISOString(), { selectedClients = null, plannedEndAt = null, logFilePath = null } = {}) {
    const serializedClients = Array.isArray(selectedClients) ? JSON.stringify(selectedClients) : null;
    const stmt = this.db.prepare(`
      INSERT INTO shift_executions (shift_id, duty_engineer_id, status, started_at, selected_clients, planned_end_at, log_file_path)
      VALUES (?, ?, 'RUNNING', ?, ?, ?, ?)
    `);
    const res = stmt.run(shiftId, dutyEngineerId, startedAtIso, serializedClients, plannedEndAt, logFilePath);
    return res.lastInsertRowid;
  }

  updateShiftLogPath(executionId, logFilePath) {
    if (!executionId || !logFilePath) return;
    this.db.prepare('UPDATE shift_executions SET log_file_path = ? WHERE id = ?').run(String(logFilePath), executionId);
  }

  getLatestRunningShiftExecution() {
    const rows = this.db.prepare(`
      SELECT * FROM shift_executions
      WHERE status = 'RUNNING'
      ORDER BY id DESC
      LIMIT 1
    `).all();
    return rows.length > 0 ? rows[0] : null;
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
    const cutoffMs = Date.now() - retentionHours * 3600000;
    const resolvedCutoff = new Date(Date.now() - 7 * 24 * 3600000).toISOString();
    const audits = this.db.prepare('DELETE FROM audit_logs WHERE timestamp < ?').run(cutoff);
    const shifts = this.db.prepare(
      "DELETE FROM shift_executions WHERE status NOT IN ('RUNNING', 'HANDOVER_PENDING') AND COALESCE(ended_at, started_at) < ?"
    ).run(cutoff);
    let deletedCallReports = 0;
    try {
      const cr = this.db.prepare('DELETE FROM incident_call_reports WHERE created_ms < ?').run(cutoffMs);
      deletedCallReports = Number(cr.changes || 0);
    } catch (_) { }
    try {
      this.db.prepare(
        'DELETE FROM portal_incidents WHERE resolved_at IS NOT NULL AND resolved_alerted = 1 AND resolved_at < ?'
      ).run(resolvedCutoff);
    } catch (_) { }
    return {
      deletedAudits: Number(audits.changes || 0),
      deletedExecutions: Number(shifts.changes || 0),
      deletedCallReports,
    };
  }

  _formatIncidentCallReportRow(row) {
    if (!row) return null;
    let calledNumbers = [];
    try {
      const parsed = JSON.parse(row.called_numbers || '[]');
      if (Array.isArray(parsed)) calledNumbers = parsed;
    } catch (_) { }
    return {
      id: row.id,
      clientName: row.client_name || 'MT',
      mailbox: row.mailbox || '',
      portalEmail: row.portal_email || '',
      eventId: row.event_id || '',
      extension: row.extension || '',
      status: row.status,
      callsMade: row.calls_made === null || row.calls_made === undefined ? null : Number(row.calls_made),
      calledNumbers,
      startTimeIst: row.start_time_ist || null,
      endTimeIst: row.end_time_ist || null,
      summary: row.summary || '',
      incidentCreatedAtMs: Number.isFinite(Number(row.incident_created_at_ms)) ? Number(row.incident_created_at_ms) : Number(row.created_ms),
      incidentCreatedAtRaw: row.incident_created_at_raw || '',
      checkedAt: row.checked_at,
    };
  }

  saveIncidentCallReport(report, retentionHours = 24, nowMs = Date.now()) {
    if (!report || !report.id) return null;
    const checkedAt = report.checkedAt || new Date(nowMs).toISOString();
    const parsedCheckedMs = Date.parse(checkedAt);
    const createdMs = Number.isFinite(Number(report.incidentCreatedAtMs))
      ? Number(report.incidentCreatedAtMs)
      : (Number.isFinite(parsedCheckedMs) ? parsedCheckedMs : nowMs);
    const cutoffMs = nowMs - retentionHours * 3600000;

    this.db.prepare('DELETE FROM incident_call_reports WHERE created_ms < ?').run(cutoffMs);
    if (createdMs < cutoffMs) {
      return null;
    }

    const serializedNumbers = JSON.stringify(Array.isArray(report.calledNumbers) ? report.calledNumbers : []);
    this.db.prepare(`
      INSERT INTO incident_call_reports (
        id, client_name, mailbox, portal_email, event_id, extension, status,
        calls_made, called_numbers, start_time_ist, end_time_ist, summary,
        incident_created_at_ms, incident_created_at_raw, created_ms, checked_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        calls_made = excluded.calls_made,
        called_numbers = excluded.called_numbers,
        summary = excluded.summary,
        checked_at = excluded.checked_at
    `).run(
      String(report.id),
      String(report.clientName || 'MT'),
      String(report.mailbox || ''),
      String(report.portalEmail || ''),
      String(report.eventId || ''),
      String(report.extension || ''),
      String(report.status || 'COMPLETED'),
      report.callsMade === null || report.callsMade === undefined ? null : Number(report.callsMade),
      serializedNumbers,
      report.startTimeIst ? String(report.startTimeIst) : null,
      report.endTimeIst ? String(report.endTimeIst) : null,
      String(report.summary || ''),
      Number.isFinite(Number(report.incidentCreatedAtMs)) ? Number(report.incidentCreatedAtMs) : null,
      String(report.incidentCreatedAtRaw || ''),
      createdMs,
      checkedAt
    );

    return this._formatIncidentCallReportRow(
      this.db.prepare('SELECT * FROM incident_call_reports WHERE id = ?').all(String(report.id))[0]
    );
  }

  getRecentIncidentCallReports(retentionHours = 24, nowMs = Date.now()) {
    const cutoffMs = nowMs - retentionHours * 3600000;
    this.db.prepare('DELETE FROM incident_call_reports WHERE created_ms < ?').run(cutoffMs);
    const rows = this.db.prepare(`
      SELECT * FROM incident_call_reports
      WHERE created_ms >= ?
      ORDER BY created_ms DESC, checked_at DESC
    `).all(cutoffMs);
    return rows.map((r) => this._formatIncidentCallReportRow(r));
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

  markPortalIncidentResolved({ portalEmail, eventId, name = '', state = 'ACTION_COMPLETE', createdMs = null, recentMs = null, nowIso = new Date().toISOString(), resolvedAlerted = false }) {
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
    `).run(cleanEmail, cleanId, String(name || ''), String(state || 'ACTION_COMPLETE'), createdMs || null, recentMs || null, nowIso, nowIso, nowIso, alertedInt);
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

  _migrateLegacySettingsToClients(map, defaults) {
    let legacyPortal = '';
    if (map.portalLoginEmails) {
      try {
        const parsed = JSON.parse(map.portalLoginEmails);
        if (Array.isArray(parsed) && parsed[0]) legacyPortal = normalizeEmail(parsed[0]);
      } catch (_) { }
    } else if (map.portalLoginEmail || map.pocMtEmail) {
      legacyPortal = normalizeEmail(map.portalLoginEmail || map.pocMtEmail);
    }

    let legacyMonitored = '';
    if (map.monitoredMailboxes) {
      try {
        const parsed = JSON.parse(map.monitoredMailboxes);
        const first = Array.isArray(parsed) ? parsed[0] : null;
        legacyMonitored = normalizeEmail(typeof first === 'string' ? first : first?.email);
      } catch (_) { }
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
      try { parsedClients = JSON.parse(map.clients); } catch (_) { }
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
      aiProvider: 'openrouter',
      aiModel: defaults.aiModel,
      aiApiKey: map.aiApiKey ?? defaults.aiApiKey,
      zohoDomain: map.zohoDomain || defaults.zohoDomain,
      zohoOrgId: map.zohoOrgId ?? defaults.zohoOrgId,
      zohoClientId: map.zohoClientId ?? defaults.zohoClientId,
      zohoClientSecret: map.zohoClientSecret ?? defaults.zohoClientSecret,
      zohoRefreshToken: map.zohoRefreshToken ?? defaults.zohoRefreshToken,
      zohoWebhookSecret: map.zohoWebhookSecret ?? defaults.zohoWebhookSecret,
      zohoPollIntervalMinutes: parseInt(map.zohoPollIntervalMinutes, 10) || defaults.zohoPollIntervalMinutes,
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

  saveAiRosterPrompt({ prompt = '', answers = '', weekStart = null, status = 'ready', summary = '', userId = null, userName = '' } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    const cleanAnswers = String(answers || '').trim();
    if (!cleanPrompt && !cleanAnswers) return null;

    const now = new Date().toISOString();
    const cleanWeekStart = weekStart ? String(weekStart).trim() : null;
    const cleanStatus = String(status || 'ready').trim();
    const cleanSummary = String(summary || '').trim();
    const cleanUserName = String(userName || '').trim();

    // Coalesce Step 1 (needs_clarification) -> Step 2 (ready with answers) for the same prompt
    const latest = this.db.prepare(`
      SELECT id, prompt, answers
      FROM ai_roster_prompts
      ORDER BY id DESC
      LIMIT 1
    `).all()[0];

    if (latest && latest.prompt === cleanPrompt && (latest.answers === cleanAnswers || latest.answers === '')) {
      this.db.prepare(`
        UPDATE ai_roster_prompts
        SET answers = ?, week_start = COALESCE(?, week_start), status = ?, summary = ?,
            created_by = COALESCE(?, created_by), created_by_name = COALESCE(NULLIF(?, ''), created_by_name),
            created_at = ?
        WHERE id = ?
      `).run(cleanAnswers, cleanWeekStart, cleanStatus, cleanSummary, userId, cleanUserName, now, latest.id);
      return this.listAiRosterPrompts(1)[0] || null;
    }

    const info = this.db.prepare(`
      INSERT INTO ai_roster_prompts (prompt, answers, week_start, status, summary, created_by, created_by_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(cleanPrompt, cleanAnswers, cleanWeekStart, cleanStatus, cleanSummary, userId, cleanUserName, now);

    return this.db.prepare(`
      SELECT id, prompt, answers, week_start AS weekStart, status, summary,
             created_by AS createdBy, created_by_name AS createdByName, created_at AS createdAt
      FROM ai_roster_prompts
      WHERE id = ?
    `).all(info.lastInsertRowid)[0] || null;
  }

  listAiRosterPrompts(limit = 25) {
    const safeLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 25));
    return this.db.prepare(`
      SELECT id, prompt, answers, week_start AS weekStart, status, summary,
             created_by AS createdBy, created_by_name AS createdByName, created_at AS createdAt
      FROM ai_roster_prompts
      ORDER BY id DESC
      LIMIT ?
    `).all(safeLimit);
  }

  getSopDocument() {
    const row = this.db.prepare('SELECT * FROM sop_document WHERE id = 1').all()[0];
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      description: row.description || '',
      fileName: row.file_name || '',
      fileExt: row.file_ext || '',
      mimeType: row.mime_type || '',
      fileSize: Number(row.file_size || 0),
      storagePath: row.storage_path || '',
      hasFile: Boolean(row.storage_path && fs.existsSync(row.storage_path)),
      renderedHtml: row.rendered_html || '',
      updatedBy: row.updated_by || null,
      updatedByName: row.updated_by_name || '',
      updatedAt: row.updated_at,
    };
  }

  saveSopDocument({
    title,
    description = '',
    fileName = '',
    fileExt = '',
    mimeType = '',
    fileSize = 0,
    storagePath = '',
    renderedHtml = '',
    updatedBy = null,
    updatedByName = '',
  } = {}) {
    const now = new Date().toISOString();
    const existing = this.getSopDocument();
    const nextTitle = String(title !== undefined ? title : (existing?.title || 'Standard Operating Procedure (SOP)')).trim() || 'Standard Operating Procedure (SOP)';
    const nextDesc = String(description !== undefined ? description : (existing?.description || '')).trim();
    const nextFileName = fileName !== undefined ? String(fileName) : (existing?.fileName || '');
    const nextFileExt = fileExt !== undefined ? String(fileExt) : (existing?.fileExt || '');
    const nextMime = mimeType !== undefined ? String(mimeType) : (existing?.mimeType || '');
    const nextSize = fileSize !== undefined ? Number(fileSize || 0) : Number(existing?.fileSize || 0);
    const nextStorage = storagePath !== undefined ? String(storagePath) : (existing?.storagePath || '');
    const nextHtml = renderedHtml !== undefined ? String(renderedHtml) : (existing?.renderedHtml || '');

    this.db.prepare(`
      INSERT INTO sop_document (
        id, title, description, file_name, file_ext, mime_type, file_size,
        storage_path, rendered_html, updated_by, updated_by_name, updated_at
      )
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        file_name = excluded.file_name,
        file_ext = excluded.file_ext,
        mime_type = excluded.mime_type,
        file_size = excluded.file_size,
        storage_path = excluded.storage_path,
        rendered_html = excluded.rendered_html,
        updated_by = excluded.updated_by,
        updated_by_name = excluded.updated_by_name,
        updated_at = excluded.updated_at
    `).run(
      nextTitle,
      nextDesc,
      nextFileName,
      nextFileExt,
      nextMime,
      nextSize,
      nextStorage,
      nextHtml,
      updatedBy || null,
      String(updatedByName || ''),
      now
    );
    return this.getSopDocument();
  }

  deleteSopDocument() {
    const existing = this.getSopDocument();
    if (existing?.storagePath) {
      try { fs.rmSync(existing.storagePath, { force: true }); } catch (_) {}
    }
    this.db.prepare('DELETE FROM sop_document WHERE id = 1').run();
    return true;
  }

  resolveUserByZohoEmail(email) {
    const clean = normalizeEmail(email);
    if (!clean) return null;
    const byPrimary = this.db.prepare(`
      SELECT id, username, name, email, role, active
      FROM users
      WHERE active = 1 AND LOWER(email) = ?
      ORDER BY CASE WHEN role IN ('DUTY_ENGINEER', 'BACKUP_ENGINEER') THEN 0 ELSE 1 END, id ASC
      LIMIT 1
    `).all(clean)[0];
    if (byPrimary) return byPrimary;

    const byMs = this.db.prepare(`
      SELECT id, username, name, email, role, active
      FROM users
      WHERE active = 1 AND LOWER(COALESCE(microsoft_email, '')) = ?
      ORDER BY CASE WHEN role IN ('DUTY_ENGINEER', 'BACKUP_ENGINEER') THEN 0 ELSE 1 END, id ASC
      LIMIT 1
    `).all(clean)[0];
    return byMs || null;
  }

  _formatTicketRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      zohoTicketId: row.zoho_ticket_id,
      ticketNumber: row.ticket_number || row.zoho_ticket_id,
      subject: row.subject || '(No Subject)',
      description: row.description || '',
      status: row.status || 'Open',
      priority: row.priority || '',
      channel: row.channel || '',
      zohoWebUrl: row.zoho_web_url || '',
      assigneeEmail: row.assignee_email || '',
      assigneeName: row.assignee_name || '',
      assignedUserId: row.assigned_user_id || null,
      assignedUserName: row.assigned_user_name || null,
      assignedUsername: row.assigned_username || null,
      assignedUserEmail: row.assigned_user_email || null,
      assignedSeenAt: row.assigned_seen_at || null,
      unseen: Boolean(row.assigned_user_id && !row.assigned_seen_at && String(row.status || '').toLowerCase() !== 'closed'),
      resolutionNote: row.resolution_note || '',
      closedByUserId: row.closed_by_user_id || null,
      closedByName: row.closed_by_name || null,
      closedAt: row.closed_at || null,
      zohoCreatedTime: row.zoho_created_time || null,
      zohoModifiedTime: row.zoho_modified_time || null,
      source: row.source || 'zoho',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getTicketById(id) {
    const row = this.db.prepare(`
      SELECT t.*,
             u.name AS assigned_user_name, u.username AS assigned_username, u.email AS assigned_user_email,
             cu.name AS closed_by_name
      FROM tickets t
      LEFT JOIN users u ON t.assigned_user_id = u.id
      LEFT JOIN users cu ON t.closed_by_user_id = cu.id
      WHERE t.id = ?
      LIMIT 1
    `).all(id)[0];
    return this._formatTicketRow(row);
  }

  getTicketByZohoId(zohoTicketId) {
    const clean = String(zohoTicketId || '').trim();
    if (!clean) return null;
    const row = this.db.prepare(`
      SELECT t.*,
             u.name AS assigned_user_name, u.username AS assigned_username, u.email AS assigned_user_email,
             cu.name AS closed_by_name
      FROM tickets t
      LEFT JOIN users u ON t.assigned_user_id = u.id
      LEFT JOIN users cu ON t.closed_by_user_id = cu.id
      WHERE t.zoho_ticket_id = ?
      LIMIT 1
    `).all(clean)[0];
    return this._formatTicketRow(row);
  }

  upsertTicket(input = {}) {
    const zohoTicketId = String(input.zohoTicketId || input.id || '').trim();
    if (!zohoTicketId) {
      throw new Error('zohoTicketId is required');
    }
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT * FROM tickets WHERE zoho_ticket_id = ? LIMIT 1').all(zohoTicketId)[0];

    const assigneeEmail = normalizeEmail(input.assigneeEmail || '');
    const matchedUser = assigneeEmail ? this.resolveUserByZohoEmail(assigneeEmail) : null;
    const assignedUserId = matchedUser ? matchedUser.id : null;
    const status = String(input.status || existing?.status || 'Open').trim() || 'Open';
    const isClosed = status.toLowerCase() === 'closed';

    // Reset unseen state if newly assigned to a user (or reassigned to a different user) while open
    let assignedSeenAt = existing?.assigned_seen_at || null;
    let newlyAssignedToUserId = null;
    if (assignedUserId && !isClosed) {
      if (!existing || existing.assigned_user_id !== assignedUserId) {
        assignedSeenAt = null;
        newlyAssignedToUserId = assignedUserId;
      }
    }

    const closedAt = isClosed ? (existing?.closed_at || input.closedAt || now) : null;
    const serializedRaw = input.rawPayload ? JSON.stringify(input.rawPayload) : (existing?.raw_payload || null);

    this.db.prepare(`
      INSERT INTO tickets (
        zoho_ticket_id, ticket_number, subject, description, status, priority, channel,
        zoho_web_url, assignee_email, assignee_name, assigned_user_id, assigned_seen_at,
        resolution_note, closed_by_user_id, closed_at, zoho_created_time, zoho_modified_time,
        source, raw_payload, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(zoho_ticket_id) DO UPDATE SET
        ticket_number = COALESCE(NULLIF(excluded.ticket_number, ''), tickets.ticket_number),
        subject = COALESCE(NULLIF(excluded.subject, ''), tickets.subject),
        description = CASE WHEN excluded.description != '' THEN excluded.description ELSE tickets.description END,
        status = excluded.status,
        priority = CASE WHEN excluded.priority != '' THEN excluded.priority ELSE tickets.priority END,
        channel = CASE WHEN excluded.channel != '' THEN excluded.channel ELSE tickets.channel END,
        zoho_web_url = CASE WHEN excluded.zoho_web_url != '' THEN excluded.zoho_web_url ELSE tickets.zoho_web_url END,
        assignee_email = excluded.assignee_email,
        assignee_name = CASE WHEN excluded.assignee_name != '' THEN excluded.assignee_name ELSE tickets.assignee_name END,
        assigned_user_id = excluded.assigned_user_id,
        assigned_seen_at = excluded.assigned_seen_at,
        closed_at = excluded.closed_at,
        zoho_created_time = COALESCE(excluded.zoho_created_time, tickets.zoho_created_time),
        zoho_modified_time = COALESCE(excluded.zoho_modified_time, tickets.zoho_modified_time),
        source = excluded.source,
        raw_payload = COALESCE(excluded.raw_payload, tickets.raw_payload),
        updated_at = excluded.updated_at
    `).run(
      zohoTicketId,
      String(input.ticketNumber || existing?.ticket_number || zohoTicketId).trim(),
      String(input.subject || existing?.subject || '(No Subject)').trim(),
      String(input.description !== undefined ? input.description : (existing?.description || '')).trim(),
      status,
      String(input.priority !== undefined ? input.priority : (existing?.priority || '')).trim(),
      String(input.channel !== undefined ? input.channel : (existing?.channel || '')).trim(),
      String(input.zohoWebUrl !== undefined ? input.zohoWebUrl : (existing?.zoho_web_url || '')).trim(),
      assigneeEmail,
      String(input.assigneeName || matchedUser?.name || '').trim(),
      assignedUserId,
      assignedSeenAt,
      String(existing?.resolution_note || ''),
      existing?.closed_by_user_id || null,
      closedAt,
      input.zohoCreatedTime || existing?.zoho_created_time || null,
      input.zohoModifiedTime || existing?.zoho_modified_time || null,
      String(input.source || 'zoho'),
      serializedRaw,
      now,
      now
    );

    return {
      ticket: this.getTicketByZohoId(zohoTicketId),
      newlyAssignedToUserId,
    };
  }

  relinkTicketsToUsers() {
    const rows = this.db.prepare("SELECT id, assignee_email, assigned_user_id FROM tickets WHERE assignee_email != ''").all();
    let updated = 0;
    for (const r of rows) {
      const matched = this.resolveUserByZohoEmail(r.assignee_email);
      const nextUid = matched ? matched.id : null;
      if (nextUid !== (r.assigned_user_id || null)) {
        this.db.prepare('UPDATE tickets SET assigned_user_id = ?, assignee_name = COALESCE(NULLIF(assignee_name, \'\'), ?) WHERE id = ?')
          .run(nextUid, matched ? matched.name : '', r.id);
        updated += 1;
      }
    }
    return updated;
  }

  listTickets({ role = 'ADMIN', userId = null, status = '', assigneeUserId = null, search = '' } = {}) {
    const conditions = [];
    const params = [];

    if (role !== 'ADMIN') {
      conditions.push('t.assigned_user_id = ?');
      params.push(userId || -1);
    } else if (assigneeUserId) {
      conditions.push('t.assigned_user_id = ?');
      params.push(Number(assigneeUserId));
    }

    const cleanStatus = String(status || '').trim();
    if (cleanStatus && cleanStatus.toLowerCase() !== 'all') {
      conditions.push('LOWER(t.status) = LOWER(?)');
      params.push(cleanStatus);
    }

    const cleanSearch = String(search || '').trim().toLowerCase();
    if (cleanSearch) {
      const like = `%${cleanSearch}%`;
      conditions.push('(LOWER(t.ticket_number) LIKE ? OR LOWER(t.subject) LIKE ? OR LOWER(t.assignee_email) LIKE ? OR LOWER(t.assignee_name) LIKE ? OR LOWER(t.zoho_ticket_id) LIKE ?)');
      params.push(like, like, like, like, like);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT t.*,
             u.name AS assigned_user_name, u.username AS assigned_username, u.email AS assigned_user_email,
             cu.name AS closed_by_name
      FROM tickets t
      LEFT JOIN users u ON t.assigned_user_id = u.id
      LEFT JOIN users cu ON t.closed_by_user_id = cu.id
      ${whereClause}
      ORDER BY CASE WHEN LOWER(t.status) = 'closed' THEN 1 ELSE 0 END ASC,
               COALESCE(t.zoho_modified_time, t.updated_at) DESC,
               t.id DESC
    `).all(...params);
    return rows.map((r) => this._formatTicketRow(r));
  }

  getUnseenTicketsForUser(userId) {
    if (!userId) return [];
    const rows = this.db.prepare(`
      SELECT t.*,
             u.name AS assigned_user_name, u.username AS assigned_username, u.email AS assigned_user_email,
             cu.name AS closed_by_name
      FROM tickets t
      LEFT JOIN users u ON t.assigned_user_id = u.id
      LEFT JOIN users cu ON t.closed_by_user_id = cu.id
      WHERE t.assigned_user_id = ?
        AND t.assigned_seen_at IS NULL
        AND LOWER(t.status) != 'closed'
      ORDER BY COALESCE(t.zoho_created_time, t.created_at) DESC, t.id DESC
    `).all(userId);
    return rows.map((r) => this._formatTicketRow(r));
  }

  markTicketSeen(ticketId, userId) {
    const now = new Date().toISOString();
    const res = this.db.prepare(`
      UPDATE tickets
      SET assigned_seen_at = COALESCE(assigned_seen_at, ?)
      WHERE id = ? AND assigned_user_id = ?
    `).run(now, ticketId, userId);
    return Number(res.changes || 0) > 0;
  }

  closeTicket(ticketId, { closedByUserId = null, resolutionNote = '' } = {}) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE tickets
      SET status = 'Closed',
          resolution_note = ?,
          closed_by_user_id = ?,
          closed_at = COALESCE(closed_at, ?),
          assigned_seen_at = COALESCE(assigned_seen_at, ?),
          updated_at = ?
      WHERE id = ?
    `).run(String(resolutionNote || '').trim(), closedByUserId || null, now, now, now, ticketId);
    return this.getTicketById(ticketId);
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
      try { instance.close(); } catch (_) { }
    }
    instance = new AutomationDb(dbPath);
    currentPath = dbPath;
  }
  return instance;
}

module.exports = {
  getDb,
  getDefaultDbPath,
  getPatchResumeMarkerPath,
  hasPatchResumeMarker,
  getDefaultSettings,
  getDefaultMtConfig,
  AutomationDb,
  VALID_USER_ROLES,
  isOperationalEngineerRole,
  normalizeIsBackup,
  isBackupCapableUser,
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
