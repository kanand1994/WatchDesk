'use strict';

/**
 * setup.js — Optional local CLI login helper for debugging (`npm run setup -- --user <username>`).
 * Normally Duty Engineers connect Microsoft directly inside the Watch Desk web UI ("Connect Microsoft").
 *
 * Opens a real browser window and prompts the engineer to:
 *   1. Log into Outlook Web (outlook.cloud.microsoft/mail)
 *   2. Verify all configured shared mailboxes are accessible
 *   3. Log into Teams (teams.cloud.microsoft)
 *
 * Session cookies are saved to ./browser-sessions/<username>/
 */

const readline = require('readline');
const { getBrowserContext, closeBrowser, setActiveSessionUser, getEngineerSessionDir } = require('./browserSession');
const logger = require('./logger');
const { getSettings } = require('./config');

function promptInput(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (ans) => { rl.close(); resolve(ans); });
  });
}

function parseUserArg(argv = process.argv.slice(2)) {
  const idx = argv.indexOf('--user');
  if (idx !== -1 && argv[idx + 1]) return String(argv[idx + 1]).trim();
  const eq = argv.find((a) => a.startsWith('--user='));
  if (eq) return eq.slice('--user='.length).trim();
  return String(process.env.DUTY_ENGINEER_SESSION_USER || '').trim();
}

async function setup() {
  logger.section('DUTY ENGINEER SETUP — Isolated Microsoft Session');
  logger.info('Normally Duty Engineers sign in via Watch Desk ("Connect Microsoft").');
  logger.info('Use this CLI helper only for local desktop debugging.\n');

  let username = parseUserArg();
  if (!username) {
    username = (await promptInput('Enter Duty Engineer Watch Desk username: ')).trim();
  }
  if (!username) {
    throw new Error('Duty Engineer username is required (pass --user <username>).');
  }

  setActiveSessionUser(username);
  const sessionDir = getEngineerSessionDir(username);
  const ctx = await getBrowserContext(false); // visible browser

  // ── Step 1: Outlook Web ──────────────────────────────────────────────────────
  logger.info('Opening Outlook Web...');
  const outlookPage = await ctx.newPage();
  await outlookPage.goto('https://outlook.cloud.microsoft/mail/', { waitUntil: 'domcontentloaded' });

  const settings = getSettings();
  const sharedMailboxes = [...new Set(
    (settings.clients || []).flatMap((c) => [c.config?.monitoredEmail, c.config?.portalLoginEmail]).filter(Boolean)
  )];
  const mailboxListStr = sharedMailboxes.length
    ? sharedMailboxes.map((m) => `      - ${m}`).join('\n')
    : '      - (Add all monitored & portal login shared mailboxes)';

  await promptInput(
    '\n👉 In the browser window:\n' +
    '   1. Make sure you are logged in to Outlook Web with YOUR Microsoft account\n' +
    '   2. Verify ALL shared mailboxes needed for email monitoring and portal OTP logins are visible in the left sidebar:\n' +
    `${mailboxListStr}\n` +
    '   3. If any are not visible: click your profile picture → "Open another mailbox" and add them\n\n' +
    'Press ENTER when done ▶  '
  );

  // ── Step 2: Teams Web ────────────────────────────────────────────────────────
  logger.info('Opening Microsoft Teams...');
  const teamsPage = await ctx.newPage();
  await teamsPage.goto(settings.teamsUrl || 'https://teams.cloud.microsoft', { waitUntil: 'domcontentloaded' });

  await promptInput(
    '\n👉 In the browser window (Teams tab):\n' +
    '   1. Make sure you are logged in to Teams with YOUR Microsoft account\n' +
    '   2. Open your personal "(You)" self-chat and make sure it loads\n\n' +
    'Press ENTER when done ▶  '
  );

  // ── Step 3: Close pages, keep session ───────────────────────────────────────
  await outlookPage.close();
  await teamsPage.close();
  await closeBrowser();

  logger.success(`\n✅ Setup complete! Session for "${username}" saved to ${sessionDir}`);
  process.exit(0);
}

if (require.main === module) {
  setup().catch((err) => {
    logger.error(`Setup failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { setup };
