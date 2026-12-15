'use strict';
require('dotenv').config();
require('../src/preflight').checkDesktop();
(async () => {
  const browser = await require('playwright').chromium.launch();
  await browser.close();
  console.log('Desktop dependencies, paths, India timezone and Chromium launch verified.');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
