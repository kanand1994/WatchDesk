#!/usr/bin/env node
'use strict';

/**
 * Self-hosted voice health check. Run as root from the ROOT-OWNED copy:
 *   sudo node /usr/local/lib/watch-desk/voice/scripts/voice_doctor.js [--app-dir /opt/watch-desk]
 * Reads <app-dir>/.env as data. Node built-ins only.
 */

const path = require('node:path');
const { checkVoice } = require('../src/voice/doctor');
const { readEnvFile } = require('../src/voice/envConfig');

const i = process.argv.indexOf('--app-dir');
const appDir = i > -1 && process.argv[i + 1] ? process.argv[i + 1] : '/opt/watch-desk';

checkVoice({ env: { ...readEnvFile(path.join(appDir, '.env')), ...process.env } })
  .then((problems) => {
    console.log(problems.length ? `Voice check: ${problems.length} problem(s).` : 'Voice check: all good.');
    process.exitCode = problems.length ? 1 : 0;
  })
  .catch((error) => { console.error(error.message); process.exitCode = 1; });
