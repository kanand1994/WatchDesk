'use strict';

const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const wav = path.join(__dirname, '..', 'sounds', 'alarm.wav');
const powershell = 'powershell.exe';
const psArgs = ['-NoProfile', '-NonInteractive', '-Command'];

function commands(platform = process.platform) {
  switch (platform) {
    case 'darwin':
      return { player: ['afplay', '-v', '10', wav], voice: message => ['say', '-v', 'Samantha', '-r', '200', message],
        volume: percent => [['osascript', '-e', 'set volume output volume ' + percent]] };
    case 'linux':
      return { player: ['paplay', wav], voice: message => ['espeak-ng', '-s', '200', message],
        volume: percent => [['pactl', 'set-sink-volume', '@DEFAULT_SINK@', percent + '%'], ['pactl', 'set-sink-mute', '@DEFAULT_SINK@', '0']] };
    case 'win32':
      return { player: [powershell, ...psArgs, '(New-Object System.Media.SoundPlayer $env:INCIDENT_WAV).PlaySync()'],
        voice: () => [powershell, ...psArgs, 'Add-Type -AssemblyName System.Speech; $v = New-Object System.Speech.Synthesis.SpeechSynthesizer; $v.Speak($env:INCIDENT_SPEECH)'],
        volume: percent => [['nircmdc.exe', 'setsysvolume', String(Math.round(65535 * percent / 100))], ['nircmdc.exe', 'mutesysvolume', '0']] };
    default: throw new Error('Unsupported desktop: ' + platform);
  }
}

function setVolume(percent) {
  for (const [file, ...args] of commands().volume(percent)) execFileSync(file, args, { timeout: 5000, windowsHide: true });
}

function play(message) {
  const backend = commands();
  const [file, ...args] = message ? backend.voice(message) : backend.player;
  return spawn(file, args, { stdio: 'ignore', windowsHide: true,
    env: { ...process.env, INCIDENT_WAV: wav, INCIDENT_SPEECH: message || '' } });
}

module.exports = { commands, setVolume, play };
