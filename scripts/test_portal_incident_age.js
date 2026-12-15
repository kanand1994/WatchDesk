'use strict';

/**
 * scripts/test_portal_incident_age.js
 *
 * Tests the portal incident checker using the automation's own modules:
 * 1. Opens Assertion Cloud Incident Viewer
 * 2. Ensures session is authenticated
 * 3. Sets date range to Today
 * 4. Extracts all incidents from BOTH:
 *    - Incident Timeline (24-hour GMT format)
 *    - Incidents Table (IST / Asia/Calcutta format)
 * 5. Calculates exactly how long ago each incident occurred:
 *    - In GMT / IST
 *    - Elapsed time: X hours, Y minutes, Z seconds ago
 *    - Whether it falls within the 1-hour hourly check cutoff
 */

require('dotenv').config();
const { parseGmtTimestamp, parseIstTimestamp } = require('../src/portalChecker');
const { getPortalPage, closeBrowser } = require('../src/browserSession');
const logger = require('../src/logger');

const INCIDENT_VIEWER_URL = 'https://portal.assertion.cloud/incident-viewer';

function formatAge(ms) {
  if (ms < 0) {
    return 'Just now (within clock drift)';
  }
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);

  const parts = [];
  if (h > 0) parts.push(`${h} hr${h > 1 ? 's' : ''}`);
  if (m > 0 || h > 0) parts.push(`${m} min${m !== 1 ? 's' : ''}`);
  parts.push(`${s} sec${s !== 1 ? 's' : ''}`);
  return parts.join(' ') + ' ago';
}

async function runTest() {
  logger.section('TESTING PORTAL INCIDENT AGE VIA AUTOMATION');
  const now = Date.now();
  const currentIst = new Date(now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const currentGmt = new Date(now).toUTCString();
  logger.info(`Current System Time (IST): ${currentIst}`);
  logger.info(`Current Universal Time (GMT): ${currentGmt}`);

  const page = await getPortalPage();

  try {
    // Navigate to incident-viewer if not already there
    if (!page.url().includes('/incident-viewer')) {
      logger.info('Navigating to Incident Viewer...');
      await page.goto(INCIDENT_VIEWER_URL, { waitUntil: 'domcontentloaded', timeout: 35000 });
      await page.waitForTimeout(3000);
    }

    if (page.url().includes('/signin')) {
      logger.warn('Session expired. Please ensure you are logged in.');
      throw new Error('Portal redirected to signin. Run index.js or fresh login.');
    }

    // Apply "Today" date filter
    logger.info('Applying "Today" date filter...');
    const dateRangeBtn = page.locator('button:has-text("Select date range")').first();
    if (await dateRangeBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await dateRangeBtn.click();
      await page.waitForTimeout(1000);

      const todayBtn = page.locator('button:has-text("Today"), span:has-text("Today"), .rdrStaticRange:has-text("Today")').first();
      if (await todayBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await todayBtn.click();
        await page.waitForTimeout(1000);
      }

      const submitBtn = page.locator('button:has-text("Submit")').first();
      if (await submitBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await submitBtn.click();
        await page.waitForTimeout(3500);
      }
    }

    await page.screenshot({ path: 'portal_incident_results.png' });

    // Check for "No data found"
    const pageText = await page.locator('body').innerText().catch(() => '');
    const isClean = pageText.includes('No data found') ||
                    pageText.includes('No breaches, intrusions or attacks were detected');

    console.log('\n' + '='.repeat(70));
    console.log('  AUTOMATION INCIDENT VIEWER REPORT');
    console.log('='.repeat(70));

    if (isClean) {
      console.log('  Result: 0 incidents detected for Today — all clean.');
      console.log('='.repeat(70) + '\n');
      return;
    }

    // 1. Extract Incident Timeline Markers (24-hour GMT)
    const timelineEntries = await page.evaluate(() => {
      const timeline = document.querySelector('[class*="Timeline" i], [id*="timeline" i]') || document.body;
      const text = timeline ? timeline.innerText : '';
      const regex = /(\d{1,2}[-/][a-zA-Z]{3}[-/]\d{4}|\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\s+(\d{1,2}:\d{2}:\d{2})/g;
      const matches = [];
      let m;
      while ((m = regex.exec(text)) !== null) {
        matches.push(m[0]);
      }
      return matches;
    });

    console.log(`\n📌 [Incident Timeline Markers] Found: ${timelineEntries.length}`);
    for (const tStr of timelineEntries) {
      const m = tStr.match(/(\d{1,2}[-/][a-zA-Z]{3}[-/]\d{4}|\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\s+(\d{1,2}:\d{2}:\d{2})/);
      if (m) {
        const epochMs = parseGmtTimestamp(m[1], m[2]); // 24-hr GMT
        if (epochMs) {
          const ageMs = now - epochMs;
          const ageStr = formatAge(ageMs);
          const istStr = new Date(epochMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
          const isLastHour = ageMs <= 60 * 60 * 1000;
          console.log(`  • Raw (GMT 24hr) : ${tStr}`);
          console.log(`    Parsed in IST  : ${istStr}`);
          console.log(`    Reported       : ${ageStr}`);
          console.log(`    Within 1 Hour? : ${isLastHour ? '🚨 YES (ALARM WOULD FIRE)' : '✅ NO (> 1 hr)'}\n`);
        }
      }
    }

    // 2. Extract Table Rows (IST / Asia/Calcutta format)
    const rows = await page.evaluate(() => {
      const trs = Array.from(document.querySelectorAll('table tbody tr, [role="row"]:not([role="columnheader"])'));
      return trs.map((tr) => {
        const cells = Array.from(tr.querySelectorAll('td, [role="cell"]')).map((c) => c.innerText.trim());
        return cells.join(' | ');
      });
    });

    console.log(`📌 [Table Rows] Found: ${rows.length}`);
    for (let i = 0; i < rows.length; i++) {
      const rowText = rows[i];
      if (!rowText || rowText.includes('No data found')) continue;

      console.log(`  Row #${i + 1}: ${rowText}`);
      const dateMatches = [...rowText.matchAll(/(\d{1,2}[-/][a-zA-Z]{3}[-/]\d{4}|\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)/gi)];

      for (const dm of dateMatches) {
        const epochMs = parseIstTimestamp(dm[1], dm[2]); // Table rows are in IST (Asia/Calcutta)
        if (epochMs) {
          const ageMs = now - epochMs;
          const ageStr = formatAge(ageMs);
          const istStr = new Date(epochMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
          const isLastHour = ageMs <= 60 * 60 * 1000;
          console.log(`    -> Timestamp: ${dm[0]} (Asia/Calcutta) | IST: ${istStr} | Reported: ${ageStr} | Last 1h? ${isLastHour ? '🚨 YES' : 'NO'}`);
        }
      }
      console.log('');
    }

    console.log('='.repeat(70) + '\n');
  } catch (err) {
    logger.error(`Test error: ${err.message}`);
    throw err;
  } finally {
    await closeBrowser();
  }
}

runTest().catch((e) => {
  console.error(e);
  process.exit(1);
});
