# GiddyUpBets Command Center

Three independent pieces that deploy differently — keep that straight before touching any one.

## 1. Frontend — `index.html` (static, GitHub Pages)

A single-file dashboard (HTML+CSS+JS inline, no build step, no framework) for Saratoga
race-day conditions: live weather/wind/track condition, radar, NYRA scratches embed, a
rule-based (not LLM) handicapping read, Daily Log, Bias Tracker, News Wire, Race Recaps.

- **Deploy:** auto-deploys to GitHub Pages on every push to `main` (live within ~1-2 min at
  https://jvilla10214.github.io/GiddyUpBets-command-center/). Don't remove `.nojekyll` —
  Pages builds have broken intermittently without it before.
- **Local preview:** no server needed for a quick look (just open the file), but iframes
  (NYRA, Windy) behave more like production under a real server:
  ```bash
  python3 -m http.server 8000
  ```
- **`README.md` is stale** (last substantively edited mid-July) — it describes the
  original "no backend, no API keys" version accurately for the frontend, but predates the
  Worker backend below entirely. Don't trust it for anything backend-related.

## 2. Backend — `workers/stable-tour-feed.js` (Cloudflare Worker + KV)

Despite the filename, this is now the shared backend for most of the app's server-side
features: Daily Log / Bias Tracker shared storage, Stable Tour trainer notes, Race Recaps
(pulled from a Google Doc), tracked-horse entry-alert emails (Resend), Del Mar/Saratoga
entries import, and a couple of Cron Triggers. Each numbered section in the file's header
comment documents one feature/route.

- **Deploy is manual, not git-triggered:** paste the file into the Cloudflare dashboard's
  Workers editor and hit Deploy. Pushing to `main` does **not** update the live Worker —
  don't assume a `git push` shipped a backend change.
- **Requires a KV namespace** bound as `STABLE_KV` (Worker settings → Bindings).
- **Secrets** (set in the Cloudflare dashboard, never committed to the repo):
  `RESEND_API_KEY`, `PIRATE_WEATHER_API_KEY`, `SMARTPONY_EMAIL`, `SMARTPONY_PASSWORD`.
- **Account is on Workers Paid** (upgraded 2026-10-09) — 10,000 subrequests/invocation (up from
  50 on free), so the subrequest-budget juggling below is mostly historical now. **The
  5-Cron-Trigger-per-Worker cap is unchanged by the plan upgrade** (paid raises the limit to 250
  per *account* across multiple Workers, not per Worker) — don't assume paid means unlimited
  triggers on this one Worker.
- **4 of this Worker's 5 Cron Trigger slots are in use** (redesigned 2026-10-10 — one slot was
  freed by this change, available for future use). `scheduled()` dispatches on the exact cron
  string, so every expression has to match verbatim in the dashboard — see the Worker's own header
  comment (search `Cron Trigger`) before touching this again:
  - `0 11,12 * * *` (`ENTRY_ALERTS_DAILY_CRON`) — the stable-mail (entry-alert) emails, once daily
    at 7am Eastern (dual UTC hour covers both EDT/EST, code filters to the real current hour, no
    DST edit needed). Runs BOTH the day-of and day-before checks together — "7am day of" and "7am
    day before" are one fire, not two. On demand: `/debug-run-scheduled`.
  - `0 11,12,19,20 * * *` (`NYRA_NEWS_CRON`) — NYRA News import only, 7am/3pm Eastern. On demand:
    `/debug-run-nyra-import`.
  - `0,30 13,21 * * *` (`SIDE_JOBS_CRON`) — most other import/maintenance jobs: BloodHorse, TDN
    main, DRF, Stable Tour feed, TDN notebook, HRN, and SmartPony all run together twice daily
    (13:00 & 21:00); results backfill + note dedupe + trainer angle stats run once daily (13:30,
    the only other slot with work — 21:30 is unused).
  - `*/30 * * * *` (`RECAP_SYNC_CRON`) — two things piggybacked on the same 30-min cadence: (1)
    re-pulls the Race Recap Google Doc so an edit shows up without clicking "Re-sync" (only
    explicitly-labeled sections, e.g. "Belmont - 9/19", get auto-synced — an unlabeled section is
    deliberately skipped, not guessed — but no longer silently: anything that doesn't sync within the
    last 60 days (no/unknown track label, a race number repeated in one day = a missed date header,
    no saved race day by the next day, doc fetch failure) is listed as a warning at the top of the
    Race Recaps page — NOT emailed, user explicitly declined that — see `recordRecapSyncIssues()`); (2) the stable-mail "day of draw" check — sends a horse's
    digest the moment its card's entries are drawn, same day, instead of waiting for the once-daily
    7am check above (same dedup key, so whichever reaches a horse first is the real send). Only
    runs 6am-10pm ET — a real midnight send was confirmed 2026-10-11 (the date rollover itself
    made an already-drawn card look "new" under the day-of dedup key right at 12am), fixed by
    gating this specific piggyback to waking hours; the 7am check always catches anything from
    the overnight gap shortly after it reopens.
- `automation/nyra-harness/` is a local-only test harness for the NYRA News extractor
  (`node run.mjs` scores it against hand-labeled articles). Run it before changing that code.

## 3. Quote-extraction pipelines — `automation/*/` (GitHub Actions)

A third deploy model, distinct from both of the above: each pipeline is its own folder with its
own `run.py`, `requirements.txt`, and `state/` (committed back by the workflow after every run),
driven by a matching `.github/workflows/*.yml` on a schedule. **Pushing to `main` deploys these
immediately** (no manual step like the Worker, no build step like the frontend) — the next
scheduled fire, or a manual `workflow_dispatch` run, just uses whatever's on `main`. Convention is
to duplicate a working pipeline's shape for a new source rather than share code between them
(confirmed repeatedly: `automation/podcast-quotes/` → `automation/kentucky-hbpa/` →
`automation/nyra-broadcast-quotes/` → `automation/keeneland-barn-notes/`, each its own copy).

All of them write into the same shared Stable Tour store (`workers/stable-tour-feed.js`'s
`/notes`, `/trainers`, `/jockeys` routes) — current policy (2026-10-11) is to auto-track any
trainer/jockey a real quote names rather than require it already be tracked, tagged
`<source>-auto-unverified` so a filtered view can find everything a given week's manual audit
needs to review. Match that tag convention for any new pipeline — a source tag without it is
invisible to that filter (a real gap caught and fixed in Barn Notes, 2026-10-16).

- **`automation/podcast-quotes/`** — Steve Byk podcast (RSS feed), daily, trainer-name title
  filter (this one DOES pre-filter — a broad industry-roundtable feed, unlike the others below).
- **`automation/kentucky-hbpa/`** — Kentucky HBPA YouTube channel, twice daily, no title filter
  (channel is already narrowly scoped).
- **`automation/nyra-broadcast-quotes/`** — NYRA's daily "America's Day at the Races" full
  broadcast (YouTube), once daily; two extraction passes over one transcript (Maggie Wolfendale's
  paddock analysis only, and separately any trainer/jockey post-race interview).
- **`automation/keeneland-barn-notes/`** — Keeneland's own Barn Notes PDFs, 3x/day.

**Where each one runs, and the current schedule state (12/11/2026):**
- `kentucky-hbpa` and `nyra-broadcast-quotes` run on the **user's home Mac as a self-hosted
  runner** (label `youtube-mac`), not GitHub's runners — YouTube blocks GitHub's IPs. If the Mac
  is off/asleep those jobs just queue. Check the runner before assuming a pipeline is broken.
- `keeneland-barn-notes` is **paused until 3/20/2027** (Keeneland closed for the winter): the
  workflow's first `gate` step skips *scheduled* runs before `RESUME_ON`; a manual
  `workflow_dispatch` always runs. Remove the gate (or let the date pass) to resume.
- Kentucky HBPA is left on year-round on purpose (user decision 12/11/2026) even though it finds
  almost nothing between Keeneland meets.
- **Video pipelines keep every quote whose horse is clear**, even when the speaker is unclear or
  is an owner/agent: it is filed on the horse with no trainer/jockey (note text prefixed with
  the speaker's name or role). Only `no_clear_horse` is dropped (`state/dropped_quotes.json`).
  Reason: notes link to entries/emails by horse name, so the horse matters more than who spoke.
  A speaker must also pass `is_plausible_person_name()` (mirror of the Worker's
  `isPlausiblePersonName`) before being auto-added to the trainer/jockey roster.
- **`automation/hrn-news/`** — Horse Racing Nation news, twice daily (GitHub-hosted runner, cron
  `20 12,22 * * *`). Claude-based quote extraction over the first 3 pages of the news list; it
  replaced the Worker's old regex HRN importer, which mislabeled horses/speakers —
  `runHrnNewsImport` in the Worker is now a deliberate no-op. Source tag `hrn-auto-unverified`.
  Dry-run option: `workflow_dispatch` with `dry_run`.
- Other server-side news sources feeding the same notes store (all in the Worker): BloodHorse,
  TDN (main + notebook), Sky Sports, NYRA News, SmartPony; plus the News Wire page.
- The Worker refuses implausible person names (one-word, parentheses, org words) for non-manual
  trainer/jockey adds, and blanks them on auto-imported notes (`scrubUnverifiedSpeakers`); the
  quote stays on its horse.
- **Bulk edits to notes: only when no importer is running.** Notes are one KV blob rewritten
  whole on every write with no concurrency control, so a write made while a pipeline is saving
  gets silently overwritten (this reverted a whole cleanup once). Check the Mac jobs and the
  Worker crons, leave ~80s between dependent writes, and re-verify with a fresh read.

**Any pipeline that touches YouTube via `yt-dlp` needs all three of these, confirmed the hard way
(2026-10-16) — missing any one fails differently, not safely:**
1. `denoland/setup-deno@v2` in the workflow — yt-dlp needs a JS runtime to solve YouTube's "n"
   signature challenge; GitHub's bare runner has none.
2. `--remote-components ejs:github` on every `yt-dlp` call — even with Deno present, yt-dlp won't
   fetch/run its own challenge-solver script without this explicit opt-in.
3. The `YOUTUBE_COOKIES` repo secret, written to `$RUNNER_TEMP` and passed as `--cookies` — GitHub
   Actions' shared runner IPs get YouTube's "Sign in to confirm you're not a bot" wall otherwise,
   even though the exact same code works fine from a local/home IP. Cookies come from a separate
   Google account, deliberately not tied to anything the user cares about — see `kentucky-hbpa`'s
   `config.py` for the full reasoning. A Netscape-format cookies file is required (must start with
   the literal line `# Netscape HTTP Cookie File`) — a bare copy-paste mistake that drops this
   header fails with a distinct, separate error from the bot-wall itself.

Secrets shared across all of these: `GROQ_API_KEY` (Whisper transcription), `ANTHROPIC_API_KEY`
(Claude extraction), `YOUTUBE_COOKIES` (yt-dlp auth, YouTube-based pipelines only) — set once,
reused by every pipeline that needs them, no per-pipeline duplication.

## Shared handicapping rule IDs (12/16/2026)

The horse chats share one set of expert handicapping rules, kept in the private `markgiddupbets/race_replays` repo:
`docs/HANDICAPPING_KNOWLEDGE.md` (front door) and `docs/BWB_RULES.md`. Before adding or changing anything in the
rule-based handicapping read, the Bias Tracker or any pick/flag text, read those and reuse their IDs (`BWB-`, `PM-`,
`DK-`, `PL/CL/CB/FS/CH/TR/RC-`) and flag words (UPGRADE / DOWNGRADE / NEUTRAL, PRICE WARNING) instead of inventing
new ones. Their order of authority applies here too: the user's own rules and back-tested results win over expert
opinion. Families most relevant to this site: VAL, FAV, BIAS, SAR (e.g. BWB-BIAS-1: a bias call needs enough races
and a pace check).

## Conventions

- **Every user-facing date is month/day/year** (e.g. 10/17/2026) — UI, emails, warnings, anything
  shown to a person; user rule (2026-10-17), applies to everything. ISO `YYYY-MM-DD` stays as the
  internal format for KV keys, API params and storage only — never displayed.
- **The Race Recap doc is hand-written and its formatting drifts** — the header/race-marker parser
  (`parseRaceRecapHeaderLine()` etc.) is deliberately tolerant; when changing it, re-run it against
  the real doc and diff every day's output against the previous version before shipping.
- **Commits go straight to `main`** — no branch/PR workflow in use on this repo currently.
- **Build multi-part features in verified stages** (logic → storage → UI → wire-up), not as
  one big change — confirm each stage works before moving to the next.
- **Free/keyless data sources only**, by design on the frontend side — no paid weather or
  data APIs, no backend just to hide a key. (The Worker does hold a couple of real API
  keys/secrets for email and weather, but those live in Cloudflare's dashboard, not in code.)
- **Don't build around bot-detection.** Equibase and Racing Post both actively block
  scraping (Incapsula / bot-challenge walls) — this has been tested multiple times and
  confirmed deliberate. Treat that as a hard boundary, not a bug to route around with proxies.
- **Check `DECISIONS.md` before proposing a different data source, storage approach, or
  platform** — it's a running log of why the current choices were made (Open-Meteo over
  paid weather APIs, Cloudflare Worker+KV over Firebase, single-file HTML over a framework,
  embedding NYRA's iframe instead of scraping it, etc.), so those don't get relitigated from
  scratch.
