'use strict';

/**
 * `node scripts/doctor.js --voice`: verifies the self-hosted voice stack on this host.
 * Run as root (the Asterisk control socket is root/asterisk only).
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** The modules deploy/asterisk/conf/modules.conf "require"s: single source of truth. */
function requiredModules(modulesConfText) {
  return String(modulesConfText)
    .split(/\r?\n/)
    .map((l) => /^\s*require\s*=\s*(\S+\.so)\s*$/.exec(l))
    .filter(Boolean)
    .map((m) => m[1]);
}

/** Parses `asterisk -rx "module show"` into Map(name.so -> status). */
function parseModuleShow(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const name = /^(\S+\.so)\s/.exec(line);
    if (!name) continue;
    const status = /\s(Not Running|Running|Declined|Failed|Initializing|Unknown)\s/.exec(`${line} `);
    out.set(name[1], status ? status[1] : 'Unknown');
  }
  return out;
}

function missingOrStopped(required, shown) {
  return required.filter((m) => shown.get(m) !== 'Running').map((m) => `${m} (${shown.get(m) || 'not loaded'})`);
}

function commandWorks(cmd, args) {
  try { execFileSync(cmd, args, { stdio: 'ignore', timeout: 5000 }); return true; } catch (_) { return false; }
}

async function checkVoice({ appDir, log = console.log } = {}) {
  const { getVoiceConfig } = require('../config');
  const cfg = getVoiceConfig();
  const problems = [];
  const ok = (m) => log(`  OK   ${m}`);
  const bad = (m) => { problems.push(m); log(`  FAIL ${m}`); };

  log(`Voice provider: ${cfg.provider}`);
  if (cfg.provider !== 'asterisk') log('  (ALERT_PHONE_PROVIDER is not asterisk; checking the voice stack anyway)');

  const modulesConf = [path.join(appDir, 'asterisk', 'conf', 'modules.conf'), path.join(appDir, 'deploy', 'asterisk', 'conf', 'modules.conf')]
    .find((p) => fs.existsSync(p));
  const required = modulesConf ? requiredModules(fs.readFileSync(modulesConf, 'utf8')) : [];
  if (!required.length) bad('deploy/asterisk/conf/modules.conf not found next to WatchDesk');
  try {
    const shown = parseModuleShow(execFileSync('/usr/sbin/asterisk', ['-rx', 'module show'], { encoding: 'utf8', timeout: 10000 }));
    const missing = missingOrStopped(required, shown);
    if (missing.length) bad(`Asterisk modules not Running: ${missing.join(', ')}`);
    else ok(`Asterisk running; all ${required.length} required modules Running`);
  } catch (err) {
    bad(`Cannot query Asterisk (${err.code === 'EACCES' || /permission/i.test(err.message) ? 'run doctor as root' : 'is asterisk.service running?'}): ${err.message.split('\n')[0]}`);
  }

  if (!cfg.ariUser || !cfg.ariPassword) bad('ALERT_ARI_USER / ALERT_ARI_PASSWORD missing in .env');
  else {
    try {
      const res = await fetch(`${cfg.ariUrl}/asterisk/info`, {
        headers: { Authorization: 'Basic ' + Buffer.from(`${cfg.ariUser}:${cfg.ariPassword}`).toString('base64') },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) ok(`ARI reachable and authenticated at ${cfg.ariUrl}`);
      else bad(`ARI at ${cfg.ariUrl} answered HTTP ${res.status}${res.status === 401 ? ' (password in .env does not match ari.conf: re-run install-asterisk.sh --configs-only)' : ''}`);
    } catch (err) {
      bad(`ARI unreachable at ${cfg.ariUrl}: ${err.message}`);
    }
  }

  try {
    const res = await fetch(`http://127.0.0.1:${cfg.ackPort}/api/voice/ack`, { signal: AbortSignal.timeout(3000) });
    // Without parameters the listener must refuse: proves it is WatchDesk and alive.
    if (res.status === 403) ok(`WatchDesk ack listener answering on 127.0.0.1:${cfg.ackPort}`);
    else bad(`Unexpected HTTP ${res.status} from 127.0.0.1:${cfg.ackPort}/api/voice/ack`);
  } catch (err) {
    bad(`WatchDesk ack listener not reachable on 127.0.0.1:${cfg.ackPort} (is watch-desk running with ALERT_PHONE_PROVIDER=asterisk?)`);
  }

  const fallback = path.join(cfg.soundsDir, 'generic-alert.wav');
  if (fs.existsSync(fallback)) ok(`Fallback prompt present: ${fallback}`);
  else bad(`Fallback prompt missing: ${fallback}`);
  for (const sound of ['auth-thankyou', 'demo-echotest']) {
    const found = ['ulaw', 'wav', 'gsm'].some((ext) => fs.existsSync(`/var/lib/asterisk/sounds/en/${sound}.${ext}`));
    if (found) ok(`Core sound "${sound}" installed`);
    else bad(`Core sound "${sound}" missing in /var/lib/asterisk/sounds/en`);
  }
  if (cfg.tts === 'espeak-ng' && !commandWorks('espeak-ng', ['--version'])) bad('espeak-ng not installed (ALERT_VOICE_TTS=espeak-ng)');
  else if (cfg.tts === 'espeak-ng') ok('espeak-ng available');
  if (cfg.tts !== 'none' && !commandWorks('sox', ['--version'])) bad('sox not installed');
  else if (cfg.tts !== 'none') ok('sox available');

  return problems;
}

module.exports = { requiredModules, parseModuleShow, missingOrStopped, checkVoice };
