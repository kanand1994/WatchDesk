'use strict';

// Voice checks live in scripts/voice_doctor.js (run as root from its root-owned copy).
if (process.argv.includes('--voice')) {
  console.error('Use: sudo node /usr/local/lib/watch-desk/voice/scripts/voice_doctor.js (installed by install-asterisk.sh)');
  process.exit(2);
}

require('dotenv').config();
require('../src/preflight').checkDesktop();
(async () => {
  const browser = await require('playwright').chromium.launch();
  await browser.close();
  console.log('Desktop dependencies, paths, India timezone and Chromium launch verified.');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
