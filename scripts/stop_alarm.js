'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
for (const name of fs.readdirSync(root)) {
  if (/^\.incident-alarm-\d+$/.test(name)) fs.rmSync(path.join(root, name), { force: true });
}
require('../src/desktopAudio').setVolume(25);
