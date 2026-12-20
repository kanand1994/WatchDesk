'use strict';
require('dotenv').config();

// `node scripts/doctor.js --voice` (as root): self-hosted voice stack only.
if (process.argv.includes('--voice')) {
  const path = require('node:path');
  require('../src/voice/doctor').checkVoice({ appDir: path.resolve(__dirname, '..') })
    .then((problems) => {
      console.log(problems.length ? `Voice check: ${problems.length} problem(s).` : 'Voice check: all good.');
      process.exitCode = problems.length ? 1 : 0;
    })
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
} else {
  require('../src/preflight').checkDesktop();
  (async () => {
    const browser = await require('playwright').chromium.launch();
    await browser.close();
    console.log('Desktop dependencies, paths, India timezone and Chromium launch verified.');
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
