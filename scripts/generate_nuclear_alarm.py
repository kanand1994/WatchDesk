"""Generate sounds/alarm.wav for desktop and Web UI alarm playback."""
import math
import struct
import wave
import os

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOUNDS_DIR = os.path.join(BASE_DIR, 'sounds')
os.makedirs(SOUNDS_DIR, exist_ok=True)

sr = 44100
dur = 25.0
n = int(sr * dur)
buf = []

for i in range(n):
    t = i / sr
    if t < 3.5:
        # EAS Attention Signal: 853 Hz + 960 Hz dual tone
        t1 = math.sin(2 * math.pi * 853 * t)
        t2 = math.sin(2 * math.pi * 960 * t)
        t3 = 0.25 * math.sin(2 * math.pi * 1813 * t)
        sig = 0.45 * t1 + 0.45 * t2 + 0.1 * t3
    elif t < 5.5:
        # Stutter beeps (1050 Hz @ 5Hz pulse)
        sub = t - 3.5
        pulsing = 1.0 if (sub % 0.2) < 0.12 else 0.0
        tone = math.sin(2 * math.pi * 1050 * t) + 0.3 * math.sin(2 * math.pi * 2100 * t)
        sig = pulsing * tone
    else:
        # Wailing dual-horn siren (615 Hz base, swept +/- 165 Hz over 4s period)
        st = t - 5.5
        phase1 = 2 * math.pi * 615 * st - 165 * 4.0 * math.sin(2 * math.pi * (st / 4.0))
        phase2 = phase1 * (6.0 / 5.0)

        s1 = math.sin(phase1) + 0.35 * math.sin(phase1 * 3) + 0.2 * math.sin(phase1 * 5)
        s2 = math.sin(phase2) + 0.35 * math.sin(phase2 * 3) + 0.2 * math.sin(phase2 * 5)
        horn = 0.5 * s1 + 0.5 * s2

        flutter = 0.15 * math.sin(2 * math.pi * 1500 * t) * math.sin(2 * math.pi * 8 * t)
        sig = 0.85 * horn + 0.15 * flutter

    buf.append(sig)

# Normalize to 0.98 peak for max volume without digital clipping
peak = max(abs(x) for x in buf) or 1.0
samples = [int((x / peak) * 0.98 * 32767) for x in buf]

alarm_wav = os.path.join(SOUNDS_DIR, 'alarm.wav')
with wave.open(alarm_wav, 'w') as wf:
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(sr)
    wf.writeframes(struct.pack('<' + ('h' * len(samples)), *samples))

print(f"Generated: {alarm_wav} ({os.path.getsize(alarm_wav)} bytes)")
