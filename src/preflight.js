'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { chromium } = require('playwright');
const { commands } = require('./desktopAudio');

function checkDesktop() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!['Asia/Kolkata', 'Asia/Calcutta'].includes(zone)) throw new Error('Set the desktop time zone to India before monitoring. Current zone: ' + zone);
  const backend = commands();
  const binaries = new Set([backend.player[0], backend.voice('test')[0], ...backend.volume(100).map(cmd => cmd[0])]);
  for (const binary of binaries) {
    const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
    if (spawnSync(lookup, [binary]).status !== 0) throw new Error('Missing desktop audio dependency: ' + binary);
  }
  fs.accessSync(chromium.executablePath());
  fs.accessSync(path.join(__dirname, '../sounds/alarm.wav'), fs.constants.R_OK);
  for (const dir of [process.cwd(), path.join(__dirname, '..')]) fs.accessSync(dir, fs.constants.W_OK);
  const provider = require('./alarmPlayer').getPhoneProvider();
  if (provider === 'none') console.warn('Phone alerts are disabled (ALERT_PHONE_PROVIDER=none).');
  if (provider === 'asterisk') {
    if (!process.env.ALERT_ARI_USER || !process.env.ALERT_ARI_PASSWORD) {
      console.warn('Self-hosted voice alerts: ALERT_ARI_USER / ALERT_ARI_PASSWORD are not set in .env.');
    }
    return;
  }
  if (provider !== 'grafana') return;
  let oncallConfigured = Boolean(process.env.GRAFANA_ONCALL_WEBHOOK_URL);
  if (!oncallConfigured) {
    try {
      const { getDb } = require('./db/database');
      const db = getDb();
      oncallConfigured = db.listUsers().some((u) => u.active && u.role === 'DUTY_ENGINEER' && u.oncall_webhook_url);
    } catch (_) {}
  }
  if (!oncallConfigured) console.warn('Grafana Cloud OnCall phone alerts are not configured.');
}

module.exports = { checkDesktop };
