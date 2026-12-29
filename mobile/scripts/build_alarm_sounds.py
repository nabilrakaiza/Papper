"""Synthesise the alarm sounds into assets/sounds/.

Generated rather than downloaded so there is no licence to track. Run with
`python3 scripts/build_alarm_sounds.py`; the WAVs are committed.

- table_request.wav: a two-note chime, for a new QR table order.
- table_call.wav:    four quick rising notes, twice, for a customer request (the
                     bill, cutlery, a waiter). Rising and melodic, so it is not
                     taken for the falling order chime or the late beeps.
- slow_order.wav:    three bursts of three higher beeps (about 4 s), for a line
                     past its waiting time. One burst alone was under a second
                     and easy to miss in a busy kitchen.
- table_check.wav:   two pairs of low knocks on one note, for a table that has not
                     ordered in a while. Calmer than the rest: nobody is waiting.
- new_ticket.wav:    a counter bell struck twice, for a new ticket on the
                     kitchen/bar monitor. It rings out where the late beeps are
                     short and sharp, and is one note where the chimes are tunes.
- push_order.wav,
  push_call.wav,
  push_check.wav:    the order, call and check sounds, repeated, for the push
                     notification on a locked tablet (lib/push.ts). Android
                     plays a notification's sound once, and one chime is easy
                     to miss across a room. Android copies them into the app at
                     build time, so a change needs a new build and a new
                     channel id.
"""
import math
import struct
import wave
from pathlib import Path

RATE = 22050
OUT = Path(__file__).resolve().parent.parent / "assets" / "sounds"


def tone(freq, dur, vol=0.6, decay=4.0):
    n = int(RATE * dur)
    out = []
    for i in range(n):
        t = i / RATE
        env = math.exp(-decay * t) * min(1.0, i / (RATE * 0.005))
        s = math.sin(2 * math.pi * freq * t) + 0.3 * math.sin(2 * math.pi * 2 * freq * t)
        out.append(vol * env * s / 1.3)
    return out


def silence(dur):
    return [0.0] * int(RATE * dur)


def write(name, samples):
    OUT.mkdir(parents=True, exist_ok=True)
    with wave.open(str(OUT / name), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, s)) * 32767)) for s in samples))


CHIME = tone(880, 0.45, decay=3) + tone(659, 0.7, decay=2.5)
write("table_request.wav", CHIME)
RISE = tone(523, 0.16, decay=5) + tone(659, 0.16, decay=5) + tone(784, 0.16, decay=5) + tone(1047, 0.6, decay=4)
write("table_call.wav", RISE + silence(0.25) + RISE)
BURST = sum([tone(1320, 0.18, vol=0.7, decay=6) + silence(0.08) for _ in range(3)], [])
write("slow_order.wav", BURST + silence(0.6) + BURST + silence(0.6) + BURST)
KNOCK = tone(440, 0.2, vol=0.7, decay=9) + silence(0.05) + tone(440, 0.35, vol=0.7, decay=8)
KNOCKS = KNOCK + silence(0.35) + KNOCK
write("table_check.wav", KNOCKS)


def bell(freq, dur, vol=0.8):
    # The overtones of a struck metal bar, which are what makes it a bell and
    # not a beep: not whole multiples of the note, and the high ones fade first.
    parts = [(1.0, 1.0, 3.0), (2.76, 0.45, 6.0), (5.4, 0.2, 11.0)]
    n = int(RATE * dur)
    out = []
    for i in range(n):
        t = i / RATE
        s = sum(a * math.exp(-d * t) * math.sin(2 * math.pi * freq * m * t) for m, a, d in parts)
        out.append(vol * min(1.0, i / (RATE * 0.002)) * s / 1.65)
    return out


write("new_ticket.wav", bell(1568, 0.4) + bell(1568, 1.3))
write("push_order.wav", (CHIME + silence(0.35)) * 4)
write("push_call.wav", (RISE + silence(0.4)) * 4)
write("push_check.wav", (KNOCKS + silence(0.6)) * 3)
