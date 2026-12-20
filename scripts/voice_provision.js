#!/usr/bin/env node
'use strict';

/**
 * Generates Asterisk PJSIP extensions from WatchDesk users (Admin -> User Management -> Set Ext.).
 * Run as root from the ROOT-OWNED copy installed by install-asterisk.sh:
 *
 *   sudo node /usr/local/lib/watch-desk/voice/scripts/voice_provision.js                 # add new, keep passwords
 *   sudo node /usr/local/lib/watch-desk/voice/scripts/voice_provision.js --rotate alice  # new password, one user
 *   sudo node /usr/local/lib/watch-desk/voice/scripts/voice_provision.js --rotate-all
 *   sudo node /usr/local/lib/watch-desk/voice/scripts/voice_provision.js --dry-run       # plan only
 *   (--app-dir <dir> if WatchDesk is not in /opt/watch-desk)
 *
 * New/rotated SIP passwords are printed ONCE; hand them to the engineer for Linphone.
 * Deactivated users and cleared extensions are removed from Asterisk.
 * Node built-ins only: never loads code from the service-owned app directory.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { DatabaseSync } = require('node:sqlite');
const { planProvisioning, renderUsersConf } = require('../src/voice/provision');
const { readEnvFile } = require('../src/voice/envConfig');

const USERS_CONF = '/etc/asterisk/pjsip_watchdesk_users.conf';

function die(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { rotate: [], rotateAll: false, dryRun: false, appDir: '/opt/watch-desk' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--rotate') opts.rotate.push(argv[++i] || die('--rotate needs a username'));
    else if (a === '--rotate-all') opts.rotateAll = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--app-dir') opts.appDir = argv[++i] || die('--app-dir needs a directory');
    else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(4, 17).join('\n')); process.exit(0); }
    else die(`Unknown option: ${a}`);
  }
  return opts;
}

function asteriskGid() {
  const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith('asterisk:'));
  if (!line) die('Group "asterisk" not found. Run install-asterisk.sh first.');
  return Number(line.split(':')[2]);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.dryRun && process.getuid && process.getuid() !== 0) die('Run as root (sudo), or use --dry-run.');

  // .env and the DB are read as data only.
  const appEnv = readEnvFile(path.join(opts.appDir, '.env'));
  const dbPath = process.env.AUTOMATION_DB_PATH || appEnv.AUTOMATION_DB_PATH || path.join(opts.appDir, 'data', 'automation.db');
  if (!fs.existsSync(dbPath)) die(`WatchDesk database not found at ${dbPath}`);
  // Read-only: never let a root-owned process create journal files next to the service's DB.
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const users = db.prepare('SELECT id, username, voice_endpoint, active FROM users').all();
  db.close();

  const byName = new Map(users.map((u) => [u.username, u]));
  const rotateUserIds = new Set(opts.rotate.map((name) => {
    const u = byName.get(name);
    if (!u) die(`No WatchDesk user "${name}"`);
    return u.id;
  }));

  const existingText = fs.existsSync(USERS_CONF) ? fs.readFileSync(USERS_CONF, 'utf8') : '';
  let plan;
  try {
    plan = planProvisioning(users, existingText, { rotateUserIds, rotateAll: opts.rotateAll });
  } catch (err) {
    die(err.message);
  }
  console.log(`Extensions: ${plan.entries.length} (new ${plan.created.length}, rotated ${plan.rotated.length}, unchanged ${plan.kept.length}, removed ${plan.removed.length})`);
  if (plan.removed.length) console.log(`Removing: ${plan.removed.join(', ')}`);
  if (opts.dryRun) {
    for (const d of [...plan.created, ...plan.rotated]) console.log(`  would set a new password for ${d.ext} (${d.username})`);
    return;
  }

  const tmp = `${USERS_CONF}.tmp`;
  fs.writeFileSync(tmp, renderUsersConf(plan.entries), { mode: 0o640 });
  fs.chownSync(tmp, 0, asteriskGid());
  fs.chmodSync(tmp, 0o640);
  fs.renameSync(tmp, USERS_CONF);

  try {
    execFileSync('/usr/sbin/asterisk', ['-rx', 'module reload res_pjsip.so'], { stdio: 'ignore', timeout: 15000 });
    console.log('Asterisk PJSIP configuration reloaded.');
  } catch (err) {
    console.error(`WARNING: could not reload Asterisk (${err.message}). Run: sudo asterisk -rx "module reload res_pjsip.so"`);
  }

  const fresh = [...plan.created, ...plan.rotated];
  if (!fresh.length) return;
  const entryByExt = new Map(plan.entries.map((e) => [e.ext, e]));
  console.log('\nNEW SIP credentials (shown once; give each engineer only their own line):');
  console.log('  Extension / SIP username | WatchDesk user | SIP password');
  for (const d of fresh) console.log(`  ${d.ext.padEnd(24)} | ${d.username.padEnd(14)} | ${entryByExt.get(d.ext).password}`);
  console.log('\nLinphone: "Use SIP account", username = extension, password as above, domain = this server\'s');
  console.log('address on the voice network, transport UDP. See README "Self-hosted voice alerts".');
}

main();
