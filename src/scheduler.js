'use strict';

/**
 * scheduler.js
 *
 * Provides interactive startup options:
 *   1. Start immediately (Right away)
 *   2. Start at a specific fixed time (e.g., 02:00 AM, 23:30)
 *
 * Supports CLI flags:
 *   --now                   -> start immediately
 *   --time <timeStr>        -> schedule for given time
 *
 * Displays a live countdown ticker while waiting for scheduled time.
 */

const readline = require('readline');
const logger = require('./logger');
const { getSettings } = require('./config');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

/**
 * Parses user input into a target Date object.
 * Supports:
 *   - "02:00", "2:00", "14:30" (24-hour)
 *   - "2:00 AM", "02:00 AM", "11:30 PM", "2am", "11pm" (12-hour)
 *   - "2", "14" (plain hour)
 *
 * If target time is earlier than or equal to current time, schedules for tomorrow.
 *
 * @param {string} inputStr
 * @param {Date} [now]
 * @returns {{ targetDate: Date, waitMs: number, displayStr: string } | null}
 */
function parseTargetTime(inputStr, now = new Date()) {
  if (!inputStr || typeof inputStr !== 'string') return null;
  const raw = inputStr.trim().toLowerCase();

  // Match formats like:
  // "02:30", "2:30", "2:30am", "2:30 am", "2:30pm", "2:30 pm", "2am", "2pm", "14:30", "14"
  const regex = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)?$/i;
  const match = raw.match(regex);
  if (!match) return null;

  let hours = parseInt(match[1], 10);
  const minutes = match[2] ? parseInt(match[2], 10) : 0;
  const seconds = match[3] ? parseInt(match[3], 10) : 0;
  const meridiem = match[4] ? match[4].toLowerCase() : null;

  if (minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) return null;

  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    if (meridiem === 'pm' && hours !== 12) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;
  } else {
    if (hours < 0 || hours > 23) return null;
  }

  const targetDate = new Date(now);
  targetDate.setHours(hours, minutes, seconds, 0);

  // If the target time is within the next 15 seconds or in the past, schedule for tomorrow
  if (targetDate.getTime() <= now.getTime() + 15 * 1000) {
    targetDate.setDate(targetDate.getDate() + 1);
  }

  const waitMs = targetDate.getTime() - now.getTime();
  const displayStr = targetDate.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });

  return { targetDate, waitMs, displayStr };
}

/**
 * Prompts the user in terminal via readline.
 */
function askQuestion(query) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(query, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * Prompts the user for when the automation should end.
 * Supports:
 *   - Specific clock time: e.g. "06:00 AM", "6am", "18:00", "07:30"
 *   - Relative duration: e.g. "4h", "6 hours"
 *   - Pressing ENTER: defaults to defaultHours (e.g. 8 hours from now)
 *
 * @param {number} [defaultHours] - Default run duration in hours
 * @returns {Promise<{ endDate: Date, displayEndStr: string, durationMs: number }>}
 */
async function promptEndTime(defaultHours = (getSettings().shiftDurationHours || 8)) {
  const now = new Date();
  const defaultEndMs = defaultHours * 60 * 60 * 1000;
  const defaultEndDate = new Date(now.getTime() + defaultEndMs);
  const defaultDisplay = defaultEndDate.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  console.log('\n' + '─'.repeat(65));
  console.log('   🛑  AUTOMATION END TIME');
  console.log('─'.repeat(65));
  console.log(` Current Time : ${now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true })} (IST)`);
  console.log(` Default End  : ${defaultDisplay} (${defaultHours} hours from now)`);
  console.log('─'.repeat(65));

  while (true) {
    const input = await askQuestion(
      `\n⏱️  At what time should the automation end?\n   (e.g. 06:00 AM, 6am, 18:00, or press ENTER for default ${defaultHours}h):\n   ▶ `
    );

    // Default if empty
    if (!input) {
      logger.info(`Defaulting to ${defaultHours} hours run duration.`);
      logger.info(`Automation will end at: ${defaultDisplay}\n`);
      return {
        endDate: defaultEndDate,
        displayEndStr: defaultDisplay,
        durationMs: defaultEndMs,
      };
    }

    // Check if input is a duration like "4h", "5 hours"
    const durMatch = input.trim().match(/^(\d+(?:\.\d+)?)\s*(?:h|hrs|hours?)$/i);
    if (durMatch) {
      const h = parseFloat(durMatch[1]);
      if (h > 0 && h <= 48) {
        const ms = h * 60 * 60 * 1000;
        const targetDate = new Date(Date.now() + ms);
        const display = targetDate.toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        });
        logger.success(`Automation will end at: ${display} (in ${h} hours)\n`);
        return { endDate: targetDate, displayEndStr: display, durationMs: ms };
      }
    }

    // Parse target clock time
    const parsed = parseTargetTime(input);
    if (parsed) {
      logger.success(`Automation will end at: ${parsed.displayStr} (runs for ${formatDuration(parsed.waitMs)})\n`);
      return {
        endDate: parsed.targetDate,
        displayEndStr: parsed.displayStr,
        durationMs: parsed.waitMs,
      };
    }

    console.log(
      '❌ Invalid time format. Examples: "06:00 AM", "6:00 AM", "18:00", "6am", "4h". Please try again.'
    );
  }
}

/**
 * Checks command line arguments for bypass flags.
 */
function getCliScheduledTime() {
  const args = process.argv.slice(2);
  let endArg = null;
  for (let j = 0; j < args.length; j++) {
    if (args[j] === '--end' || args[j] === '--until') {
      endArg = args[j + 1];
    } else if (args[j].startsWith('--end=') || args[j].startsWith('--until=')) {
      endArg = args[j].split('=')[1];
    }
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--now' || arg === '-n') {
      if (endArg) {
        const parsedEnd = parseTargetTime(endArg);
        if (parsedEnd) {
          return { mode: 'now', endDate: parsedEnd.targetDate, displayEndStr: parsedEnd.displayStr, durationMs: parsedEnd.waitMs };
        }
      }
      return { mode: 'now' };
    }
    if (arg === '--time' || arg === '-t') {
      const val = args[i + 1];
      if (val) {
        const parsed = parseTargetTime(val);
        if (parsed) return { mode: 'scheduled', ...parsed };
      }
    }
    if (arg.startsWith('--time=')) {
      const val = arg.split('=')[1];
      const parsed = parseTargetTime(val);
      if (parsed) return { mode: 'scheduled', ...parsed };
    }
  }
  return null;
}

/**
 * Interactively prompts user whether to start now or at a scheduled time.
 * If starting right away, prompts for the end time.
 *
 * @returns {Promise<{ mode: 'now' | 'scheduled', targetDate?: Date, waitMs?: number, displayStr?: string, endDate?: Date, displayEndStr?: string, durationMs?: number }>}
 */
async function promptStartupChoice() {
  const defaultHours = getSettings().shiftDurationHours || parseFloat(process.env.RUN_DURATION_HOURS || '8');

  // Check CLI arguments first
  const cliChoice = getCliScheduledTime();
  if (cliChoice) {
    if (cliChoice.mode === 'now') {
      logger.info('Startup flag --now detected. Starting immediately...');
    } else {
      logger.info(`Startup flag --time detected. Scheduled for: ${cliChoice.displayStr}`);
    }
    return cliChoice;
  }

  const now = new Date();
  const currentTimeStr = now.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });

  console.log('\n' + '═'.repeat(65));
  console.log('   ⏰  INCIDENT AUTOMATION — STARTUP OPTIONS');
  console.log('═'.repeat(65));
  console.log(` Current Time: ${currentTimeStr} (IST)`);
  console.log('');
  console.log(' [1] Start right away (Default — starts immediately)');
  console.log(' [2] Set a scheduled start time (e.g., 02:00 AM, 23:30, 01:15)');
  console.log('═'.repeat(65));

  const choice = await askQuestion('\n👉 Choose an option (Press ENTER for [1] / right away): ');

  if (!choice || choice === '1' || choice.toLowerCase() === 'now' || choice.toLowerCase() === 'y') {
    logger.success('Selected: Start right away.');
    const endDetails = await promptEndTime(defaultHours);
    return { mode: 'now', ...endDetails };
  }

  // Option 2 selected or custom input
  while (true) {
    let timeInput = '';
    if (choice !== '2') {
      // User might have typed the time directly in the first prompt
      const directParse = parseTargetTime(choice);
      if (directParse) {
        return { mode: 'scheduled', ...directParse };
      }
    }

    timeInput = await askQuestion(
      '\n⏱️  Enter target start time (e.g. 02:00 AM, 2:30 AM, 23:30, 01:15):\n   ▶ '
    );

    if (!timeInput) {
      logger.warn('No time entered. Defaulting to start right away.');
      const endDetails = await promptEndTime(defaultHours);
      return { mode: 'now', ...endDetails };
    }

    const parsed = parseTargetTime(timeInput);
    if (parsed) {
      return { mode: 'scheduled', ...parsed };
    }

    console.log(
      '❌ Invalid time format. Examples of valid formats: "02:00 AM", "2:30 AM", "23:30", "2am". Please try again.'
    );
  }
}

/**
 * Waits until the targetDate arrives, rendering a live countdown in the terminal.
 *
 * @param {Date} targetDate
 * @param {string} displayStr
 */
async function waitForScheduledTime(targetDate, displayStr) {
  logger.section(`SCHEDULED TO START AT: ${displayStr}`);
  logger.info('Automation is in sleep/standby mode until scheduled time.');
  logger.info('No browser sessions or active checks will run until then.');
  logger.info('Press Ctrl+C at any time to cancel.\n');

  while (Date.now() < targetDate.getTime()) {
    const remainingMs = Math.max(0, targetDate.getTime() - Date.now());
    const remainingStr = formatDuration(remainingMs);
    const targetClock = targetDate.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });

    process.stdout.write(
      `\r⏳ [Scheduled Standby] Target: ${targetClock} IST | Starting in: ${remainingStr}   `
    );

    // Sleep 1 second between updates for accurate countdown
    await sleep(1000);
  }

  console.log('\n');
  logger.success('🔔 SCHEDULED TIME ARRIVED! DETONATING STARTUP SEQUENCE NOW...\n');
}

module.exports = {
  parseTargetTime,
  promptEndTime,
  promptStartupChoice,
  waitForScheduledTime,
};
