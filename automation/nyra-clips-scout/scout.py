"""Read-only: list recent uploads (title, date, duration) on NYRA's YouTube
channels, flagged when the title looks like an interview/post-race clip."""
import json, re, subprocess, sys

CHANNELS = [
    "https://www.youtube.com/@thenyra/videos",
    "https://www.youtube.com/@thenyra/streams",
    "https://www.youtube.com/@nyrainc/videos",
]
LOOK = re.compile(r"interview|post[- ]?race|winner'?s circle|trainer|jockey|speaks|reacts|talks|presser|press conference", re.I)

for url in CHANNELS:
    print(f"=== {url}")
    r = subprocess.run(
        ["yt-dlp", "--socket-timeout", "20", "--remote-components", "ejs:github", "--flat-playlist",
         "--playlist-end", "120", "-j", url],
        capture_output=True, text=True, timeout=240)
    if r.returncode != 0:
        print("ERROR:", r.stderr[-1500:])
        continue
    rows = [json.loads(l) for l in r.stdout.splitlines() if l.strip()]
    print(f"{len(rows)} items; {sum(1 for d in rows if LOOK.search(d.get('title') or ''))} look like interview-type titles")
    for d in rows:
        t = (d.get("title") or "").strip()
        dur = d.get("duration") or 0
        flag = "*" if LOOK.search(t) else " "
        print(f"{flag} {d.get('id')} | {int(dur//60):>3}m | {t[:110]}")
    sys.stdout.flush()
