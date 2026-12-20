'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const FALLBACK_SOUND_NAME = 'generic-alert';
const FALLBACK_TEXT = 'Watch Desk security alert. Press 1 to acknowledge.';

function run(cmd, args, { input = null, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, timeoutMs);
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}: ${stderr.trim().slice(0, 200)}`));
    });
    if (input) child.stdin.end(input);
  });
}

/**
 * Renders `text` to an 8 kHz mono 16-bit WAV in the Asterisk sounds dir and returns the
 * Asterisk sound name (`<dirname>/<file>` without extension). Never throws: any TTS/sox
 * failure returns the pre-generated generic fallback so the call still goes out.
 */
async function prepareSound(text, { soundsDir, engine = 'espeak-ng', piperModel = '', timeoutMs = 8000, runner = run, logger = null } = {}) {
  const prefix = path.basename(soundsDir);
  const fallback = `${prefix}/${FALLBACK_SOUND_NAME}`;
  if (engine === 'none') return fallback;

  const name = `wd-${crypto.createHash('sha1').update(`${engine}:${text}`).digest('hex').slice(0, 16)}`;
  const finalPath = path.join(soundsDir, `${name}.wav`);
  if (fs.existsSync(finalPath)) return `${prefix}/${name}`;

  const rawPath = path.join(soundsDir, `${name}.raw.wav`);
  try {
    fs.mkdirSync(soundsDir, { recursive: true });
    if (engine === 'piper') {
      await runner('piper', ['--model', piperModel, '--output_file', rawPath], { input: text, timeoutMs });
    } else {
      await runner('espeak-ng', ['-s', '140', '-w', rawPath, text], { timeoutMs });
    }
    await runner('sox', [rawPath, '-r', '8000', '-c', '1', '-b', '16', finalPath], { timeoutMs });
    return `${prefix}/${name}`;
  } catch (err) {
    if (logger) logger.warn(`Voice TTS failed (${engine}): ${err.message}. Using generic fallback prompt.`);
    try { fs.rmSync(finalPath, { force: true }); } catch (_) {}
    return fallback;
  } finally {
    try { fs.rmSync(rawPath, { force: true }); } catch (_) {}
  }
}

/** Short, data-free spoken summary (no client names/emails are ever read out). */
function speechTextFor(reasons = []) {
  if (reasons.length > 1) return 'Watch Desk alert. Multiple alerts are active. Press 1 to acknowledge.';
  const lower = String(reasons[0] || '').toLowerCase();
  let what = 'Security alert';
  if (lower.includes('test call')) what = 'This is a test call';
  else if (lower.includes('missed shift start')) what = 'Missed shift start';
  else if (lower.includes('incident found on portal')) what = 'Security incident detected on the portal';
  else if (lower.includes('incident email')) what = 'Incident email detected';
  else if (lower.includes('internet')) what = 'Internet connection lost';
  else if (lower.includes('email') || lower.includes('outlook')) what = 'Email monitor failure';
  else if (lower.includes('portal')) what = 'Portal check failure';
  else if (lower.includes('teams')) what = 'Teams delivery failure';
  return `Watch Desk alert. ${what}. Press 1 to acknowledge.`;
}

module.exports = { prepareSound, speechTextFor, FALLBACK_SOUND_NAME, FALLBACK_TEXT };
