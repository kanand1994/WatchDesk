'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { activeChatHeader, isPersonalChatName, formatStatusMessage } = require('../src/teamsNotifier');
const EmailCoverage = require('../src/emailCoverage');
const { parseTargetTime } = require('../src/scheduler');
const { parsePortalIncidents, parseGmtTimestamp, parseIstTimestamp } = require('../src/portalChecker');
const { commands } = require('../src/desktopAudio');

test('a full hour requires successful scans spanning every displayed minute', () => {
  const end = Date.UTC(2026, 10, 3, 18, 30);
  const minute = 60000;
  const history = new EmailCoverage();
  for (const offset of [-45, -15, 0]) {
    const scan = end + offset * minute + 5000;
    history.record(Math.floor((scan - 15 * minute) / minute) * minute, scan);
  }
  assert.equal(history.covers(end), false);
  history.record(end - 60 * minute, end - 30 * minute);
  assert.equal(history.covers(end), true);
  assert.equal(history.covers(end + 3600000), false);
});

test('a 22:26 start permits the 23:00 report only with coverage until the boundary', () => {
  const minute = 60000;
  const end = new Date(2026, 10, 3, 23).getTime();
  const start = end - 34 * minute + 12000;
  const history = new EmailCoverage();
  for (const offset of [-34, -30, 0]) {
    history.record(end + (offset - 15) * minute, end + offset * minute);
  }
  assert.equal(history.covers(end, start), false);
  history.record(end - 30 * minute, end - 15 * minute);
  assert.equal(history.covers(end, start), true);
  history.record(end + 15 * minute, end + 60 * minute);
  assert.equal(history.covers(end + 60 * minute, start), false);
});

test('a complete shift can issue consecutive hourly reports across midnight', () => {
  const start = Date.UTC(2026, 10, 3, 15, 30);
  const history = new EmailCoverage();
  for (let i = 0; i <= 32; i++) {
    const tick = start + i * 900000;
    history.record(tick - 900000, tick + 5000);
    if (i && i % 4 === 0) assert.equal(history.covers(tick), true);
  }
  assert.equal(formatStatusMessage(new Date(start + 3 * 3600000)), '12:00AM, 4 Nov 26 No Incident reported');
});

test('near-start rollover, GMT timeline parsing, and IST table parsing', () => {
  const now = new Date(2026, 10, 3, 22, 0, 0);
  assert.equal(parseTargetTime('22:00:10', now).targetDate.getDate(), 4);
  assert.equal(parseGmtTimestamp('03-Nov-2026', '20:00:00'), Date.UTC(2026, 10, 3, 20));
  assert.equal(parseIstTimestamp('13-Nov-2026', '15:29:59'), Date.UTC(2026, 10, 13, 9, 59, 59));
});

test('only an exact active conversation header authorizes the Teams composer', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const name = 'Group (A)';
    await page.setContent('<title>Group (A)</title><li>Group (A)</li><div data-tid="chat-header-title">Group (A) Backup</div><div contenteditable></div>');
    const target = activeChatHeader(page, name);
    assert.equal(await target.isVisible(), false);
    await page.locator('[data-tid="chat-header-title"]').evaluate(el => { el.textContent = 'Group (A)'; });
    assert.equal(await target.isVisible(), true);
    await page.locator('[data-tid="chat-header-title"]').evaluate(el => el.remove());
    assert.equal(await target.isVisible(), false);
  } finally { await browser.close(); }
});

test('platform commands select distinct audio backends', () => {
  for (const [os, player] of [['darwin', 'afplay'], ['win32', 'powershell.exe'], ['linux', 'paplay']]) {
    assert.equal(commands(os).player[0], player);
    assert.ok(commands(os).volume(25).length);
  }
});

test('retrigger and external cancellation terminate owned playback and speech', async () => {
  const { EventEmitter } = require('node:events');
  const audio = require('../src/desktopAudio');
  const { playLaptopAlarm, stopAlarm } = require('../src/alarmPlayer');
  const fs = require('node:fs');
  const path = require('node:path');
  const children = [];
  const original = { ...audio };
  try {
    audio.setVolume = value => assert.equal(value, 45);
    audio.play = () => {
      const child = new EventEmitter();
      child.kill = () => { child.killed = true; child.emit('close', null); };
      children.push(child);
      return child;
    };
    await playLaptopAlarm('test');
    await playLaptopAlarm('portal');
    assert.equal(children.length, 8);
    assert.ok(children.slice(0, 4).every(child => child.killed));
    fs.unlinkSync(path.join(__dirname, '..', '.incident-alarm-' + process.pid));
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.ok(children.every(child => child.killed));
    assert.equal(children.length, 8);
  } finally { stopAlarm(); Object.assign(audio, original); }
});

test('reminder and resolved alarm types use gentle volume/speech without overlapping siren', async () => {
  const { EventEmitter } = require('node:events');
  const audio = require('../src/desktopAudio');
  const { playLaptopAlarm, stopAlarm } = require('../src/alarmPlayer');
  const original = { ...audio };
  const playedMessages = [];
  const volumes = [];
  try {
    audio.setVolume = (v) => volumes.push(v);
    audio.play = (msg) => {
      playedMessages.push(msg);
      const child = new EventEmitter();
      child.kill = () => { child.killed = true; child.emit('close', null); };
      return child;
    };
    await playLaptopAlarm('portal', { alarmType: 'reminder', volumePercent: 60 });
    assert.deepEqual(volumes, [21]);
    assert.equal(playedMessages.length, 1);
    assert.match(playedMessages[0], /REMINDER.*ACTION COMPLETE/i);

    playedMessages.length = 0;
    await playLaptopAlarm('portal', { alarmType: 'resolved', volumePercent: 60 });
    assert.deepEqual(volumes, [21, 60]);
    const resolvedSpeech = playedMessages.filter(Boolean);
    assert.equal(resolvedSpeech.length, 1);
    assert.match(resolvedSpeech[0], /ACTION COMPLETE/i);
  } finally { stopAlarm(); Object.assign(audio, original); }
});

test('personal Teams (You) matching, per-email hourly formats, and portal Event ID + timeline deduplication', () => {
  assert.equal(isPersonalChatName('Kushagra Jaiswal (CTR) (You)'), true);
  assert.equal(isPersonalChatName('Alex Rivera (You)'), true);
  assert.equal(isPersonalChatName('Incident Monitoring Group'), false);

  const dt = new Date(Date.UTC(2026, 9, 9, 19, 30)); // 01:00AM IST, 10 Oct 26
  assert.equal(
    formatStatusMessage(dt, { clientName: 'MT', incidentCount: 0 }),
    '01:00AM, 10 Oct 26 No Incident reported (MT)'
  );
  assert.equal(
    formatStatusMessage(dt, { clientName: 'MT', incidentCount: 1 }),
    '01:00AM, 10 Oct 26 1 Incident reported (MT)'
  );
  assert.equal(
    formatStatusMessage(dt, { clientName: 'MT', incidentCount: 2 }),
    '01:00AM, 10 Oct 26 2 Incidents reported (MT)'
  );

  // Event ID in table + matching GMT timeline entry (13:00:04 GMT == 18:30:04 IST) must count as 1 incident
  const cutoffMs = parseIstTimestamp('23-Nov-2026', '18:00:00');
  const nowMs = parseIstTimestamp('23-Nov-2026', '18:35:00');
  const parsed = parsePortalIncidents(
    [
      {
        cells: [
          '1d01ff6e-4585-4ea7-9ece-432babff42cb',
          'Remote worker enumeration',
          'ACTION_COMPLETE',
          '23-Nov-2026 18:27:29',
          '23-Nov-2026 18:30:04',
        ],
      },
      {
        cells: [
          'eddf27e3-8120-40bb-a170-27d5fdf05a8d',
          'Remote worker enumeration',
          'RESOLVED',
          '23-Nov-2026 13:50:20',
          '23-Nov-2026 13:30:48',
        ],
      },
    ],
    ['23-Nov-2026 13:00:04'], // matches 18:30:04 IST!
    cutoffMs,
    nowMs
  );
  assert.equal(parsed.hasIncident, true);
  assert.equal(parsed.incidentItems.length, 1);
  assert.equal(parsed.incidentItems[0].id, '1d01ff6e-4585-4ea7-9ece-432babff42cb');
});
