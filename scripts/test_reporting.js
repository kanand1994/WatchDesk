'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');

function harness(overrides = {}) {
  const alarms = [], sent = [], logs = [];
  const logger = new Proxy({}, { get: (_, level) => msg => logs.push({ level, msg }) });
  const mocks = {
    dotenv: { config() {} },
    './src/logger': logger,
    './src/emailMonitor': { checkIncidentEmails: async () => overrides.email },
    './src/portalChecker': { checkPortalIncidents: async () => {
      if (overrides.portalError) throw new Error('portal unavailable');
      return { hasIncident: false, incidents: [], ...overrides.portal };
    } },
    './src/alarmPlayer': { triggerFullAlarm: async msg => alarms.push(msg), stopAlarm() {} },
    './src/teamsNotifier': { sendHourlyStatusUpdate: async time => {
      if (overrides.teamsError) throw new Error('delivery failed');
      sent.push(time);
    } },
    './src/networkMonitor': { isInternetAvailable: async () => overrides.online !== false },
  };
  const realRequire = createRequire(path.join(root, 'index.js'));
  const context = vm.createContext({ require: name => mocks[name] || realRequire(name), process, console, Date, setTimeout });
  const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8').split('init().catch(')[0];
  vm.runInContext(source + '\nglobalThis.api = { runEmailCheck, runHourlyCheck, state, emailCoverage };', context);
  return { ...context.api, alarms, sent, logs };
}

const boundary = new Date(2026, 10, 6, 7);
function fillHour(h) {
  h.state.startTime = boundary.getTime() - 3600000;
  for (const offset of [-45, -30, -15, 0]) {
    const end = boundary.getTime() + offset * 60000 + 4000;
    h.emailCoverage.record(Math.floor((end - 900000) / 60000) * 60000, end);
  }
}

test('four clear scans and a clear portal send Teams without an alarm', async () => {
  const options = {};
  const h = harness(options);
  h.state.startTime = boundary.getTime() - 3600000;
  for (const offset of [-45, -30, -15, 0]) {
    const end = boundary.getTime() + offset * 60000 + 4000;
    options.email = { found: false, emails: [], coverage: { start: Math.floor((end - 900000) / 60000) * 60000, end } };
    assert.equal(await h.runEmailCheck(), true);
  }
  await h.runHourlyCheck(boundary);
  assert.equal(h.sent.length, 1);
  assert.equal(h.alarms.length, 0);
});

test('unknown coverage is a failed email check and sounds the alarm', async () => {
  const h = harness({ email: { found: false, emails: [], coverage: null } });
  assert.equal(await h.runEmailCheck(), false);
  assert.match(h.alarms[0], /EMAIL MONITOR FAILURE/);
});

test('offline email check sounds the alarm', async () => {
  const h = harness({ online: false });
  assert.equal(await h.runEmailCheck(), false);
  assert.equal(h.alarms.length, 1);
});

test('missing hourly coverage alarms instead of silently skipping Teams', async () => {
  const h = harness();
  h.state.startTime = boundary.getTime() - 3600000;
  await h.runHourlyCheck(boundary);
  assert.equal(h.sent.length, 0);
  assert.match(h.alarms[0], /EMAIL MONITOR FAILURE/);
});

for (const failure of ['portalError', 'teamsError']) {
  test(`${failure} sounds the alarm`, async () => {
    const h = harness({ [failure]: true });
    fillHour(h);
    await h.runHourlyCheck(boundary);
    assert.equal(h.sent.length, 0);
    assert.equal(h.alarms.length, 1);
  });
}

test('an incident suppresses the all-clear and sounds the alarm', async () => {
  const h = harness({ portal: { hasIncident: true, incidents: ['active incident'] } });
  fillHour(h);
  await h.runHourlyCheck(boundary);
  assert.equal(h.sent.length, 0);
  assert.equal(h.alarms.length, 1);
});

test('unknown inbox timestamps cannot log a successful email scan', async () => {
  const logs = [];
  const source = fs.readFileSync(path.join(root, 'src/emailMonitor.js'), 'utf8');
  const realRequire = createRequire(path.join(root, 'src/emailMonitor.js'));
  const page = { locator: () => ({ first: () => ({ isVisible: async () => false }) }) };
  const context = vm.createContext({
    require: name => name === './logger'
      ? new Proxy({}, { get: (_, level) => msg => logs.push({ level, msg }) })
      : name === './browserSession' ? { getOutlookPage: async () => page } : realRequire(name),
    module: { exports: {} }, process, console, Date, setTimeout,
  });
  vm.runInContext(source + `
    navigateToSharedMailboxInbox = async () => {};
    readInboxEmails = async () => [{ timeText: 'unknown', subject: 'Routine email', fullText: '', receivedMs: 0 }];
    globalThis.scan = _executeCheckIncidentEmails;
  `, context);
  await assert.rejects(context.scan(), /Incomplete email check.*unrecognized timestamps/);
  assert.equal(logs.some(entry => entry.level === 'success'), false);
});

for (const scenario of [
  { name: '06:50 start with one scheduled check at 07:00', start: -10, scans: [-10, 0] },
  { name: '06:40 start with scheduled checks at 06:45 and 07:00', start: -20, scans: [-20, -15, 0] },
]) {
  test(`${scenario.name} sends the first hourly all-clear`, async () => {
    const options = {};
    const h = harness(options);
    h.state.startTime = boundary.getTime() + scenario.start * 60000 + 12000;
    // Include the immediate startup scan as well as scheduled scans.
    for (const offset of scenario.scans) {
      const end = boundary.getTime() + offset * 60000 + 15000;
      options.email = {
        found: false, emails: [],
        coverage: { start: Math.floor((end - 900000) / 60000) * 60000, end },
      };
      assert.equal(await h.runEmailCheck(), true);
    }
    await h.runHourlyCheck(boundary);
    assert.equal(h.sent.length, 1);
    assert.equal(h.alarms.length, 0);
    // The next hour still needs its own scans; startup is not a permanent exemption.
    await h.runHourlyCheck(new Date(boundary.getTime() + 3600000));
    assert.equal(h.sent.length, 1);
    assert.match(h.alarms[0], /EMAIL MONITOR FAILURE/);
  });
}
