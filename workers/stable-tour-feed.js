// Cloudflare Worker: Stable Tour shared data + auto-import feed + weather log
// -----------------------------------------------------------------------
// Seven jobs in one Worker:
//
// 1. Shared storage (GET/POST/DELETE /data, /trainers, /notes) — a KV-backed
//    trainer/notes store so every visitor's browser reads and writes the
//    SAME data instead of each device keeping its own separate localStorage
//    copy. Both reads and writes are fully open — no passphrase anywhere in
//    this file as of 2026-10-07 (removed entirely; this is a small team's
//    internal tool, and the old passphrase was never real security to begin
//    with — it shipped in client-side JS, so it only ever added friction for
//    legitimate teammates, never actually stopped a motivated outsider).
//    The one real mitigating factor against abuse: this Worker's URL isn't
//    linked from anywhere public, it just happens to be visible in
//    index.html's source if someone goes looking.
//
// 2. Auto-import feed (GET /, unchanged from before) — fetches
//    thisishorseracing.com's dedicated Stable Tour category feed, keeps
//    only the pieces that profile a single trainer (skips "Stable Tour
//    Rewind" roundups, which cover multiple days/events, not one barn),
//    fetches each qualifying article's full page, and extracts a
//    horse-by-horse note list from it. The dashboard polls this instead of
//    thisishorseracing.com directly, since that site has no CORS headers
//    and the free public CORS proxies tested against it were unreliable
//    (500s, gateway timeouts).
//
// 3. Shared Daily Weather Log (GET/POST/DELETE /weatherlog, plus /bulk and
//    /bulk-upsert variants, one KV key per track) — same "everyone sees the
//    same data" idea as job #1, but deliberately with NO passphrase gate.
//    Every entry is a deterministic computation from Open-Meteo data (auto-
//    logged, "Log Now"/"+ Add to Log", or NYRA-enriched by job #4's
//    backfill), not free-text anyone could vandalize with junk content, so
//    the write-friction that makes sense for Stable Tour's notes isn't
//    worth the setup step here — this is meant to Just Work for every
//    visitor with zero configuration.
//
// 4. NYRA Track Trends scrape (GET /nyra-trends?track=<saratoga|belmont>) —
//    fetches NYRA's own official track-trends page (Andy Serling's daily
//    bias analysis) and parses each day into structured fields. Same CORS
//    problem as job #2 (nyra.com sets no Access-Control-Allow-Origin), same
//    fix. Belmont added 2026-09-19 (see NYRA_TRENDS_URL_BY_TRACK's own
//    comment) once its meet opened and its page had real content to
//    verify against — every other NYRA track without its own track-trends
//    URL still isn't supported. The client does the bias-category inference
//    and Bias Tracker upsert; this endpoint only returns the raw parsed
//    fields, same division of labor as job #2 (worker extracts structure,
//    client interprets it). Two client-side consumers: the Bias Tracker
//    auto-import (job #5), and the Daily Log backfill (job #3) — NYRA only
//    publishes trends for days it actually raced, so the backfill uses this
//    for racing days and falls back to its own Open-Meteo archive
//    computation for the non-racing days NYRA has no entry for.
//
// 5. Shared Bias Tracker (GET/POST/DELETE /biaslog, one KV key per track) —
//    same shape as job #3 (weatherlog), also open with no gate of any kind
//    (every route in this file is, as of 2026-10-07 — see job #1's own
//    comment). This one DOES carry free-text a visitor could vandalize
//    with junk (unlike weatherlog, which is pure computed numbers) — a
//    real, accepted tradeoff for a team-internal tool, not an oversight.
//    Manual entries have always been freely editable by anyone (previously
//    just stuck in their own browser, unseen by others); making that shared
//    keeps the same openness it already had rather than adding
//    new friction. The NYRA Track Trends auto-import (job #4) also writes
//    through this same open endpoint — see autoImportNyraTrends() client-side
//    for how it protects manual entries from being overwritten by a re-scrape.
//
// 6. Entries / morning-line odds (GET /entries?track=<id>&date=YYYY-MM-DD)
//    — fetches every carded race for the given day from that track's own
//    entries page and returns each horse's post position, jockey, trainer,
//    weight, scratch status, current odds (where the source publishes it),
//    and morning-line odds (same, where published — see fetchMonmouth-
//    EntriesDay()'s comment for a source that currently doesn't). Same CORS
//    problem and fix as jobs #2/#4. One route, dispatched by
//    ENTRIES_SOURCE_BY_TRACK to a per-track parser — fetchNyraEntriesDay()
//    for NYRA tracks (Saratoga), fetchDmtcEntriesDay() for Del Mar,
//    fetchMonmouthEntriesDay() for Monmouth, fetchSportingLifeEntriesDay()
//    (see its own comment below) for York plus 8 more international tracks
//    added at once (Ascot, Epsom Downs, Newmarket, Curragh, Longchamp, Sha
//    Tin, Happy Valley, Meydan) — one Sporting Life meeting-lookup pipeline
//    already covers all of them, verified per track (exact course-name
//    string, not just a guessed match) rather than assumed from York
//    working. Three of the eight (Sha Tin, Happy Valley, Meydan) are
//    off-season as of this writing and will just read "no races" until
//    their meets resume — same graceful behavior as any other dark day,
//    not a broken integration. All sources require the requested `date` to
//    match what the source currently has published, returning no races
//    otherwise — a non-race day reads as "no races today", never a preview
//    of some other day's card.
//    Only tracks in that map are supported; add one only after fetching and
//    verifying its actual markup (same rule as every scrape in this file).
//    Read-only, no storage — the client fetches this fresh per page load
//    rather than caching it in KV, since odds and scratches change
//    throughout race day.
//
// 7. TDN Saratoga Notebook (GET /tdn-notebook) — fetches TDN's dedicated
//    Saratoga Notebook tag feed and, for each article, splits it into
//    per-trainer sections with the horse names mentioned in each (see
//    fetchTdnNotebook()'s comment for how — this source covers multiple
//    trainers per article, unlike job #2's one-trainer-per-article shape).
//    Read-only, no storage, same reasoning as job #6. The client is the one
//    that checks a detected trainer against its own tracked list and files
//    notes — this endpoint never adds a new trainer on its own.
//
// 8. Rain Nowcast (GET /pirate-minutely?lat=<lat>&lon=<lon>) — proxies
//    Pirate Weather's minutely block (per-minute precipIntensity,
//    precipProbability, precipType for the next ~60 minutes; blends
//    short-range models with radar) using the PIRATE_WEATHER_API_KEY
//    secret, which never reaches the client. Thin proxy only — no
//    threshold/classification logic here, same "worker extracts, client
//    interprets" split as every other job. Read-only, no storage.
//
// 9. Live official track conditions (GET /track-conditions?track=<id>&date=
//    YYYY-MM-DD) — fetches NYRA's own live scratches/conditions page (a
//    different page than job #4: this is the live, same-day scratches/rail
//    page already iframed client-side for the "Track Conditions & Rail"
//    panel, not the after-the-fact Track Trends analysis page) and parses
//    its fixed Track:/Turf:/Inner:/Mellon:/Widener: labeled rows into structured
//    dirt condition, per-course turf condition, and rail-out-distance
//    fields. No AI/LLM involved — every field is a consistently labeled
//    table row (verified directly against both a live Saratoga raceday and
//    a Belmont sample), so a plain parser is reliable here the same way it
//    is for every other NYRA page this file scrapes. Same CORS problem and
//    fix as jobs #2/#4/#6.
//    The scratches page always reflects whichever day NYRA currently has
//    posted — once that rolls to the next day, the previous day's numbers
//    are gone from the live page. So every successful live parse is also
//    persisted to KV under its own parsed date, and a request for a date
//    that no longer matches the live page falls back to that KV snapshot —
//    this is what lets the Daily Log look up "yesterday's" official
//    conditions the morning after, once the live page has moved on.
//    Only Saratoga is wired up (NYRA_SCRATCHES_CODE_BY_TRACK) — same
//    verify-before-adding rule as every other track map in this file.
//    Also parses three more fields this page has. turfRaceCourse (the
//    page's "Turf Races: Mellon: 1,5,8  Inner: 6,10" row, mapping a race
//    number to which turf course it actually runs on — rail-out distance
//    is set per course, not per card, so this is what lets a specific
//    race's note cite the RIGHT course's rail setting) and miscChanges
//    (the page's own MISCELLANEOUS CHANGES table — equipment/gelding/etc.,
//    via the shared extractNyraChangeRows() helper) are both surfaced
//    client-side as Saratoga's own per-race "Changes" note (same UI job
//    #6's DMTC entries source already has for Del Mar). jockeyChanges (the
//    page's JOCKEY CHANGES table, same helper) is surfaced differently —
//    applied INTO the entries table itself, replacing the stale jockey
//    name on that horse's own row, since a rider swap corrects a fact
//    already shown per-horse rather than adding a new one. Deliberately
//    does NOT parse this page's SCRATCHES table — that already comes
//    through the entries page's own SCR marker, so parsing it again here
//    would just be a second, redundant read of the same fact.
//    York, Ascot, Newmarket, and Epsom Downs also answer through this same
//    endpoint, but via a different upstream: their going condition comes
//    from TurfTrax's WDV API Stream (job #12's data source, verified for
//    each of these four directly the same way — their own going-report
//    pages embed this exact stream via iframe, and a bare request without
//    the matching Referer is rejected with "Unlicensed Direct Access",
//    same as job #12). TURFTRAX_GOING_STREAM_URL_BY_TRACK/TURFTRAX_GOING_
//    REFERER_BY_TRACK below select this path instead of NYRA_SCRATCHES_
//    CODE_BY_TRACK's, and
//    parseTurftraxGoingReport() maps its "going-report"/"going-race-date"/
//    "going-report-date" fields onto the same {available, cardDate,
//    turfConditions, ...} shape parseNyraTrackConditions() returns (plus a
//    "provider" field so the client can label the source correctly) —
//    everything downstream (KV persistence, the date-rollover fallback)
//    is shared, unchanged code. No rail/GoingStick parsing here: York's
//    rail text is a multi-day paragraph, not a short "Set at N Ft" value
//    the client's rail tile can hold, so that detail is left to the
//    client's existing link-out card instead (pointed at TurfTrax's own
//    public visualiser page) rather than force-fit into this endpoint.
//
// 10. Del Mar post-position stats (GET /pp-stats?track=<id>) — fetches
//    DMTC's own "Winning Post Positions" page and parses its win-rate-by-
//    post tables (one per distance/surface combo — e.g. "5 Furlongs on
//    Dirt": post 1, 10 starts, 0 wins, 0%). Season-to-date for the current
//    meet, not a per-day read like job #4/#5 — DMTC doesn't publish a daily
//    narrative bias write-up the way NYRA does, so this is a genuinely
//    different shape of data (aggregate stats, not prose to classify) and
//    is surfaced as its own standalone panel rather than folded into Dirt
//    Bias/Turf Bias. Only Del Mar is wired up (DMTC_PP_STATS_URL_BY_TRACK).
//
// 11. Severe weather alerts (GET /nws-alerts?lat=<lat>&lon=<lon> or
//    ?zone=<countyUGC>) — proxies api.weather.gov's active-alerts endpoint,
//    filtered server-side to exactly "Severe Thunderstorm Warning",
//    "Tornado Warning", and "Flash Flood Warning" (not Watches, not
//    Advisories, not any other alert type) — Flash Flood Warning added
//    alongside the original two since it's directly relevant to whether a
//    track can run at all, same bar as the other two (an active, in-
//    progress WARNING, not a lower-confidence Watch/Advisory). `zone` (an
//    NWS county UGC code) takes precedence over lat/lon when both are
//    given — confirmed real gap: point-based lookup only ever catches an
//    alert whose polygon happens to cover that ONE coordinate, missing a
//    warning scoped to a different part of the same county (Saratoga only
//    for now — see its countyZone in TRACKS). Free, keyless, official
//    government source. This is the one job in this file that a browser
//    could never do directly even though the API itself is CORS-open — NWS
//    documents a descriptive User-Agent as required, and fetch() is spec-
//    forbidden from setting its own User-Agent header, so this has to go
//    through a
//    server-side context. See NWS_USER_AGENT above.
//    Called once per US track (client-side, see index.html's
//    refreshSevereWeatherAlerts()) — every US track's own coordinates, not
//    just whichever one is currently active, so a Belmont tornado warning
//    still surfaces while looking at Saratoga's dashboard. International
//    tracks aren't queried at all — NWS has no coverage outside the US.
//    The route itself still treats an out-of-coverage point as a normal,
//    non-error "no alerts" response (200, empty array) rather than the
//    502 every other failure here gets — NWS answers a non-US point with
//    its own 400 "Parameter point is invalid: out of bounds", which isn't
//    a fetch failure at all, just "nothing to report for this location."
//    No current caller can actually hit this (client-side is already
//    US-only, above), but the route shouldn't mislabel a coverage
//    boundary as an error if something ever does.
//
// 12. Ascot live on-site weather (GET /ascot-conditions) — proxies
//    TurfTrax's WeatherTrax station feed for Ascot (its.turftrax.co.uk),
//    the same live data source Ascot's own official "The Going" page
//    (ascot.com/thegoing) embeds via iframe. Genuine on-site sensor
//    readings — temperature, humidity, wind speed/direction/gust, rain —
//    from equipment near the 4-furlong marker on the straight mile, not a
//    regional weather model, so it's the more accurate source for Ascot
//    specifically. The endpoint that actually serves this data rejects
//    requests without a matching Referer header ("Unlicensed Direct
//    Access") — TURFTRAX_REFERER below satisfies that. This job only
//    returns the parsed readings plus their own age in minutes; the
//    client decides whether they're fresh enough to use (same "worker
//    extracts, client interprets" split as every other job here), and
//    falls back to Open-Meteo for anything TurfTrax doesn't report at all
//    (forecast, AQI, soil moisture, etc.) Ascot only — the going/weather
//    report system covers other UK tracks too but only this one has been
//    fetched and verified.
//
// 13. Race results (GET /results?track=<id>&date=YYYY-MM-DD) — official
//    order of finish + payouts once a race has gone final. Was Saratoga-only
//    (NYRA's rdl/race/?limit=results fragment, same endpoint shape as job
//    #6's entries) until this job's own doc entry got added; now also
//    covers Del Mar via fetchDmtcResultsDay(), dispatched by
//    RESULTS_SOURCE_BY_TRACK (a separate map from job #6's
//    ENTRIES_SOURCE_BY_TRACK — a track's entries and results sources aren't
//    guaranteed to land in the same commit). DMTC's results page takes the
//    date directly in its URL (/racing/results/YYYY-MM-DD) rather than
//    always reflecting "whichever day is current" the way its entries page
//    does, so this fetches the exact requested date. isFinal is the
//    table's-presence-is-the-signal rule from parseNyraResultsFragment(),
//    not a guess off scheduled post time — DMTC's own page only renders a
//    race's panel once it has results to show, same effect. DMTC only
//    tables the top 3 finishers (win/place/show); the rest of the field
//    comes back as a flat alsoRan name list, which NYRA's shape has no
//    equivalent for — carried as its own field rather than forced into fake
//    finishOrder rows. Read-only, no storage, short cache (a race can go
//    final mid-poll-interval). Now also covers all 9 Sporting Life tracks
//    via fetchSportingLifeResultsDay() — a separate two-step lookup through
//    Sporting Life's /racing/results/ endpoints (not /racing/racecards/,
//    which only ever serves "today" — see that function's own comment).
//    isFinal there is race_stage being RESULT or WEIGHEDIN, this source's
//    own equivalent of "does a finish table exist."
//
// 14. Del Mar changes/scratches notes (GET /changes?track=delmar&date=
//    YYYY-MM-DD) — DMTC's own page for Equibase's "Changes & Scratches"
//    feed: free-text per-race notes (temp rail distance, gelding reports,
//    equipment/jockey changes, and occasionally scratches, all in one
//    unstructured sentence with no consistent sub-format) — genuinely
//    different from job #6's entries scratches (which DMTC's entries page
//    already surfaces structurally, "Name - Reason", with a real reason
//    each time) or job #9's dirt/turf/rail conditions. This job doesn't try
//    to classify or split each race's note further, just returns whatever
//    text DMTC published for that race — the client displays it as-is.
//    No date param on DMTC's side (same "always shows today's currently-
//    open card" rule as job #6's DMTC entries source), so a request for any
//    other date reads back empty. Read-only, no storage. Del Mar only —
//    CHANGES_SOURCE_BY_TRACK, same verify-before-adding rule as every other
//    track map in this file.
//
// 15. Race Day Archive (GET/POST /raceday, GET /raceday/dates) — persists
//    each day's entries+results (jobs #6/#13, whichever the client already
//    fetched live) so the client can show a past date without needing that
//    day's source page to still exist/still answer for it. One KV entry per
//    track+date (racedayKvKey(), same single-blob-per-day scheme as job #9's
//    trackConditionsKvKey — a whole race card is a much bigger payload than
//    a weatherlog/biaslog row, so this deliberately isn't a growing array
//    the way those two are). The client upserts opportunistically (fire-
//    and-forget, after its own normal entries/results poll) — POST here is
//    open, no passphrase, same reasoning as /weatherlog: every field is
//    scraped data already fetched, not free text a visitor could vandalize.
//    /raceday/dates lists which dates a track actually has a saved snapshot
//    for (via STABLE_KV.list(), newest first, capped at 60) so the client
//    can build a browsable date list without fetching every day's full
//    payload just to populate it. Since the client only saves opportunis-
//    tically (nobody has to be watching for results to go final), a day
//    nobody had open keeps an entries-only snapshot forever — so
//    backfillRaceDayResults() re-checks the trailing 10 days' archived
//    snapshots once a day (the 13:30 UTC slot of SIDE_JOBS_CRON's Cron
//    Trigger — moved off job #16's own 2026-10-02, see that cron's own
//    comment) and fills in results wherever they're missing. Manual
//    equivalent: GET /debug-backfill-raceday-results.
//
// 16. Tracked-horse entry alert emails (Cron Trigger -> scheduled(), plus a
//    manual GET /debug-run-scheduled for on-demand testing without waiting
//    for the schedule) — a twice-daily, race-day-only digest, not a
//    continuous "email the moment I notice you" watcher: two Cron Triggers
//    fire the same handler daily, around 8am Eastern (day-of card,
//    entryAlertDateForOffset(0)) and around 4pm Eastern the day before
//    (day-before card, entryAlertDateForOffset(1) — added 2026-09-17,
//    confirmed real ask: an evening heads-up IN ADDITION TO the existing
//    morning send, not a replacement for it) — see the Deploy note below
//    for the exact UTC expressions and their DST caveat. scheduled() tells
//    the two apart by checking the actual current Eastern hour (its own
//    comment explains why, not by trusting the exact configured cron
//    string). Both runs send a FULL digest independently — raceNotifyKvKey()
//    is scoped per run (runLabel "am"/"eve") specifically so the morning
//    send never comes back empty just because the evening one already
//    covered the same horses; a horse genuinely does appear in both emails
//    when nothing changed overnight, by design. Each run checks its own
//    date (today for the morning run, tomorrow for the evening one) for
//    every track in ALERT_TRACKS (currently Saratoga and Del Mar; a
//    deliberate subset of job #6's broader ENTRIES_SOURCE_BY_TRACK, which
//    also covers Monmouth and several international/UK tracks the Entries
//    tab supports for manual browsing but that alerts don't need to fire
//    on — confirmed real ask 2026-08-26), dispatched to the same
//    per-source fetcher that route already uses. A horse entered five days
//    out for a Saturday stakes race
//    doesn't email until Saturday morning. For every non-scratched horse
//    whose trainer's last name matches a tracked Stable Tour trainer
//    (readState(), same list job #1 manages) AND that already has at least
//    one matching stable note (notesForHorse(), a direct port of the
//    client's findHorseStableNotes() matching rules, reusing this file's
//    own lastNameKey() for the same forgiving last-name-only trainer match)
//    — a tracked horse with zero notes on file doesn't get included at all,
//    deliberately, since the whole point is surfacing notes at entry time.
//    Every matching horse for a track gets bundled into ONE digest email per
//    track per day (buildStyledEntryDigestEmail()/sendEntryDigestEmail()) —
//    grouped by race number, each horse showing trainer/jockey/post plus
//    every matching note (both manual and auto-imported) — not a separate
//    Resend send per horse the way this originally shipped; that was too
//    noisy in practice (confirmed real complaint 2026-08-26). raceNotifyKvKey()
//    still dedupes per horse+race+run (see its own comment on why "+run" was
//    added) so the same horse never appears twice in the SAME run's digest,
//    TTL'd at 30 days so the keys don't accumulate forever;
//    those dedup keys are only written after the digest send actually
//    succeeds, so a failed Resend call doesn't silently mark horses as
//    already-notified. A no-notes horse is deliberately left un-dedup'd so
//    a note added earlier that same race day, before the day's cron run,
//    still gets caught. One digest per track, never combined — a day with
//    both a matching Saratoga horse and a matching Del Mar horse sends two
//    separate emails. ALERT_TRACKS started as Saratoga + Del Mar only — the
//    user's explicit target list also included Belmont, Keeneland,
//    Churchill, and Santa Anita, added as each became ready rather than all
//    at once (confirmed real ask 2026-08-26). Belmont is in
//    ENTRIES_SOURCE_BY_TRACK/RESULTS_SOURCE_BY_TRACK (2026-09-04), gated by
//    NYRA_TRACK_MEET_WINDOWS so nyra.com/belmont/rdl/race/ can no longer
//    silently serve SARATOGA's live card mislabeled as Belmont while dark
//    (confirmed happening live on 2026-09-04, before this gate existed) —
//    but that gate only prevents wrong data, it isn't the same as fetching
//    and verifying a REAL live Belmont card, which still hasn't happened
//    (meet opens Sept 18, 2026) — Belmont stays OUT of ALERT_TRACKS until
//    then. Keeneland/Churchill/Santa Anita, plus Oaklawn/Gulfstream/
//    Colonial Downs/Kentucky Downs/Ellis Park/Fair Grounds, went straight
//    into ALERT_TRACKS the same day instead (2026-09-04) — they're all on
//    SmartPony now (see SMARTPONY_TRACK_CODE), a real relational
//    database filtered by exact track+date, not a scrape that could
//    silently substitute the wrong card, so Belmont's specific staged-wait
//    reasoning doesn't apply to them. Every run
//    (real cron or
//    manual) records its own outcome via recordEntryAlertsRun(), readable
//    at GET /debug-last-run — which reports the morning and evening runs'
//    last outcomes separately ({ am: {...}, eve: {...} }) since 2026-09-17,
//    so a missing/stale entry on just one of them is diagnosable without
//    the other run's more-recent record masking it. This is the way to
//    confirm each Cron Trigger is actually firing on its own, since
//    "0 emails" alone is ambiguous (it's the expected result on most days
//    once nothing new needs sending, not evidence the schedule itself ran).
//    GET /debug-run-scheduled?mode=evening tests the day-before run
//    on-demand; omit mode (or anything else) for the day-of run.
//
// 17. Horse Racing Nation news (GET /hrn-news) — same idea as job #7's TDN
//    parser (per-article, per-trainer sections with the horse names
//    mentioned), but for real trainer QUOTES specifically, not just any
//    factual trainer mention — see fetchHrnNews()'s own comment for why
//    that distinction matters here and how multi-horse articles get
//    resolved via an embedded field table when one exists. Read-only, no
//    storage, same reasoning as job #7 — the client checks a detected
//    trainer against its own tracked list and files notes; this endpoint
//    never adds a new trainer on its own.
// 18. SmartPony partner quotes (GET /smartpony-quotes) — pulls trainer
//    quotes from a partner site's own Supabase-backed trainer_quotes table
//    (not scraped HTML — a real authenticated API read), already split into
//    one quote per horse/trainer, so there's no proximity-matching to do
//    the way jobs #7/#17 need. Authenticates fresh on every call via
//    Supabase's standard email/password grant (see fetchSmartPonyQuotes()'s
//    own comment for why re-authenticating beats persisting a session
//    token) using SMARTPONY_EMAIL/SMARTPONY_PASSWORD secrets — a real
//    partner login, not a scraped-content credential, so treat those two
//    secrets with the same care as any other account password. Pulls all
//    of SmartPony's own review states (needs_review, auto_matched,
//    verified) — user's explicit call for coverage over only importing
//    their fully human-reviewed queue. Same "client resolves against its
//    own tracked list" reasoning as every other auto-import job here.
//    trainer_name_raw isn't always actually the trainer — confirmed real
//    cases of a horse's jockey or owner being quoted and treated as if
//    they were the trainer. Cross-references SmartPony's own race_entries
//    table (their past-performance data, keyed by matched_horse_id) to
//    find who's actually training that horse; when the quoted person
//    isn't them, the note files under the real trainer with the actual
//    speaker's name kept in the note text instead. Also passes through
//    SmartPony's own sentiment tag per quote for display.
// 19. Daily Racing Form news (GET /drf-news) — same overall shape as job
//    #17's HRN parser (per-article, quote-gated sections; client resolves
//    against its own tracked list, never adds a new trainer), pointed at
//    THREE merged, deduped, round-robined DRF listings instead of a plain
//    listing page: the news sitemap, /news/all-news page 1 (added
//    2026-08-27 to widen coverage past the sitemap's own ~48-hour window),
//    and the Saratoga track hub page (added same day, specifically for
//    deep Saratoga-only coverage — 70+ articles spanning the whole meet in
//    one fetch, by far the richest of the three). DRF is fully free/
//    unauthenticated (confirmed via each article's own JSON-LD) but never
//    marks up a horse's name in prose the way TDN/HRN do, so horse
//    identification here comes from each article's <meta name="keywords">
//    tag instead of paragraph-proximity or an entries table — see
//    extractDrfSections()'s own comments for the full reasoning, including
//    a real per-paragraph speaker-attribution fix and a global horse-
//    ownership map added 2026-08-27 after scanning the Saratoga source's
//    full backlog surfaced several genuine multi-person misattributions
//    (a rival horse praised by name read as the quoted trainer's own; a
//    trainer's quote mentioning a jockey by name credited the jockey
//    instead). Two known remaining gaps: DRF_KEYWORD_TRACK_NAMES and
//    DRF_RACE_NAME_SUFFIXES/DRF_BARE_RACE_NAMES are all necessarily
//    incomplete, so an untracked track or race name occasionally still
//    reads as a horse.
// 20. NYRA News (GET /nyra-news?track=saratoga|belmont) — NYRA's own press
//    releases (nyra.com/{track}/news/), first-party rather than third-party
//    coverage like #7/#17/#19. Plain static HTML, no auth, no robots.txt
//    restriction. Saratoga-only when this shipped; Belmont added
//    2026-09-18 (confirmed real ask) once the same listing/article markup
//    was verified to serve nyra.com/belmont/news/ identically — one parser
//    for every NYRA track, ?track= just picks the URL. The real wrinkle: a
//    single "Stakes Advance" preview routinely profiles 3+ horses, each
//    introduced as "OWNER's HORSE NAME [post N, Jockey]" in prose with no
//    inline horse link and no <meta keywords> tag to lean on (unlike
//    HRN/DRF). Rewritten 2026-09-25 (extraction overhaul, see the "NYRA
//    News quote extraction" section's own comment): an audit harness
//    (automation/nyra-harness/, local only) measured the old bracket +
//    headline approach at 7.8% of horse-specific quotes with 19 filed under
//    the wrong horse; the new extractor builds a per-article registry of
//    people (trainers, assistants, jockeys — incl. NYRA_KNOWN_JOCKEYS) and
//    horses (brackets, "-trained", pedigree lines, subheadings, the stored
//    notes' own horse names) plus who-trains/rides-what links, reads the
//    whole article, and files a quote only when it can pin it to one horse
//    (98% on the labeled test set, 0 wrong horses). Also runs SERVER-SIDE
//    now: runNyraNewsImport() on its own Cron Trigger (7am + 3pm Eastern,
//    last 4 weeks of articles, see its own comment), plus GET
//    /debug-run-nyra-import and GET /debug-nyra-untracked; the browser's
//    autoImportNyraNews() still calls this route as a fallback until the
//    server job is confirmed live. stripNyraPossessivePrefix()
//    handles both "'s "/"’s " and the bare plural "' "/"’ " an owner name
//    can end in; stripNyraBreedingDescriptor() then strips a breeding
//    descriptor ("Kentucky homebred", "New York-bred") that can sit between
//    the owner and the actual horse. NYRA_RETIRED_HORSE_SIGNAL_RE (added
//    2026-09-18, confirmed real need) skips retirement/legacy pieces —
//    NYRA's news mixes those in with active-race coverage (e.g. a horse's
//    retirement-farm homecoming, or a 20-years-later retrospective) — both
//    at the article-title level (before fetching the body) and again
//    per-paragraph inside extractNyraSections(), for a retired-horse aside
//    inside an otherwise-current piece.
// 21. Stable Tour note dedupe (Cron Trigger -> scheduled(), plus manual GET
//    /debug-dedupe-notes) — deletes exact-duplicate notes (same trainer,
//    same horse, byte-identical text after whitespace normalization),
//    keeping the earliest by capturedAt. Runs once a day on the 13:30 UTC
//    slot of SIDE_JOBS_CRON's Cron Trigger (moved off job #16's own
//    2026-10-02 — see that cron's own comment). Deliberately narrow: a live audit
//    (2026-09-03) found 227 true duplicates from articles getting
//    re-imported a few days apart, but ALSO found that "same trainer+horse
//    +source link" is NOT a safe duplicate signal — every one of 39 such
//    groups whose text differed turned out to be two genuinely different
//    quotes from the same article (e.g. trainer and jockey both quoted
//    about the same horse), which this intentionally leaves alone.
// 22. Race Recaps (POST /raceday/recap) — attaches free-text race-recap
//    prose to one race of an already-archived race day (the Race Recaps
//    page's own "+ Add/Edit Recap" button), and maintains a horse->recap
//    reverse index (keyed off that race's real finish order, not the
//    morning entries list) so job #16's entry-alert email can surface a
//    horse's full recorded race recap whenever it's entered again — a
//    trigger independent of tracked-trainer status or regular notes; a
//    horse can appear in the digest purely because it has a recap on file.
//    The index is per-track at rest (one racerecap-index:{track} KV key
//    per track, written by whichever track's raceday record the recap was
//    attached to), but read CROSS-track (readAllRecapIndexes(), added
//    2026-09-18) — a horse's recap follows the horse, not the track it
//    happened at, so a Saratoga recap still surfaces in a Belmont or
//    Keeneland entry-alert email once that horse is entered there next.
// 23. Race Recap Doc re-sync (POST /raceday/recap/resync) — re-pulls ONE
//    date's recaps straight from the shared Google Doc the user writes them
//    in by hand, so an edit made there after the original import doesn't
//    require a manual re-backfill. Scoped to exactly the requested date; see
//    resyncRaceRecapsFromDoc()'s own comment for the parsing details and its
//    "never clears on empty match" safety rule. Also pulls that date's
//    whole-card "Full Card Recap:" writeup (record.fullCardRecap, manual
//    set/clear at POST /raceday/fullcard) in the same read-modify-write.
// 24. BloodHorse News (Cron Trigger -> scheduled(), on SIDE_JOBS_CRON's
//    twice-daily slot since 2026-10-02 — see that cron's own comment —
//    plus manual GET /debug-run-bloodhorse) — see runBloodHorseImport()'s
//    own comment for the full design. Unlike jobs #7/#17/#19/#20, this one
//    is entirely server-side: fetches BLOODHORSE_FEED_URL, matches quoted
//    trainers against the tracked list itself (resolveTrackedTrainer()),
//    and writes notes directly — no client polling, no localStorage dedup.
//    Deliberate reaction to a real incident (2026-09-18): every prior
//    auto-import job depends on a browser's localStorage to know what it's
//    already processed, so opening the app on a device that had never run
//    those polls replayed the ENTIRE import history from scratch. This job
//    can't have that failure mode — its dedup (bloodhorseSeenKvKey(), one
//    KV flag per article ID) lives in the Worker, not the browser.
// 25. TDN Main Feed (Cron Trigger -> scheduled(), on SIDE_JOBS_CRON's
//    twice-daily slot since 2026-10-02 — see that cron's own comment —
//    plus manual GET /debug-run-tdn-main) — see runTdnMainImport()'s own
//    comment for the full design. Same fully-server-side shape as job #24
//    (KV dedup, no client/localStorage involvement), widening job #7's TDN
//    coverage beyond just the Saratoga Notebook tag feed to TDN's general
//    news feed — reuses extractGenericQuoteSections() (shared with job #24,
//    renamed from its original BloodHorse-only name once a second source
//    needed the same quote-attribution logic) rather than job #7's own
//    Notebook-specific parser, which doesn't fit general news articles.
// Deploy: paste into the dashboard's Workers editor -> Deploy. Requires a KV
// namespace bound as STABLE_KV (Worker settings -> Bindings -> KV Namespace)
// for jobs #1, #3, #5, #9, #15, #16, #21, #22, #24, and #25 to work — jobs
// #2, #4, #6, #7, #8, #10, #11, #12, #13, #14, #17, #18, and #20
// (fetch-and-parse only, no storage) work without it. Job #8 additionally requires a PIRATE_WEATHER_API_KEY
// secret (Worker settings -> Variables and Secrets -> Add, type "Secret") —
// get a free key at pirateweather.net. Job #16 additionally requires a
// RESEND_API_KEY secret (same Variables and Secrets screen — get a free key
// at resend.com) and TWO Cron Triggers (Worker settings -> Triggers -> Cron
// Triggers -> Add Cron Trigger), both firing the same scheduled() handler —
// it tells them apart itself by checking the actual current Eastern hour
// (see scheduled()'s own comment), so which literal cron string is
// configured for which trigger doesn't matter as long as one lands in the
// morning and one in the afternoon/evening:
//   - Morning (day-of card): "0 12 * * *" — 8am Eastern while EDT/daylight
//     time is in effect (roughly mid-March to early November). Eastern
//     falls back to EST (UTC-5) the rest of the year, which shifts that
//     same tick to 7am local — change it to "0 13 * * *" then, and back
//     again in spring.
//   - Evening (day-before card, added 2026-09-17): "0 20 * * *" — 4pm
//     Eastern during EDT; shifts to "0 21 * * *" for EST, same seasonal
//     swap as the morning one.
// Neither of these can be expressed DST-aware in code since there's no
// wrangler.toml here — both have to be added/changed by hand in the
// dashboard, twice a year. Job #18 additionally requires SMARTPONY_EMAIL and
// SMARTPONY_PASSWORD secrets (same Variables and Secrets screen) — the
// partner login credentials for smartpony.ai. Job #20's server-side import
// needs a THIRD Cron Trigger, "0 11,12,19,20 * * *" (NYRA_NEWS_CRON — the
// expression must match exactly, scheduled() dispatches on it). It fires at
// both the EDT and EST UTC hours for 7am/3pm Eastern and only does work when
// it actually is 7am or 3pm Eastern, so unlike the two above it never needs
// a DST edit.
// A FOURTH Cron Trigger, "0,30 13,21 * * *" (SIDE_JOBS_CRON — the expression
// must match exactly, scheduled() dispatches on it), was added 2026-10-02 to
// carry every import/maintenance job that used to piggyback on the morning/
// evening entry-alert trigger above (jobs #15/#21/#24/#25/#28-31) — see
// SIDE_JOBS_CRON's own comment for why (the entry-alert emails were
// silently sending 0 on days those jobs' combined subrequests exceeded
// Cloudflare's per-invocation cap). Fixed UTC times, no DST edit needed —
// runSideJobs() dispatches on event.scheduledTime's own minute/hour, not
// the literal cron string. DEPLOY ORDER MATTERS: paste and deploy this file
// FIRST, then add this fourth trigger — adding the trigger before the code
// that recognizes it is live would make the OLD scheduled() handler treat
// it as an entry-alert fire and send extra digests.
// 2026-10-07: SmartPony, then BloodHorse, both briefly hit "Too many
// subrequests" sharing this trigger's batch (free-plan subrequest cap, now
// moot — see SIDE_JOBS_CRON's own comment for the full story). Several
// temporary Cron Trigger splits were tried and reverted that day; none of
// them stuck. As of 2026-10-09 (Workers Paid) this Worker is back to just
// FOUR Cron Triggers total: entry-alerts AM, entry-alerts PM, NYRA News,
// and this one (SIDE_JOBS_CRON) — a 5th exists as spare capacity if a
// genuinely new job needs its own isolation later (the 5-per-Worker cap
// is unchanged by the plan upgrade — see SIDE_JOBS_CRON's own comment).
// -----------------------------------------------------------------------

const FEED_URL = "https://thisishorseracing.com/category/fasig-tipton-stable-tour/feed/";
// Per-track config, not a single hardcoded URL — adding another NYRA track
// is one map entry, not a rebuild. Belmont added 2026-09-19, confirmed
// directly (not assumed): its page's markup is byte-for-byte identical in
// structure to Saratoga's (same <h2>YYYY</h2>/<h3 class="text-sm">/
// "Track Condition:"/"Weather:"/"Temperature:"/"Wind:" labels and <p>
// analysis wrapper), so parseNyraTrackTrends() below needed no changes at
// all — real content confirmed too (opening day, Sept 18, already has a
// real write-up on file). Don't add another track here until its markup
// has been checked too (same rule as every other scrape in this file).
const NYRA_TRENDS_URL_BY_TRACK = {
  saratoga: "https://www.nyra.com/saratoga/racing/track-trends/",
  belmont: "https://www.nyra.com/belmont/racing/track-trends/",
};
// Same one-entry-per-verified-track rule as NYRA_TRENDS_URL_BY_TRACK above.
// Belmont's file exists at this same path (BELscratch.html) — added now
// even though it was a frozen 2023 snapshot when last checked, since that
// turns out to be useful rather than a blocker: its cardDate will never
// match today's date while it's off-season, which is exactly the signal
// the client uses to show "not racing today" instead of a stale or
// misleadingly-official read. Once Belmont's meet is actually live, the
// same endpoint starts returning real same-day data automatically.
const NYRA_SCRATCHES_CODE_BY_TRACK = { saratoga: "SAR", belmont: "BEL" };
// Job #9's TurfTrax path (York) — separate maps from TURFTRAX_STREAM_URL/
// TURFTRAX_REFERER above since those are Ascot's own weather-sensor feed
// (job #12, a different content shape); same one-entry-per-verified-track
// rule as every other map in this file.
// Ascot/Newmarket both verified directly the same way York was (their own
// going-report pages embed this exact stream). Epsom Downs' internal track
// id is "epsomdowns" but TurfTrax's own URL slug for it is just "epsom" —
// confirmed directly (a request against ".../stream/epsomdowns.html" 404s,
// ".../stream/epsom.html" doesn't) — so the map's key is our id, the value
// is TurfTrax's real slug, same as everywhere else this file translates
// between our ids and an upstream's own naming.
const TURFTRAX_GOING_STREAM_URL_BY_TRACK = {
  york: "https://its.turftrax.co.uk/visualiser/stream/york.html",
  ascot: "https://its.turftrax.co.uk/visualiser/stream/ascot.html",
  newmarket: "https://its.turftrax.co.uk/visualiser/stream/newmarket.html",
  epsomdowns: "https://its.turftrax.co.uk/visualiser/stream/epsom.html",
};
const TURFTRAX_GOING_REFERER_BY_TRACK = {
  york: "https://its.turftrax.co.uk/visualiser/york/",
  ascot: "https://its.turftrax.co.uk/visualiser/ascot/",
  newmarket: "https://its.turftrax.co.uk/visualiser/newmarket/",
  epsomdowns: "https://its.turftrax.co.uk/visualiser/epsom/",
};
const TURFTRAX_GOING_COURSE_LABEL_BY_TRACK = { york: "York", ascot: "Ascot", newmarket: "Newmarket", epsomdowns: "Epsom Downs" };
// Job #10 — same one-entry-per-verified-track rule as every other map here.
const DMTC_PP_STATS_URL_BY_TRACK = { delmar: "https://www.dmtc.com/handicapping/pp-stats" };
// Lock this to the dashboard's real origin once it has one; "*" is fine
// while testing but defeats the point of CORS as an access control.
const ALLOWED_ORIGIN = "*";
// Raised across every per-run article cap in this file 2026-11-13 (user's
// explicit call: these should catch EVERY quote, not a conservative slice)
// — all of the original numbers were sized around the free-plan 50-
// subrequest-per-invocation ceiling (see each job's own old comment: "well
// within a Worker's subrequest budget" etc.), which stopped being the real
// constraint once this account moved to Workers Paid 2026-10-09 (10,000
// subrequests/invocation — see project_workers_paid_upgrade memory). A
// twice-daily cron with a small per-run cap silently drops anything past
// that cap with no drain cursor to catch up later (unlike SmartPony's own
// job, which does have one) — confirmed real 2026-11-13: that's exactly
// why TDN Notebook, BloodHorse, and TDN Main all ran "ok" every single
// time but still produced almost nothing, long before the separate
// Saratoga-tag bug was found. Still well inside the new subrequest ceiling
// even at these much higher numbers (a few hundred fetches/run, tops).
const MAX_ARTICLES_PER_RUN = 40; // was 8
// DRF specifically gets a higher cap (job #19) since it now merges THREE
// listing sources (the news sitemap, /news/all-news page 1, and the
// Saratoga track hub page — see each URL constant's own comment),
// round-robined one-from-each rather than concatenated.
const DRF_MAX_ARTICLES_PER_RUN = 60; // was 36
// NYRA News (job #20) also gets its own higher cap, same reasoning as DRF
// above — confirmed real gap: on a single busy stakes day (e.g. Travers
// day) NYRA can publish 6+ press releases, easily blowing past a small
// per-run cap between one poll and the next and permanently skipping real
// post-race recaps (including the Travers winner itself, confirmed missing
// 2026-08-30) since nothing re-checks articles that fall off the bottom of
// a fetch once a newer batch pushes them out of the top N.
const NYRA_NEWS_MAX_ARTICLES_PER_RUN = 40; // was 20
// A UA that identifies itself as a bot gets a flat 403 from this site's WAF
// on individual article pages (confirmed directly: identical request,
// bot-labeled UA -> 403, a real browser's UA -> 200) — the feed endpoint
// itself didn't seem to care, but using a real UA everywhere here anyway
// rather than relying on that being a permanent distinction.
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// api.weather.gov documents a descriptive User-Agent (app name + contact) as
// required, not optional — and this is the one call in this file a browser
// could never make directly, since fetch() is spec-forbidden from setting
// its own User-Agent header. That's the actual reason job #11 goes through
// this Worker at all, not just convention.
const NWS_USER_AGENT = "GiddyUpBetsCommandCenter/1.0 (https://jvilla10214.github.io/GiddyUpBets-command-center/; contact: jvilla10214@gmail.com)";
// Job #16 — entry-alert email recipients/sender. Not secrets (an email
// address isn't sensitive the way an API key is), so these are plain
// constants here rather than env bindings — edit and redeploy to change
// them. An array (Resend's API accepts `to` as one) even though there's
// currently one recipient, so adding another later is a one-line edit.
// RESEND_FROM_EMAIL defaults to Resend's own onboarding sender, which only
// works for low-volume/testing use — swap it for a verified sending
// domain's address once one exists (see the Deploy note above).
//
// Back down to one recipient — confirmed real that Resend's shared
// onboarding@resend.dev sender 403s on any recipient besides the account's
// own verified address until a real domain is verified on Resend. Rather
// than wait on that, the user set up Gmail filters on jvilla10214@gmail.com
// forwarding entry-alert mail (From: onboarding@resend.dev) on to
// mark@giddyupbets.com and cdilo191@gmail.com — so fan-out happens on
// Gmail's side instead of Resend's. If a verified sending domain gets set
// up later, this can go back to listing all three directly.
const NOTIFY_EMAILS = ["jvilla10214@gmail.com"];
const RESEND_FROM_EMAIL = "GiddyUpBets Alerts <onboarding@resend.dev>";

// Job #12 — the visualiser page itself fetches this same URL client-side on
// a timer; the Referer is what its "Unlicensed Direct Access" check is
// actually gating on (confirmed directly: identical request with vs.
// without this header is the difference between a rejection payload and
// real data), not IP or User-Agent.
const TURFTRAX_STREAM_URL = "https://its.turftrax.co.uk/visualiser/stream/ascot.html";
const TURFTRAX_REFERER = "https://its.turftrax.co.uk/visualiser/ascot/";

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, env, ctx);
    } catch (err) {
      // Surface the real failure as JSON instead of Cloudflare's opaque
      // "error code: 1101" page, which gives no clue what actually broke.
      return json({ error: `Unhandled: ${err.message}`, stack: String(err.stack || "").slice(0, 500) }, 500);
    }
  },
  // Job #16's actual Cron Trigger entry point — see /debug-run-scheduled for
  // the on-demand equivalent used to test this without waiting on the
  // schedule.
  async scheduled(event, env, ctx) {
    // NYRA News (job #20) has its own Cron Trigger so it never shares this
    // invocation's subrequest budget with the entry alerts below — return
    // before any of that code runs. It fires at both the EDT and EST UTC
    // hours, and only does work when it's actually 7am or 3pm Eastern, so
    // it needs no twice-a-year DST edit. Every other cron expression falls
    // through to the original handler, unchanged.
    if (event.cron === NYRA_NEWS_CRON) {
      if (NYRA_NEWS_RUN_HOURS_ET.includes(nyNowParts().hour)) {
        ctx.waitUntil(
          trackedRun(env, "nyranews", () => runNyraNewsImport(env), "NYRA News import")
        );
      }
      return;
    }
    // Same isolation as NYRA News above, added 2026-10-02 — see
    // SIDE_JOBS_CRON's own comment for why: every import/maintenance job
    // that used to run alongside the entry-alert emails below now runs here
    // instead, on its own Cron Trigger, so a subrequest-heavy news day can
    // never again starve the emails of their own budget.
    if (event.cron === SIDE_JOBS_CRON) {
      runSideJobs(event, env, ctx);
      return;
    }
    // Race Recap auto-sync — own Cron Trigger, own cadence (every 30 min,
    // much more frequent than anything else here). See RECAP_SYNC_CRON's
    // own comment for why it gets a dedicated trigger instead of sharing
    // SIDE_JOBS_CRON's slot.
    if (event.cron === RECAP_SYNC_CRON) {
      ctx.waitUntil(
        trackedRun(env, "recapsync", () => autoResyncRaceRecapsFromDoc(env), "Race Recap auto-sync")
      );
      // Piggybacked here (2026-10-10, user request: "day of draw — whenever
      // the card is drawn, send the email") rather than its own Cron
      // Trigger — this Worker is capped at 5 total regardless of plan tier
      // (see SIDE_JOBS_CRON's own comment), and this trigger already fires
      // every 30 min, which is exactly the cadence "send the moment a
      // card's entries are drawn" needs, instead of waiting for the
      // once-daily 7am check below (ENTRY_ALERTS_DAILY_CRON). Reuses the
      // exact same runLabel ("am") as that 7am day-of check, so the
      // existing per-horse dedup (raceNotifyKvKey) makes whichever one
      // reaches a given horse first the real send and the other a silent
      // no-op — no new dedup logic needed.
      //
      // Confirmed real bug (2026-10-11): running this with no hour guard
      // meant the exact moment the calendar date rolled over to a new day
      // (12:00/12:30am ET), entryAlertDateForOffset(0) started pointing at
      // that new day, and any horse already entered for it (drawn hours or
      // days earlier, already previewed in an "eve" day-before digest the
      // night before) matched as "new" under the "am" dedup namespace for
      // the first time — triggering a real send at literally midnight, not
      // when anything was actually freshly drawn. Guarded to the same
      // waking-hours window NYRA_NEWS_RUN_HOURS_ET-adjacent jobs assume
      // (6am-11pm ET) — a date-rollover match just waits for the window to
      // reopen at 6am instead of firing overnight, and any genuine
      // same-day draw during the day still goes out within 30 minutes.
      if (nyNowParts().hour >= 6 && nyNowParts().hour <= 22) {
        ctx.waitUntil(
          runEntryAlerts(env, "scheduled", { dayOffset: 0, runLabel: "am" }).catch((err) => console.error("Entry alerts: draw-watch run failed", err.message))
        );
      }
      return;
    }
    // Confirmed real bug (2026-08-26): this was `event.waitUntil`, which
    // doesn't exist in the module-worker syntax this file uses — waitUntil
    // lives on `ctx` (the ExecutionContext), not the ScheduledController.
    // Every real Cron Trigger invocation threw "event.waitUntil is not a
    // function" immediately, which is exactly why /debug-last-run never
    // showed a "scheduled" source entry despite the trigger firing on
    // schedule every morning — confirmed via the Cloudflare dashboard's own
    // error logs (Metrics -> Errors) showing the TypeError at 08:00 EDT
    // daily, deployment version with 1 error/day. Recreating the Cron
    // Trigger itself never could have fixed this — the trigger was working,
    // the code calling it was wrong.
    //
    // Redesigned 2026-10-10 per user request, replacing the old ~8am/~4pm
    // pair (two separate Cron Triggers, split by checking the real Eastern
    // hour against a 14:00 cutoff): now ONE daily trigger at 7am ET runs
    // BOTH the day-of and day-before checks together — "7am day of" and
    // "7am day before" are the same fire, not two. The third piece of the
    // new request, "day of draw — whenever the card is drawn, send
    // immediately," is handled separately up in the RECAP_SYNC_CRON branch
    // above (piggybacked on its existing 30-min cadence, same runLabel
    // "am", so dedup makes this 7am day-of check mostly a no-op safety net
    // once the frequent check has already caught a same-day draw). Same
    // dual-UTC-hour DST-safe pattern as NYRA_NEWS_CRON: the dashboard
    // trigger covers both 11:00 and 12:00 UTC (7am EDT and 7am EST), and
    // the ET-hour check below filters out whichever of those is the
    // "wrong" one for the current season — no twice-yearly manual edit
    // needed, unlike the trigger this replaces (see the
    // dst-cron-reminder-fall-2026 scheduled task, retired along with this
    // change).
    if (event.cron === ENTRY_ALERTS_DAILY_CRON) {
      if (nyNowParts().hour === ENTRY_ALERTS_DAILY_RUN_HOUR_ET) {
        ctx.waitUntil(
          runEntryAlerts(env, "scheduled", { dayOffset: 0, runLabel: "am" }).catch((err) => console.error("Entry alerts: scheduled 7am day-of run failed", err.message))
        );
        ctx.waitUntil(
          runEntryAlerts(env, "scheduled", { dayOffset: 1, runLabel: "eve" }).catch((err) => console.error("Entry alerts: scheduled 7am day-before run failed", err.message))
        );
      }
      return;
    }
  },
};

// SIDE_JOBS_CRON's actual dispatch — fires at 13:00, 13:30, 21:00, and 21:30
// UTC. Keyed off event.scheduledTime's own minute/hour (not the literal
// cron string, same DST-safety reasoning as the NYRA News check above) so a
// missed twice-a-year DST edit can't misroute a run.
//
// Account upgraded to Workers Paid 2026-10-09, which raises the per-
// invocation subrequest cap from 50 to 10,000 (confirmed via Cloudflare's
// own changelog) — the combined ~60-100 subrequests across every job below
// is trivial against that now, so the whole split-across-multiple-slots
// redesign from 2026-10-07 (see git history) is no longer needed and has
// been undone: everything's back in one twice-daily batch. IMPORTANT: the
// 5-Cron-Trigger-per-Worker cap itself is UNCHANGED by paid — that's a
// per-Worker platform limit, not a plan tier one (paid raises the
// per-ACCOUNT total to 250, which only helps if you have multiple
// Workers) — don't re-propose "just add another trigger to this Worker"
// without checking there's a free slot first.
function runSideJobs(event, env, ctx) {
  const fireTime = new Date(event.scheduledTime);
  const hour = fireTime.getUTCHours();
  const minute = fireTime.getUTCMinutes();
  if (minute < 30) {
    // Twice daily (13:00 & 21:00) — their own KV dedup makes that safe, and
    // twice-daily freshness is worth it for a news source.
    ctx.waitUntil(
      trackedRun(env, "bloodhorse", () => runBloodHorseImport(env), "BloodHorse import")
    );
    ctx.waitUntil(
      trackedRun(env, "tdnmain", () => runTdnMainImport(env), "TDN main feed import")
    );
    ctx.waitUntil(
      trackedRun(env, "drf", () => runDrfImport(env), "DRF import")
    );
    ctx.waitUntil(
      trackedRun(env, "stabletourfeed", () => runStableTourFeedImport(env), "Stable Tour feed import")
    );
    ctx.waitUntil(
      trackedRun(env, "tdnnotebook", () => runTdnNotebookImport(env), "TDN Saratoga Notebook import")
    );
    ctx.waitUntil(
      trackedRun(env, "hrnnews", () => runHrnNewsImport(env), "Horse Racing Nation import")
    );
    ctx.waitUntil(
      trackedRun(env, "smartpony", () => runSmartPonyImport(env), "SmartPony import")
    );
    ctx.waitUntil(
      trackedRun(env, "skysports", () => runSkySportsImport(env), "Sky Sports Racing import")
    );
    return;
  }
  if (hour === 13) {
    // Only make sense once a day — gated to the 13:30 slot (not also
    // 21:30) so adding the evening slot doesn't silently double their
    // frequency (and KV read/write volume; see the KV write-quota incident
    // this project already had once).
    ctx.waitUntil(
      trackedRun(env, "backfillresults", () => backfillRaceDayResults(env), "Race day results backfill")
    );
    ctx.waitUntil(
      trackedRun(env, "dedupenotes", () => dedupeStableTourNotes(env), "Stable Tour note dedupe")
    );
    ctx.waitUntil(
      trackedRun(env, "trainerangle", () => computeTrainerAngleStats(env), "Trainer angle stats computation")
    );
    return;
  }
  // 21:30 UTC — no work.
}

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    if (url.pathname === "/data" && request.method === "GET") {
      const state = await readState(env);
      return json(state, 200, { "Cache-Control": "no-store" });
    }

    // Cheap "did anything change" check — one small KV read instead of the
    // full trainers+notes+trainerMeta blob. Polled every 5 minutes (and on
    // every tab refocus) by the client's refreshStableDataIfIdle(); a
    // mismatch is what triggers the real GET /data fetch + re-render, so
    // the overwhelming majority of polls (nothing changed since last time)
    // cost a few bytes instead of the full dataset.
    if (url.pathname === "/data/version" && request.method === "GET") {
      const version = (await env.STABLE_KV.get("dataVersion")) || "0";
      return json({ version }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/trainers" && request.method === "POST") {
      // No passphrase gate — this Worker's URL isn't public, only the small
      // team using this site has it, same trust level /biaslog and
      // /weatherlog writes already run at (never gated at all). The
      // passphrase was never real security to begin with (see the Deploy
      // note up top); it was just adding friction for legitimate teammates,
      // confirmed real when a note failed to save for a team member who
      // hadn't separately configured it in their own browser's Setup panel.
      const body = await request.json().catch(() => ({}));
      const name = (body.name || "").trim();
      if (!name) return json({ error: "Missing name" }, 400);
      if (TRAINER_DENYLIST.has(name.toLowerCase())) {
        return json({ error: `"${name}" is a known-fake/duplicate name, not added. See feedback_verify_before_untracking_a_person memory.` }, 400);
      }
      // Provenance tag for the roster UI — who/what added this trainer.
      // Defaults to "manual" so any older caller that doesn't send it (or a
      // future one that forgets to) still gets a sensible value rather than
      // undefined.
      const source = (body.source || "manual").trim();
      const state = await readTrainersAndMeta(env);
      const exists = state.trainers.some(t => t.toLowerCase() === name.toLowerCase());
      if (!exists) {
        state.trainers.push(name);
        state.trainerMeta[name] = { source, addedAt: new Date().toISOString() };
      }
      // Always re-sort and re-save, even on a duplicate — lets re-posting an
      // already-added name (harmless no-op otherwise) double as a one-time
      // way to re-sort the whole existing list after this ordering changed.
      state.trainers.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      if (!exists) await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await bumpDataVersion(env);
      return json({ trainers: state.trainers, trainerMeta: state.trainerMeta }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/trainers/bulk" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const names = Array.isArray(body.names) ? body.names.map(n => (n || "").trim()).filter(Boolean) : [];
      if (!names.length) return json({ error: "Missing names" }, 400);
      const source = (body.source || "manual").trim();
      const state = await readTrainersAndMeta(env);
      let addedAny = false;
      // One KV write for the whole batch instead of one per name — KV write
      // quota is a hard daily cap (free tier: 1,000/day, account-wide), and
      // a 100-name bulk-add used to cost 100+ writes on its own.
      // Confirmed real contributor to that same cap: this used to write
      // `trainers` UNCONDITIONALLY even when every name in the batch already
      // existed (the overwhelmingly common case once a job's caught up) —
      // five auto-import jobs each calling this on every page load AND every
      // 6 hours adds up fast when every single one of those calls is a
      // guaranteed write regardless of whether anything actually changed.
      for (const name of names) {
        const exists = state.trainers.some(t => t.toLowerCase() === name.toLowerCase());
        if (!exists) {
          state.trainers.push(name);
          state.trainerMeta[name] = { source, addedAt: new Date().toISOString() };
          addedAny = true;
        }
      }
      if (addedAny) {
        state.trainers.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
        await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
        await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
        await bumpDataVersion(env);
      }
      return json({ trainers: state.trainers, trainerMeta: state.trainerMeta }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/trainers" && request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      const name = body.name;
      const state = await readState(env);
      const trainers = state.trainers.filter(t => t !== name);
      const notes = state.notes.filter(n => n.trainer !== name); // cascade — no orphaned notes for a removed trainer
      delete state.trainerMeta[name];
      await env.STABLE_KV.put("trainers", JSON.stringify(trainers));
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await bumpDataVersion(env);
      return json({ trainers, notes, trainerMeta: state.trainerMeta }, 200, { "Cache-Control": "no-store" });
    }

    // Jockeys — a fully separate roster from trainers, added 2026-09-20 so
    // real jockey commentary (post-race broadcast interviews, "Jock's Room"
    // style quotes) has somewhere to live as a tracked person instead of
    // getting miscategorized as a trainer (the real bug this replaced — see
    // the Colin Keane cleanup the same day: a real jockey's quotes had been
    // filed under his own name as if he were training the horse). Exact
    // mirror of /trainers POST/DELETE above, same trust level, same shape.
    if (url.pathname === "/jockeys" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const name = (body.name || "").trim();
      if (!name) return json({ error: "Missing name" }, 400);
      const source = (body.source || "manual").trim();
      const state = await readJockeysAndMeta(env);
      const exists = state.jockeys.some(j => j.toLowerCase() === name.toLowerCase());
      if (!exists) {
        state.jockeys.push(name);
        state.jockeyMeta[name] = { source, addedAt: new Date().toISOString() };
      }
      state.jockeys.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
      await env.STABLE_KV.put("jockeys", JSON.stringify(state.jockeys));
      if (!exists) await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
      await bumpDataVersion(env);
      return json({ jockeys: state.jockeys, jockeyMeta: state.jockeyMeta }, 200, { "Cache-Control": "no-store" });
    }

    // Bulk version of POST /jockeys above, added 2026-10-09 for moving
    // jockeys off the trainer roster in one go — same one-write-per-batch
    // reasoning as /trainers/bulk (KV's free-tier 1,000 writes/day cap; the
    // single-name route costs 3 writes per jockey). Body: { names, source }.
    if (url.pathname === "/jockeys/bulk" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const names = Array.isArray(body.names) ? body.names.map((n) => (n || "").trim()).filter(Boolean) : [];
      if (!names.length) return json({ error: "Missing names" }, 400);
      const source = (body.source || "manual").trim();
      const state = await readJockeysAndMeta(env);
      let added = 0;
      for (const name of names) {
        if (state.jockeys.some((j) => j.toLowerCase() === name.toLowerCase())) continue;
        state.jockeys.push(name);
        state.jockeyMeta[name] = { source, addedAt: new Date().toISOString() };
        added++;
      }
      if (added) {
        state.jockeys.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
        await env.STABLE_KV.put("jockeys", JSON.stringify(state.jockeys));
        await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
        await bumpDataVersion(env);
      }
      return json({ added, jockeys: state.jockeys, jockeyMeta: state.jockeyMeta }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/jockeys" && request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      const name = body.name;
      const state = await readState(env);
      const jockeys = state.jockeys.filter(j => j !== name);
      const notes = state.notes.filter(n => n.jockey !== name); // cascade — no orphaned notes for a removed jockey
      delete state.jockeyMeta[name];
      await env.STABLE_KV.put("jockeys", JSON.stringify(jockeys));
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
      await bumpDataVersion(env);
      return json({ jockeys, notes, jockeyMeta: state.jockeyMeta }, 200, { "Cache-Control": "no-store" });
    }

    // Same cascade as /trainers DELETE above, one KV write for the whole
    // batch instead of one per name — added specifically to undo the
    // SmartPony auto-add flood (see autoImportSmartPonyQuotes()'s own
    // comment) in one call instead of hundreds, but kept general since any
    // future bulk trainer cleanup needs exactly this same primitive.
    if (url.pathname === "/trainers/bulk-delete" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const names = new Set(Array.isArray(body.names) ? body.names : []);
      if (!names.size) return json({ error: "Missing names" }, 400);
      const state = await readState(env);
      const trainers = state.trainers.filter(t => !names.has(t));
      const notes = state.notes.filter(n => !names.has(n.trainer));
      for (const name of names) delete state.trainerMeta[name];
      await env.STABLE_KV.put("trainers", JSON.stringify(trainers));
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await bumpDataVersion(env);
      return json({
        removedTrainers: state.trainers.length - trainers.length,
        removedNotes: state.notes.length - notes.length,
        trainers,
      }, 200, { "Cache-Control": "no-store" });
    }

    // Merges two tracked-trainer entries that are really the same person
    // under a different spelling — confirmed real and recurring: SmartPony's
    // own trainer_name_raw/trainer_name fields sometimes spell a first name
    // differently (a nickname, an extra middle initial) than this app's
    // already-tracked spelling, and resolveTrackedTrainer()'s strict
    // same-first-name-token match correctly refuses to guess they're the
    // same person — which is the right call for MATCHING an incoming quote,
    // but leaves a genuine duplicate sitting in the tracked list once
    // SmartPony's own auto-add path creates one (e.g. "Whit Beckman" next to
    // a freshly-added "D Whitworth Beckman"). Reassigns every note from
    // `from` to `to`, then removes `from` entirely — a person decision this
    // app deliberately never makes on its own, hence its own dedicated route
    // rather than folding it into the auto-import path.
    if (url.pathname === "/trainers/merge" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const from = (body.from || "").trim();
      const to = (body.to || "").trim();
      if (!from || !to || from === to) return json({ error: "Need distinct from/to names" }, 400);
      const state = await readState(env);
      if (!state.trainers.includes(from)) return json({ error: `Trainer not found: ${from}` }, 404);
      if (!state.trainers.includes(to)) return json({ error: `Trainer not found: ${to}` }, 404);
      let reassigned = 0;
      for (const n of state.notes) {
        if (n.trainer === from) {
          n.trainer = to;
          reassigned++;
        }
      }
      const trainers = state.trainers.filter(t => t !== from);
      delete state.trainerMeta[from];
      await env.STABLE_KV.put("trainers", JSON.stringify(trainers));
      await env.STABLE_KV.put("notes", JSON.stringify(state.notes));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await bumpDataVersion(env);
      return json({ reassigned, trainers }, 200, { "Cache-Control": "no-store" });
    }

    // One-time cleanup for a real data-quality bug confirmed 2026-10-11:
    // the exact same string can end up repeated multiple times in the
    // `trainers` array — "Wesley Ward" had 9 copies, almost certainly from
    // several of that day's rapid-fire auto-track/cleanup KV writes each
    // reading a slightly-stale array before another one's write landed
    // (the same read-modify-write race already seen elsewhere today).
    // Harmless for matching (resolveTracked still works fine against any
    // one copy), just redundant bytes — this is pure hygiene, safe to
    // re-run any time. Exact-string dedupe only (case/spelling variants
    // are a /trainers/merge decision, not an automatic one).
    if (url.pathname === "/debug-dedupe-trainers" && request.method === "GET") {
      const state = await readTrainersAndMeta(env);
      const seen = new Set();
      const deduped = [];
      const removedCounts = {};
      for (const t of state.trainers) {
        if (seen.has(t)) {
          removedCounts[t] = (removedCounts[t] || 0) + 1;
          continue;
        }
        seen.add(t);
        deduped.push(t);
      }
      const removedTotal = state.trainers.length - deduped.length;
      if (removedTotal) {
        await env.STABLE_KV.put("trainers", JSON.stringify(deduped));
        await bumpDataVersion(env);
      }
      return json({ before: state.trainers.length, after: deduped.length, removedTotal, removedCounts }, 200, { "Cache-Control": "no-store" });
    }

    // Sibling of /trainers/merge above, for the opposite case: a tracked
    // name that ISN'T really identifiable (a bare surname shared by
    // multiple real tracked people — "Cox" could mean Brad, Clive, or Gail
    // Cox — or one with no other evidence at all) rather than a confirmed
    // duplicate of one specific person. Built 2026-10-11 for the post-
    // auto-tracking cleanup pass: user's explicit rule is "the horse is the
    // most important" — so a note whose trainer can't be confidently
    // pinned down gets its trainer field cleared (same shape as a manually
    // added trainer-less note) rather than staying wrongly attributed to a
    // generic bare-surname entry, or guessed into the wrong specific
    // person. The bare/unconfirmed entry is then removed from the tracked
    // list entirely — leaving it in place would let a future unrelated
    // person who happens to share that surname wrongly auto-match it too.
    if (url.pathname === "/trainers/unassign" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const from = (body.from || "").trim();
      if (!from) return json({ error: "Missing from" }, 400);
      const state = await readState(env);
      if (!state.trainers.includes(from)) return json({ error: `Trainer not found: ${from}` }, 404);
      let unassigned = 0;
      for (const n of state.notes) {
        if (n.trainer === from) {
          n.trainer = "";
          unassigned++;
        }
      }
      const trainers = state.trainers.filter(t => t !== from);
      delete state.trainerMeta[from];
      await env.STABLE_KV.put("trainers", JSON.stringify(trainers));
      await env.STABLE_KV.put("notes", JSON.stringify(state.notes));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await bumpDataVersion(env);
      return json({ unassigned, trainers }, 200, { "Cache-Control": "no-store" });
    }

    // Stateless extraction only — no KV write, so no auth gate (matches
    // /drf-news and the other read-only news routes). See job #27's own
    // comment (near extractManualQuoteCandidates()) for why this exists.
    //
    // Two modes: `bodyText` supplied (manual paste — the human already
    // fetched the page in their own browser, so this route touches nothing
    // external) or just `link` (auto-fetch mode, added 2026-09-25 — this
    // route itself fetches the page). Auto-fetch deliberately REFUSES any
    // domain in MANUAL_IMPORT_NO_FETCH_DOMAINS (drf.com specifically,
    // fetch or not, per the user's own explicit "leave DRF alone entirely"
    // instruction during its block/cooldown — see
    // project_drf_server_side_import_blocked memory) rather than trying and
    // failing, so it never adds even one more request to a domain that's
    // asked to be left alone. Any OTHER fetch failure (a genuinely
    // different site blocking us, a dead link, a timeout) falls back the
    // same way — `needsBodyText: true`, not an error — so the client can
    // seamlessly ask for a manual paste instead of just showing a dead end.
    if (url.pathname === "/notes/extract-quotes" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const trainers = await readTrainers(env);
      // Every horse name that's ever appeared on a stored note — the same
      // "known horse" lexicon nyraHorsesInArticle() already uses for the
      // NYRA News extractor (see that function's own comment) — reused here
      // so a manually pasted quote can get its horse guessed from the
      // paragraph's own text, not just the article title. Repeats kept
      // deliberately: nyraLexiconRe()'s one-word-name threshold counts them.
      const knownHorseNames = (await readNotes(env)).map((n) => n.horse).filter(Boolean);
      let bodyText = (body.bodyText || "").trim();
      let pageTitle = (body.title || "").trim();
      const link = (body.link || "").trim();

      if (!bodyText && link) {
        let hostname = "";
        try { hostname = new URL(link).hostname.replace(/^www\./, ""); } catch (err) { /* leave blank, treated as unfetchable below */ }
        if (MANUAL_IMPORT_NO_FETCH_DOMAINS.has(hostname)) {
          return json({ needsBodyText: true, reason: `${hostname} can't be auto-fetched right now — paste the article's text instead.` }, 200, { "Cache-Control": "no-store" });
        }
        try {
          const pageRes = await fetch(link, { headers: { "User-Agent": BROWSER_UA }, cf: { cacheTtl: 3600, cacheEverything: true } });
          if (!pageRes.ok) {
            return json({ needsBodyText: true, reason: `That link returned HTTP ${pageRes.status} — paste the article's text instead.` }, 200, { "Cache-Control": "no-store" });
          }
          const html = await pageRes.text();
          if (!pageTitle) {
            pageTitle = decodeEntities(
              (html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] ||
              (html.match(/<title>([^<]*)<\/title>/) || [])[1] ||
              ""
            ).trim();
          }
          bodyText = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
            .map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim())
            .filter(Boolean)
            .join("\n");
        } catch (err) {
          return json({ needsBodyText: true, reason: "Couldn't fetch that link — paste the article's text instead." }, 200, { "Cache-Control": "no-store" });
        }
      }

      if (!bodyText) return json({ error: "Missing bodyText or a fetchable link" }, 400);
      const candidates = extractManualQuoteCandidates(bodyText, trainers, knownHorseNames);
      const paragraphs = bodyText.split(/\n+/).map((p) => p.trim()).filter(Boolean);
      // Title-based guess still offered as a whole-article fallback — used
      // by the client only for a candidate that didn't get its own
      // per-paragraph horseGuess from extractManualQuoteCandidates above.
      const horseGuess = pageTitle ? guessHorseFromTitleSafely(pageTitle, paragraphs, trainers) : null;
      return json({ candidates, horseGuess }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/notes" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      // See TRAINER_DENYLIST's own comment — rewrites a known-fake trainer
      // string ("Bill Mott" -> "William Mott") or drops it to untracked
      // ("The Little Guys" -> "", same as a manual note with no trainer
      // known yet) before it can ever reach storage, regardless of which
      // write path a caller uses.
      if (body.trainer) body.trainer = sanitizeDenylistedTrainer(body.trainer) || "";
      // Trainer is optional for a manually-added note (not for /notes/bulk,
      // which is auto-import only and always resolves a real trainer first)
      // — confirmed real need: a tip about a horse that hasn't run yet can
      // arrive before its trainer is even known, or the horse changes barns
      // before it does run, and forcing a guess at save time just means the
      // note stops matching once the guess turns out wrong. A trainer-less
      // note instead matches purely on horse name in notesForHorse() below,
      // valid regardless of which barn the horse ends up in.
      if (!body.horse || !body.note) return json({ error: "Missing required fields" }, 400);
      const notes = await readNotes(env);
      // Multiple devices independently auto-importing the same article would
      // otherwise each file a duplicate note — dedupe on (trainer, jockey,
      // horse, link) when a link is present, which auto-imported notes
      // always have. A note has EITHER trainer OR jockey set, never both
      // (see readState()'s own comment), so both fields go in the dedup key
      // even though only one is ever populated on a given note.
      if (body.link) {
        const dup = notes.find(n => n.trainer === body.trainer && n.jockey === body.jockey && n.horse === body.horse && normalizeLinkForDedup(n.link) === normalizeLinkForDedup(body.link));
        if (dup) return json({ note: dup, duplicate: true }, 200, { "Cache-Control": "no-store" });
      }
      const note = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        trainer: body.trainer || "",
        // A jockey-attributed note (real post-race interview quote, e.g.)
        // takes the exact same "no trainer" path notesForHorse() already
        // uses for a manually-added trainer-less note — matches by horse
        // name alone, always shown regardless of who's riding/training
        // today. No separate jockey-matching logic needed for that reason.
        jockey: body.jockey || "",
        horse: body.horse,
        note: body.note,
        date: body.date || "",
        source: body.source || "",
        link: body.link || "",
        autoImported: !!body.autoImported,
        sentiment: body.sentiment || null, // optional — currently only SmartPony (job #18) supplies this
        // Which auto-import pipeline actually pulled this note in, separate
        // from `link`'s own domain — confirmed real need: SmartPony's feed
        // often carries the ORIGINAL article's own link/title (e.g. a real
        // drf.com URL), so the site badge correctly says "drf.com" but
        // nothing showed that SmartPony's own aggregation was what actually
        // surfaced it. Only SmartPony (job #18) sets this today.
        importedVia: body.importedVia || null,
        capturedAt: new Date().toISOString(),
      };
      notes.push(note);
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await bumpDataVersion(env);
      return json({ note }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/notes/bulk" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const items = Array.isArray(body.notes) ? body.notes : [];
      if (!items.length) return json({ error: "Missing notes" }, 400);
      const notes = await readNotes(env);
      const results = [];
      // Confirmed real contributor to the account-wide 1,000-write/day KV
      // cap: this used to write `notes` UNCONDITIONALLY even when every item
      // in the batch turned out to already exist — which, once a job is
      // caught up, is the normal outcome on most polls. Five auto-import
      // jobs each hitting this on every page load AND every 6 hours means
      // that used to be a guaranteed write per job per poll regardless of
      // whether anything new actually showed up. Only writes if at least one
      // note in the batch was genuinely new.
      let addedAny = false;
      for (const item of items) {
        // A batch item needs EITHER a trainer OR a jockey — same "no
        // guessing" gate as before, just widened 2026-09-20 so a jockey-
        // attributed auto-import (real post-race interview quotes) isn't
        // silently dropped by a check written before jockeys existed here.
        if (item.trainer) item.trainer = sanitizeDenylistedTrainer(item.trainer) || "";
        if ((!item.trainer && !item.jockey) || !item.horse || !item.note) continue;
        if (item.link) {
          const dup = notes.find(n => n.trainer === item.trainer && n.jockey === item.jockey && n.horse === item.horse && normalizeLinkForDedup(n.link) === normalizeLinkForDedup(item.link));
          if (dup) { results.push({ note: dup, duplicate: true }); continue; }
        }
        const note = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          trainer: item.trainer || "",
          jockey: item.jockey || "",
          horse: item.horse,
          note: item.note,
          date: item.date || "",
          source: item.source || "",
          link: item.link || "",
          autoImported: !!item.autoImported,
          sentiment: item.sentiment || null, // optional — currently only SmartPony (job #18) supplies this
          importedVia: item.importedVia || null, // see /notes POST's own comment above
          capturedAt: new Date().toISOString(),
        };
        notes.push(note);
        results.push({ note });
        addedAny = true;
      }
      if (addedAny) {
        await env.STABLE_KV.put("notes", JSON.stringify(notes)); // one write for the whole batch
        await bumpDataVersion(env);
      }
      return json({ results }, 200, { "Cache-Control": "no-store" });
    }

    // One read-modify-write for a whole batch of note deletes/edits at
    // once — same reasoning as /notes/bulk's own comment above: many rapid
    // individual DELETE/PATCH calls race against each other under this
    // store's KV read-modify-write behavior (confirmed real, worse than
    // documented elsewhere in this file — see the podcast-pipeline memory
    // on POST *and* DELETE both being affected), silently losing some.
    // Built for the 2026-09-18 full-database accuracy/duplicate audit;
    // reusable for any future large cleanup pass rather than a one-off.
    // No passphrase gate (removed file-wide 2026-10-07, see the header
    // comment) — this is a bulk data-editing tool, not something the client
    // app calls, so it's reached by URL + admin knowledge, not an auth
    // check. Body: { deleteIds: string[], patches: [{ id, source?,
    // note?, trainer?, horse?, date? }] }. deleteIds are removed FIRST,
    // then patches are applied to whatever's left — so patching an id
    // that's also in deleteIds is a no-op (already gone), never an error.
    if (url.pathname === "/notes/bulk-cleanup" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const deleteIds = new Set(Array.isArray(body.deleteIds) ? body.deleteIds : []);
      const patches = Array.isArray(body.patches) ? body.patches : [];
      let notes = await readNotes(env);
      const beforeCount = notes.length;
      notes = notes.filter((n) => !deleteIds.has(n.id));
      let patched = 0;
      for (const p of patches) {
        const note = notes.find((n) => n.id === p.id);
        if (!note) continue;
        if (typeof p.source === "string") note.source = p.source;
        if (typeof p.note === "string") note.note = p.note;
        if (typeof p.trainer === "string") note.trainer = p.trainer;
        if (typeof p.jockey === "string") note.jockey = p.jockey;
        if (typeof p.horse === "string") note.horse = p.horse;
        if (typeof p.date === "string") note.date = p.date;
        // Lets the one-off Breeders' Cup digest script (automation/
        // breeders-cup-email/send_bc_preentry_digest.py) mark a note
        // "digested" the same way runEntryAlerts() does for the real daily
        // entry-alert emails, so the "NEW" badge (see ribbon-building code
        // near PODCAST_ANALYST_NAMES) only shows a quote once, ever,
        // regardless of which of the two email paths sent it first.
        if (typeof p.digestedAt === "string") note.digestedAt = p.digestedAt;
        patched++;
      }
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await bumpDataVersion(env);
      return json({ deleted: beforeCount - notes.length, patched, remaining: notes.length }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/notes" && request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      const notes = (await readNotes(env)).filter(n => n.id !== body.id);
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await bumpDataVersion(env);
      return json({ notes }, 200, { "Cache-Control": "no-store" });
    }

    // Lets a wrong horse/trainer/quote get corrected in place instead of a
    // delete-and-recreate round trip — confirmed real need: every auto-
    // import source here is best-effort text extraction (DRF/TDN/HRN/
    // SmartPony), and a misattribution slipping through is a "fix this one
    // note" problem, not a "rebuild the whole pipeline" one. Same no-gate
    // trust level as every other /notes route. `link` was added alongside
    // the original three client-editable fields to fix a batch of manually-
    // pushed notes that carried a broken drf.com/sar_... URL (a scratch-file
    // slug that leaked into the link field) instead of the real
    // drf.com/news/... path — everything else (source, date, autoImported,
    // sentiment, importedVia, capturedAt) still stays as originally captured.
    if (url.pathname === "/notes" && request.method === "PATCH") {
      const body = await request.json().catch(() => ({}));
      if (!body.id) return json({ error: "Missing id" }, 400);
      const notes = await readNotes(env);
      const note = notes.find(n => n.id === body.id);
      if (!note) return json({ error: "Note not found" }, 404);
      if (typeof body.trainer === "string") note.trainer = body.trainer.trim();
      if (typeof body.jockey === "string") note.jockey = body.jockey.trim();
      if (typeof body.horse === "string") note.horse = body.horse.trim();
      if (typeof body.note === "string") note.note = body.note.trim();
      if (typeof body.link === "string") note.link = body.link.trim();
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await bumpDataVersion(env);
      return json({ note }, 200, { "Cache-Control": "no-store" });
    }

    // One-time (and safe to re-run) cleanup for notes that are really the
    // same quote filed twice — confirmed real and split into two distinct
    // causes: (1) the SAME article re-fetched with a "#disqus_thread"
    // anchor or different URL-path casing used to dodge the old exact-
    // string link dedup (now fixed above via normalizeLinkForDedup, so this
    // shouldn't recur going forward, but the copies it already created
    // needed cleaning up) — those are pure re-import noise with nothing
    // extra to say, so the newer copy is just deleted; (2) the identical
    // quote text genuinely reported by a SECOND, different source (e.g. a
    // stable-tour PDF digest and a separate HRN recap both quoting a
    // trainer verbatim) — real, distinct coverage worth keeping a record
    // of, so instead of deleting it the second source is folded into the
    // kept note's new `extraSources` array (rendered client-side as a
    // "+N sources" badge) rather than thrown away. Groups on (trainer,
    // horse, exact note text) and keeps the EARLIEST-captured note in each
    // group as the one survivors merge into.
    if (url.pathname === "/debug-merge-duplicate-notes" && request.method === "GET") {
      const allNotes = await readNotes(env);
      const groups = new Map();
      for (const n of allNotes) {
        const key = `${n.trainer}|${n.horse}|${normalizeNoteTextForDedup(n.note)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(n);
      }
      const toDelete = new Set();
      let mergedWithExtraSource = 0;
      let deletedPureDupes = 0;
      for (const rows of groups.values()) {
        if (rows.length < 2) continue;
        rows.sort((a, b) => (a.capturedAt || "").localeCompare(b.capturedAt || ""));
        const primary = rows[0];
        const seenLinks = new Set([normalizeLinkForDedup(primary.link)]);
        for (const dupe of rows.slice(1)) {
          const normLink = normalizeLinkForDedup(dupe.link);
          if (!seenLinks.has(normLink) && (dupe.source || dupe.link)) {
            if (!primary.extraSources) primary.extraSources = [];
            primary.extraSources.push({ source: dupe.source || "", link: dupe.link || "" });
            seenLinks.add(normLink);
            mergedWithExtraSource++;
          } else {
            deletedPureDupes++;
          }
          toDelete.add(dupe.id);
        }
      }
      const notes = allNotes.filter(n => !toDelete.has(n.id));
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      if (toDelete.size) await bumpDataVersion(env);
      return json({
        groupsWithDuplicates: [...groups.values()].filter(r => r.length > 1).length,
        deletedPureDupes,
        mergedWithExtraSource,
        totalRemoved: toDelete.size,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/weatherlog" && request.method === "GET") {
      const track = (url.searchParams.get("track") || "").trim();
      if (!track) return json({ error: "Missing track" }, 400);
      const entries = await readWeatherLog(env, track);
      return json({ entries }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/weatherlog" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const entry = body.entry;
      if (!track || !entry || !entry.date) return json({ error: "Missing track or entry" }, 400);
      const entries = await readWeatherLog(env, track);
      const filtered = entries.filter(e => e.date !== entry.date);
      filtered.push(entry);
      filtered.sort((a, b) => b.date.localeCompare(a.date));
      await env.STABLE_KV.put(weatherLogKvKey(track), JSON.stringify(filtered));
      return json({ entries: filtered }, 200, { "Cache-Control": "no-store" });
    }

    // One KV write for the whole batch — used only for the one-time,
    // per-browser migration of pre-existing local-only log history into the
    // shared store (see loadWeatherLog() client-side). Existing dated
    // entries win over incoming ones so this can never clobber a value
    // another device already wrote for that date.
    if (url.pathname === "/weatherlog/bulk" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const items = Array.isArray(body.entries) ? body.entries : [];
      if (!track || !items.length) return json({ error: "Missing track or entries" }, 400);
      const entries = await readWeatherLog(env, track);
      for (const item of items) {
        if (!item?.date) continue;
        if (!entries.some(e => e.date === item.date)) entries.push(item);
      }
      entries.sort((a, b) => b.date.localeCompare(a.date));
      await env.STABLE_KV.put(weatherLogKvKey(track), JSON.stringify(entries));
      return json({ entries }, 200, { "Cache-Control": "no-store" });
    }

    // Distinct from /weatherlog/bulk above (which only inserts, existing
    // dates always win — that one is safety-first, built for a one-time
    // local->shared migration). This one overwrites by date, same "replace
    // or append" semantics as /biaslog/bulk — used to backfill/enrich Daily
    // Log history with NYRA Track Trends condition data, which needs to be
    // able to update a date that already has a Command-Center-only entry.
    if (url.pathname === "/weatherlog/bulk-upsert" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const items = Array.isArray(body.entries) ? body.entries : [];
      if (!track || !items.length) return json({ error: "Missing track or entries" }, 400);
      const entries = await readWeatherLog(env, track);
      for (const item of items) {
        if (!item?.date) continue;
        const idx = entries.findIndex(e => e.date === item.date);
        if (idx === -1) entries.push(item);
        else entries[idx] = item;
      }
      entries.sort((a, b) => b.date.localeCompare(a.date));
      await env.STABLE_KV.put(weatherLogKvKey(track), JSON.stringify(entries)); // one write for the whole batch
      return json({ entries }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/weatherlog" && request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const date = body.date;
      if (!track || !date) return json({ error: "Missing track or date" }, 400);
      const entries = (await readWeatherLog(env, track)).filter(e => e.date !== date);
      await env.STABLE_KV.put(weatherLogKvKey(track), JSON.stringify(entries));
      return json({ entries }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/biaslog" && request.method === "GET") {
      const track = (url.searchParams.get("track") || "").trim();
      if (!track) return json({ error: "Missing track" }, 400);
      const entries = await readBiasLog(env, track);
      return json({ entries }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/biaslog" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const entry = body.entry;
      if (!track || !entry || !entry.date) return json({ error: "Missing track or entry" }, 400);
      const entries = await readBiasLog(env, track);
      const filtered = entries.filter(e => e.date !== entry.date);
      filtered.push(entry);
      filtered.sort((a, b) => b.date.localeCompare(a.date));
      await env.STABLE_KV.put(biasLogKvKey(track), JSON.stringify(filtered));
      return json({ entries: filtered }, 200, { "Cache-Control": "no-store" });
    }

    // Unconditional per-item upsert (overwrite by date), unlike weatherlog's
    // bulk route — used both for the one-time local-history migration (seeding
    // an empty store, where "overwrite" and "insert if missing" are the same
    // thing) and for autoImportNyraTrends()'s batched re-scrape updates,
    // which already decided client-side exactly which dates are safe to
    // touch (see its own comment on never overwriting a manual entry).
    if (url.pathname === "/biaslog/bulk" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const items = Array.isArray(body.entries) ? body.entries : [];
      if (!track || !items.length) return json({ error: "Missing track or entries" }, 400);
      const entries = await readBiasLog(env, track);
      for (const item of items) {
        if (!item?.date) continue;
        const idx = entries.findIndex(e => e.date === item.date);
        if (idx === -1) entries.push(item);
        else entries[idx] = item;
      }
      entries.sort((a, b) => b.date.localeCompare(a.date));
      await env.STABLE_KV.put(biasLogKvKey(track), JSON.stringify(entries)); // one write for the whole batch
      return json({ entries }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/biaslog" && request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const date = body.date;
      if (!track || !date) return json({ error: "Missing track or date" }, 400);
      const entries = (await readBiasLog(env, track)).filter(e => e.date !== date);
      await env.STABLE_KV.put(biasLogKvKey(track), JSON.stringify(entries));
      return json({ entries }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/tdn-notebook" && request.method === "GET") {
      let result;
      try {
        result = await fetchTdnNotebook();
      } catch (err) {
        return json({ error: `TDN Notebook fetch failed: ${err.message}` }, 502);
      }
      return json(result, 200, { "Cache-Control": "public, max-age=900" });
    }

    if (url.pathname === "/hrn-news" && request.method === "GET") {
      let result;
      try {
        result = await fetchHrnNews();
      } catch (err) {
        return json({ error: `HRN news fetch failed: ${err.message}` }, 502);
      }
      return json(result, 200, { "Cache-Control": "public, max-age=900" });
    }

    if (url.pathname === "/drf-news" && request.method === "GET") {
      let result;
      try {
        result = await fetchDrfNews();
      } catch (err) {
        return json({ error: `DRF news fetch failed: ${err.message}` }, 502);
      }
      return json(result, 200, { "Cache-Control": "public, max-age=900" });
    }

    if (url.pathname === "/nyra-news" && request.method === "GET") {
      // ?track= added 2026-09-18 alongside Belmont support — defaults to
      // Saratoga (the original, only track this covered before) so any
      // existing caller that doesn't pass one keeps working unchanged.
      const trackParam = url.searchParams.get("track");
      const track = NYRA_NEWS_TRACKS.includes(trackParam) ? trackParam : "saratoga";
      let result;
      try {
        result = await fetchNyraNews(track);
      } catch (err) {
        return json({ error: `NYRA News fetch failed: ${err.message}` }, 502);
      }
      return json(result, 200, { "Cache-Control": "public, max-age=900" });
    }

    if (url.pathname === "/smartpony-quotes" && request.method === "GET") {
      let quotes;
      try {
        quotes = await fetchSmartPonyQuotes(env);
      } catch (err) {
        return json({ error: `SmartPony fetch failed: ${err.message}` }, 502);
      }
      return json({ quotes }, 200, { "Cache-Control": "public, max-age=900" });
    }

    // One-time comprehensive audit — checks EVERY currently tracked
    // trainer's notes against SmartPony's own race_entries data (by horse
    // name, not by quote), not just newly-imported quotes. Built after
    // repeatedly finding pre-existing mis-attributed notes (jockeys,
    // owners, assistants, reporters, duplicate name variants) one at a
    // time via user reports — this checks the whole backlog in one pass.
    // Read-only: reports mismatches, changes nothing itself.
    if (url.pathname === "/smartpony-audit" && request.method === "GET") {
      try {
        const report = await auditNotesAgainstSmartPony(env);
        return json(report, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `SmartPony audit failed: ${err.message}` }, 502);
      }
    }

    // Read-only: every SmartPony quote in the current 120-day window,
    // classified as already-added / still-pending / stuck-on-an-untracked-
    // trainer-or-jockey / filtered-as-misattributed — see
    // auditSmartPonyQuoteBacklog()'s own comment for why the per-run
    // checked/written counts alone can't answer "what's actually waiting."
    if (url.pathname === "/debug-smartpony-backlog" && request.method === "GET") {
      try {
        const report = await auditSmartPonyQuoteBacklog(env);
        return json(report, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `SmartPony backlog audit failed: ${err.message}` }, 502);
      }
    }

    // One-time manual catch-up — see runSmartPonyFullSweep()'s own comment
    // for why this is chunked (a batch per call, own cursor) rather than
    // the whole backlog in one shot. WRITES notes (not read-only). Call
    // repeatedly (`?reset=1` on the first call to restart the pass) until
    // the response's `remaining` is 0. Manual-only, not on any Cron
    // Trigger.
    if (url.pathname === "/debug-smartpony-full-sweep" && request.method === "GET") {
      try {
        const result = await runSmartPonyFullSweep(env, { reset: url.searchParams.get("reset") === "1" });
        await recordPipelineRun(env, "smartponyfullsweep", { ok: true, summary: result });
        return json(result, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `SmartPony full sweep failed: ${err.message}` }, 502);
      }
    }

    if (url.pathname === "/pirate-minutely" && request.method === "GET") {
      const lat = url.searchParams.get("lat");
      const lon = url.searchParams.get("lon");
      if (!lat || !lon) return json({ error: "Missing lat/lon" }, 400);
      if (!env.PIRATE_WEATHER_API_KEY) return json({ error: "Pirate Weather API key not configured" }, 500);
      const apiUrl = `https://api.pirateweather.net/forecast/${env.PIRATE_WEATHER_API_KEY}/${lat},${lon}` +
        `?exclude=currently,hourly,daily,alerts,flags&units=us`;
      let pwRes;
      try {
        pwRes = await fetch(apiUrl, { cf: { cacheTtl: 60, cacheEverything: true } });
      } catch (err) {
        return json({ error: `Pirate Weather fetch failed: ${err.message}` }, 502);
      }
      if (!pwRes.ok) return json({ error: `Pirate Weather returned HTTP ${pwRes.status}` }, 502);
      const pwData = await pwRes.json();
      const minutely = (pwData.minutely?.data || []).map((m) => ({
        time: m.time,
        precipIntensity: m.precipIntensity ?? 0,
        precipProbability: m.precipProbability ?? 0,
        precipType: m.precipType || "none",
      }));
      return json({ generatedAt: new Date().toISOString(), minutely }, 200, { "Cache-Control": "public, max-age=60" });
    }

    if (url.pathname === "/nyra-trends" && request.method === "GET") {
      const track = url.searchParams.get("track") || "saratoga";
      const trendsUrl = NYRA_TRENDS_URL_BY_TRACK[track];
      if (!trendsUrl) return json({ error: "Not supported for this track" }, 400);
      let trendsRes;
      try {
        trendsRes = await fetch(trendsUrl, {
          headers: { "User-Agent": BROWSER_UA },
          cf: { cacheTtl: 3600, cacheEverything: true }, // updates once/day at most
        });
      } catch (err) {
        return json({ error: `NYRA fetch failed: ${err.message}` }, 502);
      }
      if (!trendsRes.ok) return json({ error: `NYRA returned HTTP ${trendsRes.status}` }, 502);
      const html = await trendsRes.text();
      const entries = parseNyraTrackTrends(html);
      return json({ entries }, 200, { "Cache-Control": "public, max-age=3600" });
    }

    if (url.pathname === "/track-conditions" && request.method === "GET") {
      const track = url.searchParams.get("track") || "";
      const date = url.searchParams.get("date") || "";
      const code = NYRA_SCRATCHES_CODE_BY_TRACK[track];
      const turfTraxUrl = TURFTRAX_GOING_STREAM_URL_BY_TRACK[track];
      if (!code && !turfTraxUrl) return json({ error: "Not supported for this track" }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Missing or invalid date (expected YYYY-MM-DD)" }, 400);

      let parsed = { available: false };
      try {
        if (turfTraxUrl) {
          const res = await fetch(turfTraxUrl, {
            headers: { "User-Agent": BROWSER_UA, "Referer": TURFTRAX_GOING_REFERER_BY_TRACK[track], "Accept": "application/json" },
            cf: { cacheTtl: 300, cacheEverything: true },
          });
          if (res.ok) {
            const raw = await res.json();
            if (raw.status === 0 && raw.payload?.content) {
              parsed = parseTurftraxGoingReport(raw.payload, TURFTRAX_GOING_COURSE_LABEL_BY_TRACK[track] || track);
            }
          }
        } else {
          const res = await fetch(`https://tr-cdn.nyra.com/direct/scratches/${code}scratch.html`, {
            headers: { "User-Agent": BROWSER_UA },
            cf: { cacheTtl: 300, cacheEverything: true }, // this source's own cache-control is only 30s, but sub-5-minute freshness isn't needed
          });
          if (res.ok) parsed = parseNyraTrackConditions(await res.text());
        }
      } catch (err) {
        // treat as unavailable — falls through to the KV lookup below
      }

      if (parsed.available && parsed.cardDate) {
        // Persist so this date's conditions survive past the live page
        // rolling over to the next day's card — see job #9's comment. Only
        // written when the value actually changed since last time — this
        // route is polled every 10 minutes per open tab (nominally a GET),
        // and writing unconditionally here was a large, easy-to-miss drain
        // on the daily KV write quota for no benefit most of the time.
        try {
          const key = trackConditionsKvKey(track, parsed.cardDate);
          const serialized = JSON.stringify(parsed);
          const existing = await env.STABLE_KV.get(key);
          if (existing !== serialized) {
            await env.STABLE_KV.put(key, serialized);
          }
        } catch (err) {
          // best-effort — don't fail the request over a cache write
        }
      }

      if (parsed.available && parsed.cardDate === date) {
        return json({ ...parsed, source: "live" }, 200, { "Cache-Control": "public, max-age=60" });
      }

      const cached = env.STABLE_KV ? await env.STABLE_KV.get(trackConditionsKvKey(track, date)) : null;
      if (cached) return json({ ...JSON.parse(cached), source: "cached" }, 200, { "Cache-Control": "public, max-age=300" });

      return json({ available: false }, 200, { "Cache-Control": "public, max-age=60" });
    }

    if (url.pathname === "/entries" && request.method === "GET") {
      const track = url.searchParams.get("track") || "";
      const date = url.searchParams.get("date") || "";
      const source = ENTRIES_SOURCE_BY_TRACK[track];
      if (!source) return json({ error: "Not supported for this track" }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Missing or invalid date (expected YYYY-MM-DD)" }, 400);
      let result;
      try {
        if (source === "nyra") result = await fetchNyraEntriesDay(track, date);
        else if (source === "dmtc") result = await fetchDmtcEntriesDay(date);
        else if (source === "sportinglife") result = await fetchSportingLifeEntriesDay(track, date);
        else if (source === "smartpony") result = await fetchSmartPonyEntriesDay(track, date);
        else result = await fetchMonmouthEntriesDay(date);
      } catch (err) {
        return json({ error: `Entries fetch failed: ${err.message}` }, 502);
      }
      return json(result, 200, { "Cache-Control": "public, max-age=120" });
    }

    if (url.pathname === "/results" && request.method === "GET") {
      const track = url.searchParams.get("track") || "";
      const date = url.searchParams.get("date") || "";
      const resultsSource = RESULTS_SOURCE_BY_TRACK[track];
      if (!resultsSource) return json({ error: "Not supported for this track" }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Missing or invalid date (expected YYYY-MM-DD)" }, 400);
      let result;
      try {
        result = resultsSource === "dmtc" ? await fetchDmtcResultsDay(date)
          : resultsSource === "sportinglife" ? await fetchSportingLifeResultsDay(track, date)
          : resultsSource === "smartpony" ? await fetchSmartPonyResultsDay(track, date)
          : await fetchNyraResultsDay(track, date);
      } catch (err) {
        return json({ error: `Results fetch failed: ${err.message}` }, 502);
      }
      // Short cache — a race can go from not-yet-final to final at any
      // moment during a card, unlike entries/odds which only drift slowly.
      return json(result, 200, { "Cache-Control": "public, max-age=90" });
    }

    // NYRA only (Saratoga/Belmont) — see fetchNyraScratches()'s own comment.
    if (url.pathname === "/nyra-scratches" && request.method === "GET") {
      const track = url.searchParams.get("track") || "";
      const result = await fetchNyraScratches(track);
      return json(result, 200, { "Cache-Control": "public, max-age=60" });
    }

    if (url.pathname === "/changes" && request.method === "GET") {
      const track = url.searchParams.get("track") || "";
      const date = url.searchParams.get("date") || "";
      if (!CHANGES_SOURCE_BY_TRACK[track]) return json({ error: "Not supported for this track" }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Missing or invalid date (expected YYYY-MM-DD)" }, 400);
      let result;
      try {
        result = await fetchDmtcChangesDay(date);
      } catch (err) {
        return json({ error: `Changes fetch failed: ${err.message}` }, 502);
      }
      return json(result, 200, { "Cache-Control": "public, max-age=120" });
    }

    if (url.pathname === "/raceday" && request.method === "GET") {
      const track = (url.searchParams.get("track") || "").trim();
      const date = url.searchParams.get("date") || "";
      if (!track) return json({ error: "Missing track" }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Missing or invalid date (expected YYYY-MM-DD)" }, 400);
      const raw = await env.STABLE_KV.get(racedayKvKey(track, date));
      if (!raw) return json({ available: false, track, date }, 200, { "Cache-Control": "no-store" });
      return json({ available: true, ...JSON.parse(raw) }, 200, { "Cache-Control": "no-store" });
    }

    // Open write, no passphrase — same reasoning as /weatherlog: every field
    // here is scraped entries/results data the client already fetched and
    // is just archiving, not free text a visitor could vandalize with junk.
    // Upserts (overwrites) the one KV entry for that track+date — see
    // racedayKvKey()'s own comment on why this is a single-blob-per-day
    // scheme, not a growing array like weatherlog/biaslog.
    if (url.pathname === "/raceday" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const date = body.date || "";
      if (!track || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Missing track or invalid date" }, 400);
      const entries = Array.isArray(body.entries) ? body.entries : [];
      const results = Array.isArray(body.results) ? body.results : [];
      const key = racedayKvKey(track, date);
      // Called from two independent 5-minute polling loops (post-entries-load
      // and post-results-poll — see index.html's saveRaceDaySnapshot()), so
      // writing unconditionally here meant re-archiving an identical snapshot
      // hundreds of times a day. Only write when entries/results actually
      // changed — capturedAt is excluded from that comparison since it
      // changes on every call and would otherwise defeat the check.
      const existingRaw = await env.STABLE_KV.get(key);
      const existing = existingRaw ? JSON.parse(existingRaw) : null;
      const unchanged = existing
        && JSON.stringify(existing.entries) === JSON.stringify(entries)
        && JSON.stringify(existing.results) === JSON.stringify(results);
      // raceRecaps carried forward explicitly — this route rebuilds the
      // record from scratch on any real entries/results change (the normal
      // 5-minute polling loop), and without this it would silently wipe out
      // any recap text /raceday/recap had already attached to this date,
      // the same clobbering bug already found and fixed twice elsewhere in
      // this file (2026-09-03) for the exact same "rebuild without carrying
      // forward a field this route doesn't itself manage" shape.
      const record = unchanged
        ? existing
        : { track, date, entries, results, capturedAt: new Date().toISOString(), raceRecaps: existing?.raceRecaps };
      if (!unchanged) {
        await env.STABLE_KV.put(key, JSON.stringify(record));
      }
      return json({ available: true, ...record }, 200, { "Cache-Control": "no-store" });
    }

    // Attaches (or clears, with recap: "") a race recap to one race of an
    // already-archived race day, and keeps the horse->recap reverse index
    // (used by runEntryAlerts() to surface a recap when that horse runs
    // back) in sync with it. Open write, no passphrase — same reasoning as
    // /notes: free text a visitor could vandalize, but consistent with how
    // every other content-editing route in this file is already gated (or
    // not) rather than introducing a new, inconsistent bar just for this.
    if (url.pathname === "/raceday/recap" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const date = body.date || "";
      const raceNumber = Number(body.raceNumber);
      const recap = typeof body.recap === "string" ? body.recap.trim() : "";
      if (!track || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !raceNumber) {
        return json({ error: "Missing track, invalid date, or missing raceNumber" }, 400);
      }
      const result = await upsertRaceRecap(env, track, date, raceNumber, recap);
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // One whole-card recap per day (not per race, no horse index — just the
    // "how did the card play overall" writeup the Google Doc puts right
    // under the date header, above the individual R# entries). Manual
    // set/clear counterpart to the auto-pull in resyncRaceRecapsFromDoc();
    // an empty recap clears it. Routes through the same read-modify-write as
    // race recaps (upsertRaceRecapsBulk with an empty recapsByRace) rather
    // than its own KV write, for the same race-condition reason documented
    // on that function.
    if (url.pathname === "/raceday/fullcard" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const date = body.date || "";
      const recap = typeof body.recap === "string" ? body.recap.trim() : "";
      if (!track || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return json({ error: "Missing track or invalid date" }, 400);
      }
      const result = await upsertRaceRecapsBulk(env, track, date, {}, { fullCardRecap: recap });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Bulk variant of the above — every race for one track+date in a single
    // read-modify-write, so an import covering a whole card can't race
    // against itself the way calling /raceday/recap once per race did (see
    // upsertRaceRecapsBulk()'s own comment on the real data loss this
    // caused). Body: { track, date, recaps: { [raceNumber]: recapText } }.
    if (url.pathname === "/raceday/recap/bulk" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const date = body.date || "";
      const recaps = body.recaps && typeof body.recaps === "object" ? body.recaps : null;
      if (!track || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !recaps || !Object.keys(recaps).length) {
        return json({ error: "Missing track, invalid date, or missing recaps" }, 400);
      }
      const result = await upsertRaceRecapsBulk(env, track, date, recaps);
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Re-pulls ONE date's recaps straight from the shared Google Doc — the
    // "↻ Re-sync from Doc" button in Race Recaps. Scoped to exactly the one
    // date requested: the doc's other date sections are never even parsed
    // into a KV write, so an edit sitting in a different section of the doc
    // can't leak into this date's recaps. See resyncRaceRecapsFromDoc()'s own
    // comment for exactly what does/doesn't get overwritten.
    // Open Race Recap sync problems from the last auto-sync run — see
    // recordRecapSyncIssues()'s own comment. Shown on the Race Recaps page.
    if (url.pathname === "/raceday/recap/sync-issues" && request.method === "GET") {
      const stored = JSON.parse((await env.STABLE_KV.get(RECAP_SYNC_ISSUES_KV_KEY)) || "{}");
      return json({ issues: stored.issues || [], updatedAt: stored.updatedAt || null }, 200, { "Cache-Control": "no-store" });
    }
    if (url.pathname === "/raceday/recap/resync" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const track = (body.track || "").trim();
      const date = body.date || "";
      if (!track || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return json({ error: "Missing track or invalid date" }, 400);
      }
      try {
        const result = await resyncRaceRecapsFromDoc(env, track, date);
        return json(result, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Resync failed: ${err.message}` }, 500);
      }
    }

    // Manual trigger for the RECAP_SYNC_CRON job — same reasoning as every
    // other /debug-run-* route, on-demand testing without waiting for cron.
    if (url.pathname === "/debug-run-recap-sync" && request.method === "GET") {
      try {
        const result = await autoResyncRaceRecapsFromDoc(env);
        await recordPipelineRun(env, "recapsync", { ok: true, summary: result });
        return json(result, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Recap auto-sync failed: ${err.message}` }, 500);
      }
    }

    // One-time repair — see reindexAllRaceRecaps()'s own comment. Safe to
    // re-run any time (always rebuilds from scratch off the recap text
    // already stored, never touches the Google Doc or the recap text
    // itself), but only ever needs running once after this deploy.
    if (url.pathname === "/debug-reindex-recaps" && request.method === "GET") {
      try {
        const result = await reindexAllRaceRecaps(env);
        return json(result, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Recap reindex failed: ${err.message}` }, 500);
      }
    }

    // Read by the Stable Tour frontend once at startup (see index.html's
    // stableHorseTrackIndex) to resolve each note's upcoming track/race
    // client-side — see HORSE_UPCOMING_INDEX_KV_KEY's own comment for the
    // index shape, how it's kept fresh (piggybacked on runEntryAlerts, not
    // built here), and why coverage is scoped to ALERT_TRACKS. On demand,
    // without waiting for the next scheduled entry-alerts run:
    // /debug-run-scheduled populates this exactly the same way a real run
    // would.
    if (url.pathname === "/horse-track-index" && request.method === "GET") {
      const raw = await env.STABLE_KV.get(HORSE_UPCOMING_INDEX_KV_KEY);
      return json(raw ? JSON.parse(raw) : {}, 200, { "Cache-Control": "public, max-age=300" });
    }

    // Lists which dates actually have a saved snapshot for this track, newest
    // first, without fetching every day's full entries+results payload just
    // to build a date picker. list() returns keys in lexicographic order,
    // which is also chronological here since the date suffix is fixed-width
    // YYYY-MM-DD — reversed below for newest-first. Capped at 60 (the same
    // ballpark as a typical track's meet length) since this is meant to
    // populate a browsable list, not serve as a full-history export.
    if (url.pathname === "/raceday/dates" && request.method === "GET") {
      const track = (url.searchParams.get("track") || "").trim();
      if (!track) return json({ error: "Missing track" }, 400);
      const prefix = racedayKvKey(track, "0000-00-00").replace("0000-00-00", "");
      const listed = await env.STABLE_KV.list({ prefix });
      const dates = listed.keys
        .map((k) => k.name.slice(prefix.length))
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort()
        .reverse()
        .slice(0, 60);
      return json({ track, dates }, 200, { "Cache-Control": "no-store" });
    }

    // Batch lookup for the class movement indicator: given a card's horse
    // names and its own date, finds each horse's most recent ACTUAL previous
    // start (any track, strictly before that date) in our own Race Day
    // Archive — one archive scan for the whole field, not one scan per
    // horse (see findPreviousStarts()'s own comment for why). A horse never
    // found running in the archive returns null — fresh to OUR data, not
    // necessarily fresh to racing; never asserted as a career-first start
    // (same scoping correction already applied to the trainer-angle-stats
    // idea, see project_handicapping_analytics_ideas_deferred memory).
    if (url.pathname === "/raceday/previous-starts" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const horses = Array.isArray(body.horses) ? body.horses.filter((h) => typeof h === "string" && h.trim()) : [];
      const beforeDate = body.beforeDate || "";
      if (!horses.length || !/^\d{4}-\d{2}-\d{2}$/.test(beforeDate)) {
        return json({ error: "Missing horses[] or invalid beforeDate" }, 400);
      }
      const previousStarts = await findPreviousStarts(env, horses, beforeDate);
      return json({ beforeDate, previousStarts }, 200, { "Cache-Control": "no-store" });
    }

    // Read-only, no auth (same as /raceday GET) — serves the cached blob
    // computeTrainerAngleStats() builds once a day on SIDE_JOBS_CRON
    // (see that function's own comment). Lazily computes it on a cold miss
    // (first deploy, or a fresh KV) so this never just 404s with nothing to
    // show — a real request that happens to land on the empty-cache moment
    // pays the one-time full-archive-scan cost instead of getting an error.
    // Cache-Control is "no-store", NOT a long max-age — real incident found
    // 2026-09-19: an earlier "public, max-age=3600" here let a stale
    // pre-deploy fallback response get stuck in a browser's HTTP cache for
    // up to an hour after the real Worker deploy landed, even though the
    // server itself already had correct data. The client already keeps its
    // own session-level cache (trainerAngleStatsCache in index.html, fetched
    // once per session), so an HTTP-level cache here was redundant on top of
    // that AND is exactly what caused the stale-data bug — matches why
    // every other dynamic route in this file (/raceday, /raceday/dates,
    // /raceday/previous-starts) already uses "no-store" instead.
    if (url.pathname === "/trainer-angle-stats" && request.method === "GET") {
      let raw = await env.STABLE_KV.get(TRAINER_ANGLE_STATS_KV_KEY);
      let stats = raw ? JSON.parse(raw) : null;
      if (!stats) {
        try { stats = await computeTrainerAngleStats(env); }
        catch (err) { return json({ error: `Trainer angle stats computation failed: ${err.message}` }, 500); }
      }
      return json(stats, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for job #16's runEntryAlerts(), gated the same way as
    // every other write route — this sends real email, so it isn't left
    // open. Exists because there's no way to fire a real Cron Trigger
    // on-demand for testing, and doubles as a permanent "run it right now"
    // convenience afterward (same idea as the Daily Log's own "+ Log
    // Today's Snapshot Now" manual-trigger button).
    if (url.pathname === "/debug-run-scheduled" && request.method === "GET") {
      // ?mode=evening added 2026-09-17 to test the new day-before send
      // on-demand without waiting for the real 4pm Eastern trigger.
      // ?dayOffset=N added 2026-10-28 for firing an early send further out
      // than tomorrow (e.g. a Friday/Saturday Breeders' Cup card checked
      // from the Tuesday before) — takes priority over ?mode when present.
      // Still a real send: dedup keys off the real computed date, so this
      // doesn't double-send anything the normal 0/1-day cron later covers.
      const explicitOffset = url.searchParams.get("dayOffset");
      const isEvening = url.searchParams.get("mode") === "evening";
      const alertOptions = explicitOffset !== null
        ? { dayOffset: parseInt(explicitOffset, 10) || 0, runLabel: "manual" }
        : isEvening ? { dayOffset: 1, runLabel: "eve" } : { dayOffset: 0, runLabel: "am" };
      // ?track=belmont (comma-separated for more than one) scopes a manual
      // run to specific tracks instead of the real run's full ALERT_TRACKS
      // sweep — see runEntryAlerts()'s tracksOverride param.
      const trackParam = url.searchParams.get("track");
      if (trackParam) alertOptions.tracksOverride = trackParam.split(",").map((t) => t.trim()).filter(Boolean);
      let result;
      try {
        result = await runEntryAlerts(env, "manual", alertOptions);
      } catch (err) {
        return json({ error: `Entry alerts run failed: ${err.message}` }, 500);
      }
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for job #24's runBloodHorseImport() — same reasoning
    // as /debug-run-scheduled above (also runs on the real SIDE_JOBS_CRON
    // trigger; this is the on-demand equivalent for testing without waiting
    // for the next firing).
    if (url.pathname === "/debug-run-bloodhorse" && request.method === "GET") {
      const result = await runBloodHorseImport(env);
      await recordPipelineRun(env, "bloodhorse", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for job #25's runTdnMainImport() — same reasoning as
    // /debug-run-bloodhorse above.
    if (url.pathname === "/debug-run-tdn-main" && request.method === "GET") {
      const result = await runTdnMainImport(env);
      await recordPipelineRun(env, "tdnmain", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for job #20's runNyraNewsImport() — same reasoning as
    // /debug-run-bloodhorse above. ?force=1 re-reads articles already marked
    // imported (dedupe still stops any duplicate note).
    if (url.pathname === "/debug-run-nyra-import" && request.method === "GET") {
      const result = await runNyraNewsImport(env, { force: url.searchParams.get("force") === "1" });
      await recordPipelineRun(env, "nyranews", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Trainers/jockeys quoted in NYRA News who aren't on the tracked lists —
    // never auto-added (see runNyraNewsImport()), listed here for review.
    if (url.pathname === "/debug-nyra-untracked" && request.method === "GET") {
      const raw = await env.STABLE_KV.get(NYRA_UNTRACKED_KV_KEY);
      return json({ untracked: raw ? JSON.parse(raw) : [] }, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for job #26's runDrfImport() — same reasoning as
    // /debug-run-bloodhorse above.
    if (url.pathname === "/debug-run-drf" && request.method === "GET") {
      const result = await runDrfImport(env);
      await recordPipelineRun(env, "drf", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Manual triggers for jobs #28-31's server-side migrations — same
    // reasoning as /debug-run-bloodhorse above.
    if (url.pathname === "/debug-run-stable-tour-feed" && request.method === "GET") {
      const result = await runStableTourFeedImport(env);
      await recordPipelineRun(env, "stabletourfeed", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }
    if (url.pathname === "/debug-run-tdn-notebook" && request.method === "GET") {
      const result = await runTdnNotebookImport(env);
      await recordPipelineRun(env, "tdnnotebook", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }
    if (url.pathname === "/debug-run-hrn-news" && request.method === "GET") {
      const result = await runHrnNewsImport(env);
      await recordPipelineRun(env, "hrnnews", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }
    // Manual trigger for job #32's runSkySportsImport() — same reasoning as
    // /debug-run-bloodhorse above.
    if (url.pathname === "/debug-run-skysports" && request.method === "GET") {
      const result = await runSkySportsImport(env);
      await recordPipelineRun(env, "skysports", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }
    // One-time repair tool for this job's own rollout: the very first live
    // run (before skysportsTitleHorseGuess()'s venue-prefix fix shipped)
    // marked every article it checked as "seen" despite extracting zero
    // real quotes from any of them — the same "an article that yielded
    // nothing today won't yield anything on a re-check either" seen-flag
    // logic that's normally correct instead blocked the fix from ever being
    // verified against real data. Clears every skysports:seen:* key so the
    // next run (or a fresh GET /debug-run-skysports) re-checks the same
    // batch of articles with the fix in place. Safe to re-run; a no-op once
    // there's nothing left to clear.
    if (url.pathname === "/debug-reset-skysports-seen" && request.method === "GET") {
      const listed = await env.STABLE_KV.list({ prefix: "skysports:seen:" });
      await Promise.all(listed.keys.map((k) => env.STABLE_KV.delete(k.name)));
      return json({ cleared: listed.keys.length }, 200, { "Cache-Control": "no-store" });
    }
    // Same reasoning as /debug-reset-skysports-seen above, for the other
    // four sources widened 2026-11-13 (known-horse fallback + more quote
    // formats) — every article those jobs already walked past under the
    // OLD narrower extraction got permanently marked seen despite the new
    // logic now being able to find a real quote in some of them. One combined
    // route (not four separate ones) since all four needed clearing at the
    // same time for the same reason; still safe to re-run individually by
    // re-running just the jobs that still show a gap.
    if (url.pathname === "/debug-reset-widened-sources-seen" && request.method === "GET") {
      const prefixes = ["bloodhorse:seen:", "tdnmain:seen:", "tdnnb:seen:", "hrn:seen:"];
      const cleared = {};
      for (const prefix of prefixes) {
        const listed = await env.STABLE_KV.list({ prefix });
        await Promise.all(listed.keys.map((k) => env.STABLE_KV.delete(k.name)));
        cleared[prefix] = listed.keys.length;
      }
      return json({ cleared }, 200, { "Cache-Control": "no-store" });
    }
    if (url.pathname === "/debug-run-smartpony" && request.method === "GET") {
      const result = await runSmartPonyImport(env);
      await recordPipelineRun(env, "smartpony", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for dedupeStableTourNotes() — same reasoning as
    // /debug-run-scheduled above (also runs on the real Cron Trigger
    // already; this is the on-demand equivalent for testing, or for
    // catching up right away instead of waiting for the next firing). Gated
    // like every other write route since this deletes real notes, even
    // though the detection itself is deliberately narrow (see the
    // function's own comment on why "same source link" was rejected as a
    // signal after auditing what it would have deleted).
    if (url.pathname === "/debug-dedupe-notes" && request.method === "GET") {
      let result;
      try {
        result = await dedupeStableTourNotes(env);
      } catch (err) {
        await recordPipelineRun(env, "dedupenotes", { ok: false, error: err.message });
        return json({ error: `Note dedupe run failed: ${err.message}` }, 500);
      }
      await recordPipelineRun(env, "dedupenotes", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for computeTrainerAngleStats() — same reasoning as
    // /debug-run-scheduled above (also runs on the real Cron Trigger
    // already, once a day; this is the on-demand equivalent for testing a
    // fresh archive day right away instead of waiting for the next firing).
    if (url.pathname === "/debug-recompute-trainer-angles" && request.method === "GET") {
      let result;
      try {
        result = await computeTrainerAngleStats(env);
      } catch (err) {
        await recordPipelineRun(env, "trainerangle", { ok: false, error: err.message });
        return json({ error: `Trainer angle stats computation failed: ${err.message}` }, 500);
      }
      await recordPipelineRun(env, "trainerangle", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Manual trigger for backfillRaceDayResults() — same reasoning as
    // /debug-run-scheduled above (also runs on the real Cron Trigger
    // already, this is just the on-demand equivalent for testing or
    // catching up a gap right away instead of waiting for the next firing).
    if (url.pathname === "/debug-backfill-raceday-results" && request.method === "GET") {
      let result;
      try {
        result = await backfillRaceDayResults(env);
      } catch (err) {
        await recordPipelineRun(env, "backfillresults", { ok: false, error: err.message });
        return json({ error: `Race day results backfill failed: ${err.message}` }, 500);
      }
      await recordPipelineRun(env, "backfillresults", { ok: true, summary: result });
      return json(result, 200, { "Cache-Control": "no-store" });
    }

    // Sends a real email through the Resend pipeline right now, independent
    // of runEntryAlerts()'s own matching/dedup logic — a way to confirm
    // RESEND_API_KEY, RESEND_FROM_EMAIL, and NOTIFY_EMAILS are all correct
    // without needing an actual tracked-trainer entry to exist that day
    // (runEntryAlerts() only sends when it finds one, so on a dark day it
    // can't verify delivery at all).
    // Defaults to just NOTIFY_EMAILS[0] (the Resend account's own verified
    // address) rather than the full list — confirmed real that Resend's
    // shared onboarding@resend.dev sender 403s on any recipient besides the
    // account owner until a real domain is verified, so testing the other
    // two addresses this way isn't possible yet regardless of what this
    // route sends to. An explicit ?to= overrides this once that's sorted.
    if (url.pathname === "/debug-send-test-email" && request.method === "GET") {
      const to = url.searchParams.get("to") ? [url.searchParams.get("to")] : [NOTIFY_EMAILS[0]];
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: RESEND_FROM_EMAIL,
            to,
            subject: "GiddyUpBets entry alerts — test email",
            html: `<p>This is a test of the entry-alert email pipeline. If you're reading this, delivery is working.</p>`,
          }),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          return json({ error: `Resend HTTP ${res.status}: ${body.slice(0, 300)}` }, 502);
        }
        const body = await res.json().catch(() => ({}));
        return json({ sentTo: to, resendId: body.id || null }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Test email failed: ${err.message}` }, 500);
      }
    }

    // Generic relay: sends whatever {to, subject, html} the caller provides
    // through Resend, using this Worker's own RESEND_API_KEY so a one-off
    // script never needs that secret locally. Added 2026-10-24 for the
    // Breeders' Cup pre-entry digest emails (a temporary, non-recurring
    // need — see automation/breeders-cup-email/), since every other email
    // route here is hardwired to the real-drawn-entries data model and BC's
    // pre-entries don't fit that shape. No passphrase, same as every other
    // route on this Worker (removed project-wide 2026-10-07) — this is a
    // team-only tool, not a public endpoint to harden.
    if (url.pathname === "/send-custom-email" && request.method === "POST") {
      try {
        const payload = await request.json();
        const to = Array.isArray(payload.to) ? payload.to : NOTIFY_EMAILS;
        if (!payload.subject || !payload.html) {
          return json({ error: "Both 'subject' and 'html' are required." }, 400);
        }
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: RESEND_FROM_EMAIL, to, subject: payload.subject, html: payload.html }),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          return json({ error: `Resend HTTP ${res.status}: ${body.slice(0, 300)}` }, 502);
        }
        const body = await res.json().catch(() => ({}));
        return json({ sentTo: to, resendId: body.id || null }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Custom email failed: ${err.message}` }, 500);
      }
    }

    // Exposes the merged horse -> recaps index (readAllRecapIndexes, the
    // same data runEntryAlerts()/collectTodaysRaceGroupsForPreview() use
    // internally) over HTTP, with each entry's full-card recap already
    // resolved and attached — added 2026-10-24 alongside /send-custom-email
    // for the same Breeders' Cup one-off (see automation/breeders-cup-email/):
    // a local script has no way to read this Worker's own KV directly, so
    // this does the same two-step lookup runEntryAlerts() does (per-horse
    // recap index, then the raceday record's fullCardRecap for each
    // date+track the index touches) and hands back one flat JSON blob
    // instead of making the caller re-implement either KV read.
    if (url.pathname === "/recap-index" && request.method === "GET") {
      try {
        const byHorse = await readAllRecapIndexes(env);
        const fullCardCache = {};
        for (const entries of Object.values(byHorse)) {
          for (const entry of entries) {
            entry.fullCardRecap = await readFullCardRecapForDate(env, entry.track, entry.date, fullCardCache);
          }
        }
        return json({ byHorse }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Recap index failed: ${err.message}` }, 500);
      }
    }

    // index.html's News Wire used to bridge these 4 feeds (TDN, BloodHorse,
    // ABR, HRN) through rss2json.com to get around the browser's own CORS
    // wall (confirmed real: none of the 4 send an Access-Control-Allow-
    // Origin header, so a direct browser fetch fails regardless of this
    // Worker). Added 2026-10-26 after rss2json.com itself started sitting
    // behind a Cloudflare bot-challenge page for every request, not just
    // ours (confirmed with an unrelated feed URL — their whole free service
    // is walled now, not a bug in this app). Fetching server-side sidesteps
    // both problems at once: a Worker fetch isn't subject to browser CORS,
    // and none of these 4 sites themselves block a plain server-side fetch
    // with a real UA (confirmed directly, all 4 return 200). DRF stays a
    // direct browser fetch in index.html — it already sends a permissive
    // CORS header, so it never needed a bridge.
    if (url.pathname === "/news-wire" && request.method === "GET") {
      try {
        const sources = [
          { name: "TDN", url: "https://www.thoroughbreddailynews.com/feed/" },
          { name: "BloodHorse", url: "https://www.bloodhorse.com/horse-racing/feeds/news/thoroughbred-racing" },
          { name: "ABR", url: "https://www.americasbestracing.net/rss" },
          { name: "HRN", url: "https://www.horseracingnation.com/rss/newsfeed.aspx" },
        ];
        const results = await Promise.all(sources.map(async (s) => {
          try {
            const res = await fetch(s.url, {
              headers: { "User-Agent": BROWSER_UA },
              cf: { cacheTtl: 600, cacheEverything: true },
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const xml = await res.text();
            return parseGenericRssItems(xml).map((it) => ({ ...it, source: s.name }));
          } catch (err) {
            return []; // one source failing shouldn't blank the whole wire
          }
        }));
        return json({ items: results.flat() }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `News Wire failed: ${err.message}` }, 500);
      }
    }

    // One-off: sends today's REAL Saratoga/Belmont/Del Mar card (every
    // non-scratched horse, see collectTodaysRaceGroupsForPreview()'s own
    // comment) through buildStyledEntryDigestEmail() with { isTest: true }
    // — a "TEST — " subject prefix and body label, otherwise byte-for-byte
    // the same production template — so a template tweak can be previewed
    // against today's real content without waiting for the Cron Trigger.
    // Never touches raceNotifyKvKey() dedup state.
    if (url.pathname === "/debug-send-styled-test-email" && request.method === "GET") {
      const track = url.searchParams.get("track") || "saratoga";
      const date = url.searchParams.get("date") || entryAlertTodayDate();
      const to = url.searchParams.get("to") ? [url.searchParams.get("to")] : NOTIFY_EMAILS;
      try {
        const raceGroups = await collectTodaysRaceGroupsForPreview(env, track, date);
        if (!raceGroups.length) {
          return json({ sent: false, reason: "No entries found for that track/date." }, 200, { "Cache-Control": "no-store" });
        }
        const trackLabel = ENTRIES_TRACK_LABEL[track] || track;
        const result = await sendStyledTestEmail(env, track, trackLabel, date, raceGroups, to);
        const horseCount = raceGroups.reduce((sum, g) => sum + g.horses.length, 0);
        return json({ sent: true, sentTo: to, horseCount, resendId: result.id || null }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Styled test email failed: ${err.message}` }, 500);
      }
    }

    // Visual-preview-only variant of the route above — includes scratched
    // horses, which the real pipeline (and /debug-send-styled-test-email)
    // correctly never does. Exists purely so a Race Recap can actually be
    // looked at in a real rendered email even on a day where every horse
    // that happens to have one on file got scratched before post (added
    // 2026-09-04: both real candidates that day — Shoot the Nickel,
    // Jadorlinija — were scratched, so there was no other way to see one
    // rendered without waiting for a future card). Doesn't touch
    // runEntryAlerts()/collectTodaysRaceGroupsForPreview() at all — this is
    // its own copy specifically so the real send logic can never accidentally
    // pick up a "include scratches" code path.
    if (url.pathname === "/debug-preview-recap-email" && request.method === "GET") {
      const track = url.searchParams.get("track") || "saratoga";
      const date = url.searchParams.get("date") || entryAlertTodayDate();
      const to = url.searchParams.get("to") ? [url.searchParams.get("to")] : NOTIFY_EMAILS;
      try {
        const state = await readNotesAndTrainers(env);
        // Cross-track recap lookup, same as runEntryAlerts() — see
        // readAllRecapIndexes()'s own comment.
        const recapIndex = await readAllRecapIndexes(env);
        const fullCardRecapCache = {};
        const sourceType = ENTRIES_SOURCE_BY_TRACK[track];
        let result;
        if (sourceType === "nyra") result = await fetchNyraEntriesDay(track, date);
        else if (sourceType === "dmtc") result = await fetchDmtcEntriesDay(date);
        else if (sourceType === "sportinglife") result = await fetchSportingLifeEntriesDay(track, date);
        else if (sourceType === "smartpony") result = await fetchSmartPonyEntriesDay(track, date);
        else result = await fetchMonmouthEntriesDay(date);

        const raceGroups = [];
        for (const race of result.races || []) {
          const matchedHorses = [];
          for (const horse of race.horses || []) {
            // No scratch filter — the one deliberate difference from every
            // other matching path in this file. Every horse is listed
            // regardless of tracked-trainer/note/recap status (2026-11-02).
            const recapsRaw = recapIndex[normalizeHorseNameForRecap(horse.name)] || [];
            const recaps = [];
            for (const r of recapsRaw) {
              recaps.push({ ...r, fullCardRecap: await readFullCardRecapForDate(env, r.track, r.date, fullCardRecapCache) });
            }
            const notes = notesForHorse(state.notes, horse.trainer, horse.name);
            matchedHorses.push({ horse, notes, recaps });
          }
          if (matchedHorses.length) raceGroups.push({ race, horses: matchedHorses });
        }
        if (!raceGroups.length) {
          return json({ sent: false, reason: "No entries found for that track/date." }, 200, { "Cache-Control": "no-store" });
        }
        const trackLabel = ENTRIES_TRACK_LABEL[track] || track;
        const sendResult = await sendStyledTestEmail(env, track, trackLabel, date, raceGroups, to);
        const horseCount = raceGroups.reduce((sum, g) => sum + g.horses.length, 0);
        return json({ sent: true, sentTo: to, horseCount, resendId: sendResult.id || null }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Recap preview email failed: ${err.message}` }, 500);
      }
    }

    // Read-only — dumps one track's recap index (or just one horse's entry
    // in it, via ?horse=) exactly as readRecapIndex() sees it. No side
    // effects, nothing sent — purely for diagnosing "why didn't this horse's
    // recap show up" without needing to trigger a real email send to find out.
    if (url.pathname === "/debug-recap-index" && request.method === "GET") {
      const track = url.searchParams.get("track") || "saratoga";
      const horse = url.searchParams.get("horse");
      const index = await readRecapIndex(env, track);
      if (horse) {
        const key = normalizeHorseNameForRecap(horse);
        return json({ track, horseKey: key, entries: index[key] || [] }, 200, { "Cache-Control": "no-store" });
      }
      return json({ track, horseCount: Object.keys(index).length, index }, 200, { "Cache-Control": "no-store" });
    }

    // Read-only dry run for one track+date, returned as JSON per horse
    // instead of building/sending an email — no dedup keys written, nothing
    // sent. Every horse is listed (trainerTracked/hasUntrackedNote/
    // recapsCount/notesCount reported as diagnostic info, not as a filter —
    // see runEntryAlerts()'s own comment on the 2026-11-02 change). Exists
    // specifically so "why didn't horse X's quotes show up" can be checked
    // against the real live deploy without triggering another real send to
    // find out.
    if (url.pathname === "/debug-match-dry-run" && request.method === "GET") {
      const track = url.searchParams.get("track");
      const date = url.searchParams.get("date");
      if (!track || !date) return json({ error: "Missing track or date" }, 400);
      try {
        const state = await readNotesAndTrainers(env);
        const trackedLastNames = new Set(state.trainers.map(lastNameKey));
        const untrackedHorseNames = new Set(
          state.notes.filter((n) => !n.trainer && n.horse).map((n) => horseMatchKey(n.horse))
        );
        const recapIndex = await readAllRecapIndexes(env);
        const sourceType = ENTRIES_SOURCE_BY_TRACK[track];
        let result;
        if (sourceType === "nyra") result = await fetchNyraEntriesDay(track, date);
        else if (sourceType === "dmtc") result = await fetchDmtcEntriesDay(date);
        else if (sourceType === "sportinglife") result = await fetchSportingLifeEntriesDay(track, date);
        else if (sourceType === "smartpony") result = await fetchSmartPonyEntriesDay(track, date);
        else result = await fetchMonmouthEntriesDay(date);

        const horses = [];
        for (const race of result.races || []) {
          for (const horse of race.horses || []) {
            if (horse.scratched) continue;
            // No longer filters anything out — every horse is listed in the
            // real pipeline now (2026-11-02) — but trainerTracked/
            // hasUntrackedNote are still reported below since they're
            // useful diagnostic signal for "why didn't X have a note".
            const trainerTracked = !!(horse.trainer && trackedLastNames.has(lastNameKey(horse.trainer)));
            const hasUntrackedNote = untrackedHorseNames.has(horseMatchKey(horse.name || ""));
            const recaps = recapIndex[normalizeHorseNameForRecap(horse.name)] || [];
            const notes = notesForHorse(state.notes, horse.trainer, horse.name);
            horses.push({
              race: race.raceNumber, name: horse.name, trainer: horse.trainer,
              trainerTracked, hasUntrackedNote, notesCount: notes.length, recapsCount: recaps.length,
            });
          }
        }
        return json({ track, date, matchedCount: horses.length, horses }, 200, { "Cache-Control": "no-store" });
      } catch (err) {
        return json({ error: `Dry run failed: ${err.message}` }, 500);
      }
    }

    // Read-only — reports the last runEntryAlerts() run (real cron or
    // manual, see recordEntryAlertsRun()) without triggering a new one.
    // The actual way to confirm the Cron Trigger is firing on its own: 0
    // emails sent is expected once nothing new has entered since the last
    // run, but a "source": "scheduled" entry with a recent "ranAt" is real
    // proof the schedule itself is invoking the worker.
    if (url.pathname === "/debug-last-run" && request.method === "GET") {
      const [amRaw, eveRaw] = await Promise.all([
        env.STABLE_KV.get("entryalerts:lastrun:am"),
        env.STABLE_KV.get("entryalerts:lastrun:eve"),
      ]);
      return json({
        am: amRaw ? JSON.parse(amRaw) : { ranAt: null },
        eve: eveRaw ? JSON.parse(eveRaw) : { ranAt: null },
      }, 200, { "Cache-Control": "no-store" });
    }

    // One health view across every automated job (the 10 side jobs plus NYRA
    // News and both entry-alert runs) — built after the 2026-10-04 KV
    // quota-wall incident, which only got noticed because a cleanup call
    // happened to land at that exact moment. Lists every pipeline:lastrun:*
    // key instead of hardcoding each job's name here too, so a job added
    // later (another trackedRun() call site) shows up automatically. Each
    // job's own record (ok/error/summary) comes straight from trackedRun()
    // or its manual-route equivalent — this route only reads KV back, it
    // doesn't compute anything new.
    if (url.pathname === "/debug-pipeline-health" && request.method === "GET") {
      const listed = await env.STABLE_KV.list({ prefix: "pipeline:lastrun:" });
      const jobs = {};
      await Promise.all(listed.keys.map(async (k) => {
        const jobName = k.name.slice("pipeline:lastrun:".length);
        const raw = await env.STABLE_KV.get(k.name);
        jobs[jobName] = raw ? JSON.parse(raw) : null;
      }));
      const [amRaw2, eveRaw2] = await Promise.all([
        env.STABLE_KV.get("entryalerts:lastrun:am"),
        env.STABLE_KV.get("entryalerts:lastrun:eve"),
      ]);
      jobs.entryalerts_am = amRaw2 ? JSON.parse(amRaw2) : null;
      jobs.entryalerts_eve = eveRaw2 ? JSON.parse(eveRaw2) : null;

      // Trainer-vs-jockey split per pipeline, computed live from the real
      // notes rather than a separate incrementing counter — no new KV
      // writes, always accurate (a counter could drift on a retried run),
      // and the one extra read here is cheap next to the per-job reads
      // above. Added 2026-10-05 specifically so the jockey-coverage fix
      // shipped the same day stays visibly working instead of needing
      // another full manual audit to notice if it silently regresses —
      // see readNotesTrainersAndJockeys()'s own comment for the fix itself.
      const IMPORTED_VIA_TO_JOB = {
        bloodhorse: "bloodhorse", "tdn-main": "tdnmain", drf: "drf",
        "stable-tour-feed": "stabletourfeed", "tdn-notebook": "tdnnotebook",
        "hrn-news": "hrnnews", SmartPony: "smartpony", "nyra-news": "nyranews",
      };
      const notesRaw = await env.STABLE_KV.get("notes");
      const notes = notesRaw ? JSON.parse(notesRaw) : [];
      const noteSplit = {};
      for (const n of notes) {
        const jobName = IMPORTED_VIA_TO_JOB[n.importedVia];
        if (!jobName) continue;
        if (!noteSplit[jobName]) noteSplit[jobName] = { trainer: 0, jockey: 0 };
        if (n.jockey) noteSplit[jobName].jockey++;
        else if (n.trainer) noteSplit[jobName].trainer++;
      }
      for (const jobName of Object.keys(noteSplit)) {
        if (jobs[jobName]) jobs[jobName].noteSplit = noteSplit[jobName];
      }
      return json({ jobs }, 200, { "Cache-Control": "no-store" });
    }

    // External (GitHub Actions) pipelines run as their own Python processes
    // outside this Worker, so they can't call recordPipelineRun() directly
    // the way the Worker's own cron jobs do — this lets them self-report
    // into the same pipeline:lastrun: KV namespace /debug-pipeline-health
    // already reads, plus a separate pipeline:lastsuccess: timestamp so a
    // losing streak (e.g. the 2026-10-19 YOUTUBE_COOKIES outage) doesn't
    // erase when the pipeline last actually worked. Body: { job, ok,
    // summary } or { job, ok: false, error }. No auth, same posture as
    // every other write route in this file (team-only tool, see the
    // passphrase-removal history).
    if (url.pathname === "/pipeline-report" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const job = (body.job || "").trim();
      if (!job) return json({ error: "Missing job" }, 400);
      const outcome = body.ok
        ? { ok: true, summary: body.summary ?? null }
        : { ok: false, error: body.error || "unknown error" };
      await recordPipelineRun(env, job, outcome);
      if (body.ok) {
        await env.STABLE_KV.put(
          `pipeline:lastsuccess:${job}`,
          JSON.stringify({ ranAt: new Date().toISOString(), summary: body.summary ?? null })
        );
      }
      return json({ ok: true }, 200, { "Cache-Control": "no-store" });
    }

    // Surfaces a dashboard warning when a YouTube-based pipeline (bot-wall-
    // prone, see each pipeline's own config.py) hasn't had a genuinely
    // successful run within its expected cadence. Built 2026-10-19 after
    // the YOUTUBE_COOKIES secret went dead for ~19 hours across both
    // pipelines before anyone noticed — only reads pipeline:lastsuccess:,
    // written by /pipeline-report above, never computes anything new.
    // maxStaleHours is deliberately generous (several multiples of each
    // pipeline's own cadence) so one missed run from an ordinary retry
    // cycle doesn't cry wolf.
    if (url.pathname === "/pipeline-health-warnings" && request.method === "GET") {
      const warnings = [];
      for (const [job, cfg] of Object.entries(WATCHED_PIPELINES)) {
        const lastSuccessRaw = await env.STABLE_KV.get(`pipeline:lastsuccess:${job}`);
        const lastSuccess = lastSuccessRaw ? JSON.parse(lastSuccessRaw) : null;
        const lastSuccessAt = lastSuccess?.ranAt ? new Date(lastSuccess.ranAt) : null;
        const hoursSince = lastSuccessAt ? (Date.now() - lastSuccessAt.getTime()) / 36e5 : Infinity;
        if (hoursSince > cfg.maxStaleHours) {
          const lastRunRaw = await env.STABLE_KV.get(`pipeline:lastrun:${job}`);
          const lastRun = lastRunRaw ? JSON.parse(lastRunRaw) : null;
          warnings.push({
            job,
            message: `${cfg.label}: no successful pull in `
              + `${lastSuccessAt ? Math.round(hoursSince) + "h" : "a long time"}`
              + (lastRun && lastRun.ok === false ? ` (last error: ${lastRun.error})` : ""),
          });
        }
      }
      return json({ warnings }, 200, { "Cache-Control": "no-store" });
    }

    // Wipes every job #16 dedup record (see raceNotifyKvKey()) — a reset
    // button for when the matching/gating rules change underneath already-
    // set keys (e.g. the note-gating change: horses emailed under the old
    // "send regardless of notes" rule already have a dedup key, which would
    // otherwise block a legitimate future email once a note actually gets
    // added for them). Paginated since STABLE_KV.list() caps at 1000 keys
    // per call.
    // Read-only — lists exactly which horse/race/runLabel combos for one
    // track+date have already been dedup-marked as sent (see
    // raceNotifyKvKey()). Built to answer "why did today's digest only
    // include N horses" questions precisely: /debug-match-dry-run reports
    // every CURRENTLY eligible horse but ignores dedup entirely, so it
    // can't by itself distinguish "never matched" from "already sent
    // earlier today" — this does. Changes nothing.
    if (url.pathname === "/debug-race-notify-state" && request.method === "GET") {
      const track = url.searchParams.get("track");
      const date = url.searchParams.get("date");
      if (!track || !date) return json({ error: "Missing track or date" }, 400);
      const safeTrack = track.replace(/[^a-z0-9_-]/gi, "").slice(0, 40);
      const prefix = `racenotify:${safeTrack}:${date}:`;
      const entries = [];
      let cursor;
      do {
        const listed = await env.STABLE_KV.list({ prefix, cursor });
        for (const k of listed.keys) {
          const notifiedAt = await env.STABLE_KV.get(k.name);
          entries.push({ key: k.name.slice(prefix.length), notifiedAt });
        }
        cursor = listed.list_complete ? undefined : listed.cursor;
      } while (cursor);
      return json({ track, date, alreadyNotifiedCount: entries.length, entries }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/debug-clear-race-notify" && request.method === "GET") {
      // Optional ?track=...&date=YYYY-MM-DD scopes the wipe to one
      // track+date (e.g. undoing an early manual send's dedup keys so the
      // real scheduled cron still sends in full on its normal day) instead
      // of resetting every dedup record in the system — added 2026-10-28.
      // Both query params omitted keeps the original full-wipe behavior.
      const scopeTrack = url.searchParams.get("track");
      const scopeDate = url.searchParams.get("date");
      const prefix = scopeTrack
        ? `racenotify:${scopeTrack.replace(/[^a-z0-9_-]/gi, "").slice(0, 40)}:${scopeDate ? scopeDate + ":" : ""}`
        : "racenotify:";
      let cursor;
      let cleared = 0;
      do {
        const listed = await env.STABLE_KV.list({ prefix, cursor });
        await Promise.all(listed.keys.map((k) => env.STABLE_KV.delete(k.name)));
        cleared += listed.keys.length;
        cursor = listed.list_complete ? undefined : listed.cursor;
      } while (cursor);
      return json({ cleared, prefix }, 200, { "Cache-Control": "no-store" });
    }

    // Generic version of the same idea, for any "{source}:seen:*" prefix —
    // built 2026-10-11 for the auto-tracking backfill (see DECISIONS.md,
    // same date): BloodHorse and TDN main mark an article seen in a
    // `finally` block regardless of outcome, including when every quote in
    // it got silently discarded for an untracked trainer — now that auto-
    // tracking means that same article would succeed, this clears just
    // that source's seen-flags so the next run (or an immediate manual
    // /debug-run-bloodhorse etc.) re-examines whatever's still in its feed
    // window. Only ever recovers articles still listed in that source's
    // OWN current feed (an RSS feed's rolling window, not an unlimited
    // archive) — unlike SmartPony's full sweep, which can reach its whole
    // 120-day table. `prefix` must be one of a short allowlist, not
    // arbitrary, so this can't accidentally wipe an unrelated KV prefix.
    // Deliberately does NOT include TDN Notebook or HRN News: both mark
    // their seen-key per (article, trainer, horse) with no SEPARATE dup
    // check the way BloodHorse/TDN main have (notes.find(...) before
    // pushing) — their seen-key IS the only thing stopping a re-add, so
    // clearing it would create duplicate notes for everything they'd
    // already written successfully. Those two don't need clearing anyway:
    // the old code `continue`d before ever computing/checking that seen key
    // for an untracked-trainer section, so nothing was marked for the cases
    // that actually need recovering — just re-running them now picks those
    // up with zero risk.
    if (url.pathname === "/debug-clear-seen" && request.method === "GET") {
      const source = url.searchParams.get("source") || "";
      const allowedPrefixes = { bloodhorse: "bloodhorse:seen:", tdnmain: "tdnmain:seen:" };
      const prefix = allowedPrefixes[source];
      if (!prefix) return json({ error: `source must be one of: ${Object.keys(allowedPrefixes).join(", ")}` }, 400);
      let cursor;
      let cleared = 0;
      do {
        const listed = await env.STABLE_KV.list({ prefix, cursor });
        await Promise.all(listed.keys.map((k) => env.STABLE_KV.delete(k.name)));
        cleared += listed.keys.length;
        cursor = listed.list_complete ? undefined : listed.cursor;
      } while (cursor);
      return json({ source, prefix, cleared }, 200, { "Cache-Control": "no-store" });
    }

    // One-time backfill for notes that predate the importedVia field (see
    // /notes POST's own comment on why it exists). Originally keyed off
    // `sentiment` presence as a stand-in for "came through SmartPony" — but
    // that's SmartPony's OWN per-quote field and is null on plenty of their
    // real quotes too, so it only ever caught a fraction of the actual
    // SmartPony-sourced notes already sitting in KV (confirmed real: a
    // direct reconciliation against a fresh SmartPony fetch found several
    // hundred more matching notes than the sentiment-only count did).
    // Re-fetches SmartPony's quotes fresh (same trainer-resolution the live
    // import itself uses) and matches on (trainer, horse, link) instead —
    // the same identity the live import's own dedup already keys on, so
    // this always agrees with "would the live import consider this the same
    // note." Safe to re-run (a no-op once nothing left qualifies).
    if (url.pathname === "/debug-backfill-importedvia" && request.method === "GET") {
      const notes = await readNotes(env);
      let quotes;
      try {
        quotes = await fetchSmartPonyQuotes(env);
      } catch (err) {
        return json({ error: `SmartPony fetch failed: ${err.message}` }, 502);
      }
      const smartPonyKeys = new Set(quotes.map((q) => `${q.trainerName}|${q.horseName}|${q.link || ""}`));
      let updated = 0;
      for (const n of notes) {
        if (n.importedVia) continue;
        const key = `${n.trainer}|${n.horse}|${n.link || ""}`;
        if (smartPonyKeys.has(key)) {
          n.importedVia = "SmartPony";
          updated++;
        }
      }
      if (updated) {
        await env.STABLE_KV.put("notes", JSON.stringify(notes));
        await bumpDataVersion(env);
      }
      return json({ updated, smartPonyQuotesSeen: quotes.length }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/pp-stats" && request.method === "GET") {
      const track = url.searchParams.get("track") || "";
      const pageUrl = DMTC_PP_STATS_URL_BY_TRACK[track];
      if (!pageUrl) return json({ error: "Not supported for this track" }, 400);
      let res;
      try {
        res = await fetch(pageUrl, {
          headers: { "User-Agent": BROWSER_UA },
          cf: { cacheTtl: 3600, cacheEverything: true }, // this page updates infrequently — season-to-date stats, not a daily read
        });
      } catch (err) {
        return json({ error: `DMTC fetch failed: ${err.message}` }, 502);
      }
      if (!res.ok) return json({ error: `DMTC returned HTTP ${res.status}` }, 502);
      const html = await res.text();
      const result = parseDmtcPostPositionStats(html);
      return json(result, 200, { "Cache-Control": "public, max-age=3600" });
    }

    if (url.pathname === "/nws-alerts" && request.method === "GET") {
      // Confirmed real gap: point-based lookup only catches an alert whose
      // polygon happens to cover that EXACT coordinate — a tornado warning
      // scoped to "East Central Saratoga County" never showed here because
      // the track's own point sits just outside that specific polygon, even
      // though the county-wide warning very much applied. `zone` (an NWS
      // county UGC code, e.g. "NYC091" for Saratoga County) queries every
      // active alert for the WHOLE county regardless of which sub-area a
      // given polygon covers — takes precedence over point when both are
      // given. lat/lon stays the default for tracks with no county set.
      const lat = url.searchParams.get("lat");
      const lon = url.searchParams.get("lon");
      const zone = url.searchParams.get("zone");
      if (!zone && (!lat || !lon)) return json({ error: "Missing lat/lon or zone" }, 400);
      const nwsUrl = zone
        ? `https://api.weather.gov/alerts/active?zone=${encodeURIComponent(zone)}`
        : `https://api.weather.gov/alerts/active?point=${lat},${lon}`;
      let res;
      try {
        res = await fetch(nwsUrl, {
          headers: { "User-Agent": NWS_USER_AGENT, "Accept": "application/geo+json" },
          cf: { cacheTtl: 60, cacheEverything: true },
        });
      } catch (err) {
        return json({ error: `NWS fetch failed: ${err.message}` }, 502);
      }
      if (res.status === 400) {
        // NWS's own signal for "this point isn't in our coverage area" —
        // {"title":"Invalid Parameter","detail":"Parameter \"point\" is
        // invalid: out of bounds"} — not a fetch failure, just nothing to
        // report here. Body is read defensively (a non-JSON 400 falls
        // through to the generic 502 below instead of throwing).
        let body = null;
        try { body = await res.json(); } catch (err) { /* fall through */ }
        if (body && /out of bounds/i.test(body.detail || "")) {
          return json({ alerts: [] }, 200, { "Cache-Control": "public, max-age=3600" });
        }
      }
      if (!res.ok) return json({ error: `NWS returned HTTP ${res.status}` }, 502);
      const data = await res.json();
      const alerts = (data.features || [])
        .map((f) => f.properties)
        .filter((p) => p?.event === "Severe Thunderstorm Warning" || p?.event === "Tornado Warning" || p?.event === "Flash Flood Warning")
        .map((p) => ({
          id: p.id, event: p.event, headline: p.headline, severity: p.severity,
          effective: p.effective, expires: p.expires, areaDesc: p.areaDesc,
        }));
      return json({ alerts }, 200, { "Cache-Control": "public, max-age=60" });
    }

    if (url.pathname === "/ascot-conditions" && request.method === "GET") {
      let res;
      try {
        res = await fetch(TURFTRAX_STREAM_URL, {
          headers: { "User-Agent": BROWSER_UA, "Referer": TURFTRAX_REFERER, "Accept": "application/json" },
          cf: { cacheTtl: 120, cacheEverything: true },
        });
      } catch (err) {
        return json({ error: `TurfTrax fetch failed: ${err.message}` }, 502);
      }
      if (!res.ok) return json({ error: `TurfTrax returned HTTP ${res.status}` }, 502);
      let raw;
      try {
        raw = await res.json();
      } catch (err) {
        return json({ error: `TurfTrax response wasn't valid JSON: ${err.message}` }, 502);
      }
      if (raw.status !== 0 || !raw.payload?.content) {
        return json({ error: `TurfTrax rejected the request: ${raw.payload ?? "unknown"}` }, 502);
      }
      return json(parseTurftraxConditions(raw.payload), 200, { "Cache-Control": "public, max-age=120" });
    }

    // Falls through to the original feed-scrape behavior for GET / (and any
    // other unmatched path) — unchanged from before this shared-storage work.
    let feedRes;
    try {
      feedRes = await fetch(FEED_URL, { headers: { "User-Agent": BROWSER_UA }, cf: { cacheTtl: 900, cacheEverything: true } });
    } catch (err) {
      return json({ error: `Feed fetch failed: ${err.message}` }, 502);
    }
    if (!feedRes.ok) {
      return json({ error: `Feed returned HTTP ${feedRes.status}` }, 502);
    }

    const feedXml = await feedRes.text();
    const items = parseFeedItems(feedXml).slice(0, MAX_ARTICLES_PER_RUN);

    const articles = [];
    for (const item of items) {
      const trainer = trainerFromTitle(item.title);
      if (!trainer) continue; // "Stable Tour Rewind" or an unrecognized title format — not a single-trainer piece

      let articleRes;
      try {
        articleRes = await fetch(item.link, {
          headers: { "User-Agent": BROWSER_UA },
          cf: { cacheTtl: 3600, cacheEverything: true },
        });
      } catch (err) {
        continue; // skip this one article, don't fail the whole batch
      }
      if (!articleRes.ok) continue;

      const horses = await extractHorseChunks(articleRes, trainer);
      articles.push({
        guid: item.guid || item.link,
        title: item.title,
        trainer,
        link: item.link,
        pubDate: item.pubDate,
        horses,
      });
    }

    return json({
      source: FEED_URL,
      fetchedAt: new Date().toISOString(),
      articles,
    }, 200, { "Cache-Control": "public, max-age=900" }); // 15 min — this content updates infrequently
}

// Strips combining diacritical marks and normalizes curly/smart apostrophes
// to a plain one before any name comparison in this file — see index.html's
// own copy of this function for the two confirmed real failures (a
// SmartPony quote for "Miguel Clément" silently missing tracked "Miguel
// Clement", and "Phil D'Amato" vs "Phil D’Amato" producing two separate
// tracked trainers for the same person) this fixes. Purely widening, never
// a source of a new false match.
// Removes apostrophes entirely (not just curly -> straight) rather than
// merely normalizing them — confirmed real that SmartPony's own
// race_entries.trainer field sometimes drops the apostrophe altogether
// ("DAMATO" vs our tracked "D'Amato"), a data inconsistency on their end
// this app has no control over. Comparison-key use only — never applied to
// a name that gets stored or displayed, just to the keys used to decide
// whether two spellings refer to the same person.
function stripDiacritics(str) {
  return str.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['‘’ʼʻ]/g, "");
}

// Confirmed real bug behind a wave of "duplicate" notes: the (trainer,
// horse, link) dedup check in /notes and /notes/bulk does a plain string
// compare, so the exact same article re-fetched with a "#disqus_thread"
// anchor or a different URL-path casing ("Go-for-Launch" vs
// "go-for-launch") reads as a NEW link every time, quietly recreating the
// same note over and over. Strips the fragment and lowercases the whole
// thing before comparing — good enough for "is this the same page,"
// without needing a full URL-equivalence library.
function normalizeLinkForDedup(link) {
  if (!link) return "";
  return link.split("#")[0].toLowerCase();
}

// Confirmed real gap (2026-10-05): two Linda Rice/El Grande O notes with
// otherwise byte-identical text, differing only by straight (') vs curly
// (’/‘) apostrophes at 5 positions, weren't caught by
// /debug-merge-duplicate-notes's exact-text grouping key — different
// sources (or even the same source re-scraped) routinely disagree on
// which quote style they use. Collapses both apostrophe and double-quote
// variants to their plain ASCII form before the dedup key is built, so
// that's no longer a way for the same quote to dodge detection.
function normalizeNoteTextForDedup(text) {
  return (text || "")
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”‟]/g, '"')
    .trim();
}

// Trainers sort by last name — the last whitespace-separated token, which
// holds even for hyphenated last names ("Ramirez-Rodriguez" stays one
// token) and names with an unstripped leading initial ("W. Bret Calhoun"
// -> "Calhoun"). Strips a trailing generational suffix first (reusing
// hrnStripSuffix()) — confirmed real that tracked "Al Stall Jr." /
// "Saffie Joseph Jr." were reading "jr." as their own last name, since a
// bare last-whitespace-token split has no idea "Jr." isn't the surname,
// breaking every comparison against them.
function lastNameKey(fullName) {
  const parts = hrnStripSuffix(stripDiacritics(fullName.trim())).split(/\s+/);
  return parts[parts.length - 1].toLowerCase();
}

// Direct port of index.html's TRAINER_FIRST_NAME_ALIASES / resolveTrackedTrainer().
// Needed here for the same reason: lastNameKey() alone can't tell apart two
// tracked trainers sharing a surname (confirmed real case: TDN's Saratoga
// Notebook calls him "Bill Mott", the tracked list has "William Mott", and
// a different tracked "Riley Mott" also exists).
const TRAINER_FIRST_NAME_ALIASES = {
  bill: "william", billy: "william", will: "william",
  bob: "robert", bobby: "robert", rob: "robert", robbie: "robert",
  dick: "richard", rich: "richard", richie: "richard", rick: "richard",
  jim: "james", jimmy: "james",
  mike: "michael", mickey: "michael",
  tom: "thomas", tommy: "thomas",
  joe: "joseph", joey: "joseph",
  dan: "daniel", danny: "daniel",
  chris: "christopher",
  steve: "steven", stevie: "steven",
  ken: "kenneth", kenny: "kenneth",
  ted: "edward", eddie: "edward", ed: "edward",
  al: "albert", alex: "alexander",
  pat: "patrick",
  ron: "ronald", ronnie: "ronald",
  tony: "anthony",
  frank: "francis",
  larry: "lawrence",
  gene: "eugene",
  whit: "whitworth",
  shug: "claude", // Claude "Shug" McGaughey III — confirmed real duplicate (tracked separately as both names before this)
  phil: "philip", // Phil D'Amato — confirmed real: SmartPony's own "Philip Damato" spelling wasn't recognized as the same person, letting it keep re-splitting into a duplicate tracked entry
  ray: "raymond", // Ray Handal — confirmed real: SmartPony's own "Raymond Handal" spelling spawned a duplicate tracked entry alongside the already-tracked "Ray Handal"
  rusty: "george", // Rusty Arnold — confirmed real (user's own ID): George Arnold goes by "Rusty," and SmartPony only ever uses the nickname
  charlie: "charles", // Charlie Appleby — confirmed real: SmartPony spelled his formal first name out ("Charles Appleby") and spawned a duplicate alongside the already-tracked "Charlie Appleby"
  gus: "gustavo", // Gus Rodriguez — confirmed real (user's own ID): same person as the already-tracked "Gustavo Rodriguez," separate from "Rudy Rodriguez"
  phillip: "philip", // General double-L/single-L spelling variant — confirmed real for Capuano ("Phillip" vs the already-tracked "Phil"), same category of gap "phil" above already covers for the single-L spelling
  manny: "manuel", // Manny Franco — confirmed real (user's own ID, 2026-09-25): NYRA's standings list him as "Manuel Franco" while the tracked jockey entry is "Manny Franco"
  howie: "howard", // Howie Gibson — confirmed real (user's own ID): SmartPony's race entries spell him "Howard F Gibson"
  charlton: "charles", // Charlton Baker — confirmed real: DRF's own prose uses his formal first name while the already-tracked entry is "Charlie Baker"; mapped to the SAME target "charles" the existing charlie->charles entry already resolves to, so both spellings converge instead of needing a second, disagreeing alias
};
// Normalizes ONE name token — see index.html's normalizeNameToken() for why
// this checks every token of a tracked name, not just its own first token
// (handles "W. Bret Calhoun" tracked, source says "Bret Calhoun").
function normalizeNameToken(token) {
  const t = stripDiacritics(token).toLowerCase().replace(/\.$/, "");
  return TRAINER_FIRST_NAME_ALIASES[t] || t;
}
function firstNameKey(fullName) {
  return normalizeNameToken(fullName.trim().split(/\s+/)[0]);
}
// Confirmed-fake trainer names that keep getting silently reintroduced by
// whatever periodically re-imports old, already-corrected Fasig-Tipton/
// SmartPony-style batches (source unidentified as of 2026-09-29 — the user
// confirmed nobody is running anything knowingly, manually or otherwise).
// Neither is a real trainer: "The Little Guys" is a group-profile article
// headline, not a person, with no single real trainer to rewrite it to
// (it covers dozens of different small outfits per horse); "Bill Mott" is
// the same real person as tracked "William Mott" under a press nickname
// (normally caught by TRAINER_FIRST_NAME_ALIASES's bill->william entry,
// but only for callers that go through resolveTrackedTrainer() — a direct
// write to /notes or /notes/bulk with a raw, already-attributed trainer
// string bypasses that resolution step entirely). Cleaned up twice already
// (2026-09-18, 2026-09-29) — checked at every write path that accepts a
// free-text trainer field, not just the tracked-trainer roster, since that
// roster never gated what a note's own trainer field could say to begin
// with (confirmed real: the reintroduced batches all had literal "Bill
// Mott"/"The Little Guys" in already-live notes despite neither being
// tracked at the time).
const TRAINER_DENYLIST = new Set(["the little guys", "bill mott", "christophe clement"]);
// "Bill Mott" specifically has one unambiguous real name to rewrite to;
// "The Little Guys" doesn't (see above) — a note using it gets dropped
// instead, same "no guess beats a wrong guess" rule as everywhere else in
// this file. Returns the ORIGINAL name unchanged for anything not on the
// denylist, so a caller can always do `trainer = sanitizeDenylistedTrainer(trainer)`
// unconditionally rather than branching.
function sanitizeDenylistedTrainer(trainer) {
  const key = (trainer || "").trim().toLowerCase();
  if (key === "bill mott") return "William Mott";
  if (key === "christophe clement") return "Miguel Clement"; // see TRAINER_SUCCESSORS

  if (key === "the little guys") return null;
  return trainer;
}

// Name-shape guard for anything about to be AUTO-ADDED to the trainer/jockey
// roster, or written onto a note as an unverified speaker (2026-12-11, after
// the weekly audit found ~90 junk roster entries: bare surnames and first
// names ("Brown", "Chris"), parenthetical placeholders ("unclear (Ty)",
// "Horacio (trainer)"), organizations and domains ("Hong Kong Jockey Club",
// "Godolphin.com"). Auto-add stays open to every real full name — the user's
// 2026-10-11 policy — but a string that can't be a person's first-and-last
// name never earns a roster entry; its quote is kept on the horse with no
// trainer instead (same "the horse is the most important" rule as
// /trainers/unassign). Only ever applied to NEW names from a non-manual
// source: a name already on the roster, or one a person typed in, is left
// alone no matter its shape.
const NON_PERSON_NAME_RE = /\b(unclear|unknown|likely|possibly|probably|addressed|referred|relay|trainer|jockey|owner|breeder|club|racing|stable|stables|farm|farms|stud|bloodstock|association|commission|network|llc|inc|group|partners|syndicate|thoroughbreds?|hbpa|nyra|staff|team|connections)\b/i;
function isPlausiblePersonName(name) {
  // A trailing ", Jr." / ", III" is a normal way to write a suffix — drop
  // the comma so it isn't read as a "Last, First" or list separator.
  const s = String(name || "").trim().replace(/,\s+(Jr|Sr|II|III|IV)\.?$/i, " $1");
  if (!s || s.length > 50) return false;
  if (/[()\[\]{}<>\d@\/\\:;,!?&]/.test(s)) return false;
  if (/\.(com|net|org|co|tv)\b/i.test(s)) return false;
  if (NON_PERSON_NAME_RE.test(s)) return false;
  const toks = s.split(/\s+/);
  if (toks.length < 2 || toks.length > 5) return false;
  // A token is letters with ' ’ . - inside it, optionally wrapped in quotes
  // for a nickname ('Shug', "Dave").
  if (!toks.every((t) => /^["'‘“]?[\p{L}][\p{L}'’.\-]*["'’”]?$/u.test(t))) return false;
  const letters = s.replace(/[^\p{L}]/gu, "").length;
  return letters >= 5;
}
// What to store for a speaker name that came from an unverified source:
// the name itself when it's on the given roster or plausibly a person, else
// "" (the note is kept, just unattributed). `roster` is the list the name
// would join (trainers or jockeys).
function plausibleSpeakerOrEmpty(name, roster) {
  const n = String(name || "").trim();
  if (!n) return "";
  if (isPlausiblePersonName(n)) return n;
  const low = stripDiacritics(n).toLowerCase();
  return (roster || []).some((r) => stripDiacritics(r).toLowerCase() === low) ? n : "";
}

// See index.html's resolveTrackedTrainer() for the full reasoning,
// including the confirmed real case (untracked British trainer "Clive Cox"
// silently matched to tracked US trainer "Brad Cox") that motivated
// checking first-name compatibility even when only one tracked trainer
// shares the surname, not just when there's more than one to pick between.
// Names that always file under a different tracked trainer, keyed "first|last" as
// firstNameKey()|lastNameKey() see them. Confirmed real (user's own ID,
// 2026-10-09): Christophe Clement has died and every horse in the barn is
// now trained by his son Miguel Clement, so a quote, entry or result still
// credited to Christophe (or "C. Clement") belongs under Miguel. Checked
// before normal matching, so it applies everywhere resolveTrackedTrainer()
// is used. Keep in sync with index.html's TRAINER_SUCCESSORS.
const TRAINER_SUCCESSORS = {
  "christophe|clement": "Miguel Clement",
  "c|clement": "Miguel Clement",
  // Same barn, filed under the head trainer (user's own ID, 2026-10-09
  // same-surname audit): Cal = Cathal Lynch, Mel = Melanie Giddings; joint
  // licences S & E Crisford and J & T Gosden; family/assistants quoted
  // about the head trainer's horses.
  "cal|lynch": "Cathal Lynch",
  "mel|giddings": "Melanie Giddings",
  "edward|crisford": "Simon Crisford",
  "e|crisford": "Simon Crisford",
  "thady|gosden": "John Gosden",
  "t|gosden": "John Gosden",
  "blake|cox": "Brad Cox",
  "blake|dutrow": "Richard Dutrow",
  "tessa|walden": "William Walden",
  "joshua|attard": "Kevin Attard",
  "justin|casse": "Mark Casse",
  "mertkan|kantarmaci": "Ilkay Kantarmaci",
  "edward|davis": "Robbie Davis",
};
// useSuccessors=false when matching people who aren't trainers (jockeys):
// TRAINER_SUCCESSORS only ever points at a trainer.
// Dedupes by normalized spelling (apostrophe style, case) rather than exact
// string — confirmed real 2026-11-02: the tracked trainers roster had
// accumulated dozens of duplicate entries for the same person (e.g. "Aidan
// O'Brien" x~25 plus a curly-apostrophe "Aidan O’Brien" x~5 — see the two
// unguarded trackedList.push() calls in runSmartPonyImport()/
// runSmartPonyFullSweep() this was traced to), which broke resolution
// entirely: the "exactly one match" checks below saw N>1 candidates for a
// real, unambiguous person and returned null, which in turn triggered
// auto-adding ANOTHER duplicate on the next run — a self-reinforcing loop.
// Deduping here makes resolution robust to dirty roster data going forward,
// independent of also cleaning up (or guarding against re-creating) the
// duplicates themselves.
function dedupeBySpelling(list) {
  const seen = new Map();
  for (const t of list) {
    const k = stripDiacritics(t).toLowerCase();
    if (!seen.has(k)) seen.set(k, t);
  }
  return [...seen.values()];
}
function resolveTrackedTrainer(sourceName, trackedList, useSuccessors = true) {
  if (!sourceName) return null;
  const successor = useSuccessors && TRAINER_SUCCESSORS[`${firstNameKey(sourceName)}|${lastNameKey(sourceName)}`];
  if (successor) sourceName = successor;
  const wantLast = lastNameKey(sourceName);
  const candidates = trackedList.filter((t) => lastNameKey(t) === wantLast);
  if (!candidates.length) return null;
  const parts = sourceName.trim().split(/\s+/);
  if (parts.length < 2) {
    const uniq = dedupeBySpelling(candidates);
    return uniq.length === 1 ? uniq[0] : null;
  }
  const wantFirst = firstNameKey(sourceName);
  const firstNameMatches = dedupeBySpelling(candidates.filter((t) =>
    stripDiacritics(t).trim().split(/\s+/).some((tok) => normalizeNameToken(tok) === wantFirst)));
  if (firstNameMatches.length === 0 && wantFirst.length === 1) return resolveByInitial(parts, wantFirst, wantLast, candidates);
  return firstNameMatches.length === 1 ? firstNameMatches[0] : null;
}

// Second pass for a source whose first name is only an initial ("R.
// Mandella", "P. D'Amato", "D Whitworth Beckman", "C. McGaughey"), added
// 2026-10-09: none of those matched their tracked trainer, because "r"
// isn't a token of "Richard Mandella". A full middle name in the source
// wins if there is one ("Whitworth" -> tracked "Whit Beckman" via the
// whit->whitworth alias); otherwise the initial has to match the first
// letter of some name token (nickname or formal, so "W. Mott" still finds
// "William Mott"). Same "exactly one or no guess" rule as above, so an
// initial that fits two same-surname trainers still resolves to nothing.
const NAME_SUFFIX_TOKENS = new Set(["jr", "sr", "ii", "iii", "iv"]);
function resolveByInitial(parts, initial, wantLast, candidates) {
  const middle = parts.slice(1)
    .map((p) => normalizeNameToken(p).replace(/[^a-z-]/g, ""))
    .find((t) => t.length > 1 && t !== wantLast && !NAME_SUFFIX_TOKENS.has(t));
  const matches = candidates.filter((t) => {
    const raw = stripDiacritics(t).trim().split(/\s+/).map((tok) => tok.toLowerCase().replace(/[^a-z-]/g, ""));
    if (middle) return raw.some((tok) => normalizeNameToken(tok) === middle);
    return raw.some((tok) => tok && tok !== "and" && tok !== wantLast && !NAME_SUFFIX_TOKENS.has(tok) &&
      (tok[0] === initial || normalizeNameToken(tok)[0] === initial));
  });
  return matches.length === 1 ? matches[0] : null;
}

// Same result as resolveTrackedTrainer(name, trackedList), for hot loops that
// resolve thousands of names against one list. resolveTrackedTrainer() re-
// normalizes every tracked name on every call; with the roster at 559 names
// (2026-10-09, after a bulk add from SmartPony's untracked list) that made
// fetchSmartPonyQuotes() + runSmartPonyImport() ~2.7M normalizations per run
// and pushed the Worker over the free plan's CPU limit (error 1102) on most
// runs. Indexing by lastNameKey() once means each lookup only touches the
// trainers sharing that surname, which is exactly the candidate set
// resolveTrackedTrainer() filters down to first anyway, so results are
// unchanged. Build it once per run from a list that isn't mutated after.
function makeTrackedTrainerResolver(trackedList, useSuccessors = true) {
  const byLast = new Map();
  for (const t of trackedList) {
    const k = lastNameKey(t);
    if (!byLast.has(k)) byLast.set(k, []);
    byLast.get(k).push(t);
  }
  return (sourceName) => {
    if (!sourceName) return null;
    const successor = useSuccessors && TRAINER_SUCCESSORS[`${firstNameKey(sourceName)}|${lastNameKey(sourceName)}`];
    const name = successor || sourceName;
    return resolveTrackedTrainer(name, byLast.get(lastNameKey(name)) || [], useSuccessors);
  };
}

// Track IDs come straight from the client's fixed TRACKS registry (7 known
// values today) but this strips anything unexpected anyway before it ever
// touches a KV key, just in case that registry grows in an unexpected way.
function weatherLogKvKey(track) {
  return `weatherlog:${track.replace(/[^a-z0-9_-]/gi, "").slice(0, 40)}`;
}

async function readWeatherLog(env, track) {
  const raw = await env.STABLE_KV.get(weatherLogKvKey(track));
  const parsed = raw ? JSON.parse(raw) : [];
  return Array.isArray(parsed) ? parsed : [];
}

function biasLogKvKey(track) {
  return `biaslog:${track.replace(/[^a-z0-9_-]/gi, "").slice(0, 40)}`;
}

// ---------- Race Recaps ----------
// A race recap is free text a human writes about how a whole race actually
// played out, attached to one race of an already-archived race day (stored
// inline on that same raceday:{track}:{date} record, in a new raceRecaps
// field keyed by race number — see the /raceday POST route's own comment on
// why that route now has to carry it forward explicitly). The point of a
// recap isn't the text alone, though — it's resurfacing the WHOLE paragraph
// automatically in the entry-alert email whenever any horse who actually
// ran in that race is entered again. That needs a reverse index (horse name
// -> every recap they've appeared in) so runEntryAlerts() can do one cheap
// lookup per track instead of scanning every archived race day on every
// run. The index is built from that race's real FINISH ORDER (who actually
// ran), not the morning entries list, so a scratched horse never gets
// wrongly tagged with a recap for a race it never ran.
function raceRecapIndexKvKey(track) {
  const safeTrack = track.replace(/[^a-z0-9_-]/gi, "").slice(0, 40);
  return `racerecap-index:${safeTrack}`;
}
// Same normalization notesForHorse()/stripHorseCountrySuffix() already use
// elsewhere in this file — kept consistent so a horse's recap index entry
// and its regular notes always agree on what counts as "the same horse."
function normalizeHorseNameForRecap(name) {
  return stripHorseCountrySuffix((name || "").trim().toLowerCase());
}
async function readRecapIndex(env, track) {
  const raw = await env.STABLE_KV.get(raceRecapIndexKvKey(track));
  const parsed = raw ? JSON.parse(raw) : {};
  return parsed && typeof parsed === "object" ? parsed : {};
}

// Merges every track's own recap index into one horse -> recaps map, each
// entry tagged with which track it actually happened at. Confirmed real
// ask (2026-09-18): a recap should follow the HORSE, not stay siloed to
// whichever track it originally ran at — a horse that ran (and got a
// recap) at Saratoga and is now entered at Belmont or Keeneland should
// still surface that Saratoga recap in the new track's entry-alert email.
// Reads every known track's own racerecap-index:{track} KV key (one per
// ENTRIES_SOURCE_BY_TRACK entry — a cheap miss for a track with no recaps
// on file yet) rather than switching to one combined global index, so the
// existing per-track write path (upsertRaceRecapsBulk) needs no changes
// at all — this only touches the read side. Called once per
// runEntryAlerts()/collectTodaysRaceGroupsForPreview() invocation (not
// once per track inside their per-track loops), so a run covering all of
// ALERT_TRACKS still costs one read per KNOWN track, not
// tracks-times-known-tracks.
async function readAllRecapIndexes(env) {
  const tracks = Object.keys(ENTRIES_SOURCE_BY_TRACK);
  const perTrackIndexes = await Promise.all(tracks.map((t) => readRecapIndex(env, t)));
  const merged = {};
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    for (const [horseKey, entries] of Object.entries(perTrackIndexes[i])) {
      if (!merged[horseKey]) merged[horseKey] = [];
      for (const entry of entries) merged[horseKey].push({ ...entry, track });
    }
  }
  return merged;
}

// The horse->recap reverse index (readRecapIndex/readAllRecapIndexes above)
// only ever stores per-race recap text, not the whole-card writeup — that
// lives on the raceday record itself (record.fullCardRecap), not per-horse,
// so it can't be denormalized into the index the same way without going
// stale: the manual "Full Card Recap" edit button (POST /raceday/fullcard)
// writes it with an EMPTY recapsByRace, which would leave any already-
// indexed horses for that date pointing at a stale/missing value if it
// were baked in at index-write time instead of looked up here. `cache` is
// a plain object the caller passes in and reuses across every horse in one
// runEntryAlerts()/collectTodaysRaceGroupsForPreview() call, so two horses
// who ran on the same track+date only cost one KV read between them, not
// one each. Cache key includes `track` (not just `date`) — now that a
// horse's recaps can come from more than one track in the same run (see
// readAllRecapIndexes), two different tracks' same-numbered date (e.g. two
// tracks both having an "08-30") must not collide on one cache entry.
async function readFullCardRecapForDate(env, track, date, cache) {
  const cacheKey = `${track}:${date}`;
  if (Object.prototype.hasOwnProperty.call(cache, cacheKey)) return cache[cacheKey];
  const raw = await env.STABLE_KV.get(racedayKvKey(track, date));
  const value = raw ? (JSON.parse(raw).fullCardRecap || null) : null;
  cache[cacheKey] = value;
  return value;
}

// Handles one or many races for the SAME track+date in a single read-
// modify-write of both the raceday record and the recap index. Confirmed
// real bug (2026-09-04): the original version of this only ever handled one
// race per call, and a bulk import (many races for the same date, fired in
// quick sequence) raced against itself — each call read the raceday record
// before a previous call's write had landed, so whichever write finished
// last silently clobbered the others. A from-scratch backfill of 54 races
// across 5 dates lost 12 of them this way before this fix; verified clean
// (byte-for-byte) after switching the import to this bulk path. recapsByRace
// is { [raceNumber]: recapText }; an empty string clears that race's recap.
// fullCardRecap is optional and touches the SAME record in this same read-
// modify-write (not a separate KV round trip) — omit it (undefined) to leave
// the day's full-card recap untouched; pass a string ("" to clear it) to
// set/clear it alongside whichever races are being written.
async function upsertRaceRecapsBulk(env, track, date, recapsByRace, { fullCardRecap } = {}) {
  const key = racedayKvKey(track, date);
  const raw = await env.STABLE_KV.get(key);
  if (!raw) return { available: false, error: "No archived race day for this track/date yet" };
  const record = JSON.parse(raw);
  record.raceRecaps = record.raceRecaps || {};

  let fullCardRecapSet = false;
  if (fullCardRecap !== undefined) {
    const trimmed = typeof fullCardRecap === "string" ? fullCardRecap.trim() : "";
    if (trimmed) { record.fullCardRecap = trimmed; fullCardRecapSet = true; }
    else delete record.fullCardRecap;
  }

  // Step 1: write/clear each EXPLICITLY passed race's own recap text —
  // unchanged from before.
  for (const [raceNumberStr, recapRaw] of Object.entries(recapsByRace)) {
    const raceNumber = Number(raceNumberStr);
    const recap = typeof recapRaw === "string" ? recapRaw.trim() : "";
    if (recap) record.raceRecaps[raceNumber] = recap;
    else delete record.raceRecaps[raceNumber]; // empty text clears it
  }

  // Step 2: (re)index races. Confirmed real (2026-10-09): a full-card
  // recap sometimes gets written with no per-race recap for some/any of
  // that day's races — before this, those horses were invisible to the
  // entry-alert matching logic entirely, since the index only ever derived
  // from recapsByRace's own keys. When a full-card recap is being SET this
  // call, every race this day's entries actually has gets indexed, not
  // just the ones recapsByRace happened to mention — with an empty
  // `recap` string for a race that has no specific text of its own, so the
  // email template (see its own comment) shows just the full-card box for
  // those, not an empty "RACE RECAP" one.
  const index = await readRecapIndex(env, track);
  const indexedHorsesByRace = {};
  const raceNumbersToIndex = new Set(Object.keys(recapsByRace).map(Number));
  if (fullCardRecapSet) {
    for (const r of record.entries || []) raceNumbersToIndex.add(r.raceNumber);
  }

  for (const raceNumber of raceNumbersToIndex) {
    const recap = (record.raceRecaps[raceNumber] || "").trim();

    // Prefer the full entries list (every non-scratched horse that actually
    // ran); fall back to finishOrder only if entries has nothing for this
    // race at all. REVERSED 2026-10-09 from the original "prefer
    // finishOrder" priority — confirmed real bug: a results source's
    // finishOrder is NOT "who actually ran," it's "who finished well
    // enough to be listed" (e.g. NYRA/DMTC-style results commonly only
    // record the top 4), so preferring it silently excluded every horse
    // outside the top finishers from ever getting a recap indexed against
    // them. Real case that surfaced this: Saratoga 8/28 R4 had 8 real
    // runners, but finishOrder only listed the top 4 — Tizmarkus (and 3
    // others) finished off the board and were never indexed at all despite
    // having a recap written for that race, so their recap never followed
    // them to a later entry anywhere. Entries already excludes scratches,
    // so there's no accuracy reason to prefer the partial list over it.
    const entryRace = (record.entries || []).find((r) => r.raceNumber === raceNumber);
    const resultRace = (record.results || []).find((r) => r.raceNumber === raceNumber);
    let horseNames = [];
    if (entryRace?.horses?.length) {
      horseNames = entryRace.horses.filter((h) => !h.scratched).map((h) => h.name).filter(Boolean);
    } else if (resultRace?.finishOrder?.length) {
      horseNames = resultRace.finishOrder.map((f) => f.horseName).filter(Boolean);
    }
    indexedHorsesByRace[raceNumber] = horseNames;

    // Drop any stale entry for this exact date+race first (covers a recap
    // being edited or cleared) before adding it back — otherwise re-saving
    // the same race's recap would pile up duplicates every time it's edited.
    for (const horseKey of Object.keys(index)) {
      index[horseKey] = (index[horseKey] || []).filter((r) => !(r.date === date && r.raceNumber === raceNumber));
      if (!index[horseKey].length) delete index[horseKey];
    }
    if (recap || fullCardRecapSet) {
      for (const name of horseNames) {
        const horseKey = normalizeHorseNameForRecap(name);
        if (!horseKey) continue;
        if (!index[horseKey]) index[horseKey] = [];
        index[horseKey].push({ date, raceNumber, recap });
      }
    }
  }

  await env.STABLE_KV.put(key, JSON.stringify(record));
  await env.STABLE_KV.put(raceRecapIndexKvKey(track), JSON.stringify(index));

  return { available: true, track, date, indexedHorsesByRace, fullCardRecap: record.fullCardRecap || null };
}

// One-time repair for every recap index already built under the OLD
// (wrong) prefer-finishOrder priority, AND the old full-card-recap gap
// (see upsertRaceRecapsBulk's own comments on both fixes) — rebuilds each
// track's index from scratch, straight off the raceRecaps/fullCardRecap
// text already sitting in each raceday record, using the corrected logic.
// Doesn't touch the Google Doc or any recap text itself at all, just
// re-derives which horses each already-written recap should be indexed
// against. Paginated KV list (STABLE_KV.list caps at 1000 keys per call,
// same reason /debug-clear-race-notify loops on cursor) since a full
// season can mean many dates per track.
async function reindexAllRaceRecaps(env) {
  const tracks = Object.keys(ENTRIES_SOURCE_BY_TRACK);
  const perTrack = {};
  for (const track of tracks) {
    const index = {};
    let datesProcessed = 0, racesIndexed = 0;
    let cursor;
    do {
      const listed = await env.STABLE_KV.list({ prefix: `raceday:${track}:`, cursor });
      for (const k of listed.keys) {
        const raw = await env.STABLE_KV.get(k.name);
        if (!raw) continue;
        const record = JSON.parse(raw);
        const raceRecaps = record.raceRecaps || {};
        const hasFullCard = !!(record.fullCardRecap && record.fullCardRecap.trim());
        if (!Object.keys(raceRecaps).length && !hasFullCard) continue;
        const date = k.name.slice(`raceday:${track}:`.length);
        datesProcessed++;

        // Every race with its own recap text, PLUS — when this date has a
        // full-card recap — every other race the day's entries actually
        // has, so a horse whose own race has no specific recap text still
        // gets indexed off the full-card recap alone.
        const raceNumbersToIndex = new Set(Object.keys(raceRecaps).map(Number));
        if (hasFullCard) {
          for (const r of record.entries || []) raceNumbersToIndex.add(r.raceNumber);
        }

        for (const raceNumber of raceNumbersToIndex) {
          const recapRaw = raceRecaps[raceNumber];
          const recap = typeof recapRaw === "string" ? recapRaw.trim() : "";
          if (!recap && !hasFullCard) continue;
          const entryRace = (record.entries || []).find((r) => r.raceNumber === raceNumber);
          const resultRace = (record.results || []).find((r) => r.raceNumber === raceNumber);
          let horseNames = [];
          if (entryRace?.horses?.length) {
            horseNames = entryRace.horses.filter((h) => !h.scratched).map((h) => h.name).filter(Boolean);
          } else if (resultRace?.finishOrder?.length) {
            horseNames = resultRace.finishOrder.map((f) => f.horseName).filter(Boolean);
          }
          for (const name of horseNames) {
            const horseKey = normalizeHorseNameForRecap(name);
            if (!horseKey) continue;
            if (!index[horseKey]) index[horseKey] = [];
            index[horseKey].push({ date, raceNumber, recap });
          }
          racesIndexed++;
        }
      }
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor);
    await env.STABLE_KV.put(raceRecapIndexKvKey(track), JSON.stringify(index));
    perTrack[track] = { datesProcessed, racesIndexed, horsesIndexed: Object.keys(index).length };
  }
  return { available: true, tracks: perTrack };
}

// ---------- Stable Tour "By Track" view (horse -> upcoming track/race) ----------
// Built 2026-10-10 per user request — revised once mid-build: NOT the track
// a quote originated from (historical), but the track/race/date a note's
// horse is actually entered to run at NEXT, so notes group by where the
// user should be paying attention going forward. Stable Tour notes carry
// no track field at all (just trainer/horse/jockey/note/date), so this
// needs a separate horse-name -> upcoming-entry lookup.
//
// Deliberately NOT a fresh live fetch of its own — piggybacked as a side
// effect of runEntryAlerts() instead (see that function's own call to
// mergeHorseUpcomingEntries() below), which already fetches every
// ALERT_TRACKS track's current entries on its own schedule (7am daily for
// both today/tomorrow, plus every 30 min for today — see
// ENTRY_ALERTS_DAILY_CRON/RECAP_SYNC_CRON's own comments). Reusing that
// already-fetched data costs zero extra subrequests; a dedicated fetch
// loop here would have duplicated real, non-trivial work runEntryAlerts
// already does every day. Coverage is therefore scoped to ALERT_TRACKS
// (the US tracks entry-alerts covers), refreshed at that same cadence —
// a horse not currently entered anywhere known falls into "Unknown" on
// the frontend rather than guessing.
const HORSE_UPCOMING_INDEX_KV_KEY = "horseupcomingindex";

// Merges one track/date's fetched races into the persisted horse -> {track,
// date, raceNumber} index, keeping only the SOONEST known upcoming entry
// per horse (today's run already calls this once per ALERT_TRACKS track,
// so this also has to resolve correctly across tracks within one run, not
// just across separate runs). `today` (a YYYY-MM-DD string) lets a stale
// stored entry from a date that's already passed be treated as absent
// rather than wrongly blocking a fresh one from being recorded.
function mergeHorseUpcomingEntries(index, track, date, races, today) {
  for (const race of races || []) {
    for (const horse of race.horses || []) {
      if (horse.scratched) continue;
      const key = normalizeHorseNameForRecap(horse.name);
      if (!key) continue;
      const existing = index[key];
      if (existing && existing.date >= today && existing.date <= date) continue; // existing entry is sooner (or same day) and still current
      index[key] = { track, date, raceNumber: race.raceNumber };
    }
  }
}

async function upsertRaceRecap(env, track, date, raceNumber, recap) {
  const result = await upsertRaceRecapsBulk(env, track, date, { [raceNumber]: recap });
  if (!result.available) return result;
  return {
    available: true, track, date, raceNumber, recap: recap || null,
    indexedHorses: result.indexedHorsesByRace[raceNumber] || [],
  };
}

// ---------- Race Recap Google Doc re-sync (POST /raceday/recap/resync) ----------
// The user writes/edits recaps by hand in one shared Google Doc (link-shared,
// "anyone with the link" — confirmed fetchable with a plain server-side
// request, no auth/bot-wall like DRF or Racing Post hit). This is the
// worker-side port of the exact parsing logic used for the original 54-race
// backfill (2026-09-04), so a "re-sync this date" button can re-pull just one
// date's section without a human re-doing the parse each time. Hardcoded, not
// client-supplied, so this route can't be pointed at an arbitrary URL.
const RACE_RECAP_DOC_EXPORT_URL = "https://docs.google.com/document/d/1mp4oK11UmuYYt0cnc1f9E7q8MTfsHe3FSwkKQHF_KMU/export?format=txt";

// Date-section boundaries: see parseRaceRecapHeaderLine() / findRaceRecapDateSections().

// Race marker: "R#" at the START of its own line, optionally followed —
// still on that SAME line only — by "(...conditions...)" and/or a —/:
// separator (covers both styles the doc has used: "R1 — text" / "R1
// (conditions): text" on one line, and "R1:" or bare "R2" alone on its own
// line with the actual recap starting on a later paragraph). Confirmed real
// bug (2026-09-04): an earlier version required the —/: separator to be
// present, which meant an unfilled stub like a bare "R2" with nothing after
// it didn't match as a marker AT ALL — its own line, plus every blank line
// after it, silently got appended as trailing text onto the PREVIOUS race's
// recap instead of being skipped. The [ \t]* here (not \s*) is what fixes
// it: the hunt for optional conditions/separator can never cross a line
// break looking for one, so a marker with nothing else on its line matches
// cleanly as just that bare "R#" and nothing more leaks into it or out of
// the race before it. A genuinely empty stub (nothing at all before the
// next marker) still safely produces no recap — now because its captured
// content comes back empty, not because the marker itself failed to match.
// Widened 2026-10-17 (same "tolerate small format differences" ask as the
// date headers): "R1", "R 1", "R#1", "r1", and "Race 1" / "RACE #1" — the
// spelled-out form only when nothing but a separator/conditions follows on
// that line, so a note that starts "Race 3 winner came back..." stays text.
// A line that lists several races ("R2 R6 R9 were on OUTER TURF", real,
// 9/3/2026) is a note too, not R2's start.
const RACE_RECAP_RACE_MARKER = /^[ \t]*(?:R[ \t]*#?[ \t]*(\d{1,2})\b(?![ \t]*[,&/]?[ \t]*R[ \t]*\d)|Race[ \t]*#?[ \t]*(\d{1,2})\b(?=[ \t]*(?:$|[(:—–\-.])))[ \t]*(?:\([^)]*\))?[ \t]*(?:[—–:\-.][ \t]*)?/gim;

// Collapses the doc's hard mid-sentence line-wraps into spaces while still
// preserving a genuine blank-line paragraph break as one — verified
// byte-for-byte against every already-imported race's stored text before
// this route shipped (2026-09-04).
function cleanRaceRecapDocText(raw) {
  return raw
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
}

// A track name alone on the first non-blank line UNDER a bare date header
// counts as that section's label too (added 2026-10-17) — confirmed real,
// the doc's 10/9, 10/10 and 10/11 sections are all "10/9/26" then
// "Belmont" on its own line, so the auto-sync skipped them as unlabeled.
// Only taken when the whole line is letters/spaces AND resolves to exactly
// one tracked track (resolveRaceRecapTrackId), so it's reading a label the
// user actually wrote, never guessing one — a "Card Notes:" or prose line
// there just leaves the section unlabeled, same as before.
function findRaceRecapNextLineTrackLabel(body) {
  const lines = body.replace(/\r/g, "").split("\n").slice(1);
  const next = (lines.find((l) => l.trim()) || "").trim();
  if (!/^[A-Za-z][A-Za-z .]{0,30}$/.test(next)) return null;
  return resolveRaceRecapTrackId(next) ? next : null;
}

// Line-by-line date-header reader (rewritten 2026-10-17 — the user's ask:
// "sometimes we just format things similar but a tad different," so this
// has to tolerate variations instead of matching one or two exact header
// styles). Confirmed real header styles from the doc itself, all handled:
//   "8/21/26"  "9/20/26 Sunday"  "8/28 — fast dirt / firm turf, dry"
//   "Woodbine - 9/12/26"  "Belmont 10/14/26"  "Belmont 9/24 - Thursday"
//   "Belmont Park 10/1 - Thursday"  "Belmont 10/7"  "Recap 9/3"
//   "10/9/26" with "Belmont" alone on the next line
// plus the obvious near-variants ("Belmont: 10/9/26", "Sat 10/9/26",
// "10/9/26 Belmont", "Belmont 10-9-26", "Belmont Oct 9", ...).
// The hard part is NOT matching notes that just mention a date or odds —
// confirmed real lines from the doc that must stay body text: "wired at
// 7/1;", "Chad Brown had 3/5 fav", "DD 10/9 - Horses that were...", and
// same-day restatements "SAR 8/30 — fast dirt..." / "WO 9/12 —
// CLIFFNOTES". So: words before the date only count if they're a track
// name or weekday (or the old "Track - " dash form, or the date has a
// year); a bare yearless date that would go BACKWARDS from the previous
// section is odds, not a header (the doc runs oldest to newest); and a
// header for the same date as the section it's in, for the same (or no)
// track, is a restatement, not a new section.
const RECAP_WEEKDAY_WORD = /\b(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\b\.?/gi;
const RECAP_MONTH_NUMBER = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const RACE_RECAP_HEADER_LINE = new RegExp(
  String.raw`^[ \t]*(?:([A-Za-z][A-Za-z .'’&]{0,40}?)[ \t]*([-–—:,|]|(?=[ \t]))[ \t]*)?` +
  String.raw`(?:(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d/])` +
  String.raw`|(\d{1,2})[-.](\d{1,2})[-.](\d{2,4})(?!\d)` +
  String.raw`|(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?[ \t]+(\d{1,2})(?:st|nd|rd|th)?\b(?![\/\-.]\d)(?:,?[ \t]+(\d{4}))?)` +
  String.raw`(.*)$`, "i");

function stripRecapHeaderFiller(text) {
  return (text || "").replace(RECAP_WEEKDAY_WORD, " ").replace(/\brecap\b/gi, " ")
    .replace(/[-–—:,|.()]+/g, " ").replace(/\s+/g, " ").trim();
}

// Track name somewhere in the text AFTER the date ("10/9/26 Belmont") —
// whole-word, exact name/alias only (no prefix matching like a leading
// label gets, and no 1-2 letter aliases), since this text can be a
// conditions blurb ("fast dirt / firm turf, dry") where a loose match
// would invent a track. Exactly one track or nothing.
function findTrackNameInRecapHeaderRest(rest) {
  const words = stripDiacritics(stripRecapHeaderFiller(rest).slice(0, 80)).toLowerCase().split(" ").filter(Boolean);
  const found = new Set();
  for (const [trackId, label] of Object.entries(ENTRIES_TRACK_LABEL)) {
    const names = [stripDiacritics(label).toLowerCase(), ...(RACE_RECAP_TRACK_ALIASES[trackId] || []).filter((a) => a.length > 2)];
    for (const name of names) {
      const parts = name.split(" ");
      for (let i = 0; i + parts.length <= words.length; i++) {
        if (parts.every((w, j) => words[i + j] === w)) found.add(trackId);
      }
    }
  }
  return found.size === 1 ? ENTRIES_TRACK_LABEL[[...found][0]] : null;
}

function parseRaceRecapHeaderLine(line) {
  const m = RACE_RECAP_HEADER_LINE.exec(line);
  if (!m) return null;
  const [, prefixRaw, sep, sm, sd, sy, dm, dd, dy, mon, md, my, rest] = m;
  const month = sm ? Number(sm) : dm ? Number(dm) : RECAP_MONTH_NUMBER[mon.toLowerCase().slice(0, 4)] || RECAP_MONTH_NUMBER[mon.toLowerCase().slice(0, 3)];
  const day = Number(sd || dd || md);
  const hasYear = !!(sy || dy || my);
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  // A spelled-out month at a line start can just be prose ("May 5 got
  // loose...") — only a header when nothing but filler follows it.
  if (mon && !hasYear && stripRecapHeaderFiller(rest) && !findTrackNameInRecapHeaderRest(rest)) return null;

  let trackLabel = null;
  if (prefixRaw) {
    const prefix = stripRecapHeaderFiller(prefixRaw);
    const isDash = /[-–—]/.test(sep || "");
    if (prefix) {
      if (resolveRaceRecapTrackId(prefix)) trackLabel = prefix;
      else if (isDash || hasYear) trackLabel = prefix; // the old "Anything - M/D" form, kept as-is; shows as an unknown-label warning
      else return null; // "wired at 7/1", "DD 10/9 - Horses..." — words that aren't a track, no year: body text
    }
  }
  if (!trackLabel) trackLabel = findTrackNameInRecapHeaderRest(rest);
  return { trackLabel, month, day, hasYear, year: hasYear ? Number(sy || dy || my) : null, restEmpty: !stripRecapHeaderFiller(rest) };
}

function findRaceRecapDateSections(docText) {
  const now = new Date();
  const headers = [];
  let offset = 0;
  for (const line of docText.split("\n")) {
    const h = parseRaceRecapHeaderLine(line.replace(/\r$/, "").replace(/^\uFEFF/, ""));
    if (h) {
      const prev = headers[headers.length - 1];
      const year = h.hasYear ? (h.year < 100 ? 2000 + h.year : h.year) : resolveRaceRecapYear(h.month, h.day, now);
      const sortKey = (y, mo, d) => y * 10000 + mo * 100 + d;
      if (prev) {
        const prevKey = sortKey(prev.year, prev.month, prev.day);
        const thisKey = sortKey(year, h.month, h.day);
        const sameDay = prev.month === h.month && prev.day === h.day;
        const prevTrack = resolveRaceRecapTrackId(prev.effectiveLabel);
        const thisTrack = resolveRaceRecapTrackId(h.trackLabel);
        // Same-day, yearless line inside a section: a restatement ("SAR
        // 8/30 — fast dirt...", "WO 9/12 — CLIFFNOTES") unless it names a
        // DIFFERENT track than the section it's in, or names a track and
        // nothing else — "Keeneland 10/10" right under the Belmont 10/10
        // card is a second card that day, not a restatement (confirmed
        // real 2026-10-17 by stripping every header's year from the doc).
        if (sameDay && !h.hasYear) {
          const newCard = thisTrack && ((prevTrack && thisTrack !== prevTrack) || (!prevTrack && h.restEmpty));
          if (!newCard) { offset += line.length + 1; continue; }
        }
        // Bare yearless date going backwards = odds/notes, not a header.
        if (!h.hasYear && !h.trackLabel && thisKey < prevKey) { offset += line.length + 1; continue; }
      }
      // The label as the section will finally see it, including a track
      // name on the line under the date — needed for the same-day check above.
      const effectiveLabel = h.trackLabel || findRaceRecapNextLineTrackLabel(docText.slice(offset, offset + 400));
      headers.push({ ...h, index: offset, year, effectiveLabel });
    }
    offset += line.length + 1;
  }
  return headers.map((h, i) => {
    const body = docText.slice(h.index, i + 1 < headers.length ? headers[i + 1].index : docText.length);
    return {
      // null (not "") when the heading had no track label at all
      trackLabel: h.trackLabel || findRaceRecapNextLineTrackLabel(body) || null,
      month: h.month,
      day: h.day,
      body,
    };
  });
}

// Matches a doc section's captured track label ("Bel", "SA", "Woodbine",
// "Gulf", ...) against one of this app's real track ids. Two checks, either
// one is enough: (1) an explicit alias table for abbreviations that AREN'T
// just a prefix of the real name (confirmed real ones the user actually
// uses: "SA" for Santa Anita, "Gulf" for Gulfstream — neither is a leading
// substring of ENTRIES_TRACK_LABEL's own display name); (2) a generic
// prefix check against ENTRIES_TRACK_LABEL's real display name, which
// covers the common case for free ("Bel"/"Belmont", "Sar"/"Saratoga",
// "Wood"/"Woodbine") without needing an explicit entry for every track.
// Both sides compared lowercase, diacritics-stripped, same normalization
// every other name-matching helper in this file already uses.
const RACE_RECAP_TRACK_ALIASES = {
  santaanita: ["sa"],
  gulfstreampark: ["gulf", "gp"],
  churchilldowns: ["cd"],
  kentuckydowns: ["kd"],
  oaklawnpark: ["op", "oaklawn"],
  ellispark: ["ep"],
  fairgrounds: ["fg"],
  colonialdowns: ["cnl", "colonial"],
  delmar: ["dmr"],
  saratoga: ["sar", "spa"],
  belmont: ["bel", "big a"],
  keeneland: ["kee"],
  woodbine: ["wo"],
};
function raceRecapTrackLabelMatches(trackLabel, trackId) {
  if (!trackLabel) return true; // no label on this section — never excludes a match, same backward-compat reasoning as the null-check at the call site
  const norm = stripDiacritics(trackLabel).toLowerCase().trim();
  const aliases = RACE_RECAP_TRACK_ALIASES[trackId] || [];
  if (aliases.includes(norm)) return true;
  const realName = stripDiacritics(ENTRIES_TRACK_LABEL[trackId] || trackId).toLowerCase();
  return realName.startsWith(norm) || norm.startsWith(realName);
}

function parseRaceRecapsFromSection(sectionBody) {
  const raceMatches = [...sectionBody.matchAll(RACE_RECAP_RACE_MARKER)];
  const recaps = {};
  for (let i = 0; i < raceMatches.length; i++) {
    const m = raceMatches[i];
    const contentStart = m.index + m[0].length;
    const contentEnd = i + 1 < raceMatches.length ? raceMatches[i + 1].index : sectionBody.length;
    const cleaned = cleanRaceRecapDocText(sectionBody.slice(contentStart, contentEnd));
    if (!cleaned || isUnfilledRecapTemplate(cleaned)) continue;
    const raceNumber = Number(m[1] || m[2]);
    recaps[raceNumber] = mergeRepeatedRaceRecap(recaps[raceNumber], cleaned);
  }
  return recaps;
}

// Same race number twice in one day. Used to be "last one wins," which was
// right for 8/30/2026's accidental duplicate paste of R1 but silently threw
// away real text on 9/30/2026, where R1 and R3 each have short notes first
// ("R1: MSW 2YO") and the full recap further down. Now: if one copy
// already contains the other (a duplicate paste, give or take the
// "(conditions):" lead-in), keep the fuller one; otherwise keep both, in
// doc order.
function mergeRepeatedRaceRecap(existing, incoming) {
  if (!existing) return incoming;
  const norm = (t) => t.replace(/^\([^)]*\)\s*:?\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();
  const a = norm(existing), b = norm(incoming);
  if (a.includes(b)) return existing;
  if (b.includes(a)) return incoming;
  return `${existing}\n\n${incoming}`;
}

// The doc's per-race template is pasted in ahead of race day as bare labels
// ("PaceProj:" / "$$$:") and filled in later — confirmed real (2026-10-17),
// an unfilled one was being stored as the literal recap "PaceProj: $$$:"
// and would have shown in entry-alert emails as if it were a real recap.
// Text that is nothing but short "Label:" tokens counts as no recap yet.
function isUnfilledRecapTemplate(text) {
  return /^(?:[^\s:]{1,15}:\s*)+$/.test((text || "").trim());
}

// Never clears a race's recap just because the doc section for it came back
// empty/unmatched (e.g. a stub "R2:" with nothing written yet) — only races
// that actually parsed to real text are included, so upsertRaceRecapsBulk()
// only touches races the doc actually has content for. If you deliberately
// blank out a race's text in the doc, re-syncing won't clear it here — edit
// or clear it directly in Race Recaps instead.
// The whole-card writeup the doc puts right under the date header, above
// the individual "R#" entries — labeled "Full Card Recap:" going forward
// (2026-09-04). Older dates used a bare "CARD:" label instead, checked as a
// fallback so past dates can be backfilled too (2026-09-04). Take the LAST
// "CARD:" match in the pre-race span, not the first — confirmed real quirk
// in the doc's 8/30 section: a stray "CARD:" with nothing after it sits
// right under the date header, and the actual writeup's own "CARD:" comes
// later, further down, still before the first race marker.
// "Card Notes:" folded into the same fallback regex, and a colon-less
// standalone "THE CARD" header checked as a third tier — both confirmed
// real, same meaning as "Full Card Recap:" (2026-09-20, user confirmed
// directly; found live in the doc's own Woodbine 9/12 and Belmont 9/19
// sections, both silently unparsed until this fix).
const FULL_CARD_RECAP_LABEL = /Full\s*Card\s*Recap\s*:\s*/i;
const FULL_CARD_RECAP_FALLBACK_LABEL = /Card(?:\s+Notes)?\s*:\s*/gi;
const FULL_CARD_RECAP_HEADER_LABEL = /^[ \t]*(?:the[ \t]+|full[ \t]+)?card(?:[ \t]+(?:notes|recap))?[ \t]*:?[ \t]*$/im;

function parseFullCardRecapFromSection(sectionBody) {
  // NOTE: sectionBody.match(RACE_RECAP_RACE_MARKER) here would be a real bug
  // — RACE_RECAP_RACE_MARKER carries the /g flag, and .match() on a global
  // regex returns an array of matched STRINGS with no .index at all (that
  // shape only exists on a non-global match), so firstRaceMatch.index would
  // be undefined and .slice(0, undefined) silently returns the WHOLE body —
  // every race's text would leak into "the full-card recap." matchAll()
  // (or, as here, spreading it and taking [0]) is what actually gives back
  // a real match object with a usable .index.
  const [firstRaceMatch] = sectionBody.matchAll(RACE_RECAP_RACE_MARKER);
  const preRaceSpan = firstRaceMatch ? sectionBody.slice(0, firstRaceMatch.index) : sectionBody;

  const primaryMatch = preRaceSpan.match(FULL_CARD_RECAP_LABEL);
  if (primaryMatch) {
    return cleanRaceRecapDocText(preRaceSpan.slice(primaryMatch.index + primaryMatch[0].length));
  }
  const fallbackMatches = [...preRaceSpan.matchAll(FULL_CARD_RECAP_FALLBACK_LABEL)];
  const lastFallback = fallbackMatches[fallbackMatches.length - 1];
  if (lastFallback) {
    return cleanRaceRecapDocText(preRaceSpan.slice(lastFallback.index + lastFallback[0].length));
  }
  const headerMatch = preRaceSpan.match(FULL_CARD_RECAP_HEADER_LABEL);
  if (headerMatch) {
    return cleanRaceRecapDocText(preRaceSpan.slice(headerMatch.index + headerMatch[0].length));
  }
  return "";
}

async function resyncRaceRecapsFromDoc(env, track, date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  if (!m) return { available: false, error: "Invalid date" };
  const month = Number(m[2]), day = Number(m[3]);

  const docRes = await fetch(RACE_RECAP_DOC_EXPORT_URL);
  if (!docRes.ok) return { available: false, error: `Doc fetch failed: ${docRes.status}` };
  const docText = await docRes.text();

  const sections = findRaceRecapDateSections(docText);
  // Two-stage lookup (added 2026-09-29 — see RACE_RECAP_TRACK_ALIASES'
  // comment): filter to date matches first, THEN require the track to
  // actually agree — raceRecapTrackLabelMatches() already treats an
  // unlabeled section as a match for any track, so a single, unlabeled
  // date-match (the common case today) still resolves exactly like before.
  // What changes is a labeled section that names a DIFFERENT track: it's
  // now correctly excluded instead of being the only candidate and getting
  // used anyway — a real mismatch should never fall back to "closest
  // available," same "no guess beats a wrong guess" rule as everywhere
  // else in this file.
  const dateCandidates = sections.filter((s) => s.month === month && s.day === day);
  if (!dateCandidates.length) return { available: false, error: "No section for this date found in the doc" };
  const section = dateCandidates.find((s) => raceRecapTrackLabelMatches(s.trackLabel, track));
  if (!section) {
    return { available: false, error: `Found ${dateCandidates.length} section(s) for this date, but none labeled for ${track}` };
  }

  const recapsByRace = parseRaceRecapsFromSection(section.body);
  const fullCardRecap = parseFullCardRecapFromSection(section.body);
  if (!Object.keys(recapsByRace).length && !fullCardRecap) {
    return { available: false, error: "Found this date in the doc, but nothing parsed out of it" };
  }
  const result = await upsertRaceRecapsBulk(env, track, date, recapsByRace, { fullCardRecap: fullCardRecap || undefined });
  if (!result.available) return result;
  return {
    available: true, track, date,
    updatedRaces: Object.keys(recapsByRace).map(Number).sort((a, b) => a - b),
    fullCardRecapUpdated: !!fullCardRecap,
  };
}

// Reverse of raceRecapTrackLabelMatches() above — given a doc section's
// captured label, find which single tracked track it means. Explicit user
// decision (2026-10-09): an UNLABELED section is never guessed here, unlike
// the manual "Re-sync" button's own behavior (which can safely assume "the
// track you're currently viewing" since a human already chose it) — a
// scheduled job has no such context, and this doc's sections are mostly
// unlabeled by default, so guessing would risk silently filing a recap
// under the wrong track. Same caution if a label matches MORE than one
// track (shouldn't happen with the current alias table, but a tie is
// exactly the kind of ambiguity this function exists to refuse to resolve).
function resolveRaceRecapTrackId(trackLabel) {
  if (!trackLabel) return null;
  const matches = Object.keys(ENTRIES_TRACK_LABEL).filter((trackId) => raceRecapTrackLabelMatches(trackLabel, trackId));
  return matches.length === 1 ? matches[0] : null;
}

// The doc's own date markers are bare "M/D", no year (see
// findRaceRecapDateSections()) — fine for a human re-syncing a
// specific archived date they already know the year for, but this
// auto-sync job has no such context. A recap is always written about a
// race that's already happened, so: assume the current year, unless that
// would place the date in the FUTURE relative to right now, in which case
// it must mean last year's running of that same calendar date instead
// (handles the Dec/Jan boundary — e.g. a "12/28" recap posted in early
// January means last December, not 11 months from now).
function resolveRaceRecapYear(month, day, now) {
  const thisYear = now.getUTCFullYear();
  const candidate = Date.UTC(thisYear, month - 1, day);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return candidate > today ? thisYear - 1 : thisYear;
}

// Scheduled counterpart to the manual "Re-sync" button — one doc fetch
// covers every date/track section in it (parsing is already whole-doc, see
// findRaceRecapDateSections()), so this costs barely more than a single
// resync call despite covering everything explicitly labeled. Runs on
// RECAP_SYNC_CRON (every 30 min) specifically so an edit to the doc shows
// up without anyone needing to click Re-sync — see that constant's own
// comment. Skips unlabeled sections entirely (resolveRaceRecapTrackId's own
// comment explains why) and skips a write entirely when the freshly-parsed
// content is byte-identical to what's already stored — upsertRaceRecapsBulk()
// itself always writes unconditionally, and without this guard a 30-minute
// cadence would rewrite every labeled section's raceday record (and rebuild
// its recap-index) on every single run regardless of whether the doc
// actually changed, burning KV write quota for nothing (this project has a
// real prior KV write-quota incident on record).
async function autoResyncRaceRecapsFromDoc(env) {
  const issues = [];
  const docRes = await fetch(RACE_RECAP_DOC_EXPORT_URL);
  if (!docRes.ok) {
    const { year, month, day } = nyNowParts();
    issues.push({ key: `docfetch:${year}-${month}-${day}`, message: `Couldn't download the Race Recap Google Doc (HTTP ${docRes.status}) — nothing synced this run. If this keeps happening, check the doc is still shared "anyone with the link can view."` });
    await recordRecapSyncIssues(env, issues);
    return { available: false, error: `Doc fetch failed: ${docRes.status}`, issues };
  }
  const docText = await docRes.text();
  const sections = findRaceRecapDateSections(docText);
  const now = new Date();
  const { year: nyY, month: nyM, day: nyD } = nyNowParts();
  const nyToday = Date.UTC(nyY, nyM - 1, nyD);

  let skippedUnlabeled = 0, skippedNoContent = 0, skippedUnchanged = 0, updated = 0, noArchiveYet = 0;
  for (const section of sections) {
    const year = resolveRaceRecapYear(section.month, section.day, now);
    const date = `${year}-${String(section.month).padStart(2, "0")}-${String(section.day).padStart(2, "0")}`;
    const ageDays = Math.round((nyToday - Date.UTC(year, section.month - 1, section.day)) / 86400000);
    const inAlertWindow = ageDays <= RECAP_SYNC_ALERT_WINDOW_DAYS;
    const header = section.body.split(/\r?\n/)[0].trim().slice(0, 60);
    const mdy = `${section.month}/${section.day}/${year}`; // user rule: every date shown as month/day/year

    const restartedAt = findRestartedRaceSequence(section.body);
    if (restartedAt != null && inAlertWindow) {
      issues.push({ key: `restart:${date}:${section.trackLabel || ""}`, message: `"${header}": the races start over at R${restartedAt} partway down. Either another day's date header wasn't recognized (give it its own line, e.g. "Belmont 10/9/2026"), or the race template got pasted twice (delete the extra copy).` });
    }

    const trackId = resolveRaceRecapTrackId(section.trackLabel);
    if (!trackId) {
      skippedUnlabeled++;
      // An unlabeled day that's already stored, word for word, on some
      // track (hand-synced with the Re-sync button) is filed — no warning.
      if (inAlertWindow && !section.trackLabel && await recapSectionAlreadyStoredSomewhere(env, section, date)) continue;
      if (inAlertWindow) {
        issues.push(section.trackLabel
          ? { key: `badlabel:${date}:${section.trackLabel}`, message: `"${header}": "${section.trackLabel}" isn't a track name the sync recognizes, so this day was skipped. Use the track's name (e.g. "Belmont", "Keeneland").` }
          : { key: `unlabeled:${date}`, message: `"${header}" has no track name, so the auto-sync skipped it. Add the track to the header, e.g. "Belmont - ${mdy}" (or put the track name alone on the line right under the date).` });
      }
      continue;
    }

    const recapsByRace = parseRaceRecapsFromSection(section.body);
    const fullCardRecap = parseFullCardRecapFromSection(section.body);
    const hasContent = Object.keys(recapsByRace).length > 0 || !!fullCardRecap;

    const key = racedayKvKey(trackId, date);
    const existingRaw = await env.STABLE_KV.get(key);
    if (!existingRaw) {
      if (!hasContent) { skippedNoContent++; continue; }
      noArchiveYet++; // same as upsertRaceRecapsBulk()'s own "nothing to attach this to yet" case
      // Same-day is normal (the card may not have been saved yet) and gets
      // retried every 30 min; only a day that's STILL missing tomorrow is a
      // real gap worth flagging.
      if (inAlertWindow && ageDays >= 1) {
        issues.push({ key: `noarchive:${trackId}:${date}`, message: `${ENTRIES_TRACK_LABEL[trackId] || trackId} ${mdy} has recaps in the doc, but that race day was never saved in the command center, so there's nothing to attach them to. Open that day's card in the command center so it saves — the next sync attaches the recaps.` });
      }
      continue;
    }
    const existing = JSON.parse(existingRaw);
    const existingRecaps = existing.raceRecaps || {};
    // Clear any unfilled template text an earlier sync already stored —
    // upsertRaceRecapsBulk() only clears a race it's explicitly passed "".
    Object.entries(existingRecaps).forEach(([raceNum, text]) => {
      if (isUnfilledRecapTemplate(text) && !(raceNum in recapsByRace)) recapsByRace[raceNum] = "";
    });
    if (!Object.keys(recapsByRace).length && !fullCardRecap) { skippedNoContent++; continue; }
    const sameRaceRecaps = Object.keys(recapsByRace).length === Object.keys(existingRecaps).length
      && Object.entries(recapsByRace).every(([raceNum, text]) => (existingRecaps[raceNum] || "").trim() === text.trim());
    const sameFullCard = (fullCardRecap || "").trim() === (existing.fullCardRecap || "").trim();
    if (sameRaceRecaps && sameFullCard) { skippedUnchanged++; continue; }

    const result = await upsertRaceRecapsBulk(env, trackId, date, recapsByRace, { fullCardRecap: fullCardRecap || undefined });
    if (result.available) updated++;
    else issues.push({ key: `upsertfail:${trackId}:${date}`, message: `${ENTRIES_TRACK_LABEL[trackId] || trackId} ${mdy} failed to save: ${result.error || "unknown error"}` });
  }

  await recordRecapSyncIssues(env, issues);
  return { available: true, sectionsFound: sections.length, updated, skippedUnlabeled, skippedNoContent, skippedUnchanged, noArchiveYet, issues };
}

// Every way a recap can fail to reach the command center (and so the
// entry-alert emails) used to be a silent counter in this job's return
// value — confirmed real (2026-10-17): a header-format change in the doc
// ("Belmont 10/14/26", no dash) and a track name moved to the line under
// the date left 10 days of recaps unsynced for over a week with nothing
// flagging it. The user's explicit ask: none can fall through the cracks —
// but NOT by email (explicitly declined, 2026-10-17). So each such case is
// an "issue" saved to KV and shown as a warning at the top of the
// frontend's Race Recaps page (GET /raceday/recap/sync-issues). Rewritten
// only when the set of issues changes, so the 30-min cadence costs no
// extra writes on a quiet run; a fixed issue drops off on the next run.
// Only days within RECAP_SYNC_ALERT_WINDOW_DAYS are checked (was 14 —
// too short, it hid 9/20/2026 and 9/30/2026 holding other days' races),
// and an unlabeled day already stored word-for-word on some track (the
// hand-synced Saratoga 8/21/2026-9/7/2026 sections) doesn't warn.
const RECAP_SYNC_ALERT_WINDOW_DAYS = 60;

async function recapSectionAlreadyStoredSomewhere(env, section, date) {
  const recapsByRace = parseRaceRecapsFromSection(section.body);
  const fullCardRecap = parseFullCardRecapFromSection(section.body);
  for (const trackId of Object.keys(ENTRIES_TRACK_LABEL)) {
    const raw = await env.STABLE_KV.get(racedayKvKey(trackId, date));
    if (!raw) continue;
    const rec = JSON.parse(raw);
    const stored = rec.raceRecaps || {};
    const same = Object.keys(recapsByRace).length === Object.keys(stored).length
      && Object.entries(recapsByRace).every(([n, t]) => (stored[n] || "").trim() === t.trim())
      && (fullCardRecap || "").trim() === (rec.fullCardRecap || "").trim();
    if (same) return true;
  }
  return false;
}
const RECAP_SYNC_ISSUES_KV_KEY = "recapsync:issues";

// Race numbers starting over partway through a day (R1...R9, then R1,
// R2, R3... again) is the tell-tale sign of a missed date header — the next
// day's races landing in this day's section — or a template pasted twice.
// A single race written twice (notes, then the recap) is normal in this
// doc and doesn't count. Returns the race number it restarted at, or null.
function findRestartedRaceSequence(sectionBody) {
  const nums = [...sectionBody.matchAll(RACE_RECAP_RACE_MARKER)].map((m) => Number(m[1] || m[2]));
  let max = 0;
  for (let i = 0; i < nums.length; i++) {
    if (max >= 3 && nums[i] <= 2) {
      const run = nums.slice(i, i + 3);
      if (run.length === 3 && run[1] > run[0] && run[2] > run[1]) return nums[i];
    }
    max = Math.max(max, nums[i]);
  }
  return null;
}

async function recordRecapSyncIssues(env, issues) {
  const stored = JSON.parse((await env.STABLE_KV.get(RECAP_SYNC_ISSUES_KV_KEY)) || "{}");
  const prevByKey = Object.fromEntries((stored.issues || []).map((i) => [i.key, i]));
  const nowIso = new Date().toISOString();
  const next = issues.map((i) => ({ ...i, since: prevByKey[i.key]?.since || nowIso }));
  const changed = next.length !== (stored.issues || []).length
    || next.some((i) => !prevByKey[i.key] || prevByKey[i.key].message !== i.message);
  if (changed) await env.STABLE_KV.put(RECAP_SYNC_ISSUES_KV_KEY, JSON.stringify({ issues: next, updatedAt: nowIso }));
}

function trackConditionsKvKey(track, date) {
  const safeTrack = track.replace(/[^a-z0-9_-]/gi, "").slice(0, 40);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "invalid";
  return `trackconditions:${safeTrack}:${safeDate}`;
}

// One KV entry per track per exact day (same shape/reasoning as
// trackConditionsKvKey above, not weatherlog/biaslog's whole-array-per-
// track scheme) — a day's entries+results is a much bigger payload than a
// weather-log row, and there's no reason to read-modify-write an entire
// history array just to update today's snapshot.
function racedayKvKey(track, date) {
  const safeTrack = track.replace(/[^a-z0-9_-]/gi, "").slice(0, 40);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "invalid";
  return `raceday:${safeTrack}:${safeDate}`;
}

// Fills in results for already-archived race days that only ever got their
// entries saved — confirmed real gap: saveRaceDaySnapshot() (client) only
// ever writes when someone actually has that track/date's card open while
// results are posting (see /raceday POST's own comment), so a day nobody
// was watching keeps an entries-only snapshot forever with no way to
// self-correct. Runs once a day on SIDE_JOBS_CRON's 13:30 UTC fire (see
// runSideJobs()) and via
// /debug-backfill-raceday-results for on-demand/manual use. Bounded to a
// trailing window so a caught-up backlog doesn't re-check the same old,
// permanently-resultless dates (rained out, canceled, etc.) every run.
// Confirmed real problem via a live audit (2026-09-03): 227 redundant notes
// across 210 groups, all the SAME source article getting auto-imported
// twice a few days apart (re-scraped before the pipeline's own "already
// imported" check caught up, or a source republishing under a fresh
// timestamp). Detection is deliberately narrow — same trainer, same horse,
// and BYTE-IDENTICAL note text (after trimming and collapsing whitespace
// runs, to still catch a pure formatting-only re-scrape) — because a wider
// signal like "same source link" turned out to be unreliable: audited all
// 39 same-trainer+horse+link groups whose text differs, and every one of
// them was two genuinely different quotes from the same article (trainer
// AND jockey both quoted about the same horse, or two separate paragraphs),
// not a duplicate. Auto-merging on that signal would have deleted real,
// distinct content. Exact-text matching has no such risk — the two notes
// say the literal same thing, so keeping only the earlier one loses
// nothing. Runs once a day on SIDE_JOBS_CRON's 13:30 UTC fire, same as
// backfillRaceDayResults() above, and via /debug-dedupe-notes for on-demand/manual use.
function dedupeNoteKey(n) {
  const norm = (s) => (s || "").trim().replace(/\s+/g, " ").toLowerCase();
  return `${norm(n.trainer)}|${norm(n.horse)}|${norm(n.note)}`;
}
async function dedupeStableTourNotes(env) {
  const notes = await readNotes(env);
  const groups = new Map();
  notes.forEach((n) => {
    const key = dedupeNoteKey(n);
    if (!key.trim()) return; // a note with no trainer/horse/text at all — nothing to key on, leave it alone
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  });

  const toRemove = new Set();
  const examples = [];
  let duplicateGroups = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    duplicateGroups++;
    // Earliest capturedAt wins (falls back to array order — the earlier
    // occurrence in the stored list — when capturedAt is missing on an old
    // note, so this never throws away the ONLY copy of something).
    const sorted = [...group].sort((a, b) => (a.capturedAt || "").localeCompare(b.capturedAt || ""));
    const [keep, ...dupes] = sorted;
    dupes.forEach((d) => toRemove.add(d.id));
    if (examples.length < 10) {
      examples.push({ trainer: keep.trainer, horse: keep.horse, kept: keep.id, removed: dupes.map((d) => d.id) });
    }
  }

  if (!toRemove.size) {
    return { totalBefore: notes.length, totalAfter: notes.length, duplicateGroups: 0, removed: 0, examples: [] };
  }
  const filtered = notes.filter((n) => !toRemove.has(n.id));
  await env.STABLE_KV.put("notes", JSON.stringify(filtered));
  await bumpDataVersion(env);
  return { totalBefore: notes.length, totalAfter: filtered.length, duplicateGroups, removed: toRemove.size, examples };
}

// Finds each requested horse's most recent ACTUAL previous start (any
// track) strictly before `beforeDate`, scanning the raceday:* archive ONCE
// for every horse in the request together — a card can have 80+ horses
// across its races, and re-running a full archive scan per horse would
// multiply KV reads for no reason. Confirmed cheap to do this way: the
// archive is opportunistic (only written when someone had that track/date's
// Entries or Results tab open — see /raceday POST's own comment), so real
// volume is tens to a few hundred keys total, not a full historical
// database — capped at RACEDAY_LOOKUP_MAX_DAYS below purely as a defensive
// bound, same spirit as /raceday/dates' 60-day cap.
//
// A horse whose entry that day was scratched doesn't count as a "start" —
// keeps scanning further back for a day it actually ran, using the same
// per-horse `scratched` field the rest of the app already treats as ground
// truth (no separate results cross-check: results shape varies by source
// and 3 of 4 sources don't repeat raceType/purse on the result object at
// all, so entries[].scratched is the only consistently-available signal).
const RACEDAY_LOOKUP_MAX_DAYS = 200;
async function findPreviousStarts(env, horseNames, beforeDate) {
  // Stripped the same way as every notes<->entries match in this file
  // (horseMatchKey/normalizeHorseNameForRecap) — a foreign-bred horse's
  // archived entry and its current one both carry the country suffix in
  // practice, but a source/format change between the two snapshots is
  // exactly the kind of mismatch that silently hid quotes elsewhere
  // (confirmed real 2026-10-26); stripping here closes the same gap for
  // class-movement/trainer-angle lookups.
  const wanted = new Set(horseNames.map((n) => stripHorseCountrySuffix((n || "").trim().toLowerCase())).filter(Boolean));
  const found = new Map(); // lowercased horse name -> previous-start record
  if (!wanted.size) return {};

  const listed = await env.STABLE_KV.list({ prefix: "raceday:" });
  const candidates = listed.keys
    .map((k) => {
      const m = k.name.match(/^raceday:([^:]+):(\d{4}-\d{2}-\d{2})$/);
      return m ? { key: k.name, track: m[1], date: m[2] } : null;
    })
    .filter((c) => c && c.date < beforeDate)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)) // newest first
    .slice(0, RACEDAY_LOOKUP_MAX_DAYS);

  for (const c of candidates) {
    if (found.size >= wanted.size) break; // every requested horse already resolved
    const raw = await env.STABLE_KV.get(c.key);
    if (!raw) continue;
    let record;
    try { record = JSON.parse(raw); } catch { continue; }
    const races = Array.isArray(record.entries) ? record.entries : [];
    for (const race of races) {
      const horses = Array.isArray(race.horses) ? race.horses : [];
      for (const h of horses) {
        const key = stripHorseCountrySuffix((h.name || "").trim().toLowerCase());
        if (!key || !wanted.has(key) || found.has(key) || h.scratched) continue;
        found.set(key, {
          track: c.track,
          date: c.date,
          raceNumber: race.raceNumber,
          raceType: race.raceType || null,
          purse: race.purse || null,
          distanceLabel: race.distanceLabel || null,
          surface: race.surface || null,
          medication: h.medication || null,
        });
      }
    }
  }

  const result = {};
  horseNames.forEach((n) => {
    result[n] = found.get(stripHorseCountrySuffix((n || "").trim().toLowerCase())) || null;
  });
  return result;
}

// Trainer Angle Stats — for every trainer, real win% by "days since this
// SAME horse's own previous archived start" bucket, compared against that
// trainer's own overall win% (an angle only matters relative to a
// trainer's own baseline, not as a raw number — a trainer who wins
// everything at 27% doesn't have a "short layoff" angle just because 27%
// sounds good). Scans the WHOLE raceday:* archive once (not a lookback
// window like backfillRaceDayResults — real sample size needs every day on
// record), matching each race's entries against that same day's results by
// raceNumber, then horse name, the same way readRaceRecap-style code
// elsewhere in this file already does. Verified by hand against the exact
// same computation done in a standalone Python script over a real
// downloaded copy of the Saratoga+Belmont archive (2026-09-19) — e.g.
// Linda Rice: 21-for-79 (27%) in the 0-30 day bucket vs 40-for-207 (19%)
// overall — before this function was written, so the JS is checked against
// known-correct numbers, not just "looks reasonable."
const TRAINER_ANGLE_STATS_KV_KEY = "trainer-angle-stats";
const TRAINER_ANGLE_BUCKET_MIN_SAMPLES = 8; // below this, a bucket's win% is noise, not a real angle
function layoffBucketFor(days) {
  if (days <= 30) return "0-30 days";
  if (days <= 60) return "31-60 days";
  if (days <= 90) return "61-90 days";
  return "91+ days";
}
function daysBetween(dateStrA, dateStrB) {
  const a = Date.UTC(...dateStrA.split("-").map(Number));
  const b = Date.UTC(...dateStrB.split("-").map(Number));
  return Math.round((b - a) / 86400000);
}
async function computeTrainerAngleStats(env) {
  const listed = await env.STABLE_KV.list({ prefix: "raceday:" });
  const byHorse = new Map(); // lowercased horse name -> chronological start records

  for (const key of listed.keys) {
    const m = key.name.match(/^raceday:([^:]+):(\d{4}-\d{2}-\d{2})$/);
    if (!m) continue;
    const raw = await env.STABLE_KV.get(key.name);
    if (!raw) continue;
    let record;
    try { record = JSON.parse(raw); } catch { continue; }
    const entries = Array.isArray(record.entries) ? record.entries : [];
    const resultsByRace = new Map((record.results || []).map((r) => [r.raceNumber, r]));

    for (const race of entries) {
      const result = resultsByRace.get(race.raceNumber);
      let winnerKey = null;
      if (result && Array.isArray(result.finishOrder)) {
        const winner = result.finishOrder.find((f) => f.finishPosition === 1);
        if (winner && winner.horseName) winnerKey = stripHorseCountrySuffix(winner.horseName.trim().toLowerCase());
      }
      for (const h of (race.horses || [])) {
        if (h.scratched || !h.name || !h.trainer) continue;
        const horseKey = stripHorseCountrySuffix(h.name.trim().toLowerCase());
        if (!byHorse.has(horseKey)) byHorse.set(horseKey, []);
        byHorse.get(horseKey).push({
          trainer: h.trainer.trim(), date: m[2], hasResult: !!result,
          won: winnerKey === horseKey,
        });
      }
    }
  }

  const overall = new Map(); // trainer -> {starts, wins}
  const buckets = new Map(); // trainer -> {bucketLabel -> {starts, wins}}
  const bump = (map, key, sub, won) => {
    if (!map.has(key)) map.set(key, new Map());
    const inner = map.get(key);
    if (!inner.has(sub)) inner.set(sub, { starts: 0, wins: 0 });
    const cell = inner.get(sub);
    cell.starts++;
    if (won) cell.wins++;
  };

  for (const starts of byHorse.values()) {
    starts.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    for (const s of starts) {
      if (!s.hasResult) continue;
      bump(overall, s.trainer, "overall", s.won);
    }
    for (let i = 1; i < starts.length; i++) {
      const prev = starts[i - 1];
      const cur = starts[i];
      if (!cur.hasResult) continue;
      const days = daysBetween(prev.date, cur.date);
      if (days <= 0) continue;
      bump(buckets, cur.trainer, layoffBucketFor(days), cur.won);
    }
  }

  const trainers = {};
  const allTrainerNames = new Set([...overall.keys(), ...buckets.keys()]);
  for (const trainer of allTrainerNames) {
    const overallCell = overall.get(trainer)?.get("overall") || { starts: 0, wins: 0 };
    const bucketMap = buckets.get(trainer);
    const bucketOut = {};
    if (bucketMap) for (const [label, cell] of bucketMap) bucketOut[label] = cell;
    trainers[trainer] = { overall: overallCell, buckets: bucketOut };
  }

  const stats = { computedAt: new Date().toISOString(), minSamples: TRAINER_ANGLE_BUCKET_MIN_SAMPLES, trainers };
  await env.STABLE_KV.put(TRAINER_ANGLE_STATS_KV_KEY, JSON.stringify(stats));
  return stats;
}

const RACEDAY_BACKFILL_LOOKBACK_DAYS = 10;
async function backfillRaceDayResults(env) {
  const cutoff = new Date(Date.now() - RACEDAY_BACKFILL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const listed = await env.STABLE_KV.list({ prefix: "raceday:" });
  let checked = 0;
  let backfilled = 0;
  for (const key of listed.keys) {
    const m = key.name.match(/^raceday:([^:]+):(\d{4}-\d{2}-\d{2})$/);
    if (!m) continue;
    const [, track, date] = m;
    if (date < cutoff) continue; // too old — not worth re-checking forever
    const resultsSource = RESULTS_SOURCE_BY_TRACK[track];
    if (!resultsSource) continue; // no results source wired for this track

    const raw = await env.STABLE_KV.get(key.name);
    if (!raw) continue;
    const record = JSON.parse(raw);
    // Bug fixed 2026-10-04: used to skip once ANY results array existed, but
    // every source (fetchNyraResultsDay/fetchDmtcResultsDay/
    // fetchSportingLifeResultsDay/fetchSmartPonyResultsDay) always returns
    // one entry per race in the card, with isFinal:false placeholders for
    // races that haven't run yet — so a snapshot taken mid-card (e.g. the
    // once-daily run catching a card after only its early races had gone
    // final) got treated as "done" forever, permanently stranding the later
    // races at isFinal:false with zero finishers. Confirmed live on
    // Belmont's 2026-10-03 card: races 1-4 final, 5-11 stuck for 2 days
    // until this fix shipped. Now only skips once every race in the card is
    // actually final. (A race that's genuinely cancelled/abandoned will
    // never satisfy that and gets re-checked daily until it ages out past
    // RACEDAY_BACKFILL_LOOKBACK_DAYS — an acceptable bounded cost.)
    if (Array.isArray(record.results) && record.results.length && record.results.every(r => r.isFinal)) continue;

    checked++;
    let result;
    try {
      result = resultsSource === "dmtc" ? await fetchDmtcResultsDay(date)
        : resultsSource === "sportinglife" ? await fetchSportingLifeResultsDay(track, date)
        : resultsSource === "smartpony" ? await fetchSmartPonyResultsDay(track, date)
        : await fetchNyraResultsDay(track, date);
    } catch (err) {
      // best-effort — one bad fetch shouldn't block the rest of the batch.
      // Can include Cloudflare's own "Too many subrequests by single Worker
      // invocation" when several stale days need checking in one run —
      // self-healing, since a skipped day just gets retried on the next run.
      continue;
    }
    const races = result?.races || [];
    if (!races.length) continue; // still nothing to backfill — card hasn't gone final yet, or genuinely no results

    await env.STABLE_KV.put(key.name, JSON.stringify({ ...record, results: races, capturedAt: new Date().toISOString() }));
    backfilled++;
  }
  return { checked, backfilled };
}

// Job #16's dedup record — one KV entry per horse per race, so a horse that
// stays entered across several cron runs (or gets rechecked on a later date
// as its card firms up) only ever triggers one email. TTL'd (see
// runEntryAlerts()) rather than kept forever, since once a date is long
// past there's no reason to keep remembering it was already notified.
// runLabel added 2026-09-17 ("am" | "eve") so the new evening (day-before)
// send and the existing morning (day-of) send never suppress each other —
// confirmed real ask: both sends should go out in full even when nothing
// changed between them, not have the morning email come back empty because
// the evening one already covered those horses. Each label still dedupes
// against itself (a retried/duplicate firing of the SAME run won't re-send),
// it just no longer dedupes across the other run.
function raceNotifyKvKey(track, date, raceNumber, horseName, runLabel = "am") {
  const safeTrack = track.replace(/[^a-z0-9_-]/gi, "").slice(0, 40);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "invalid";
  const safeHorse = (horseName || "").trim().toLowerCase().replace(/[^a-z0-9]/gi, "").slice(0, 60);
  const safeRunLabel = runLabel === "eve" ? "eve" : "am";
  return `racenotify:${safeTrack}:${safeDate}:${raceNumber}:${safeHorse}:${safeRunLabel}`;
}

async function readBiasLog(env, track) {
  const raw = await env.STABLE_KV.get(biasLogKvKey(track));
  const parsed = raw ? JSON.parse(raw) : [];
  return Array.isArray(parsed) ? parsed : [];
}

async function readState(env) {
  const [trainersRaw, notesRaw, trainerMetaRaw, jockeysRaw, jockeyMetaRaw, versionRaw] = await Promise.all([
    env.STABLE_KV.get("trainers"),
    env.STABLE_KV.get("notes"),
    env.STABLE_KV.get("trainerMeta"),
    env.STABLE_KV.get("jockeys"),
    env.STABLE_KV.get("jockeyMeta"),
    env.STABLE_KV.get("dataVersion"),
  ]);
  return {
    trainers: trainersRaw ? JSON.parse(trainersRaw) : [],
    notes: notesRaw ? JSON.parse(notesRaw) : [],
    // name -> { source, addedAt } — how/where each tracked trainer was
    // added (manual add, or which auto-import source). Only ever set at
    // add time, never overwritten by a later re-add of the same name, so
    // it reflects genuine provenance rather than most-recent-touch.
    trainerMeta: trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {},
    // Jockeys tracked as a fully separate roster from trainers (added
    // 2026-09-20) — a note's `jockey` field is used INSTEAD OF `trainer`,
    // never both, since a note is fundamentally "this person's quote about
    // this horse" and the role is implied by which field is set. See
    // notesForHorse()'s own comment for why a jockey-attributed note
    // already flows through to Entries/emails with zero extra matching
    // logic — it takes the same "no trainer" path a manually-added
    // trainer-less note already used.
    jockeys: jockeysRaw ? JSON.parse(jockeysRaw) : [],
    jockeyMeta: jockeyMetaRaw ? JSON.parse(jockeyMetaRaw) : {},
    version: versionRaw || "0",
  };
}

// Narrower reads for routes that only ever touch one slice of the state —
// added because every route used to call readState() and pull the full
// trainers+notes+trainerMeta blob (notes alone is multiple MB at real
// data volume) even when it only needed, say, the notes array. Doesn't
// change what gets WRITTEN (still one blob per key — see readState's own
// comment on why that's not being redesigned), just avoids the wasted
// read+parse of the other two keys on routes that never touch them.
async function readNotes(env) {
  const raw = await env.STABLE_KV.get("notes");
  return raw ? JSON.parse(raw) : [];
}

async function readTrainers(env) {
  const raw = await env.STABLE_KV.get("trainers");
  return raw ? JSON.parse(raw) : [];
}

async function readNotesAndTrainers(env) {
  const [notesRaw, trainersRaw] = await Promise.all([
    env.STABLE_KV.get("notes"),
    env.STABLE_KV.get("trainers"),
  ]);
  return {
    notes: notesRaw ? JSON.parse(notesRaw) : [],
    trainers: trainersRaw ? JSON.parse(trainersRaw) : [],
  };
}

// Same as readNotesAndTrainers() plus the tracked jockeys roster — added so
// the quote-import jobs (BloodHorse/TDN main/HRN/TDN Notebook/DRF) can
// resolve a quoted name against jockeys too, not just trainers (see
// resolveTrackedTrainer()'s own comment: it's a generic name-matcher, not
// trainer-specific — these jobs just never had a jockey list to pass it).
async function readNotesTrainersAndJockeys(env) {
  const [notesRaw, trainersRaw, jockeysRaw] = await Promise.all([
    env.STABLE_KV.get("notes"),
    env.STABLE_KV.get("trainers"),
    env.STABLE_KV.get("jockeys"),
  ]);
  return {
    notes: notesRaw ? JSON.parse(notesRaw) : [],
    trainers: trainersRaw ? JSON.parse(trainersRaw) : [],
    jockeys: jockeysRaw ? JSON.parse(jockeysRaw) : [],
  };
}

async function readTrainersAndMeta(env) {
  const [trainersRaw, trainerMetaRaw] = await Promise.all([
    env.STABLE_KV.get("trainers"),
    env.STABLE_KV.get("trainerMeta"),
  ]);
  return {
    trainers: trainersRaw ? JSON.parse(trainersRaw) : [],
    trainerMeta: trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {},
  };
}

// Jockeys' own parallel roster — same shape as readTrainersAndMeta() above.
async function readJockeysAndMeta(env) {
  const [jockeysRaw, jockeyMetaRaw] = await Promise.all([
    env.STABLE_KV.get("jockeys"),
    env.STABLE_KV.get("jockeyMeta"),
  ]);
  return {
    jockeys: jockeysRaw ? JSON.parse(jockeysRaw) : [],
    jockeyMeta: jockeyMetaRaw ? JSON.parse(jockeyMetaRaw) : {},
  };
}

// Bumped once per mutating call to trainers/notes/trainerMeta, right
// alongside the write(s) that actually happen — lets the client check
// GET /data/version (one tiny KV read) instead of re-pulling the full
// dataset on every 5-minute poll just to find out nothing changed.
async function bumpDataVersion(env) {
  try {
    await env.STABLE_KV.put("dataVersion", Date.now().toString());
  } catch (err) {
    // best-effort — a missed bump just costs one extra full client refetch
    // next time, not stale data (the client still has its old copy either way)
  }
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

// TurfTrax's "weather-date"/"weather-last-update" strings ("19/08/26",
// "6:08pm") are already Europe/London local time — the station sits at
// Ascot. Comparing them against "now" computed in the same zone lets us
// get an accurate age in minutes without ever needing to know the actual
// UTC offset (GMT vs BST) — both timestamps get treated as if they were
// UTC and subtracted, which is valid as long as they're the same
// wall-clock zone, true here by construction.
function parseTurftraxLocalParts(dateStr, timeStr) {
  const dm = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(dateStr || "");
  const tm = /^(\d{1,2}):(\d{2})(am|pm)$/i.exec(timeStr || "");
  if (!dm || !tm) return null;
  let hour = parseInt(tm[1], 10);
  const isPm = tm[3].toLowerCase() === "pm";
  if (isPm && hour !== 12) hour += 12;
  if (!isPm && hour === 12) hour = 0;
  return {
    year: 2000 + parseInt(dm[3], 10), month: parseInt(dm[2], 10), day: parseInt(dm[1], 10),
    hour, minute: parseInt(tm[2], 10),
  };
}

function londonNowParts() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute") };
}

function minutesBetweenLocalParts(earlier, later) {
  const a = Date.UTC(earlier.year, earlier.month - 1, earlier.day, earlier.hour, earlier.minute);
  const b = Date.UTC(later.year, later.month - 1, later.day, later.hour, later.minute);
  return Math.round((b - a) / 60000);
}

const mmToInches = (mm) => (typeof mm === "number" ? mm / 25.4 : null);
const cToF = (c) => (typeof c === "number" ? (c * 9) / 5 + 32 : null);

// Maps TurfTrax's WDV API Stream payload (see job #12's comment) to the
// subset of fields the client actually overlays onto Open-Meteo's current
// conditions. Deliberately excludes anything Open-Meteo already covers at
// least as well (forecast, AQI, soil moisture) and anything not confirmed
// stable across visits (the payload also carries a raw debug "trace" field
// with SQL and internal state — not returned here, only the structured
// "content" block is).
function parseTurftraxConditions(payload) {
  const c = payload.content || {};
  const readingParts = parseTurftraxLocalParts(c["weather-date"], c["weather-last-update"]);
  const ageMinutes = readingParts ? minutesBetweenLocalParts(readingParts, londonNowParts()) : null;
  return {
    ageMinutes,
    stationActivityStatus: c.stationActivityStatus ?? null,
    lastUpdateLabel: c["weather-last-update"] ?? null,
    temperatureF: cToF(c["temperature-current"]),
    humidityPct: typeof c["humidity-current"] === "number" ? c["humidity-current"] : null,
    windSpeedMph: typeof c["windspeed-current"] === "number" ? c["windspeed-current"] : null,
    windGustMph: typeof c["windgust-current"] === "number" ? c["windgust-current"] : null,
    windDirectionDeg: typeof c["winddirection-current"] === "number" ? c["winddirection-current"] : null,
    windDirectionText: c["winddirection-text"] ?? null,
    rainSinceMidnightIn: mmToInches(c["rain1-since"]),
    rain24hIn: mmToInches(c["rain1-24hr"]),
    rain7dIn: mmToInches(c["rain1-7day"]),
    trackType: c.trackType ?? null,
    goingRaceDate: c["going-race-date"] ?? null,
  };
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(), ...extraHeaders },
  });
}

// Minimal regex-based RSS parser — this feed's shape is stable (WordPress
// core RSS2 output) and a full XML parser isn't available in the Workers
// runtime without a dependency, so this mirrors the same "good enough for a
// known, simple source" approach the rest of this app uses for its other
// free/keyless feeds.
function parseFeedItems(xml) {
  const items = [];
  const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  for (const block of itemBlocks) {
    const title = extractTag(block, "title");
    const link = extractTag(block, "link");
    const guid = extractTag(block, "guid");
    const pubDate = extractTag(block, "pubDate");
    if (title && link) items.push({ title, link, guid, pubDate });
  }
  return items;
}

function extractTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`));
  if (!m) return null;
  return (m[1] ?? m[2] ?? "").trim();
}

// "Fasig-Tipton Stable Tour: Todd Pletcher" and "Fasig-Tipton Stable Tour
// with Brad Cox" are the two title conventions this site actually uses for
// single-trainer profiles (verified against real published examples of
// each). "Stable Tour Rewind: ..." pieces (multi-day roundups, not one
// barn) intentionally don't match either and get skipped.
function trainerFromTitle(title) {
  let m = title.match(/Stable Tour:\s*(.+)$/i);
  if (m) return m[1].trim();
  m = title.match(/Stable Tour with\s*(.+)$/i);
  if (m) return m[1].trim();
  return null;
}

// Same dual-pattern heuristic verified against three real articles from
// this site (two different authors, two different formatting conventions):
// some pieces lead each horse's paragraph with "Horse Name: ", others use a
// standalone <h2> heading with just the horse's name. Scoped to the
// <article> boundary so sidebar/related-post headings (which reuse the same
// heading markup) don't get swept in as false "horses".
//
// Confirmed real bug (2026-08-30): a Q&A-style piece (a trainer, or a
// co-trainer pair, interviewed horse-by-horse) alternates "Horse Name:
// description" with "Trainer: 'quote'" paragraphs using the exact same
// "Name: text" shape — the code had no way to tell those apart, so every
// speaker line started a brand-new chunk under the SPEAKER's own name
// ("Casse", "Tonja", "John" — literally the trainer's own name) instead of
// being folded into the horse chunk it was actually answering for. That
// both fabricated fake "horses" out of the trainer's own name AND
// truncated the real horse's chunk down to just its lead-in description,
// silently dropping the actual quote. Trainer name tokens (handling a
// co-trainer "X and Y Z" string, or just "X Y" for one person) are now
// excluded from ever starting a new chunk — a match there is always the
// trainer being quoted, so it's merged into whatever horse chunk is
// currently open instead. Known residual gap, same spirit as every other
// "necessarily incomplete" note elsewhere in this file: a THIRD-party
// speaker quoted in passing (a PR staffer, an owner) isn't derivable from
// the trainer name and can still spawn a stray one-off chunk under their
// name — rare enough, and low-value enough when it happens, that it isn't
// worth chasing with a maintained name list.
async function extractHorseChunks(response, trainer) {
  const html = await response.text();
  const body = extractArticleBody(html);
  const paragraphs = htmlToPlainParagraphs(body);

  const speakerTokens = new Set(
    (trainer || "")
      .replace(/\band\b/gi, " ")
      .split(/\s+/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean)
  );

  const HORSE_COLON = /^([A-Z][A-Za-z.'’\-\s]{1,40}):\s*([\s\S]*)$/;
  const chunks = [];
  let current = null;
  for (const p of paragraphs) {
    const m = p.match(HORSE_COLON);
    const isSpeakerLabel = m && speakerTokens.has(m[1].trim().toLowerCase());
    if (m && !isSpeakerLabel && m[1].trim().split(/\s+/).length <= 5) {
      if (current) chunks.push(current);
      current = { horse: m[1].trim(), text: m[2].trim() };
      continue;
    }
    if (isSpeakerLabel) {
      if (current) current.text += (current.text ? "\n\n" : "") + m[2].trim();
      continue;
    }
    if (isShortName(p)) {
      if (current) chunks.push(current);
      current = { horse: p, text: "" };
      continue;
    }
    if (current) current.text += (current.text ? "\n\n" : "") + p;
  }
  if (current) chunks.push(current);
  return chunks.filter(c => c.text.length >= 10); // drop anything that didn't pick up real content
}

function extractArticleBody(html) {
  const idx = html.indexOf('class="entry-content"');
  if (idx === -1) return html;
  const start = html.indexOf(">", idx) + 1;
  const end = html.indexOf("</article>", start);
  return html.slice(start, end === -1 ? html.length : end);
}

function htmlToPlainParagraphs(html) {
  const out = [];
  const re = /<(h2 class="wp-block-heading"|p class="wp-block-paragraph")[^>]*>([\s\S]*?)<\/(?:h2|p)>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, "")).trim();
    if (text) out.push(text);
  }
  return out;
}

function isShortName(s) {
  if (!/^[A-Z][A-Za-z.'’\-\s]{1,40}$/.test(s)) return false;
  if (s.split(/\s+/).length > 5) return false;
  if (/[.!?]$/.test(s)) return false;
  return true;
}

function decodeEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&#8217;|&rsquo;/g, "’")
    .replace(/&#8216;|&lsquo;/g, "‘")
    .replace(/&#8220;|&ldquo;/g, "“")
    .replace(/&#8221;|&rdquo;/g, "”")
    .replace(/&#8211;|&ndash;/g, "–")
    .replace(/&#8212;|&mdash;/g, "—")
    // Semicolon optional — confirmed real on NYRA's scratches page template
    // (parseNyraScratchesFragment()'s own source), which drops the trailing
    // ";" on the last &nbsp in a run of several ("FIRM&nbsp;&nbsp</font>").
    // Strictly widens the already-correct ";"-terminated case, not a
    // behavior change for any existing well-formed caller.
    .replace(/&nbsp;?/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&hellip;/g, "…")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

// Minimal RSS 2.0 <item> parser — used by GET /news-wire (see that route's
// own comment for why this fetch moved server-side). Regex-based rather
// than an XML DOM parser since Workers have no DOMParser; the same approach
// runTdnMainImport() already uses successfully against this exact feed
// shape. content:encoded (full body, when a feed publishes it) beats
// description (usually just a teaser) for index.html's own trainer-mention
// scan, same preference index.html's old client-side parser already had.
function extractRssField(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`);
  const m = re.exec(block);
  if (!m) return "";
  return (m[1] ?? m[2] ?? "").trim();
}
function parseGenericRssItems(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1];
    const title = decodeEntities(extractRssField(block, "title"));
    const link = decodeEntities(extractRssField(block, "link"));
    const pubDate = extractRssField(block, "pubDate") || null;
    const body = decodeEntities(extractRssField(block, "content:encoded") || extractRssField(block, "description"));
    if (!title || !link) continue;
    items.push({ title, link, pubDate, body });
  }
  return items;
}

// ---------- NYRA Track Trends parser ----------
// This page's markup (verified directly, not guessed) is server-rendered,
// static HTML — a plain regex walk is reliable here the same way it is for
// the RSS feed above, no headless browser needed. Structure per year:
//   <h2>2026</h2>
//   <div class="mb-4">
//     <div class="font-bold mb-4"><h3 class="text-sm">Friday, August 14</h3></div>
//     <div>
//       <div class="row">
//         <div>Track Condition: ...</div>
//         <div>Weather: ...</div>
//         <div>Temperature: ...</div>
//         <div>Wind: ...</div>
//       </div>
//       <div class="mt-3"><div><p>analysis text...</p></div></div>
//     </div>
//   </div>
const NYRA_MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

function parseNyraTrackTrends(html) {
  const entries = [];
  // Split on year headings — yearParts alternates [preamble, year, section, year, section, ...]
  const yearParts = html.split(/<h2>(\d{4})<\/h2>/);
  for (let i = 1; i < yearParts.length; i += 2) {
    const year = yearParts[i];
    const section = yearParts[i + 1] || "";
    const dayChunks = section.split(/<h3 class="text-sm">/).slice(1);
    for (const chunk of dayChunks) {
      const dateMatch = chunk.match(/^([^<]+)<\/h3>/);
      if (!dateMatch) continue;
      const dateLabel = decodeEntities(dateMatch[1]).trim(); // "Friday, August 14"
      const rest = chunk.slice(dateMatch[0].length);

      const monthDayMatch = dateLabel.match(/,\s*([A-Za-z]+)\s+(\d{1,2})/);
      if (!monthDayMatch) continue;
      const month = NYRA_MONTHS[monthDayMatch[1].toLowerCase()];
      if (!month) continue;
      const day = parseInt(monthDayMatch[2], 10);
      const isoDate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

      const field = (label) => {
        const m = rest.match(new RegExp(`${label}:\\s*([\\s\\S]*?)</div>`));
        if (!m) return "";
        return decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      };
      const trackCondition = field("Track Condition");
      const weather = field("Weather");
      const temperature = field("Temperature");
      const wind = field("Wind");

      const analysisMatch = rest.match(/<p>([\s\S]*?)<\/p>/);
      const analysis = analysisMatch
        ? decodeEntities(analysisMatch[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim()
        : "";

      if (trackCondition || analysis) {
        entries.push({ date: isoDate, dateLabel, trackCondition, weather, temperature, wind, analysis });
      }
    }
  }
  return entries;
}

// ---------- NYRA live track conditions parser (job #9) ----------
// Source verified directly: tr-cdn.nyra.com/direct/scratches/<CODE>scratch.html
// is the same page already iframed by the client for the "Track Conditions &
// Rail" panel — plain server-rendered HTML, not JS-rendered. Before that
// day's card has posted (or on a dark day) it just says "SCRATCHES AND
// PROGRAM CHANGES ARE CURRENTLY NOT AVAILABLE" with no conditions table at
// all; this returns available:false rather than guessing at anything. Every
// real field (Track:/Turf:/Inner:/Mellon:/Widener:) is a fixed labeled table
// row — verified against both a live Saratoga raceday and a Belmont sample —
// so a plain regex walk is reliable here the same way it is for the other
// NYRA pages this file parses; deliberately not an LLM call for a page this
// structurally consistent.
function cleanCell(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function parseNyraTrackConditions(html) {
  if (/CURRENTLY NOT AVAILABLE/i.test(html)) {
    return { available: false };
  }

  const dateMatch = html.match(/SCRATCHES AND PROGRAM CHANGES FOR ([^<]+)</i);
  const cardDateLabel = dateMatch ? cleanCell(dateMatch[1]) : null;
  // "TUESDAY, 8/18/2026" -> "2026-08-18"
  const mdY = cardDateLabel?.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  const cardDate = mdY ? `${mdY[3]}-${mdY[1].padStart(2, "0")}-${mdY[2].padStart(2, "0")}` : null;

  const updatedMatch = html.match(/Last Updated:\s*([^<]+)</i);
  const lastUpdatedLabel = updatedMatch ? cleanCell(updatedMatch[1]) : null;

  // Every row is "<td><b><font>LABEL:</font></b></td><td><font>VALUE</font></td>"
  // — the colon is immediately followed by a closing tag only for the actual
  // labeled row (not for course names mentioned inline inside another row's
  // value, e.g. "Widener:&nbsp;FIRM" inside the Turf: row's own value cell,
  // where the colon is followed by "&nbsp;" instead of a tag).
  const field = (label) => {
    const labelIdx = html.search(new RegExp(`>${label}:<`, "i"));
    if (labelIdx === -1) return null;
    const afterLabel = html.slice(labelIdx);
    const valueTdMatch = afterLabel.match(/<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i);
    return valueTdMatch ? cleanCell(valueTdMatch[1]) : null;
  };

  // Belmont's winter meet runs on Tapeta, and NYRA's "Track:" row then names
  // the SURFACE ("Tapeta"), with a rating after it only once one is posted.
  // Reading that as the condition showed "Tapeta" where Fast/Sloppy belongs
  // (2026-12-10). A synthetic surface word is split off into mainSurface;
  // dirtCondition keeps only a real rating, or null if none is posted.
  const trackRaw = field("Track") || "";
  const surfaceMatch = trackRaw.match(/^(Tapeta|Polytrack|Synthetic|All[- ]Weather|Cushion Track)\b[\s:–-]*(.*)$/i);
  const mainSurface = surfaceMatch ? surfaceMatch[1] : null;
  const dirtCondition = (surfaceMatch ? surfaceMatch[2].trim().toUpperCase() : trackRaw) || null;
  const turfRaw = field("Turf");
  const turfConditions = [];
  if (turfRaw) {
    // A course listed with nothing after its colon ("Widener: Inner:", the
    // winter meet with no turf racing) has no condition. The \b and the
    // lookahead stop the next course's NAME being read as this course's
    // condition, which showed "Widener: INNER" (2026-12-10).
    const re = /([A-Za-z]+):\s*([A-Za-z]+)\b(?!\s*:)/g;
    let m;
    while ((m = re.exec(turfRaw))) turfConditions.push({ course: m[1], condition: m[2].toUpperCase() });
  }

  // Rail-out distance is reported per turf course under that course's own
  // name as a row label ("Inner: Set at 18 Ft"), not a single "Rail:" field.
  const railSettings = [];
  for (const course of ["Inner", "Mellon", "Widener"]) {
    const raw = field(course);
    if (raw && /Set at/i.test(raw)) railSettings.push({ course, label: raw });
  }

  // Which turf course each numbered race actually runs on ("Turf Races:
  // Mellon: 1,5,8  Inner: 6,10") — rail-out distance is set per course, not
  // per card, so this is what lets the client attach the RIGHT course's
  // rail setting to a specific race instead of just listing both. Same
  // "label: value, value  label: value" shape the Turf: row above already
  // has, just with comma-separated race numbers instead of a single word.
  const turfRaceCourse = {};
  const turfRacesRaw = field("Turf Races");
  if (turfRacesRaw) {
    const re = /([A-Za-z]+):\s*([\d,\s]+)/g;
    let m;
    while ((m = re.exec(turfRacesRaw))) {
      const course = m[1];
      m[2].split(",").map((s) => s.trim()).filter(Boolean).forEach((n) => { turfRaceCourse[n] = course; });
    }
  }

  // MISCELLANEOUS CHANGES table (equipment/gelding/etc. — race/program#/
  // horse/change, same 4-column shape as SCRATCHES and JOCKEY CHANGES on
  // this page). Scratches are NOT parsed from here — they already come
  // through the entries page's own SCR marker (see parseNyraRaceFragment()).
  const miscChanges = extractNyraChangeRows(html, "MISCELLANEOUS CHANGES");

  // JOCKEY CHANGES table — same 4-column shape, "change" here is the new
  // rider's name. Unlike miscChanges (shown as its own note strip),
  // this one is applied INTO the entries table itself, replacing the
  // stale jockey name on that horse's own row — see the client's
  // saratogaJockeyChange() for why: a rider swap is a correction to a
  // fact already shown per-horse, not a separate note, so it reads
  // better fixed at the source than bolted on alongside it.
  const jockeyChanges = extractNyraChangeRows(html, "JOCKEY CHANGES");

  const available = !!(dirtCondition || mainSurface || turfConditions.length || railSettings.length);
  return {
    available, provider: "nyra", cardDate, cardDateLabel, lastUpdatedLabel,
    mainSurface, dirtCondition, turfConditions, railSettings, turfRaceCourse, miscChanges, jockeyChanges,
  };
}

// Shared by parseNyraTrackConditions() for any of this page's 4-column
// "Race / Program # / Horse / Changes" tables (SCRATCHES has a 5th "Notes"
// column NYRA's own scratches table needs, which is why that one isn't
// routed through here — see parseNyraTrackConditions()'s own comment on
// why scratches aren't parsed from this page at all). A blank Race cell
// means "same race as the row above" (NYRA collapses repeated values the
// same way its SCRATCHES table does), so this carries the last seen race
// number forward rather than treating a blank as "no race".
function extractNyraChangeRows(html, sectionTitle) {
  const headerIdx = html.search(new RegExp(`>${sectionTitle}<`, "i"));
  if (headerIdx === -1) return [];
  const afterHeader = html.slice(headerIdx);
  const tableEndIdx = afterHeader.search(/<\/TABLE>/i);
  const chunk = tableEndIdx === -1 ? afterHeader : afterHeader.slice(0, tableEndIdx);

  const rowMatches = Array.from(chunk.matchAll(/<TR[^>]*>([\s\S]*?)<\/TR>/gi));
  const rows = [];
  let lastRaceNumber = null;
  // Skip the first row only: chunk starts mid-way through the colored
  // section-title bar's own <TR> (headerIdx lands on the title TEXT, which
  // sits inside that row's <TD><Font><B>, not at the row's opening <TR>
  // tag), so the title bar's row never forms a complete <TR>...</TR> match
  // here at all — index 0 is already the column header row (Race/Program
  // #/Horse/Changes), and real data starts at index 1.
  for (let i = 1; i < rowMatches.length; i++) {
    const cells = Array.from(rowMatches[i][1].matchAll(/<TD[^>]*>([\s\S]*?)<\/TD>/gi)).map((c) => cleanCell(c[1]));
    if (cells.length < 4) continue;
    const [raceCell, programNumber, horseName, change] = cells;
    if (raceCell) lastRaceNumber = raceCell;
    if (!lastRaceNumber || !horseName || !change) continue;
    rows.push({ raceNumber: Number(lastRaceNumber), programNumber: programNumber || null, horseName, change });
  }
  return rows;
}

// Maps TurfTrax's WDV API Stream "content" block (same stream shape job
// #12 already parses for Ascot's weather sensor, but this reads its going-
// report fields instead) onto the same shape parseNyraTrackConditions()
// above returns, so the client's existing turf-tile rendering needs zero
// changes to consume either source. Deliberately doesn't parse rail-report/
// stick-report — see job #9's comment for why those are left to the
// client's link-out card instead. "Good to Soft\r\nWhole course terra
// spiked since last meeting" -> condition is just the first line; the rest
// is course-staff commentary this shape has nowhere structured to put.
// Some courses report a compound reading on that first line too (Newmarket,
// verified directly: "Good to Firm, Good (in places)" — different parts of
// the course going differently) — only the primary clause before the first
// comma is taken as the tile's single condition value, same reasoning as
// dropping the trailing commentary: there's no structured place to put the
// qualifier, and a shorter clean BHA term is what the tile's small space
// and the color-class lookup both expect.
function parseTurftraxGoingReport(payload, courseLabel) {
  const c = payload.content || {};
  const goingLines = (c["going-report"] || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const condition = goingLines[0] ? goingLines[0].split(",")[0].trim().toUpperCase() : null;
  if (!condition) return { available: false, provider: "turftrax" };

  // "Thursday, 20th August, 2026" -> "2026-08-20"
  const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
  const dateMatch = (c["going-race-date"] || "").match(/(\d{1,2})\w*\s+([a-z]+),?\s+(\d{4})/i);
  const cardDate = dateMatch && MONTHS[dateMatch[2].toLowerCase()]
    ? `${dateMatch[3]}-${String(MONTHS[dateMatch[2].toLowerCase()]).padStart(2, "0")}-${dateMatch[1].padStart(2, "0")}`
    : null;

  // "Thursday, 20th August, 2026 at 8:45 am" -> "8:45 am"
  const updatedMatch = (c["going-report-date"] || "").match(/at\s+([\d:]+\s*[ap]m)/i);
  const lastUpdatedLabel = updatedMatch ? updatedMatch[1] : null;

  return {
    available: true,
    provider: "turftrax",
    cardDate,
    cardDateLabel: c["going-race-date"] || null,
    lastUpdatedLabel,
    dirtCondition: null,
    turfConditions: [{ course: courseLabel, condition }],
    railSettings: [],
  };
}

// ---------- NYRA Entries / morning-line odds parser ----------
// Source verified directly (not guessed): nyra.com's entries page is a thin
// shell around an HTMX fragment endpoint, /<track>/rdl/race/?day=YYYY-MM-DD
// &race=N&limit=entries, that server-renders ONE race's full field (post,
// horse, jockey/trainer, weight, current odds, morning line) per request —
// the same "internal fragment over full page" preference already used for
// scratches. There's no single "whole day" fragment: each response embeds a
// nav strip listing every race number carded that day (1..N), so the client
// here fetches race=1 first, reads N off that nav, then fetches the rest in
// parallel. Saratoga is fully verified end-to-end. Belmont was briefly
// wired in on the same URL shape (nyra.com/belmont/rdl/race/...) for job
// #16's entry alerts on the theory that a dark meet would just 200 with no
// parseable race — WRONG, confirmed directly: while Belmont's meet is dark,
// nyra.com/belmont/rdl/race/ doesn't 200-with-nothing, it silently serves
// SARATOGA's actual live card (same race names, same horses, verified
// side-by-side) instead of an empty/no-meet response. That's not a safe
// no-op, it's duplicate processing under the wrong track's name — job #16
// was double-counting every Saratoga horse as if it were also entered at
// Belmont. Reverted; re-add only after fetching and verifying a REAL
// Belmont race card once that meet reopens (Sept 18, 2026), same rule as
// every other track source in this file, no exceptions this time.
//
// Belmont re-added 2026-09-04, but gated: NYRA_TRACK_MEET_WINDOWS below
// makes fetchNyraEntriesDay()/fetchNyraResultsDay() refuse to even ATTEMPT
// the fetch for any date outside Belmont's confirmed live window, so the
// substitution bug above can't happen — outside the window this just
// returns an honest empty card, same as "not wired up." This does NOT
// satisfy "verified fresh against a real live card" on its own (still
// dark as of this writing) — ALERT_TRACKS deliberately still excludes
// belmont until that real verification happens once Sept 18 arrives.
const NYRA_ENTRIES_BASE = { saratoga: "https://www.nyra.com/saratoga", belmont: "https://www.nyra.com/belmont" };

// Confirmed meet windows for NYRA tracks whose rdl/race endpoint has been
// caught silently substituting another track's live card while dark (see
// NYRA_ENTRIES_BASE's own comment on Belmont) — fetchNyraEntriesDay() and
// fetchNyraResultsDay() both refuse to fetch for a date outside this
// window. Update these by hand if either track's dates ever change from
// what NYRA has published.
//
// Saratoga added 2026-09-18 after the exact same substitution bug this
// file already caught and fixed for Belmont happened again, just with the
// two tracks' roles reversed: Belmont's meet went live that same day while
// Saratoga's had already closed (confirmed via NYRA's own 2026 schedule
// announcement — Saratoga's summer meet ran July 3 through Labor Day,
// Sept 7), and a dark Saratoga started silently getting Belmont's live
// card back instead of an empty one — real user report ("Belmont entries
// bled over into Saratoga... Saratoga is closed now"). The original
// comment here claimed Saratoga could stay ungated forever because "it's
// the track that gets wrongly substituted IN, not the one needing a
// guard" — that was only true while Belmont happened to be the dark one;
// nothing about NYRA's endpoint actually ties the substitution direction
// to a specific track, so both NYRA tracks need this gate, not just
// whichever one happened to be dark first.
// Each track has a LIST of windows (2026-12-10): Belmont races nearly year-
// round now — fall, winter and spring/summer meets back to back — and is only
// dark while Saratoga runs, which is exactly when the substitution above can
// happen. The original single Belmont window ended 12/6 (close of the fall
// meet), so every winter card came back empty: entries, results and the
// entry-alert emails all silently skipped Belmont from 12/7 on (real user
// report). Dates are from NYRA's published 2027 calendar (user-supplied):
//   2026-27 Belmont Winter        ... - 2027-03-21
//   2027 Belmont Spring/Summer    2027-03-25 - 2027-07-04 (incl. Belmont Stakes Festival 6/3-6/5)
//   2027 Saratoga                 2027-07-09 - 2027-09-06
//   2027 Belmont Fall             2027-09-15 - 2027-12-04 (incl. Breeders' Cup 10/28-10/31)
//   2027-28 Belmont Winter        2027-12-09 - (2028 dates TBD)
// Short gaps between Belmont meets (a few days, all dark weekdays) are left
// inside one window: no other NYRA track is live then, so there's nothing to
// substitute in. The last end date is a placeholder until NYRA publishes the
// 2028 winter dates — update it then, or Belmont goes dark here again.
const NYRA_TRACK_MEET_WINDOWS = {
  belmont: [
    { start: "2026-09-18", end: "2027-07-04" },
    { start: "2027-09-15", end: "2028-03-31" },
  ],
  saratoga: [
    { start: "2026-07-03", end: "2026-09-07" },
    { start: "2027-07-09", end: "2027-09-06" },
  ],
};

function nyraTrackMeetIsDark(track, date) {
  const windows = NYRA_TRACK_MEET_WINDOWS[track];
  if (!windows) return false;
  return !windows.some((w) => date >= w.start && date <= w.end);
}

// Maps a track id to which entries scraper handles it — checked before
// either fetchNyraEntriesDay() or fetchDmtcEntriesDay() runs. Add a track
// here only once its source has actually been fetched and its markup
// verified (same rule as every other scrape in this file) — see
// NYRA_ENTRIES_BASE's own comment on why belmont briefly being a declared
// exception to that rule was a real bug, not a harmless shortcut.
const ENTRIES_SOURCE_BY_TRACK = {
  saratoga: "nyra", belmont: "nyra", delmar: "dmtc", monmouth: "monmouth",
  york: "sportinglife", ascot: "sportinglife", epsomdowns: "sportinglife", newmarket: "sportinglife",
  curragh: "sportinglife", longchamp: "sportinglife",
  shatin: "sportinglife", happyvalley: "sportinglife", meydan: "sportinglife",
  // "smartpony" — see SMARTPONY_TRACK_CODE's own comment: every track here
  // had no other free source at all after checking its own site plus
  // DRF/HRN/TwinSpires, confirmed 2026-09-04.
  churchilldowns: "smartpony", santaanita: "smartpony", oaklawnpark: "smartpony",
  keeneland: "smartpony", gulfstreampark: "smartpony", colonialdowns: "smartpony",
  kentuckydowns: "smartpony", ellispark: "smartpony", fairgrounds: "smartpony",
  woodbine: "smartpony",
  // Parx (track code "PRX") — added 2026-09-19, confirmed real via
  // SmartPony's own races/race_entries tables (real current-meet trainer/
  // jockey names and meet-stat totals, not a coincidental code collision).
  parx: "smartpony",
};

// Tracks job #16's entry alerts actually scans — a deliberate subset of
// ENTRIES_SOURCE_BY_TRACK above (that map stays as-is for the Entries tab,
// which is fine showing every track it supports for manual browsing).
// Confirmed real ask 2026-08-26: alerts should stay focused on the US
// tracks that matter here, not fire on every international/UK track the
// Entries tab happens to support. Belmont was deliberately held out of
// this list until a real live card could be fetched and verified (not
// just the NYRA_TRACK_MEET_WINDOWS guard existing) — done 2026-09-12
// against the real opening-day (Sept 18) card, 9 races/10 horses in race 1
// parsed correctly. Same fetch also surfaced a real parser bug (see
// parseNyraRaceFragment's horseRe comment): NYRA's own page omits the
// Morning Line Odds div entirely this far ahead of race day, which used to
// make every horse fail to match at all — fixed alongside adding Belmont
// here.
//
// The 9 SmartPony-sourced tracks (see SMARTPONY_TRACK_CODE) went straight
// in on 2026-09-04, no staged wait like Belmont's — SmartPony's data is
// filtered by an exact track+date match against a real relational
// database, not scraped off a page that could silently substitute the
// wrong track's card, so the specific risk that gates Belmont here
// (verified stale/wrong data looking valid) doesn't apply the same way.
// Most of them are still dark right now (off-season) — nothing fires
// until each meet actually has a race carded, same as any other track.
const ALERT_TRACKS = [
  "saratoga", "belmont", "delmar",
  "churchilldowns", "santaanita", "oaklawnpark", "keeneland",
  "gulfstreampark", "colonialdowns", "kentuckydowns", "ellispark", "fairgrounds",
  // Added 2026-09-12, same reasoning as the 9 SmartPony tracks above — real
  // relational-DB data (SMARTPONY_TRACK_CODE.woodbine), not a scrape.
  "woodbine",
  // Added 2026-09-19 — same reasoning again: SmartPony's own races/
  // race_entries tables carry Parx (track code "PRX") with real, current
  // data (confirmed directly: real trainer Robert E. Reid Jr., real
  // leading rider Mychel Sanchez, plausible meet-stat totals for a track
  // that races almost daily), not a scrape.
  "parx",
];

// Same idea as ENTRIES_SOURCE_BY_TRACK, for the /results route — separate
// map (not reused from ENTRIES_SOURCE_BY_TRACK) because a track can have
// entries wired up before its results page has actually been verified, or
// vice versa; the two shouldn't silently move in lockstep.
const RESULTS_SOURCE_BY_TRACK = {
  saratoga: "nyra", belmont: "nyra", delmar: "dmtc",
  york: "sportinglife", ascot: "sportinglife", epsomdowns: "sportinglife", newmarket: "sportinglife",
  curragh: "sportinglife", longchamp: "sportinglife",
  shatin: "sportinglife", happyvalley: "sportinglife", meydan: "sportinglife",
  // Verified directly against real completed races at Kentucky Downs,
  // Gulfstream Park, and Colonial Downs (2026-09-06) — see
  // fetchSmartPonyResultsDay()'s own comment for the real data gaps found.
  churchilldowns: "smartpony", santaanita: "smartpony", oaklawnpark: "smartpony",
  keeneland: "smartpony", gulfstreampark: "smartpony", colonialdowns: "smartpony",
  kentuckydowns: "smartpony", ellispark: "smartpony", fairgrounds: "smartpony",
  woodbine: "smartpony", parx: "smartpony",
};

// Same idea again, for the /changes route (DMTC's free-text race-notes
// feed — see parseDmtcChanges()'s own file-level comment). No NYRA
// equivalent exists yet, so this only has Del Mar for now. (Fair Grounds
// briefly had a scratches-only version of this 2026-09-04, superseded the
// same day once SmartPony turned out to cover full entries for it — see
// SMARTPONY_TRACK_CODE below.)
const CHANGES_SOURCE_BY_TRACK = { delmar: "dmtc" };

// Nav links HTML-encode their querystrings ("...&amp;race=3"), so this
// matches on "race=" alone rather than requiring a raw "&"/"?" just before it.
function maxRaceNumberFromNav(html) {
  const nums = Array.from(html.matchAll(/race=(\d+)"/g)).map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 1;
}

function parseNyraRaceFragment(html, date) {
  const headerMatch = html.match(/font-heading">\s*Race\s*(\d+)\s*<\/header>/);
  if (!headerMatch) return null;
  const raceNumber = Number(headerMatch[1]);

  const mtpMatch = html.match(/data-post-time="([^"]+)"[^>]*data-mtp-variant="[^"]*"[^>]*aria-label="[^"]*">([^<]*)<\/span>/);
  let postTimeIso = mtpMatch ? mtpMatch[1] : null;
  const mtpLabel = mtpMatch ? decodeEntities(mtpMatch[2]).trim() : null;

  // Future-day entries pages don't render the live "minutes to post"
  // widget above (that only applies to today's actual race day) — instead
  // they show a plain "1:10p at Saratoga" string in the same info row as
  // distance/surface. Same info, different markup, so fall back to it.
  if (!postTimeIso && date) {
    const postTimeTextMatch = html.match(/<div class="text-zinc-800 dark:text-white ml-auto">\s*([\s\S]*?)\s*<\/div>/);
    const timeMatch = postTimeTextMatch && postTimeTextMatch[1].match(/(\d{1,2}):(\d{2})\s*([ap])/i);
    if (timeMatch) {
      let hour = Number(timeMatch[1]);
      const isPm = timeMatch[3].toLowerCase() === "p";
      if (isPm && hour !== 12) hour += 12;
      if (!isPm && hour === 12) hour = 0;
      postTimeIso = `${date}T${String(hour).padStart(2, "0")}:${timeMatch[2]}:00`;
    }
  }

  // Scoped to the one info <section> (never past its own </section>).
  // Confirmed real bug (2026-10-01): a cancelled race renders a red
  // "Racing Cancelled" <div class=...> there instead of the plain purse
  // <div>, and the old unscoped lazy match ran on down the page into the
  // Owners/Breeders block, archiving that raw HTML as purse/raceType for
  // Belmont 9/26 + 9/27 and Saratoga 7/29 + 7/30 R8.
  const infoSection = (html.match(/<section class="flex items-baseline gap-5">((?:(?!<\/section>)[\s\S])*)<\/section>/) || [])[1] || "";
  const purseMatch = infoSection.match(/<div>\s*([\s\S]*?)\s*<\/div>/);
  let purse = null, raceType = null;
  if (/Racing Cancelled/i.test(infoSection)) {
    raceType = "Racing Cancelled";
  } else if (purseMatch) {
    const lines = purseMatch[1].split("\n").map((s) => decodeEntities(s).trim()).filter(Boolean);
    purse = lines[0] || null;
    raceType = lines.slice(1).join(" ") || null;
  }

  // A named race (stakes, and only stakes — verified directly: a Maiden
  // Special Weight/Allowance/Claiming race has this exact same header
  // element present but empty) gets its proper name here, e.g. "Mahony
  // Stakes (G3)" — otherwise raceType above is stuck at the bare category
  // word "Stakes" with no way to tell one from another.
  const nameMatch = html.match(/<header class="font-semibold text-lg lg:text-xl text-black dark:text-white mb-2">\s*([^<]*?)\s*<\/header>/);
  const raceName = nameMatch ? (decodeEntities(nameMatch[1]).trim() || null) : null;

  const distMatch = html.match(/title="([^"]+)">([^<]+)<\/div>\s*<div class="text-zinc-800 dark:text-white">\s*([\s\S]*?)\s*<\/div>/);
  const distanceLabel = distMatch ? decodeEntities(distMatch[2]).trim() : null;
  const surface = distMatch ? decodeEntities(distMatch[3]).trim() : null;

  // The "Owners" strip at the bottom of the fragment keys owner names by
  // post position (the same number shown on each horse's saddle-N block),
  // not by horse name — verified directly against a real 7-horse race
  // where the 7 numbered owners lined up 1:1 with the 7 saddle numbers in
  // the same document order. Scoped to end at the next section label (same
  // "text-sm uppercase tracking-wider mb-1" class both "Owners" and
  // "Breeders" use) rather than hardcoding ">Breeders<" specifically — a
  // fragment variant that omits/reorders that section would otherwise let
  // this fall through to end-of-document and pick up unrelated
  // "<strong>N</strong> - text" shaped content from elsewhere on the page.
  const owners = {};
  const ownersStart = html.indexOf(">Owners<");
  if (ownersStart !== -1) {
    const ownersEnd = html.indexOf('class="text-sm uppercase tracking-wider mb-1"', ownersStart + 8);
    const ownersSection = ownersEnd === -1 ? html.slice(ownersStart) : html.slice(ownersStart, ownersEnd);
    for (const om of ownersSection.matchAll(/<strong>([^<]+)<\/strong>\s*-\s*([\s\S]*?)<\/div>/g)) {
      const pp = decodeEntities(om[1]).trim();
      const name = decodeEntities(om[2]).replace(/\s+/g, " ").trim();
      if (pp && name) owners[pp] = name;
    }
  }

  const horses = [];
  // The trailing "Morning Line Odds" div is OPTIONAL — confirmed real gap
  // (2026-09-12): NYRA's own Belmont entries page, fetched 6 days ahead of
  // that meet's opening day, renders every horse's "Current Odds" div
  // completely EMPTY with no Morning Line Odds div at all following it (ML
  // odds apparently aren't set that far in advance). The regex used to
  // require that div unconditionally, so it silently matched ZERO horses
  // for the entire card — race-level metadata (distance/surface/raceType)
  // still parsed fine since that comes from separate regexes above, which
  // is what made this look like "0 horses" rather than an obvious fetch
  // failure. Wrapping it in a non-capturing optional group lets a horse
  // still parse correctly with mlOdds simply null until NYRA posts it.
  const horseRe = /<div class="order-3 flex-1 leading-none"><div class="font-semibold text-lg lg:text-2xl -mt-1 mb-1 leading-tight blend-links"><a href="[^"]*"[^>]*>\s*([^<]+?)\s*<\/a><\/div><div class="text-zinc-800 dark:text-white">([^<]*)<\/div><div class="text-zinc-800 dark:text-white mt-1 text-xs lg:text-sm">([^<]*)<\/div><\/div><div class="order-1[^"]*"><div class="[^"]*">\s*([^<]*?)\s*<\/div><\/div><div class="order-5[^"]*"><div class="[^"]*" title="Current Odds">([^<]*)<\/div>(?:<div class="[^"]*" title="Morning Line Odds">\s*ML\s*([^<]*)<\/div>)?/g;
  let m;
  while ((m = horseRe.exec(html))) {
    const [, nameRaw, jockeyTrainerRaw, weightRaw, postRaw, currentOddsRaw, mlOddsRaw] = m;
    const [jockeyRaw, trainerRaw] = jockeyTrainerRaw.split("&bull;");
    const [weightRawPart, medicationRaw, ageSexRaw] = weightRaw.split("&bull;");
    const currentOdds = decodeEntities(currentOddsRaw).trim();
    const scratched = currentOdds.toUpperCase() === "SCR";
    const postPosition = decodeEntities(postRaw).trim() || null;
    horses.push({
      postPosition,
      name: decodeEntities(nameRaw).trim(),
      jockey: jockeyRaw ? decodeEntities(jockeyRaw).trim() : null,
      trainer: trainerRaw ? decodeEntities(trainerRaw).trim() : null,
      owner: postPosition ? (owners[postPosition] || null) : null,
      weight: weightRawPart ? decodeEntities(weightRawPart).trim() : null,
      medication: medicationRaw ? decodeEntities(medicationRaw).trim() : null,
      ageSex: ageSexRaw ? decodeEntities(ageSexRaw).trim() : null,
      scratched,
      currentOdds: scratched ? null : (currentOdds || null),
      mlOdds: mlOddsRaw ? decodeEntities(mlOddsRaw).trim() || null : null,
    });
  }

  return { raceNumber, postTimeIso, mtpLabel, purse, raceType, raceName, distanceLabel, surface, horses };
}

// NYRA's per-race entries fragment (parseNyraRaceFragment() above) only ever
// reports a bare "Turf" for a turf race — verified directly against a real
// Saratoga card where races 2/7/11 run on the Mellon course and 6/12 run on
// the Inner course, and the entries page reports all four identically as
// "Turf". Which course each race actually runs on lives on a completely
// separate NYRA page instead — the same scratches/conditions page
// parseNyraTrackConditions() already parses for track-condition data, whose
// "Turf Races: Mellon: 2,7,11  Inner: 6,12" field becomes its turfRaceCourse
// map ({"2":"Mellon", "6":"Inner", ...}). This cross-references that map
// into entries so callers get "Mellon Turf"/"Inner Turf" instead of a bare
// "Turf" that can't tell the two courses apart. Track-agnostic (same
// NYRA_SCRATCHES_CODE_BY_TRACK map entries already uses for Saratoga and
// Belmont), so it covers Belmont's turf courses (e.g. "Widener") the same
// way once its meet opens — best-effort only: any fetch/parse failure here
// just leaves the generic "Turf" NYRA's entries page already gave us, never
// breaks entries fetch.
async function fetchNyraTurfRaceCourseMap(track) {
  const code = NYRA_SCRATCHES_CODE_BY_TRACK[track];
  if (!code) return {};
  try {
    const res = await fetch(`https://tr-cdn.nyra.com/direct/scratches/${code}scratch.html`, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (!res.ok) return {};
    return parseNyraTrackConditions(await res.text()).turfRaceCourse || {};
  } catch {
    return {};
  }
}

async function fetchNyraEntriesDay(track, date) {
  // See NYRA_TRACK_MEET_WINDOWS's own comment — refuse to fetch for a dark
  // date rather than risk another track's card silently coming back
  // mislabeled as this one.
  if (nyraTrackMeetIsDark(track, date)) return { date, races: [] };
  const base = NYRA_ENTRIES_BASE[track];
  const fetchRace = async (n) => {
    const res = await fetch(`${base}/rdl/race/?day=${date}&limit=entries&race=${n}`, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 120, cacheEverything: true },
    });
    if (!res.ok) return { html: null, race: null };
    const html = await res.text();
    return { html, race: parseNyraRaceFragment(html, date) };
  };

  const [first, turfRaceCourse] = await Promise.all([fetchRace(1), fetchNyraTurfRaceCourseMap(track)]);
  const raceCount = first.html ? maxRaceNumberFromNav(first.html) : 1;
  const races = first.race ? [first.race] : [];

  if (raceCount > 1) {
    const rest = await Promise.all(
      Array.from({ length: raceCount - 1 }, (_, i) => i + 2).map((n) => fetchRace(n).catch(() => ({ race: null })))
    );
    for (const { race } of rest) if (race) races.push(race);
  }
  races.sort((a, b) => a.raceNumber - b.raceNumber);

  for (const race of races) {
    if (race.surface && /^turf$/i.test(race.surface)) {
      const course = turfRaceCourse[String(race.raceNumber)];
      if (course) race.surface = `${course} Turf`;
    }
  }

  return { date, races };
}

// ---------- NYRA Results (same rdl/race/ endpoint as entries above, just
// limit=results instead of limit=entries) ----------
// NYRA's own page shows the literal text "Results not available. Results
// are presented after full order of finish is official." for any race that
// hasn't gone official yet — no results table renders at all in that case.
// That's the signal used here for isFinal, not a guess based on scheduled
// post time, so a stewards' inquiry that delays "official" past post time
// is handled correctly: the table just won't exist until NYRA posts it,
// whatever the reason for the delay. Verified directly against a real
// completed card (2026-08-16) and a not-yet-run one (2026-08-20).
function parseNyraResultsFragment(html) {
  const headerMatch = html.match(/font-heading">\s*Race\s*(\d+)\s*<\/header>/);
  if (!headerMatch) return null;
  const raceNumber = Number(headerMatch[1]);

  // The finish-order table is class="w-full -mt-3" specifically (the
  // payouts table below it is class="w-full" with no -mt-3, which is how
  // the two are told apart here).
  const finishTableMatch = html.match(/<table class="w-full -mt-3">([\s\S]*?)<\/table>/);
  const finishOrder = [];
  if (finishTableMatch) {
    const tbodyMatch = finishTableMatch[1].match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/);
    if (tbodyMatch) {
      const rowRe = /<tr>\s*<td[^>]*>\s*<div[^>]*>\s*(\d+)\s*<\/div>\s*<\/td>\s*<td[^>]*>\s*<a[^>]*>\s*([^<]+?)\s*<\/a>\s*<\/td>\s*<td[^>]*>\s*([^<]*?)\s*<\/td>\s*<td[^>]*>\s*([^<]*?)\s*<\/td>\s*<td[^>]*>\s*([^<]*?)\s*<\/td>\s*<\/tr>/g;
      let m;
      let position = 0;
      while ((m = rowRe.exec(tbodyMatch[1]))) {
        position += 1;
        const [, postPosition, nameRaw, winRaw, placeRaw, showRaw] = m;
        finishOrder.push({
          finishPosition: position,
          postPosition,
          horseName: decodeEntities(nameRaw).trim(),
          winPayout: decodeEntities(winRaw).trim() || null,
          placePayout: decodeEntities(placeRaw).trim() || null,
          showPayout: decodeEntities(showRaw).trim() || null,
        });
      }
    }
  }

  const payouts = [];
  const payoutTableMatch = html.match(/<table class="w-full">([\s\S]*?)<\/table>/);
  if (payoutTableMatch) {
    const payoutRowRe = /<tr class="border-t[^"]*">\s*<td[^>]*>\s*(\$[\d.]+)\s*([^<]+?)\s*<\/td>\s*<td[^>]*>\s*([^<]+?)\s*<\/td>\s*<td[^>]*>\s*(\$[\d.,]+)\s*<\/td>/g;
    let pm;
    while ((pm = payoutRowRe.exec(payoutTableMatch[1]))) {
      const [, wagerAmount, wagerTypeRaw, comboRaw, payout] = pm;
      payouts.push({
        wagerAmount: decodeEntities(wagerAmount).trim(),
        wagerType: decodeEntities(wagerTypeRaw).trim(),
        winningCombo: decodeEntities(comboRaw).trim(),
        payout: decodeEntities(payout).trim(),
      });
    }
  }

  return { raceNumber, isFinal: finishOrder.length > 0, finishOrder, payouts };
}

async function fetchNyraResultsDay(track, date) {
  // See NYRA_TRACK_MEET_WINDOWS's own comment — same guard as
  // fetchNyraEntriesDay() above, same substitution risk.
  if (nyraTrackMeetIsDark(track, date)) return { date, races: [] };
  const base = NYRA_ENTRIES_BASE[track];
  const fetchRace = async (n) => {
    const res = await fetch(`${base}/rdl/race/?day=${date}&limit=results&race=${n}`, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 90, cacheEverything: true }, // short — a race can go final mid-poll-interval
    });
    if (!res.ok) return { html: null, result: null };
    const html = await res.text();
    return { html, result: parseNyraResultsFragment(html) };
  };

  const first = await fetchRace(1);
  const raceCount = first.html ? maxRaceNumberFromNav(first.html) : 1;
  const races = first.result ? [first.result] : [];

  if (raceCount > 1) {
    const rest = await Promise.all(
      Array.from({ length: raceCount - 1 }, (_, i) => i + 2).map((n) => fetchRace(n).catch(() => ({ result: null })))
    );
    for (const { result } of rest) if (result) races.push(result);
  }
  races.sort((a, b) => a.raceNumber - b.raceNumber);
  return { date, races };
}

// ---------- NYRA Scratches & Program Changes ----------
// Built to replace the raw iframe the frontend used to embed directly
// (tr-cdn.nyra.com/direct/scratches/{SAR,BEL}scratch.html) — confirmed real
// problem via this session's own UI audit: an unstyled white page inside an
// otherwise fully dark tote-board UI, unreadable on mobile without pinch-
// zoom. Old-school table-based HTML (TD/Font tags, no CSS classes to speak
// of beyond a couple), but genuinely regular and parseable — verified
// directly against a real populated day (Saratoga, 19 real scratches, 2
// jockey changes, 2 misc changes, all correctly extracted) and the
// "not available" dark-day case (Belmont, empty arrays, no crash) before
// ever wiring this into a route. No date parameter on NYRA's side — same
// "always whichever day is current" limitation as a few other NYRA
// endpoints in this file, so this is a live-only view, nothing to archive.
function parseNyraScratchesFragment(html) {
  const trackMatch = /BGColor='ffffff'>[\s\S]*?<B><font color='Black'>([^<]+)<\/Font><\/B>/.exec(html);
  const dateMatch = /SCRATCHES AND PROGRAM CHANGES FOR ([^<]+)</.exec(html);
  const updatedMatch = /Last Updated:\s*([^<]+)</.exec(html);

  const result = {
    track: trackMatch ? decodeEntities(trackMatch[1]).trim() : null,
    dateLabel: dateMatch ? decodeEntities(dateMatch[1]).trim() : null,
    lastUpdated: updatedMatch ? decodeEntities(updatedMatch[1]).trim() : null,
    conditions: {},
    scratches: [],
    jockeyChanges: [],
    miscChanges: [],
  };

  const stripTags = (s) => decodeEntities((s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

  // Isolates one section's own <TABLE>...</TABLE> by tracking nested TABLE
  // depth from that section's title row forward — simpler and more robust
  // than trying to hand-match this page's irregular nesting/indentation
  // with a single non-greedy regex.
  function sectionHtml(title) {
    const headerRe = new RegExp(`<Font Color=White><B>${title}</B></Font>`, "i");
    const m = headerRe.exec(html);
    if (!m) return null;
    const afterHeader = html.slice(m.index);
    let depth = 1;
    const tagRe = /<\/?TABLE\b[^>]*>/gi;
    let endIdx = null, tm;
    while ((tm = tagRe.exec(afterHeader))) {
      if (tm[0][1] === "/") depth--; else depth++;
      if (depth === 0) { endIdx = tm.index; break; }
    }
    return endIdx != null ? afterHeader.slice(0, endIdx) : afterHeader;
  }

  const condHtml = sectionHtml("TRACK CONDITIONS");
  if (condHtml) {
    const rowRe = /<B><font color='Black'>([^<:]+):<\/font><\/B>\s*<\/TD>\s*<TD[^>]*>([\s\S]*?)<\/TD>/gi;
    let rm;
    while ((rm = rowRe.exec(condHtml))) {
      const label = stripTags(rm[1]);
      const value = stripTags(rm[2]);
      if (label && value) result.conditions[label] = value;
    }
  }

  // Scratches rows carry the Race # only on the FIRST row of each race's
  // group (a real convention on NYRA's own page — confirmed directly, not
  // assumed) — subsequent same-race rows leave that cell blank, carried
  // forward here rather than left empty.
  const scratchesHtml = sectionHtml("SCRATCHES");
  if (scratchesHtml) {
    const rowRe = /<TR[^>]*>([\s\S]*?)<\/TR>/gi;
    let rm, lastRace = null;
    while ((rm = rowRe.exec(scratchesHtml))) {
      const tds = [...rm[1].matchAll(/<TD[^>]*>([\s\S]*?)<\/TD>/gi)].map((t) => stripTags(t[1]));
      if (tds.length < 5) continue; // spacer/section-title row
      const [raceRaw, programRaw, horse, reason, notes] = tds;
      if (/^Race$/i.test(raceRaw) || /^Program/i.test(programRaw) || /^Horse$/i.test(horse)) continue; // header row
      if (!horse) continue;
      const race = raceRaw || lastRace;
      lastRace = race;
      result.scratches.push({ race, program: programRaw || null, horse, reason: reason || null, notes: notes || null });
    }
  }

  const parseChangeRows = (sectionTitle) => {
    const out = [];
    const sec = sectionHtml(sectionTitle);
    if (!sec) return out;
    const rowRe = /<TR[^>]*>([\s\S]*?)<\/TR>/gi;
    let rm;
    while ((rm = rowRe.exec(sec))) {
      const tds = [...rm[1].matchAll(/<TD[^>]*>([\s\S]*?)<\/TD>/gi)].map((t) => stripTags(t[1]));
      if (tds.length < 4) continue;
      const [race, program, horse, change] = tds;
      if (/^Race$/i.test(race) || /^Horse$/i.test(horse)) continue;
      if (!horse) continue;
      out.push({ race: race || null, program: program || null, horse, change: change || null });
    }
    return out;
  };
  result.jockeyChanges = parseChangeRows("JOCKEY CHANGES");
  result.miscChanges = parseChangeRows("MISCELLANEOUS CHANGES");

  return result;
}

const NYRA_SCRATCHES_CODE = { saratoga: "SAR", belmont: "BEL" };
async function fetchNyraScratches(track) {
  const code = NYRA_SCRATCHES_CODE[track];
  if (!code) return { available: false };
  const res = await fetch(`https://tr-cdn.nyra.com/direct/scratches/${code}scratch.html`, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 60, cacheEverything: true }, // matches the source page's own 60s refresh meta tag
  });
  if (!res.ok) return { available: false };
  const html = await res.text();
  return { available: true, ...parseNyraScratchesFragment(html) };
}

// ---------- Del Mar (DMTC) Entries parser ----------
// Source verified directly: dmtc.com's whole-card entries page is one plain
// server-rendered HTML page with every race inline — no fragment endpoint,
// no per-race requests.
// CORRECTED 2026-08-26 — confirmed real bug in the original version of this
// comment: it claimed the entries page "has no date parameter," fetching
// only the undated https://www.dmtc.com/racing/entries (always whichever
// day is currently open) and discarding any request for a different date
// as empty. That was wrong — DMTC's own page has working next/previous-day
// links to a real dated path, /racing/entries/YYYY-MM-DD, confirmed
// directly to return that exact day's real card (verified 3 days out,
// including a Saturday with a full 10-race card) — the bug meant every
// future-date request silently came back "no races" even when DMTC had
// already posted real entries for it, exactly like NYRA's Saratoga does.
// Fixed by building the URL per-date instead of always hitting the base
// path; everything else about this parser (markup shape, silk-row regex,
// scratch handling) was already correct and needed no changes.
// Each horse row is duplicated (a "hidden-xs"/desktop version and a
// "visible-xs" mobile version of the same data) — only the desktop version
// is parsed, and each row's silk-color <div> class increments per horse
// (silk1, silk2, ...), which anchors the row-start regex below.
// Scratches are NOT inline in the horse table (DMTC just omits them from
// it) — instead each race has a separate "SCRATCHED: Name - Reason, ..."
// line, parsed here and re-added to the horses array with scratched:true so
// the client's existing NYRA-shaped rendering (struck-through row, SCR tag)
// works unchanged. DMTC doesn't publish live tote odds anywhere on this
// page, only morning line, so currentOdds is always null for this source.
const DMTC_ENTRIES_URL_BASE = "https://www.dmtc.com/racing/entries";

function dmtcCardDate(html) {
  const m = html.match(/race entries for (\w+),\s*(\w+)\s+(\d{1,2})\w{0,2},\s*(\d{4})/i);
  if (!m) return null;
  const month = NYRA_MONTHS[m[2].toLowerCase()];
  if (!month) return null;
  return `${m[4]}-${String(month).padStart(2, "0")}-${String(parseInt(m[3], 10)).padStart(2, "0")}`;
}

// "2:00PM" + "2026-08-16" -> "2026-08-16T14:00:00", the same naive
// "no offset, track-local wall clock" shape parseNyraRaceFragment() produces
// for postTimeIso, so the client's weatherAtPostTime() works unchanged for
// either source.
function dmtcPostTimeToIso(date, label) {
  const m = label && label.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const ampm = m[3].toUpperCase();
  if (ampm === "PM" && h !== 12) h += 12;
  if (ampm === "AM" && h === 12) h = 0;
  return `${date}T${String(h).padStart(2, "0")}:${m[2]}:00`;
}

function parseDmtcRaceChunk(chunk, date) {
  const headerMatch = chunk.match(/<div title="Race (\d+) Entries">/);
  if (!headerMatch) return null;
  const raceNumber = Number(headerMatch[1]);

  const condMatch = chunk.match(/<div class="bold text-muted-dark">([\s\S]*?)<\/div>/);
  let surface = null, distanceLabel = null, raceType = null, purse = null, postTimeLabel = null;
  if (condMatch) {
    const flat = decodeEntities(condMatch[1]).replace(/\s+/g, " ").trim();
    const parts = flat.split(/\s\/\s/).map((s) => s.trim());
    if (parts[0]) {
      const sd = parts[0].split(",").map((s) => s.trim());
      surface = sd[0] || null;
      distanceLabel = sd.slice(1).join(", ") || null;
    }
    raceType = parts[1] || null;
    const purseMatch = (parts[2] || "").match(/PURSE:\s*(.+)/i);
    purse = purseMatch ? purseMatch[1].trim() : null;
    const postMatch = (parts[3] || "").match(/POST TIME:\s*(.+)/i);
    postTimeLabel = postMatch ? postMatch[1].trim() : null;
  }

  const horses = [];
  const horseRe = /<div class="silk silk-lg silk\d+">\s*\d+\s*<\/div>[\s\S]*?<td class="text-center vertical-center">\s*(\S+)\s*<\/td>[\s\S]*?<div class="bigger"><strong>([^<]+)<\/strong><\/div>[\s\S]*?<td class="hidden-xs vertical-center">\s*([^<]*?)\s*<\/td>\s*<td class="hidden-xs vertical-center">\s*([^<]*?)\s*<\/td>\s*<td class="hidden-xs vertical-center text-center">\s*([^<]*?)\s*<\/td>\s*<td class="hidden-xs text-center vertical-center">\s*([^<]*?)\s*<\/td>\s*<td class="hidden-xs text-center vertical-center">\s*([^<]*?)\s*<\/td>/g;
  let m;
  while ((m = horseRe.exec(chunk))) {
    const [, pp, name, jockey, trainer, med, wgt, ml] = m;
    horses.push({
      postPosition: decodeEntities(pp).trim() || null,
      name: decodeEntities(name).trim(),
      jockey: decodeEntities(jockey).trim() || null,
      trainer: decodeEntities(trainer).trim() || null,
      medication: decodeEntities(med).trim() || null,
      weight: decodeEntities(wgt).trim() || null,
      mlOdds: decodeEntities(ml).trim() || null,
      scratched: false,
      currentOdds: null,
    });
  }

  const scrMatch = chunk.match(/SCRATCHED:\s*<\/strong>&nbsp;\s*([\s\S]*?)\s*<\/div>/);
  if (scrMatch) {
    const text = decodeEntities(scrMatch[1]).replace(/\s+/g, " ").trim();
    text.split(",").forEach((part) => {
      const nm = part.split(" - ")[0].trim();
      if (nm) {
        horses.push({
          postPosition: null, name: nm, jockey: null, trainer: null,
          medication: null, weight: null, mlOdds: null,
          scratched: true, currentOdds: null,
        });
      }
    });
  }

  return {
    raceNumber, postTimeIso: dmtcPostTimeToIso(date, postTimeLabel), mtpLabel: null,
    purse, raceType, distanceLabel, surface, horses,
  };
}

function parseDmtcEntries(html, date) {
  const cardDate = dmtcCardDate(html);
  if (!cardDate || cardDate !== date) return { date, races: [] }; // not today's card — see file-level note above
  const chunks = html.split(/(?=<div title="Race \d+ Entries">)/).filter((c) => /^<div title="Race \d+ Entries">/.test(c));
  const races = chunks.map((c) => parseDmtcRaceChunk(c, date)).filter(Boolean);
  races.sort((a, b) => a.raceNumber - b.raceNumber);
  return { date, races };
}

async function fetchDmtcEntriesDay(date) {
  // Fetches the requested date's own page directly (see DMTC_ENTRIES_URL_BASE's
  // comment for why this used to always hit the undated base path instead).
  // parseDmtcEntries() still cross-checks the returned page's own embedded
  // date against `date` and returns no races on a mismatch — kept as a
  // defensive check, not because it's expected to fire now, in case DMTC's
  // dated URLs ever redirect to a fallback day instead of 404ing.
  const res = await fetch(`${DMTC_ENTRIES_URL_BASE}/${date}`, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 120, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`DMTC returned HTTP ${res.status}`);
  const html = await res.text();
  return parseDmtcEntries(html, date);
}

// ---------- Del Mar (DMTC) Results parser ----------
// Source verified directly: unlike the entries page, dmtc.com/racing/results
// DOES take a date in the URL (/racing/results/YYYY-MM-DD) and serves that
// exact day rather than always whichever card is currently open, so this
// fetches the specific requested date instead of the "fetch once, verify,
// discard if wrong day" pattern parseDmtcEntries() needs. A day with no
// results yet (race not run, or a dark day) renders no per-race panels at
// all — same "table's presence IS the isFinal signal" rule
// parseNyraResultsFragment() uses, not a guess based on scheduled post time.
// Each race panel is plain, unique-enough markup (<div title="Race N
// Results">) to split on directly, same as the entries page's own
// per-race chunks. Only the top 3 finishers get a table row (DMTC's own
// UI choice) — the rest of the field is a flat "ALSO RAN" name list with no
// per-horse finish position, and NYRA's shape has no equivalent field for
// that, so it's carried as its own alsoRan array rather than forced into
// fake finishOrder entries. SCRATCHED here (unlike the entries page's own
// "Name - Reason" format) is just a bare name list — this is the SAME
// physical scratch as what the entries page already shows inline via SCR
// tags, just DMTC's results page repeating it without a reason, so it's
// carried through as-is rather than being reconciled against entries data.
const DMTC_RESULTS_URL_BASE = "https://www.dmtc.com/racing/results";

function dmtcResultsCardDate(html) {
  // <meta name="description" content="Del Mar race results for Thursday,
  // August 20th, 2026. ...">
  const m = html.match(/race results for (\w+),\s*(\w+)\s+(\d{1,2})\w{0,2},\s*(\d{4})/i);
  if (!m) return null;
  const month = NYRA_MONTHS[m[2].toLowerCase()];
  if (!month) return null;
  return `${m[4]}-${String(month).padStart(2, "0")}-${String(parseInt(m[3], 10)).padStart(2, "0")}`;
}

function parseDmtcResultsRaceChunk(chunk) {
  const headerMatch = chunk.match(/<div title="Race (\d+) Results">/);
  if (!headerMatch) return null;
  const raceNumber = Number(headerMatch[1]);

  const condMatch = chunk.match(/<div class="bold text-muted-dark">([\s\S]*?)<\/div>/);
  let surface = null, distanceLabel = null, raceType = null, purse = null;
  if (condMatch) {
    const flat = decodeEntities(condMatch[1]).replace(/\s+/g, " ").trim();
    const parts = flat.split(/\s\/\s/).map((s) => s.trim());
    if (parts[0]) {
      const sd = parts[0].split(",").map((s) => s.trim());
      surface = sd[0] || null;
      distanceLabel = sd.slice(1).join(", ") || null;
    }
    raceType = parts[1] || null;
    const purseMatch = (parts[2] || "").match(/PURSE:\s*(.+)/i);
    purse = purseMatch ? purseMatch[1].trim() : null;
  }

  const finishOrder = [];
  // Post position captured directly off the silk div's own class (e.g.
  // "silk7"), not its padded text content — group 1 below.
  const rowRe = /<div class="silk silk silk(\d+)">\s*\d+\s*<\/div>[\s\S]*?<div class="bigger"><strong>([^<]+)<\/strong><\/div>[\s\S]*?<td class="hidden-xs vertical-center">\s*([^<]*?)\s*<\/td>\s*<td class="hidden-xs vertical-center">\s*([^<]*?)\s*<\/td>\s*<td class="vertical-center text-right">\s*<div class="bigger">([^<]*)<\/div>\s*<\/td>\s*<td class="vertical-center text-right">\s*<div class="bigger">([^<]*)<\/div>\s*<\/td>\s*<td class="vertical-center text-right">\s*<div class="bigger">([^<]*)<\/div>\s*<\/td>/g;
  let m;
  let position = 0;
  while ((m = rowRe.exec(chunk))) {
    position += 1;
    const [, postPosition, nameRaw, jockeyRaw, trainerRaw, winRaw, placeRaw, showRaw] = m;
    finishOrder.push({
      finishPosition: position,
      postPosition: postPosition || null,
      horseName: decodeEntities(nameRaw).trim(),
      jockey: decodeEntities(jockeyRaw).trim() || null,
      trainer: decodeEntities(trainerRaw).trim() || null,
      winPayout: decodeEntities(winRaw).trim() || null,
      placePayout: decodeEntities(placeRaw).trim() || null,
      showPayout: decodeEntities(showRaw).trim() || null,
    });
  }

  const alsoRan = [];
  const alsoRanMatch = chunk.match(/ALSO RAN:\s*<\/strong>&nbsp;\s*([\s\S]*?)\s*<\/div>/);
  if (alsoRanMatch) {
    decodeEntities(alsoRanMatch[1]).replace(/\s+/g, " ").trim().split(",").forEach((s) => {
      const name = s.trim();
      if (name) alsoRan.push(name);
    });
  }

  const scratched = [];
  const scrMatch = chunk.match(/SCRATCHED:\s*<\/strong>&nbsp;\s*([\s\S]*?)\s*<\/div>/);
  if (scrMatch) {
    decodeEntities(scrMatch[1]).replace(/\s+/g, " ").trim().split(",").forEach((s) => {
      const name = s.trim();
      if (name) scratched.push(name);
    });
  }

  const payouts = [];
  const payoffsMatch = chunk.match(/PAYOFFS:\s*<\/strong>\s*([\s\S]*?)\s*<\/div>/);
  if (payoffsMatch) {
    const text = decodeEntities(payoffsMatch[1]).replace(/\s+/g, " ").trim();
    const payoutRe = /\$([\d.]+)\s+([A-Za-z][A-Za-z ]*?)\s+paid\s+(\$[\d,.]+)\s+\(([^)]+)\)/g;
    let pom;
    while ((pom = payoutRe.exec(text))) {
      const [, wagerAmount, wagerTypeRaw, payout, comboRaw] = pom;
      payouts.push({
        wagerAmount: `$${wagerAmount}`,
        wagerType: wagerTypeRaw.trim(),
        winningCombo: comboRaw.trim(),
        payout,
      });
    }
  }

  return {
    raceNumber, surface, distanceLabel, raceType, purse,
    isFinal: finishOrder.length > 0, finishOrder, alsoRan, scratched, payouts,
  };
}

function parseDmtcResults(html, date) {
  const cardDate = dmtcResultsCardDate(html);
  if (!cardDate || cardDate !== date) return { date, races: [] }; // wrong day (dark, or DMTC redirected) — nothing to show
  const chunks = html.split(/(?=<div title="Race \d+ Results">)/).filter((c) => /^<div title="Race \d+ Results">/.test(c));
  const races = chunks.map(parseDmtcResultsRaceChunk).filter(Boolean);
  races.sort((a, b) => a.raceNumber - b.raceNumber);
  return { date, races };
}

async function fetchDmtcResultsDay(date) {
  const res = await fetch(`${DMTC_RESULTS_URL_BASE}/${date}`, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 90, cacheEverything: true }, // short — a race can go final mid-poll-interval, same as NYRA results
  });
  if (!res.ok) throw new Error(`DMTC returned HTTP ${res.status}`);
  const html = await res.text();
  return parseDmtcResults(html, date);
}

// ---------- Del Mar (DMTC) Changes/Scratches parser ----------
// Source verified directly: dmtc.com/racing/changes is DMTC's own page for
// Equibase's "Changes & Scratches" feed — plain free-text notes per race
// (temp rail distance, gelding reports, equipment/jockey changes, and
// occasionally scratches) rather than the structured entries/results
// tables above. No dated URL variant found here (unlike the entries page,
// which DOES have one — see DMTC_ENTRIES_URL_BASE's own note — this page
// wasn't re-checked for the same next/previous-day links, so treat "always
// shows today's card" as this page's own unverified-further limitation,
// not something carried over from entries). Each race's
// note is carried as one opaque string — this page mixes several unrelated
// note types in the same freeform sentence with no consistent sub-format to
// parse further, so this deliberately doesn't try to classify or split them;
// the client just displays whatever text DMTC published for that race.
const DMTC_CHANGES_URL = "https://www.dmtc.com/racing/changes";

function dmtcChangesCardDate(html) {
  // <meta name="description" content="Late jockey changes and scratches at
  // Del Mar for Friday, August 21st, 2026.">
  const m = html.match(/for (\w+),\s*(\w+)\s+(\d{1,2})\w{0,2},\s*(\d{4})/i);
  if (!m) return null;
  const month = NYRA_MONTHS[m[2].toLowerCase()];
  if (!month) return null;
  return `${m[4]}-${String(month).padStart(2, "0")}-${String(parseInt(m[3], 10)).padStart(2, "0")}`;
}

function parseDmtcChanges(html, date) {
  const cardDate = dmtcChangesCardDate(html);
  if (!cardDate || cardDate !== date) return { date, postedLabel: null, notes: [] };

  const postedMatch = html.match(/posted at ([^<]+)</);
  const postedLabel = postedMatch ? decodeEntities(postedMatch[1]).trim() : null;

  const notes = [];
  const noteRe = /<h3 class="panel-title">Race (\d+)<\/h3><\/div>\s*<div class="panel-body">([\s\S]*?)<\/div>/g;
  let m;
  while ((m = noteRe.exec(html))) {
    const raceNumber = Number(m[1]);
    const note = decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (note) notes.push({ raceNumber, note });
  }
  notes.sort((a, b) => a.raceNumber - b.raceNumber);
  return { date, postedLabel, notes };
}

async function fetchDmtcChangesDay(date) {
  const res = await fetch(DMTC_CHANGES_URL, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 120, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`DMTC returned HTTP ${res.status}`);
  const html = await res.text();
  return parseDmtcChanges(html, date);
}

// ---------- DMTC Post Position stats parser (job #10) ----------
// Source verified directly: dmtc.com/handicapping/pp-stats is a plain
// server-rendered page (not JS-rendered) with one small HTML table per
// distance/surface combo — e.g. an <h4>5 Furlongs on Dirt</h4> header row
// followed by one <tr> per starting post (post/starts/wins/win%). No date
// param needed: the page with no query string always shows the CURRENT
// meet's season-to-date numbers, same "always shows what's live right now"
// behavior as DMTC's entries page (see the file-level note above it).
function parseDmtcPostPositionStats(html) {
  const idx = html.indexOf('id="main-content"');
  const body = idx === -1 ? html : html.slice(idx);

  const updatedMatch = body.match(/Last Updated:\s*([^<]+)</i);
  const lastUpdatedLabel = updatedMatch ? decodeEntities(updatedMatch[1]).trim() : null;
  const meetMatch = body.match(/<h1[^>]*>([^<]+)<\/h1>/);
  const meetLabel = meetMatch ? decodeEntities(meetMatch[1]).trim() : null;

  const tables = [];
  const tableRe = /<table class="table table-striped table-condensed">([\s\S]*?)<\/table>/g;
  let tm;
  while ((tm = tableRe.exec(body))) {
    const block = tm[1];
    const titleMatch = block.match(/<h4[^>]*>([^<]+)<\/h4>/);
    if (!titleMatch) continue;
    const title = decodeEntities(titleMatch[1]).trim(); // "5 Furlongs on Dirt"
    const surfaceMatch = title.match(/on (Dirt|Turf)$/i);
    if (!surfaceMatch) continue;
    const surface = surfaceMatch[1].toUpperCase();
    const distanceLabel = title.replace(/\s*on (Dirt|Turf)$/i, "").trim();

    const rows = [];
    const rowRe = /<td class="bold">(\d+)<\/td>\s*<td>(\d+)<\/td>\s*<td>(\d+)<\/td>\s*<td>([\d.]+)%<\/td>/g;
    let rm;
    while ((rm = rowRe.exec(block))) {
      rows.push({
        post: Number(rm[1]),
        starts: Number(rm[2]),
        wins: Number(rm[3]),
        winPct: Number(rm[4]),
      });
    }
    if (rows.length) tables.push({ distanceLabel, surface, rows });
  }
  return { meetLabel, lastUpdatedLabel, tables };
}

// ---------- Monmouth Park Entries parser ----------
// Source verified directly: monmouthpark.com's entries page
// (https://www.monmouthpark.com/horse-racing/entries-3/) is one plain
// server-rendered page, no fragment endpoint, no date parameter — like DMTC,
// it always shows whichever card is CURRENTLY open, which is NOT usually
// today: Monmouth doesn't race every day, and this page gets its next card
// posted several days ahead of the actual race day (verified: on
// 2026-08-16, a non-racing Sunday, this page was already showing the
// 2026-08-21 card). The real card date is read off the page's own accordion
// heading ("Entries 08/21/2026"); parseMonmouthEntries() then requires it
// to equal the requested `date` (same rule as DMTC) and returns no races
// otherwise — a deliberate product choice: the Entries tab should read as
// "no races today" on a dark day, not silently preview a future card.
//
// The page has an M/L (morning line) field per horse, but as verified it is
// unpopulated for every horse on the page right now — a real gap in this
// source, not a parsing bug. mlOdds comes back null until/unless Monmouth
// starts publishing it (unconfirmed whether that happens closer to race
// day). There's also no scratch data anywhere on this page (entries this
// far out predate scratches) — scratched is always false. No surface
// (dirt/turf) field exists per race either — distance is the only course
// info this source actually gives, so surface stays null.
const MONMOUTH_ENTRIES_URL = "https://www.monmouthpark.com/horse-racing/entries-3/";

function monmouthCardDate(html) {
  const m = html.match(/accordion__title small-text">\s*Entries (\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[3]}-${m[1]}-${m[2]}` : null;
}

function monmouthPostTimeToIso(cardDate, label) {
  const m = label && label.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m || !cardDate) return null;
  let h = parseInt(m[1], 10);
  const ampm = m[3].toUpperCase();
  if (ampm === "PM" && h !== 12) h += 12;
  if (ampm === "AM" && h === 12) h = 0;
  return `${cardDate}T${String(h).padStart(2, "0")}:${m[2]}:00`;
}

function monmouthField(block, label) {
  const m = block.match(new RegExp(`<span>${label}:</span>([\\s\\S]*?)</div>`));
  if (!m) return null;
  const val = decodeEntities(m[1]).replace(/\s+/g, " ").trim();
  return val || null;
}

function parseMonmouthRaceChunk(chunk, cardDate) {
  const numMatch = chunk.match(/RACE\s*\n?\s*#(\d+)/);
  if (!numMatch) return null;
  const raceNumber = Number(numMatch[1]);

  const distMatch = chunk.match(/Distance:\s*([^<]+)<\/li>/);
  const typeMatch = chunk.match(/Race Type:\s*([^<]+)<\/li>/);
  const purseMatch = chunk.match(/Purse:\s*([^<]+)<\/li>/);
  const postMatch = chunk.match(/Post:\s*([^<]+?)\s*<\/li>/);
  const postTimeLabel = postMatch ? decodeEntities(postMatch[1]).replace(/\s+/g, " ").trim() : null;

  const horses = [];
  const rowChunks = chunk.split('<div class="tr">').slice(1);
  for (const rc of rowChunks) {
    const name = monmouthField(rc, "Horse");
    if (!name) continue;
    horses.push({
      postPosition: monmouthField(rc, "PP"),
      name,
      jockey: monmouthField(rc, "Jockey"),
      trainer: monmouthField(rc, "Trainer"),
      weight: monmouthField(rc, "Weight"),
      medication: monmouthField(rc, "MED"),
      ageSex: monmouthField(rc, "A/S"),
      mlOdds: monmouthField(rc, "M\\/L"),
      scratched: false,
      currentOdds: null,
    });
  }

  return {
    raceNumber, postTimeIso: monmouthPostTimeToIso(cardDate, postTimeLabel), mtpLabel: null,
    purse: purseMatch ? decodeEntities(purseMatch[1]).trim() : null,
    raceType: typeMatch ? decodeEntities(typeMatch[1]).trim() : null,
    distanceLabel: distMatch ? decodeEntities(distMatch[1]).trim() : null,
    surface: null, horses,
  };
}

// Same "date must match the currently-open card, else empty" rule as DMTC
// (see parseDmtcEntries) — the client only ever asks for today, and the
// product decision here is that a non-race-day should read as "no races",
// not silently surface a preview of some future day's card.
function parseMonmouthEntries(html, date) {
  const cardDate = monmouthCardDate(html);
  if (!cardDate || cardDate !== date) return { date, races: [] };
  const chunks = html.split('<div class="table-section">').slice(1);
  const races = chunks.map((c) => parseMonmouthRaceChunk(c, cardDate)).filter(Boolean);
  races.sort((a, b) => a.raceNumber - b.raceNumber);
  return { date, races };
}

async function fetchMonmouthEntriesDay(date) {
  const res = await fetch(MONMOUTH_ENTRIES_URL, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`Monmouth returned HTTP ${res.status}`);
  const html = await res.text();
  return parseMonmouthEntries(html, date);
}

// ---------- Sporting Life entries parser (York) ----------
// Verified directly: Sporting Life's racecard pages are server-rendered
// Next.js pages — the full page's data (race times, purses, every runner's
// name/jockey/trainer/weight/odds) ships as a single JSON blob in a
// <script id="__NEXT_DATA__"> tag, confirmed present with a plain fetch, no
// browser/JS execution needed. robots.txt doesn't restrict these paths, and
// unlike Racing Post/At The Races, Sporting Life isn't itself a betting
// operator — Sky Sports-owned racing/sports media, the closest UK
// equivalent to how the US sources here are each the track/circuit's own
// direct-from-the-source page rather than a bookmaker's.
//
// Two-step lookup, both plain JSON, no HTML tag scraping:
//  1. GET /racing/racecards/<date> lists every UK/Ireland/US meeting
//     running that day with each course's own numeric "meeting ID" — used
//     to find the requested track's meeting ID for that date.
//  2. GET /racing/fast-cards/<meetingId>/<date>/<course-slug> returns the
//     WHOLE day's card in one request — every race, every runner — rather
//     than needing one request per race the way NYRA's own site does. The
//     course-slug path segment is decorative (verified: an intentionally
//     wrong slug still 200s), only the meeting ID is actually load-bearing.
//
// Future dates only resolve once Sporting Life has actually published that
// day's declarations (typically the day before racing) — until then their
// own site silently serves today's meetings list instead of 404ing.
// Guarded the same way the York TurfTrax going-report work handles an
// equivalent "site rolled to a different day than what was asked for"
// case: the requested date is compared against the date actually found on
// the matching meeting, and a mismatch is treated as "not published yet"
// (empty races), never as that day's real card under the wrong label.
// Course name is the load-bearing half of this pair — it's matched
// verbatim against Sporting Life's own `course.name` field, so it has to
// be exact (verified directly per track, not guessed: "ParisLongchamp" is
// one word/no space, "Epsom Downs"/"Sha Tin"/"Happy Valley" do have
// spaces). Slug is decorative (see the comment above) so these are just
// reasonable lowercase-hyphenated guesses, unverified and low-risk if
// wrong.
const SPORTINGLIFE_COURSE_NAME_BY_TRACK = {
  york: "York", ascot: "Ascot", epsomdowns: "Epsom Downs", newmarket: "Newmarket",
  curragh: "Curragh", longchamp: "ParisLongchamp",
  shatin: "Sha Tin", happyvalley: "Happy Valley", meydan: "Meydan",
};
const SPORTINGLIFE_COURSE_SLUG_BY_TRACK = {
  york: "york", ascot: "ascot", epsomdowns: "epsom-downs", newmarket: "newmarket",
  curragh: "curragh", longchamp: "paris-longchamp",
  shatin: "sha-tin", happyvalley: "happy-valley", meydan: "meydan",
};
async function sportingLifeFetchJson(path) {
  const res = await fetch(`https://www.sportinglife.com${path}`, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 120, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`Sporting Life returned HTTP ${res.status}`);
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error("Sporting Life page didn't contain the expected data script");
  return JSON.parse(m[1]);
}

// Sums every listed finishing position's prize money — the closest
// available proxy for a "total purse" figure (matching how NYRA's own
// purse field is shown), though it may run slightly under the full
// advertised purse if a race also carries unlisted prize-money supplements
// not broken out by position.
function sportingLifeFormatPurse(prizes) {
  const list = prizes?.prize;
  if (!Array.isArray(list) || !list.length) return null;
  const total = list.reduce((sum, p) => {
    const n = parseFloat(p.prize);
    return sum + (Number.isFinite(n) ? n : 0);
  }, 0);
  return total ? `£${Math.round(total).toLocaleString("en-GB")}` : null;
}

// UK racing has no "morning line" equivalent to pair with a live current-
// price the way US pari-mutuel racing does — mlOdds is left null rather
// than duplicating current_odds into both columns (see the plan this was
// built from). "9-9" (stone-lbs) weight format is passed through as-is,
// the standard way British racing media already presents it, not
// converted to lbs-only.
function sportingLifeMapRace(raceEntry, date, surface){
  const rs = raceEntry.race_summary || {};
  const horses = (raceEntry.rides || []).map((ride) => {
    const isRunner = ride.ride_status === "RUNNER";
    return {
      // cloth_number, NOT draw_number — confirmed real bug 2026-10-09:
      // Sporting Life carries both as separate fields. draw_number is the
      // physical starting-stall position (only separately meaningful for
      // straight-course/sprint stall bias); cloth_number is the number
      // actually printed on the racecard/saddlecloth — what "post
      // position" means in ordinary use, and what a user cross-checking
      // against a real racecard expects to see (verified directly: a
      // real Newmarket Fillies' Mile race had Dancing Destiny at
      // cloth_number 1 but draw_number 5 — draw_number alone put the
      // right LABELS 1..N on the wrong horses entirely).
      postPosition: ride.cloth_number != null ? String(ride.cloth_number) : null,
      name: ride.horse?.name || null,
      // A withdrawn ride's jockey.name is literally the string "Non Runner"
      // in Sporting Life's own data (verified directly against real
      // scratches), not null/omitted — suppressed here the same way
      // currentOdds already is below, rather than showing that placeholder
      // as if it were a real jockey name next to the SCR tag.
      jockey: isRunner ? (ride.jockey?.name || null) : null,
      trainer: ride.trainer?.name || null,
      weight: ride.handicap || null,
      medication: null,
      ageSex: ride.horse?.age != null ? `${ride.horse.age}yo` : null,
      scratched: !isRunner,
      currentOdds: isRunner ? (ride.betting?.current_odds || null) : null,
      mlOdds: null,
      // Filled in by fetchSportingLifeEntriesDay() afterward, if at all —
      // the fast-cards page this function reads doesn't carry silk_filename
      // itself, only the separate per-race racecard page does (see that
      // function's own comment).
      silksUrl: null,
    };
  });
  // Sporting Life's own `rides` array isn't necessarily in cloth-number
  // order as returned — every other source's own entries page already
  // lists horses by post position, so this sorts to match.
  horses.sort((a, b) => {
    const pa = a.postPosition != null ? Number(a.postPosition) : Infinity;
    const pb = b.postPosition != null ? Number(b.postPosition) : Infinity;
    return pa - pb;
  });
  return {
    postTimeIso: rs.time ? `${date}T${rs.time}` : null,
    mtpLabel: null,
    purse: sportingLifeFormatPurse(raceEntry.prizes),
    raceType: rs.race_class ? `Class ${rs.race_class}` : null,
    distanceLabel: rs.distance || null,
    surface,
    horses,
  };
}

// Silks aren't on the fast-cards page fetchSportingLifeEntriesDay() itself
// reads (confirmed directly: zero "silk_filename" occurrences in that
// page's embedded data) — only the separate per-race racecard page
// (/racing/racecards/<date>/<course>/racecard/<raceId>/<slug>) carries it,
// one ride at a time, keyed by the same cloth_number already used for
// postPosition. Both the course-slug and trailing name-slug in that URL
// are decorative (verified directly: a deliberately wrong value for either
// still 200s), so only date+raceId are load-bearing. Best-effort — a
// failed or missing silks fetch degrades to no silk image for that race,
// never fails the whole entries response.
async function fetchSportingLifeRaceSilks(courseSlug, date, raceId) {
  try {
    const page = await sportingLifeFetchJson(`/racing/racecards/${date}/${courseSlug}/racecard/${raceId}/x`);
    const rides = page?.props?.pageProps?.race?.rides || [];
    const silkByCloth = {};
    for (const ride of rides) {
      if (ride.cloth_number != null && ride.silk_filename) {
        silkByCloth[ride.cloth_number] = `https://www.sportinglife.com/images/silks/${ride.silk_filename}`;
      }
    }
    return silkByCloth;
  } catch (err) {
    return {};
  }
}

async function fetchSportingLifeEntriesDay(track, date) {
  const courseName = SPORTINGLIFE_COURSE_NAME_BY_TRACK[track];
  const courseSlug = SPORTINGLIFE_COURSE_SLUG_BY_TRACK[track];
  if (!courseName) throw new Error("Not supported for this track");

  const listing = await sportingLifeFetchJson(`/racing/racecards/${date}`);
  const meetings = listing?.props?.pageProps?.meetings || [];
  const meeting = meetings.find((m) => m.meeting_summary?.course?.name === courseName);
  if (!meeting || meeting.meeting_summary.date !== date) {
    // Either this course isn't running that day, or (for a future date)
    // Sporting Life hasn't published it yet — both are a genuine "nothing
    // to show", not an error.
    return { date, races: [] };
  }

  const meetingId = meeting.meeting_summary.meeting_reference.id;
  const surface = meeting.meeting_summary.surface_summary || null;

  const card = await sportingLifeFetchJson(`/racing/fast-cards/${meetingId}/${date}/${courseSlug}`);
  const races = card?.props?.pageProps?.meeting?.races || [];
  // One extra fetch per race for silks (see fetchSportingLifeRaceSilks's
  // own comment) — run in parallel, same index order as `races` itself, so
  // each result can be merged into its own race before the final sort below
  // reorders everything by post time.
  const silksByRace = await Promise.all(races.map((r) => {
    const raceId = r.race_summary?.race_summary_reference?.id;
    return raceId ? fetchSportingLifeRaceSilks(courseSlug, date, raceId) : Promise.resolve({});
  }));
  const mapped = races
    .map((r, i) => {
      const race = sportingLifeMapRace(r, date, surface);
      const silkByCloth = silksByRace[i];
      race.horses.forEach((h) => {
        const url = h.postPosition != null ? silkByCloth[Number(h.postPosition)] : null;
        if (url) h.silksUrl = url;
      });
      return race;
    })
    .sort((a, b) => (a.postTimeIso || "").localeCompare(b.postTimeIso || ""))
    .map((r, i) => ({ raceNumber: i + 1, ...r }));

  return { date, races: mapped };
}

// ---------- Sporting Life results parser ----------
// Same 9 tracks as fetchSportingLifeEntriesDay() above, verified directly
// against real completed cards (York, 2026-08-22). Two-step lookup again,
// but through the *results* endpoints, not racecards — /racing/racecards/
// <date> silently redirects to today's card for any other date (verified:
// a past-date request 307s to the bare /racing/racecards path), so past
// dates need /racing/results/<date> instead, which serves real historical
// listings. That listing gives each race's id/time/race_stage but no
// finish order or payouts — those need one more fetch per race, at
// /racing/results/<date>/<any-course-slug>/<raceId>/<any-name-slug> (both
// slugs are decorative, exactly like fast-cards' course-slug — verified
// directly: a request with deliberately wrong slugs for both still 200s).
// Only fetched for races that have actually run (see
// SPORTINGLIFE_FINAL_STAGES) — no point spending a request per race on a
// card that hasn't run yet, since it'd come back with an empty result
// anyway.
//
// race_stage values seen on a real live day's meetings (Deauville/Woodbine,
// 2026-08-23): DORMANT and GOINGDOWN before a race runs, then RESULT
// (result posted) and WEIGHEDIN (formally official) once it has — both of
// those last two are treated as final here, same as how NYRA's own
// isFinal is "does a finish table exist" rather than a guess off scheduled
// post time.
const SPORTINGLIFE_FINAL_STAGES = new Set(["RESULT", "WEIGHEDIN"]);

// UK tote payouts come back as bare "10.5 GBP"/"2.9 GBP,3.0 GBP,2.1 GBP"
// strings, not pre-formatted currency — this both parses and formats them
// to match the £-prefixed style used everywhere else results are shown.
function sportingLifePoundAmount(raw) {
  if (!raw) return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? `£${n.toFixed(2)}` : null;
}

// UK racing has no US-style separate win/place/show tiers — a tote place
// dividend applies to however many places actually paid (number_of_placed_
// rides, usually 2-4 depending on field size), not a fixed top-3. Mapped
// onto this app's existing finishOrder shape as best fits: the winner's own
// tote_win becomes winPayout, and each placed finisher (by position, not
// just top 3) gets its own placePayout off the comma-separated place_win
// list — showPayout is left null throughout since that specific three-way
// US split has no real UK equivalent.
function sportingLifeMapResultRace(raceDetail, raceNumber){
  const placeValues = (raceDetail.place_win || "").split(",").map((s) => s.trim()).filter(Boolean);
  const finishOrder = (raceDetail.rides || [])
    // A non-runner carries finish_position: 0, not null — checking
    // ride_status (same "RUNNER" check fetchSportingLifeEntriesDay's own
    // isRunner uses) is what actually excludes them; a bare != null check
    // let them sort to the front of the field as fake "0th place" finishers.
    .filter((r) => r.ride_status === "RUNNER" && r.finish_position != null)
    .sort((a, b) => a.finish_position - b.finish_position)
    .map((r) => ({
      finishPosition: r.finish_position,
      // cloth_number, not draw_number — see sportingLifeMapRace()'s own
      // comment (entries) for why; this keeps the same number a horse
      // showed pre-race, since both read the identical field now.
      postPosition: r.cloth_number != null ? String(r.cloth_number) : null,
      horseName: r.horse?.name || null,
      winPayout: r.finish_position === 1 ? sportingLifePoundAmount(raceDetail.tote_win) : null,
      placePayout: sportingLifePoundAmount(placeValues[r.finish_position - 1]),
      showPayout: null,
    }));
  const payouts = [];
  const addPayout = (wagerType, raw) => {
    const amount = sportingLifePoundAmount(raw);
    if (amount) payouts.push({ wagerAmount: null, wagerType, winningCombo: null, payout: amount });
  };
  addPayout("Exacta", raceDetail.exacta_win);
  addPayout("Trifecta", raceDetail.trifecta);
  addPayout("Tricast", raceDetail.tricast);
  addPayout("Straight Forecast", raceDetail.straight_forecast);
  return { raceNumber, isFinal: finishOrder.length > 0, finishOrder, payouts };
}

async function fetchSportingLifeResultsDay(track, date) {
  const courseName = SPORTINGLIFE_COURSE_NAME_BY_TRACK[track];
  if (!courseName) throw new Error("Not supported for this track");

  const listing = await sportingLifeFetchJson(`/racing/results/${date}`);
  const meetings = listing?.props?.pageProps?.meetings || [];
  const meeting = meetings.find((m) => m.meeting_summary?.course?.name === courseName);
  if (!meeting || meeting.meeting_summary.date !== date) {
    return { date, races: [] }; // course didn't run this day — a real "nothing to show", not an error
  }

  // Same post-time sort + 1-based renumbering as fetchSportingLifeEntriesDay
  // — the two are fetched from different Sporting Life endpoints but cover
  // the identical physical card, so numbering them the same way is what
  // lets the client match an entries race to its result by raceNumber.
  const races = (meeting.races || [])
    .slice()
    .sort((a, b) => (a.time || "").localeCompare(b.time || ""))
    .map((r, i) => ({ ...r, raceNumber: i + 1 }));

  const results = await Promise.all(races.map(async (r) => {
    const notYetRun = { raceNumber: r.raceNumber, isFinal: false, finishOrder: [], payouts: [] };
    if (!SPORTINGLIFE_FINAL_STAGES.has(r.race_stage)) return notYetRun;
    const raceId = r.race_summary_reference?.id;
    if (!raceId) return notYetRun;
    try {
      const detail = await sportingLifeFetchJson(`/racing/results/${date}/x/${raceId}/x`);
      const raceDetail = detail?.props?.pageProps?.race;
      return raceDetail ? sportingLifeMapResultRace(raceDetail, r.raceNumber) : notYetRun;
    } catch (err) {
      return notYetRun; // one race's detail fetch failing shouldn't fail the whole day
    }
  }));

  return { date, races: results };
}

// ---------- TDN Saratoga Notebook parser ----------
// Source verified directly: unlike thisishorseracing.com's Stable Tour
// pieces (job #2 above — one trainer per article, clean per-horse markers),
// TDN's "Saratoga Notebook, presented by NYRA Bets" series is real
// journalism prose that often covers SEVERAL trainers in one article,
// sequentially — one blurb per trainer, no clean section headings. Two
// structural signals still make this parseable without real NLP, both
// checked against a real 3-trainer article before writing this: (1) each
// blurb reliably opens with a "trainer [Name]" mention; (2) horse names are
// consistently wrapped in <strong> within the article body (the only other
// <strong> usage found — the byline — sits outside the articleBody span and
// so never reaches this parser). A Notebook piece that never literally says
// "trainer [Name]" near a blurb's start won't be picked up; that's a known,
// accepted gap, not a bug.
//
// A THIRD signal turned out to matter just as much, found only after a real
// false-positive report (a user caught four horses credited to the wrong
// trainer): NOT every "Saratoga Notebook"-tagged piece is a sequential
// multi-trainer blurb. Some are single-race deep-dives (e.g. previewing one
// Saratoga stakes) that mention several different horses/trainers within a
// few paragraphs of each other — a real example had four rivals' horses
// sitting two paragraphs after a "trainer Mark Casse" mention, close enough
// that "everything until the next trainer mention" swept them all into
// Casse's section. Fix: instead of one open-ended section per trigger, each
// horse is attributed to whichever tracked trainer NAME (the "trainer
// [Name]" trigger OR any bare later mention of that same last name) is
// closest AND within 1 paragraph — ties or nothing-in-range means no
// attribution, not a guess. Verified this preserves 100% of the original
// 3-trainer article's horses (including ones several paragraphs past their
// trainer's last mention) while dropping every one of the four reported
// false positives from the deep-dive piece. It isn't perfect — a rival
// horse mentioned in the SAME breath as a trainer discussion can still slip
// through (found one such case, "Swiss Skydiver," in the same deep-dive
// piece) — but that's a much smaller, accepted residual risk next to
// crediting someone else's whole Whitney field to one barn.
//
// This returns raw per-section structure only (the trainer name as
// detected in the prose, horse names, paragraph text) — same "worker
// extracts, client interprets" split as everything else in this file. The
// client decides whether a detected name matches a trainer it's already
// tracking; this endpoint doesn't know or care about that, and (unlike job
// #2) never asks the client to track a NEW trainer it hasn't already added.
//
// Switched off the "saratoga-notebook" tag 2026-11-13 — confirmed real:
// that tag's own feed stopped posting the moment Saratoga's meet closed in
// September (last real item 9/5/26), and TDN doesn't maintain an
// equivalent per-track tag for other tracks — checked "belmont-notebook"
// (1 stale item from the June Belmont Stakes week, not the current fall
// meet), "aqueduct-notebook"/"keeneland-notebook"/etc. (0 items each) —
// "Notebook" is a Saratoga-specific branded column, not a per-track
// convention. User's explicit call: every source should cover every
// track, not silently go dead once one specific meet ends. This parser's
// own signals (a "trainer NAME"/"trained by NAME" phrase, horse names in
// <strong>) aren't Saratoga-specific at all — they're just TDN's regular
// house style — so pointing it at the same all-track main feed tdn-main
// already uses lets it keep working regardless of which meet is live.
// The two jobs do double-fetch the same articles now (different parsers,
// genuinely different catch — this one handles bundled multi-trainer
// blurbs tdn-main's single-title-horse-guess approach can't), accepted as
// a minor cost next to the alternative of this job going fully dark for
// 2+ months at a time between Saratoga meets.
// (Same URL as TDN_MAIN_FEED_URL below — kept as a literal here rather than
// referencing that constant, since this one is defined earlier in the file
// and a const temporal-dead-zone reference to one declared later would
// throw at module load.)
const TDN_NOTEBOOK_FEED_URL = "https://www.thoroughbreddailynews.com/feed/";
const TDN_PROXIMITY_WINDOW = 1; // paragraphs — see the tuning story above

function extractTdnArticleBody(html) {
  const start = html.indexOf('itemprop="articleBody"');
  if (start === -1) return "";
  const openEnd = html.indexOf(">", start) + 1;
  const close = html.indexOf("</span>", openEnd);
  return close === -1 ? html.slice(openEnd) : html.slice(openEnd, close);
}

function extractTdnSections(bodyHtml) {
  const paras = [];
  const trainerNames = new Set();
  for (const m of bodyHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
    const inner = m[1];
    const plain = decodeEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!plain) continue;

    const horseNames = [];
    for (const sm of inner.matchAll(/<strong>([^<]{2,50})<\/strong>/g)) {
      const name = decodeEntities(sm[1]).trim();
      if (isShortName(name) && !horseNames.includes(name)) horseNames.push(name);
    }

    // No "." in the name char class on purpose (verified the hard way): it let a
    // sentence-ending period ("trainer Linda Rice. During...") glue onto the next
    // sentence's capitalized word as a false second name token ("Rice. During").
    // Trade-off: a trainer credited with a period-bearing initial ("H. Graham
    // Motion") won't capture past the initial — accepted, matches this file's
    // "good enough for a known source" bar rather than full name-parsing.
    // Also matches "trained by" (not just "trainer") — confirmed real: TDN's
    // own "Trained by Hall of Famer Steve Asmussen, Powerline is..." never
    // registered a trainer name at all under "trainer"-only, so Asmussen's
    // own horses had nothing to attach to and drifted onto whichever OTHER
    // trainer happened to be nearby. The optional "Hall of Famer/Fame"
    // skip is its own confirmed-real fix — without it, "Hall" itself (from
    // "Hall of Famer Steve Asmussen") got captured as a bogus trainer name.
    const trainerMatch = inner.match(/\b(?:[Tt]rainer|[Tt]rained by)\s+(?:Hall of Famer?\s+)?([A-Z][A-Za-z'’-]+(?:\s+[A-Z][A-Za-z'’-]+){0,2})/);
    if (trainerMatch) {
      // Strips a trailing possessive ("trainer Cherie DeVaux's assistant...")
      // — verified against a real article where this happened. The 's isn't
      // part of the name and would otherwise break the client's last-name
      // match against its tracked list ("devaux's" != "devaux").
      trainerNames.add(trainerMatch[1].trim().replace(/['’]s$/, ""));
    }
    paras.push({ plain, horseNames });
  }

  const names = [...trainerNames];
  // Every paragraph mentioning a trainer's LAST name — not just the original
  // "trainer [Name]" trigger paragraph — so a later bare re-mention ("Rice
  // said...", "Casse nervous?") extends how far that trainer's horses can
  // still be found, the way the original design's open-ended section did.
  const mentionsByTrainer = {};
  for (const name of names) {
    const lastName = name.split(/\s+/).pop();
    mentionsByTrainer[name] = paras.map((_, i) => i).filter((i) => new RegExp(`\\b${escapeRegExpTdn(lastName)}\\b`).test(paras[i].plain));
  }

  // Confirmed real bug this whole block fixes: a TDN Notebook article
  // bundles several unrelated mini-stories into one page (a trainer's own
  // horse, then a jockey milestone, then a completely different trainer's
  // horse), and the old code accumulated EVERY horse ever proximity-matched
  // to a trainer into one shared bucket, then filed that bucket's full
  // combined text under EACH horse — "Chad Summers" ended up credited with
  // both his own Napoleon Solo AND rival Baby Vino (mentioned only as "the
  // horse that caught him"), verbatim identical text under both. Neither
  // rival paragraph even named the trainer it got glued to; that's the
  // actual signal used below to tell a trainer's own additional horse
  // ("Rodriguez ALSO gave an update on HIS 2-year-old Flight Command" —
  // names him directly) apart from a horse merely mentioned nearby while
  // discussing someone else's.
  const rivalPhraseRe = new RegExp(
    [
      "face the likes of", "horses that will get plenty of play are",
      "\\bcaught by\\b", "who is also running", "\\bbeat\\b", "\\bbeaten by\\b",
      "\\brival\\b", "\\bagainst\\b.{0,20}\\bin the\\b",
      "\\bby\\s+[\\w./ ]{0,15}\\s*lengths?\\s+over\\b",
    ].join("|"),
    "i"
  );

  const assigned = {}; // name -> [{ idx, horseNames }] in paragraph order
  for (let i = 0; i < paras.length; i++) {
    if (!paras[i].horseNames.length) continue;
    let best = null, bestDist = Infinity, tie = false;
    for (const name of names) {
      const dist = Math.min(...mentionsByTrainer[name].map((mi) => Math.abs(mi - i)), Infinity);
      if (dist > TDN_PROXIMITY_WINDOW) continue;
      if (dist < bestDist) { bestDist = dist; best = name; tie = false; }
      else if (dist === bestDist && name !== best) { tie = true; }
    }
    if (!best || tie) continue; // out of range, or two trainers equally close — no guess
    if (!assigned[best]) assigned[best] = [];
    assigned[best].push({ idx: i, horseNames: paras[i].horseNames });
  }

  const sections = [];
  for (const [trainerName, entries] of Object.entries(assigned)) {
    const lastName = trainerName.split(/\s+/).pop();
    // Rival-listing paragraphs are never trusted, whether they're the
    // first paragraph proximity-matched to this trainer or a later one —
    // confirmed real: a trainer's own horse can sit too far away (outside
    // TDN_PROXIMITY_WINDOW) for this pass to ever reach at all, leaving
    // only a rival-comparison paragraph in range; better to credit this
    // trainer with nothing here than with someone else's horse.
    const cleanEntries = entries.filter((e) => !rivalPhraseRe.test(paras[e.idx].plain));
    if (!cleanEntries.length) continue;
    const claimed = new Set(cleanEntries[0].horseNames);
    const keptIdx = [cleanEntries[0].idx];
    for (const { idx, horseNames } of cleanEntries.slice(1)) {
      const newHorses = horseNames.filter((h) => !claimed.has(h));
      if (!newHorses.length) { keptIdx.push(idx); continue; }
      // A later paragraph introducing a genuinely NEW horse is only
      // trusted as this trainer's own if it names the trainer directly —
      // proximity to some OTHER paragraph that happened to mention him
      // isn't enough (that's exactly how Baby Vino/Golden Tempo/Renegade/
      // Sea Strike got glued onto the wrong trainer originally).
      if (new RegExp(`\\b${escapeRegExpTdn(lastName)}\\b`).test(paras[idx].plain)) {
        for (const h of newHorses) claimed.add(h);
        keptIdx.push(idx);
      }
    }
    sections.push({
      trainerName,
      horseNames: [...claimed],
      text: keptIdx.sort((a, b) => a - b).map((i) => paras[i].plain).join(" ").slice(0, 1500),
    });
  }
  return sections;
}

function escapeRegExpTdn(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function fetchTdnNotebook() {
  const feedRes = await fetch(TDN_NOTEBOOK_FEED_URL, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 900, cacheEverything: true },
  });
  if (!feedRes.ok) throw new Error(`TDN feed returned HTTP ${feedRes.status}`);
  const feedXml = await feedRes.text();
  const items = parseFeedItems(feedXml).slice(0, MAX_ARTICLES_PER_RUN);

  const articles = [];
  for (const item of items) {
    let articleRes;
    try {
      articleRes = await fetch(item.link, {
        headers: { "User-Agent": BROWSER_UA },
        cf: { cacheTtl: 3600, cacheEverything: true },
      });
    } catch (err) {
      continue; // skip this one article, don't fail the whole batch
    }
    if (!articleRes.ok) continue;

    const html = await articleRes.text();
    const sections = extractTdnSections(extractTdnArticleBody(html));
    if (!sections.length) continue;
    articles.push({ guid: item.guid || item.link, title: item.title, link: item.link, pubDate: item.pubDate, sections });
  }

  return { source: TDN_NOTEBOOK_FEED_URL, fetchedAt: new Date().toISOString(), articles };
}

// ---------- Job #16: tracked-horse entry alert emails ----------

// America/New_York "today," same Intl.DateTimeFormat-parts approach as
// londonNowParts() above (job #12) — Saratoga and Belmont are both this one
// timezone, so no per-track lookup is needed the way the client's
// activeTrack.timezone is.
// `hour` (24h, NY-local) added 2026-09-17 for job #16's morning/evening
// self-detection — see scheduled()'s own comment. Existing callers that
// destructure only { year, month, day } are unaffected by the extra field.
function nyNowParts() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") };
}

// Race-day alerts, not a lookahead — see runEntryAlerts()'s own comment for
// why this replaced a 7-day window. daysAhead added 2026-09-17 for the new
// evening (day-before) send, which targets TOMORROW's card while running
// today; pure calendar-date arithmetic via Date.UTC (no timezone conversion
// needed once year/month/day are already NY-local) so this stays correct
// across a month/year boundary, not just within one month.
function entryAlertDateForOffset(daysAhead = 0) {
  const { year, month, day } = nyNowParts();
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCDate(d.getUTCDate() + daysAhead);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function entryAlertTodayDate() {
  return entryAlertDateForOffset(0);
}

// "Friday"/"Saturday"/etc for an ISO date string — used by runEntryAlerts()'s
// cardLabel when a manual /debug-run-scheduled run is fired for a date
// further out than tomorrow (today/tomorrow still use those exact words).
function weekdayNameForDate(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  return names[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

// Direct port of index.html's findHorseStableNotes() — trainer match reuses
// this file's own lastNameKey() (same forgiving last-name-only comparison,
// for the same reason: Entries' trainer field comes from NYRA's own scraped
// text, not guaranteed to string-match a tracked trainer's free-typed name
// exactly). Horse name match stays exact (case/whitespace-insensitive only).
//
// A note saved with no trainer (manual "trainer not known/might change" —
// see /notes POST) always matches by horse name alone, regardless of what
// horse.trainer says — that's the whole point of leaving it blank, so the
// note stays valid even if the horse switches barns before it runs. Those
// bypass the same-surname disambiguation entirely since there's no trainer
// to disambiguate against.
// Entries data sometimes carries a trailing country-of-origin suffix
// ("Storm Miami (IRE)") that a note filed under the plain name ("Storm
// Miami") would otherwise never match — confirmed real: a live entry
// alert for a foreign-bred horse was silently missed over exactly this
// mismatch. Stripped from both sides before comparing, not just the
// entries side, in case a note itself ever picks up the suffix too (e.g.
// copied straight from an article headline).
function stripHorseCountrySuffix(name) {
  return name.replace(/\s*\([a-z]{2,4}\)\s*$/i, "").trim();
}

// A horse that changes barns (a claim, a private transfer) keeps its FULL
// note history regardless of who trains it today — real ask 2026-09-20,
// prompted by Stickupwithoutagun's real mid-meet claim off Kenneth McPeek
// by Ilkay Kantarmaci: the old McPeek-attributed notes are still genuinely
// about this horse and should keep showing (Entries tab AND entry-alert
// emails) even though today's trainer field says someone else. The ONLY
// case still narrowed is the one the original trainer-match guard existed
// for: two DIFFERENT real trainers who happen to share a SURNAME (e.g.
// "William Mott" vs "Riley Mott") both having notes filed under this exact
// horse name — there, and only there, narrow to whichever one today's
// entry actually agrees with, so a rare same-surname coincidence can't
// leak another trainer's horse in. A different-surname former trainer is
// never treated as that kind of ambiguity — their notes always pass
// through untouched. Kept as an exact mirror of index.html's
// findHorseStableNotes() — same fix, same reasoning, both places.
// Curly and straight apostrophes are the same horse: NYRA's articles (and
// much of SmartPony's data) write "Howard’s Hope", entries cards write
// "Howard's Hope" — confirmed 2026-09-25 that 114 stored notes used the
// curly form and so never matched an entry or an alert email.
// Spaces and punctuation are ignored too (2026-12-11): audit found 26 horses
// / 233 notes split across spellings that differ only by a space or mark —
// "Tam Tam" vs "TamTam", "U.S.S. Valor" vs "USS Valor", "Far Bridge" vs
// "Farbridge", "Serena's Ghost" vs "Serenas Ghost" — so the entry never saw
// the other spelling's notes. Tested against 5,419 real horse names (the
// SmartPony horse list, the recap index and every note): the rule merges 46
// pairs, all plainly the same horse, and never two different horses.
function horseMatchKey(name) {
  return stripHorseCountrySuffix(name.trim().toLowerCase().replace(/[’‘ʼ]/g, "'")).replace(/[^\p{L}\p{N}]/gu, "");
}
function notesForHorse(notes, trainer, horseName) {
  if (!horseName) return [];
  const wantHorse = horseMatchKey(horseName);
  if (!wantHorse) return []; // a name with nothing but punctuation must not match every other such note
  const horseMatches = notes.filter((n) => n.horse && horseMatchKey(n.horse) === wantHorse);
  const untracked = horseMatches.filter((n) => !n.trainer);
  const tracked = horseMatches.filter((n) => n.trainer);
  let resolvedTracked = tracked;
  if (trainer) {
    const wantTrainer = lastNameKey(trainer);
    const sameSurname = tracked.filter((n) => lastNameKey(n.trainer) === wantTrainer);
    const distinctTrainers = [...new Set(sameSurname.map((n) => n.trainer))];
    if (distinctTrainers.length > 1) {
      const resolved = resolveTrackedTrainer(trainer, distinctTrainers);
      const wrongSameSurname = new Set(sameSurname.filter((n) => n.trainer !== resolved));
      resolvedTracked = tracked.filter((n) => !wrongSameSurname.has(n));
    }
  }
  return [...untracked, ...resolvedTracked]
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.capturedAt || "").localeCompare(a.capturedAt || ""));
}

// "1:51 PM" from NYRA's raw post-time string — same logic as
// formatPostTimeLabel() in index.html, ported here since the worker has no
// access to client-side functions.
function formatPostTimeLabelServer(iso) {
  const m = iso && iso.match(/T(\d{2}):(\d{2})/);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12; if (h === 0) h = 12;
  return `${h}:${m[2]} ${ampm}`;
}

function escapeHtmlForEmail(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const NYRA_TRACK_LABEL = { saratoga: "Saratoga", belmont: "Belmont" };

// Display names for every track runEntryAlerts() now scans (all of
// ENTRIES_SOURCE_BY_TRACK, not just NYRA's) — the digest email's subject
// and header need a clean label the same way the client's track dropdown
// does, and this file otherwise only has NYRA_TRACK_LABEL, which doesn't
// cover Del Mar/Monmouth/the Sporting Life tracks.
const ENTRIES_TRACK_LABEL = {
  saratoga: "Saratoga", belmont: "Belmont", delmar: "Del Mar", monmouth: "Monmouth",
  york: "York", ascot: "Ascot", epsomdowns: "Epsom Downs", newmarket: "Newmarket",
  curragh: "Curragh", longchamp: "Longchamp",
  shatin: "Sha Tin", happyvalley: "Happy Valley", meydan: "Meydan",
  churchilldowns: "Churchill Downs", santaanita: "Santa Anita", oaklawnpark: "Oaklawn Park",
  keeneland: "Keeneland", gulfstreampark: "Gulfstream Park", colonialdowns: "Colonial Downs",
  kentuckydowns: "Kentucky Downs", ellispark: "Ellis Park", fairgrounds: "Fair Grounds",
  woodbine: "Woodbine", parx: "Parx",
};

// One combined digest per track per day instead of a separate email per
// horse (confirmed real change requested 2026-08-26 — the old version, one
// Resend send per matched horse, was too noisy). raceGroups is already
// sorted by race number: [{ race, horses: [{ horse, notes }] }].
//
// The actual HTML/CSS is buildStyledEntryDigestEmail() below — chosen
// 2026-08-26 after a design-exploration pass across 10+ styles in a
// standalone Artifact (Style A's tote-board layout, re-skinned per track:
// red/white for Saratoga, green/gold for Belmont, turquoise/coral for Del
// Mar — see STYLED_DIGEST_TRACK_THEME). This replaced an earlier plain
// <h2>/<h3>/<ul> template that shipped first.
async function sendEntryDigestEmail(env, track, trackLabel, date, raceGroups, { cardLabel = "today" } = {}) {
  const { subject, html } = buildStyledEntryDigestEmail(track, trackLabel, date, raceGroups, { cardLabel });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: RESEND_FROM_EMAIL, to: NOTIFY_EMAILS, subject, html }),
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
}

// ---------- Styled entry digest (2026-08-26 design pass) ----------
// buildStyledEntryDigestEmail() below is the actual production template
// sendEntryDigestEmail() uses (see that function's own comment for how it
// got picked). sendStyledTestEmail()/the /debug-send-styled-test-email
// route reuse the exact same builder with { isTest: true } — a "TEST — "
// subject prefix and body label, no dedup KV writes — so a template tweak
// can be previewed against today's real matched horses without waiting
// for the Cron Trigger or touching raceNotifyKvKey() state. Fonts are
// Georgia/Arial/Courier New throughout — the exact fallback stack Gmail
// actually renders, since Gmail strips custom web fonts entirely — confirmed
// against the artifact's own Style K, which was re-checked against this
// same stack before it was picked as the production template.

// Server-side port of index.html's SADDLECLOTH_COLORS/ppBadgeHtml (job's
// own client-side comment explains the >12 "no dedicated color" gap the
// same way) — duplicated here rather than shared since the worker and
// client are separate JS runtimes with no shared module today.
const SADDLECLOTH_COLORS_EMAIL = {
  1: { bg: "#e21f26", fg: "#ffffff" }, 2: { bg: "#ffffff", fg: "#000000" },
  3: { bg: "#1c4faa", fg: "#ffffff" }, 4: { bg: "#ffd400", fg: "#000000" },
  5: { bg: "#1a7a3c", fg: "#ffffff" }, 6: { bg: "#000000", fg: "#ffd400" },
  7: { bg: "#f7941d", fg: "#000000" }, 8: { bg: "#f2a7c3", fg: "#000000" },
  9: { bg: "#40e0d0", fg: "#000000" }, 10: { bg: "#7b2d8e", fg: "#ffffff" },
  11: { bg: "#9a9a9a", fg: "#c1272d" }, 12: { bg: "#9acd32", fg: "#000000" },
};
// alsoEligible draws a small "AE" tag next to the badge — a real flag from
// SmartPony's entry_condition field (see fetchSmartPonyEntriesDay() above),
// not inferred from a high program number.
function ppBadgeHtmlEmail(postPosition, alsoEligible) {
  const n = parseInt(postPosition, 10);
  const aeTag = alsoEligible
    ? ` <span style="display:inline-block; padding:1px 4px; border-radius:3px; font-family:Arial,Helvetica,sans-serif; font-weight:700; font-size:9.5px; letter-spacing:0.03em; color:#8a6400; background:rgba(240,180,41,0.18); vertical-align:middle;">AE</span>`
    : "";
  let colors = SADDLECLOTH_COLORS_EMAIL[n];
  let striped = false;
  // Posts 13-24 (full BC/AE-size fields) really do reuse the 1-12 colors
  // with a white diagonal sash added — rendered as a two-tone gradient
  // rather than inventing a 13th-24th flat color (same reasoning as
  // index.html's client-side ppBadgeHtml()).
  if (!colors && n >= 13 && n <= 24) {
    const base = SADDLECLOTH_COLORS_EMAIL[((n - 1) % 12) + 1];
    colors = { bg: `linear-gradient(135deg, ${base.bg} 50%, #ffffff 50%)`, fg: "#000000" };
    striped = true;
  }
  if (!colors) {
    return `<span style="display:inline-block; font-family:'Courier New',Courier,monospace; font-weight:700; font-size:12px;">${escapeHtmlForEmail(postPosition || "—")}</span>${aeTag}`;
  }
  return `<span style="display:inline-block; width:20px; height:20px; line-height:20px; text-align:center; border-radius:4px; border:1px solid rgba(0,0,0,0.35); background:${colors.bg}; color:${colors.fg}; font-family:'Courier New',Courier,monospace; font-weight:700; font-size:12px; vertical-align:middle;">${n}</span>${aeTag}`;
}

// Rebuilds today's real matched horses (same trainer/note matching
// runEntryAlerts() uses) WITHOUT checking or writing raceNotifyKvKey()
// dedup entries — so it reproduces today's actual digest content even
// after the real cron run already marked those same horses as notified.
// Preview-only; never called from the real Cron Trigger / runEntryAlerts()
// path.
async function collectTodaysRaceGroupsForPreview(env, track, date) {
  const state = await readNotesAndTrainers(env); // trainerMeta isn't used anywhere in this function
  // Kept in sync with runEntryAlerts()'s own matching rules by hand — this
  // is a preview/test path (no dedup writes, no real send unless the caller
  // asks), not the real scheduled one, so it can't just call that function
  // directly, but the matching logic itself (including job #22's recap
  // trigger) needs to stay identical or a test send stops meaning anything.
  // Every non-scratched horse is included regardless of tracked-trainer/
  // note/recap status (2026-11-02) — see runEntryAlerts()'s own comment.
  // Cross-track recap lookup, same as runEntryAlerts() — see
  // readAllRecapIndexes()'s own comment.
  const recapIndex = await readAllRecapIndexes(env);
  const fullCardRecapCache = {};
  const sourceType = ENTRIES_SOURCE_BY_TRACK[track];
  let result;
  if (sourceType === "nyra") result = await fetchNyraEntriesDay(track, date);
  else if (sourceType === "dmtc") result = await fetchDmtcEntriesDay(date);
  else if (sourceType === "sportinglife") result = await fetchSportingLifeEntriesDay(track, date);
  else if (sourceType === "smartpony") result = await fetchSmartPonyEntriesDay(track, date);
  else result = await fetchMonmouthEntriesDay(date);

  const raceGroups = [];
  for (const race of result.races || []) {
    const matchedHorses = [];
    for (const horse of race.horses || []) {
      if (horse.scratched) continue;
      const recapsRaw = recapIndex[normalizeHorseNameForRecap(horse.name)] || [];
      const recaps = [];
      for (const r of recapsRaw) {
        recaps.push({ ...r, fullCardRecap: await readFullCardRecapForDate(env, r.track, r.date, fullCardRecapCache) });
      }
      const notes = notesForHorse(state.notes, horse.trainer, horse.name);
      matchedHorses.push({ horse, notes, recaps });
    }
    if (matchedHorses.length) raceGroups.push({ race, horses: matchedHorses });
  }
  return raceGroups;
}

// Per-track accent colors for the styled preview — same values used in the
// design-exploration artifact's Style K (Saratoga)/L (Belmont)/M (Del Mar).
const STYLED_DIGEST_TRACK_THEME = {
  saratoga: { accent: "#a3241f", bg: "#fffdfa", ink: "#2a1c17", dim: "#8a6f68", hairline: "#ecdcd9" },
  belmont: { accent: "#0d3b2a", bg: "#fbfdfb", ink: "#14211a", dim: "#6b8074", hairline: "#e3ede6" },
  delmar: { accent: "#0e8a8a", bg: "#fdfaf3", ink: "#1c3a3a", dim: "#5c7a78", hairline: "#e3ddc8" },
  // Added 2026-09-04 for the 9 SmartPony-sourced tracks. First pass used
  // each site's own <meta name="theme-color"> tag, but that turned out to
  // be a modern-website UI accent, not each track's actual recognizable
  // identity (confirmed real feedback: Churchill Downs, Santa Anita, and
  // Keeneland "seemed off") — Churchill Downs and Keeneland's real logo
  // assets both happened to be teal/dark-green (confirmed by sampling the
  // actual PNG/ICO pixels directly), and Santa Anita's live site really
  // does use bright teal throughout its UI, but none of that is what
  // actually reads as "Churchill Downs" or "Santa Anita" to someone who
  // knows racing. Redone using each track's real iconic association
  // instead: Churchill Downs -> the garland of roses/Twin Spires red
  // (distinguished from Saratoga's own warmer brick-red by leaning cooler,
  // toward burgundy); Santa Anita -> the yellow lettering on its famous
  // starting-gate sign (confirmed real ask); Keeneland keeps its real
  // sampled dark green (#005941, from its own favicon) — now that the
  // other two are off teal, it's the only green track, so the
  // differentiation problem that prompted this redo resolves on its own;
  // Gulfstream Park -> the navy blue of its own live header bar (confirmed
  // by viewing the actual rendered page, not just its theme-color meta).
  // Oaklawn Park's tan/gold (#b49e6c) was independently confirmed twice
  // (theme-color tag AND its own apple-touch-icon's actual pixels) and is
  // unchanged. Kentucky Downs' forest-green-and-beige comes from a direct
  // description of The Mint's own logo, cross-checked against its real
  // favicon (#003b1f). Keeneland, Colonial Downs, Ellis Park, and Fair
  // Grounds still have no independently-sampled brand color beyond what's
  // noted above, so Colonial Downs (rose/pink, from "Rosie's Gaming
  // Emporium"), Ellis Park (amber, chosen only to stay visually distinct
  // from Kentucky Downs' green), and Fair Grounds (Mardi Gras purple, its
  // home city's own association) remain best-available placeholders, not
  // verified brand colors — revisit if a real one ever turns up.
  // bg/ink/dim/hairline for all 9 are hand-derived to match each accent's
  // hue, same relationship as the three original themes above.
  churchilldowns: { accent: "#8a1538", bg: "#fdf7f8", ink: "#2a1620", dim: "#8a6070", hairline: "#ecdbe1" },
  santaanita: { accent: "#c9971f", bg: "#fdfaf3", ink: "#2e2410", dim: "#8a7a52", hairline: "#ede3c8" },
  oaklawnpark: { accent: "#b49e6c", bg: "#fdfbf6", ink: "#2e2718", dim: "#8a7a5c", hairline: "#ede6d6" },
  keeneland: { accent: "#0d5c44", bg: "#f6fbf8", ink: "#123328", dim: "#5c8274", hairline: "#dcece4" },
  gulfstreampark: { accent: "#16406b", bg: "#f6f9fc", ink: "#12222f", dim: "#5c7284", hairline: "#dce4ec" },
  colonialdowns: { accent: "#c2185b", bg: "#fdf7fa", ink: "#2e1420", dim: "#8a5c70", hairline: "#ecdce3" },
  // Shifted warmer/more olive than a first pass's #1a4d2e, which read too
  // close to Keeneland's own cooler teal-green in the track list — still
  // the same real sampled forest-green family (#003b1f), just leaning
  // toward the beige half of "forest green and beige" for separation.
  kentuckydowns: { accent: "#4a5a1f", bg: "#f8f6ee", ink: "#22240f", dim: "#7c7a5c", hairline: "#e6e3d0" },
  ellispark: { accent: "#b5772c", bg: "#fdf9f3", ink: "#2e2013", dim: "#8a7458", hairline: "#ede2d0" },
  fairgrounds: { accent: "#5b2c83", bg: "#faf7fd", ink: "#201530", dim: "#7a6b8a", hairline: "#e6ddf0" },
  // Sampled directly from woodbine.com's own apple-touch-icon.png (the "W"
  // + star mark, RGB 225/39/38) — a real, distinctive brand red, not a
  // generic site theme-color (that meta tag is just white here) or the
  // mask-icon's teal (a stock Safari-pinned-tab default, not Woodbine's).
  // Bright/saturated enough to read clearly apart from Saratoga's cooler,
  // darker brick-red (#a3241f) and Churchill Downs' burgundy (#8a1538).
  woodbine: { accent: "#e12726", bg: "#fdf7f7", ink: "#2e1211", dim: "#8a5f5d", hairline: "#f0dcdb" },
  // Cross-verified two ways (2026-09-19): parxracing.com's own real logo
  // (letsgoracingparx.com's apple-touch-icon.png, actual pixels sampled —
  // not a generic site theme-color meta, which is absent here) lands in
  // this exact red/crimson family, AND its own declared mask-icon color is
  // literally "#e22439". Close to Woodbine's red (#e12726) — the real
  // distinguishing factor is the blue channel (Parx's 0x39 vs Woodbine's
  // 0x26), giving Parx a more crimson/pink cast next to Woodbine's pure
  // fire-engine red; kept as-is rather than adjusted, since this is each
  // track's own verified real color, not a free choice to separate further.
  parx: { accent: "#e22439", bg: "#fef7f7", ink: "#2e1418", dim: "#8a5c62", hairline: "#ecdbdd" },
};

// Breeders' Cup race days at Keeneland get the event's own purple branding
// instead of Keeneland's house green once the real card is drawn and these
// horses flow through the normal entry-alert pipeline — a global marquee
// event, not "just another day at Keeneland." Accent sampled directly from
// breederscup.com's own rendered page (#512d6d, the dominant real color
// across its header/nav/links — not a generic invented purple); bg/ink/dim/
// hairline reused from the Fair Grounds theme above, the only other theme
// already in this same purple family, rather than hand-deriving a second
// set. Hardcoded to the two actual 2026 dates — one-off per project
// convention (BREEDERS_CUP_2026 in index.html, the pre-entry digest script),
// not a generic "event override" system.
const BREEDERS_CUP_2026_DATES = new Set(["2026-10-30", "2026-10-31"]);
const BREEDERS_CUP_THEME = { accent: "#512d6d", bg: "#faf7fd", ink: "#201530", dim: "#7a6b8a", hairline: "#e6ddf0" };

// Official stakes names, by date then race number — race numbers alone
// aren't unique across the two days (both have a "Race 6", a different
// race each day), so this keys on both. Copied from BREEDERS_CUP_2026 in
// index.html (the same pre-entry data this project already verified
// against the real condition book) rather than trusting SmartPony's entries
// feed to carry the full sponsor-prefixed stakes name once the card is
// drawn — regular tracks' entries data doesn't reliably have this at all,
// which is why this is BC-specific rather than a generic "race name" field.
const BREEDERS_CUP_RACE_NAMES = {
  "2026-10-30": {
    6: "Breeders' Cup Juvenile Turf Sprint",
    7: "Breeders' Cup Juvenile Fillies",
    8: "John Deere Breeders' Cup Juvenile Fillies Turf",
    9: "FanDuel Breeders' Cup Juvenile",
    10: "Brown Advisory Breeders' Cup Juvenile Turf",
  },
  "2026-10-31": {
    4: "Breeders' Cup Filly & Mare Sprint",
    5: "Prevagen Breeders' Cup Turf Sprint",
    6: "Breeders' Cup Dirt Mile",
    7: "Maker's Mark Breeders' Cup Filly & Mare Turf",
    8: "Cygames Breeders' Cup Sprint",
    9: "FanDuel Breeders' Cup Mile",
    10: "Longines Breeders' Cup Distaff",
    11: "Longines Breeders' Cup Turf",
    12: "Longines Breeders' Cup Classic",
  },
};

// Site-domain tag on a note (e.g. "drf.com") — derived from the note's own
// stored link, same as index.html's stableNoteSiteLabel(). Only ever a
// display addition; never stored, so it stays in sync automatically if a
// note's link ever changes.
function siteLabelForEmail(link) {
  if (!link) return null;
  try { return new URL(link).hostname.replace(/^www\./, ""); }
  catch { return null; }
}

// entryAlertTodayDate() always hands this a "YYYY-MM-DD" string — reformat
// to M/D/YYYY for the email subject/header (US reader-facing date order,
// not ISO's year-first).
function formatEmailDateLabel(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || "");
  if (!m) return dateStr;
  const [, year, month, day] = m;
  return `${Number(month)}/${Number(day)}/${year}`;
}

// Note-age badge — same shape/position as the "NEW" badge just below (white
// pill, inline next to the QUOTE label), tiered by age instead of a single
// color, so a quote old enough that the trainer's situation may have moved
// on gets flagged even once it's no longer "NEW". Thresholds/colors match
// stableNoteAgeBadgeHtml() in index.html, so a quote reads the same age-wise
// in the UI and in email.
const NOTE_AGE_BADGE_COLORS = { mild: "#a9a496", caution: "#f0b429", stale: "#e05252" };
function noteAgeBadgeHtml(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || "");
  if (!m) return "";
  const noteDate = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const days = Math.floor((Date.now() - noteDate) / 86400000);
  if (days < 122) return ""; // under ~4 months — no badge
  const months = Math.round(days / 30.4);
  const tier = days < 183 ? "mild" : days < 274 ? "caution" : "stale";
  return `<span style="display:inline-block; background:#ffffff; color:${NOTE_AGE_BADGE_COLORS[tier]}; font-weight:700; font-size:9px; letter-spacing:0.04em; padding:1px 6px; border-radius:8px; margin-left:7px; vertical-align:middle;">${months} MO OLD</span>`;
}

// Full untruncated note text, each as its own <div> (not a <ul><li> list,
// to match the artifact's card layout) — inline-styled throughout since
// Gmail strips most <style>-block rules and never renders custom web fonts
// at all, hence Georgia/Arial/Courier New everywhere instead of the
// artifact's own Oswald/Fraunces/JetBrains Mono. isTest only changes the
// subject prefix and the header's date line — everything else (colors,
// layout, badges, full quotes) is identical between a real send and a
// preview one.
// cardLabel added 2026-09-17 ("today" | "tomorrow") for the new evening
// (day-before) send — that digest covers TOMORROW's card while it's sent
// today, so the template can no longer hardcode "today" everywhere.
// Quote/Race Recap/Full Card Recap colors — all three fixed, NOT
// theme.accent. Design pass 2026-10-21 originally kept Quote in the track's
// own accent color while fixing Race Recap (gold) and Full Card Recap
// (steel blue); revised 2026-10-24 (real user-reported bug) because Quote's
// ribbon then matched the race-tag badge directly above it (also
// theme.accent), making the two blend together. Quote now gets its own
// fixed indigo, consistent with the same "color = content type, not track"
// reasoning already applied to the other two — a quote reads the same way
// in every track's email, and never collides with that email's own race
// tag again.
const NOTE_TYPE_RIBBON_COLORS = { quote: "#5b4e8f", race: "#c99a2e", fullCard: "#4a6b8a" };

// Recurring non-trainer, non-jockey podcast guests whose quotes are stored
// in the jockey field purely to reuse its existing "always show, no
// tracked-list gating" display behavior (see write_episode_analyst_notes()
// in automation/podcast-quotes/write_notes.py) — David Aragona is an
// analyst/oddsmaker (ATR's own morning-line maker, also does NYRA's), not a
// jockey, so his notes need their own icon/label rather than being
// mislabeled "Jockey". Same set index.html's PODCAST_ANALYST_NAMES uses.
const PODCAST_ANALYST_NAMES = new Set(["David Aragona", "Steve Andersen", "ITM Staff"]);

function ribbonBlockHtml(hue, bodyTextColor, icon, label, badgeHtml, bodyHtml, bottomMargin) {
  return `
        <div style="border-radius:6px; overflow:hidden; margin:4px 0 ${bottomMargin};">
          <div style="background:${hue}; color:#ffffff; font-family:Arial,Helvetica,sans-serif; font-weight:700; font-size:10.5px; letter-spacing:0.05em; padding:6px 12px;">${icon} ${label}${badgeHtml}</div>
          <div style="background:${hue}12; padding:10px 12px; font-family:Georgia,'Times New Roman',serif; font-size:13.5px; line-height:1.5; color:${bodyTextColor};">${bodyHtml}</div>
        </div>
      `;
}

function buildStyledEntryDigestEmail(track, trackLabel, date, raceGroups, { isTest = false, cardLabel = "today" } = {}) {
  const isBreedersCupDay = track === "keeneland" && BREEDERS_CUP_2026_DATES.has(date);
  const theme = isBreedersCupDay ? BREEDERS_CUP_THEME : (STYLED_DIGEST_TRACK_THEME[track] || STYLED_DIGEST_TRACK_THEME.saratoga);
  const displayLabel = isBreedersCupDay ? "Breeders' Cup" : trackLabel;
  const horseCount = raceGroups.reduce((sum, g) => sum + g.horses.length, 0);
  const dateLabel = formatEmailDateLabel(date);
  const subject = `${isTest ? "TEST — " : ""}GiddyUpQuotes — ${displayLabel} Edition — ${horseCount} horse${horseCount === 1 ? "" : "s"} ${cardLabel} (${dateLabel})`;
  // Jump-to-race nav — only worth the extra header real estate once there's
  // more than one race to jump between; a single-race digest has nothing to
  // jump to. Built for any track's digest (not Breeders'-Cup-specific), but
  // most useful on a big field like this one, where "so many quotes, so many
  // races" makes scrolling past everything to find one race painful.
  // Confirmed real 2026-10-27: a bare `id` target didn't actually work once
  // sent through Gmail (verified the href/id pair was correct — the exact
  // same HTML scrolled exactly right in a plain browser), because Gmail
  // sandboxes an email body in a way that doesn't reliably honor `id` as an
  // anchor target. The fix each race block below also emits is an empty
  // `<a name="...">` — the older HTML4 anchor convention most webmail
  // clients (Gmail included) still honor for jump links.
  const raceAnchorId = (raceNumber) => `race-${raceNumber}`;
  const bcRaceName = (raceNumber) => (isBreedersCupDay ? BREEDERS_CUP_RACE_NAMES[date]?.[raceNumber] : null) || null;
  const tocHtml = raceGroups.length > 1
    ? `<div style="padding:10px 30px 14px; text-align:center; border-bottom:1px solid ${theme.hairline};">
         <span style="display:block; font-family:Arial,Helvetica,sans-serif; font-weight:700; font-size:9px; letter-spacing:0.08em; text-transform:uppercase; color:${theme.dim}; margin-bottom:6px;">Jump to a race</span>
         ${raceGroups.map(({ race }) => `<a href="#${raceAnchorId(race.raceNumber)}" title="${escapeHtmlForEmail(bcRaceName(race.raceNumber) || "")}" style="display:inline-block; font-family:Arial,Helvetica,sans-serif; font-weight:700; font-size:11px; color:${theme.accent}; background:${theme.hairline}; text-decoration:none; padding:3px 10px; border-radius:10px; margin:2px 3px;">R${escapeHtmlForEmail(String(race.raceNumber))}</a>`).join("")}
       </div>`
    : "";
  const racesHtml = raceGroups.map(({ race, horses }) => {
    const postTime = formatPostTimeLabelServer(race.postTimeIso) || race.mtpLabel || "—";
    const conditionsBits = [race.purse, race.raceType].filter(Boolean).join(" ");
    const distBits = [race.distanceLabel, race.surface].filter(Boolean).join(" · ");
    const raceTag = [`RACE ${race.raceNumber}`, postTime, conditionsBits, distBits].filter(Boolean).join(" · ");
    const raceNameHtml = bcRaceName(race.raceNumber)
      ? `<div style="font-family:Georgia,'Times New Roman',serif; font-weight:700; font-size:16px; color:${theme.accent}; margin-bottom:6px;">${escapeHtmlForEmail(bcRaceName(race.raceNumber))}</div>`
      : "";
    const horsesHtml = horses.map(({ horse, notes, recaps }, horseIdx) => {
      const badge = horse.postPosition ? ppBadgeHtmlEmail(horse.postPosition, horse.alsoEligible) : "";
      // Quote/Race Recap/Full Card Recap all share one "ribbon header + tinted
      // body" shape, color-coded by type (not by track theme) so the three
      // read as distinct at a glance regardless of which track's accent is
      // active — design pass 2026-10-21, replacing the old plain-left-border
      // quote style and the recaps' separate box treatments. See
      // ribbonBlockHtml()'s own comment for the exact rationale.
      // Full, untruncated note text — no slicing anywhere in this path.
      const notesHtml = notes.map((n) => {
        const siteLabel = siteLabelForEmail(n.link);
        const siteTag = siteLabel
          ? ` <span style="display:inline-block; font-size:9px; font-family:'Courier New',Courier,monospace; color:${theme.dim}; background:rgba(0,0,0,0.06); padding:1px 5px; border-radius:3px;">${escapeHtmlForEmail(siteLabel)}</span>`
          : "";
        // Trainer vs. jockey gets a different icon so "who's talking" reads
        // at a glance, not just from the text below the quote — a note only
        // ever has one of these two fields set (see write_notes.py's own
        // callers), never both, so this is an either/or, not a priority
        // order. A recurring analyst guest (PODCAST_ANALYST_NAMES — stored
        // in the jockey field purely to reuse its "always show" display
        // behavior, see write_episode_analyst_notes() in automation/
        // podcast-quotes/write_notes.py) gets its own icon/label instead of
        // being mislabeled "Jockey".
        const isAnalyst = n.jockey && PODCAST_ANALYST_NAMES.has(n.jockey);
        const roleIcon = n.trainer ? "&#127908;" : isAnalyst ? "&#128202;" : "&#127943;";
        const roleLabel = n.trainer ? "Trainer" : isAnalyst ? "Analyst" : "Jockey";
        const speakerName = n.trainer || n.jockey || "";
        // "NEW" means genuinely never sent in a real (non-test) digest
        // before — not just "newest by date" — n.digestedAt is set the
        // first time a REAL send succeeds for this note (see
        // runEntryAlerts()'s post-send loop) and persists on the note
        // forever after, so this only ever shows once per quote, ever.
        const newBadge = !n.digestedAt
          ? `<span style="display:inline-block; background:#ffffff; color:${theme.accent}; font-weight:700; font-size:9px; letter-spacing:0.04em; padding:1px 6px; border-radius:8px; margin-left:7px; vertical-align:middle;">NEW</span>`
          : "";
        const ageBadge = noteAgeBadgeHtml(n.date);
        const body = `${escapeHtmlForEmail(n.note)}
          <div style="font-family:Arial,Helvetica,sans-serif; font-size:10.5px; color:${theme.dim}; margin-top:5px;"><strong style="color:${theme.ink};">${escapeHtmlForEmail(speakerName)}</strong> (${roleLabel}) &middot; ${escapeHtmlForEmail(n.autoImported ? (n.source || "auto-imported") : "manual")}${siteTag}</div>`;
        return ribbonBlockHtml(NOTE_TYPE_RIBBON_COLORS.quote, theme.ink, roleIcon, `QUOTE &mdash; ${escapeHtmlForEmail(n.date ? formatEmailDateLabel(n.date) : "—")}`, newBadge + ageBadge, body, "10px");
      }).join("");
      // A FULL CARD RECAP box (when that date has one) sits right above its
      // matching RACE RECAP box, broad context before the specific race.
      // Wired in the same way the race recap itself is: an independent
      // per-date lookup attached to each recap entry in
      // runEntryAlerts()/collectTodaysRaceGroupsForPreview(), not stored on
      // the horse/note data itself.
      // Recaps don't come pre-sorted the way notesForHorse() already sorts
      // notes (newest first) — the underlying index is built by whatever
      // order raceday records get walked, often oldest-first. Sorted here,
      // at render time, so the email is consistently newest-to-oldest top
      // to bottom for both recaps and notes — user request 2026-10-11.
      const sortedRecaps = (recaps || []).slice().sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      const recapsHtml = sortedRecaps.map((r) => {
        const dateLabel = r.date ? formatEmailDateLabel(r.date) : "—";
        // A recap can now come from a DIFFERENT track than this email's own
        // (see readAllRecapIndexes()) — a horse that ran at Saratoga and is
        // entered today at Belmont still gets that Saratoga recap surfaced
        // here, so the label calls out the origin track whenever it isn't
        // this email's own, rather than letting it read as if it happened
        // at the track this email is actually about.
        const originTrackTag = r.track && r.track !== track ? ` &middot; ${escapeHtmlForEmail(ENTRIES_TRACK_LABEL[r.track] || r.track)}` : "";
        const fullCardHtml = r.fullCardRecap
          ? ribbonBlockHtml(NOTE_TYPE_RIBBON_COLORS.fullCard, theme.ink, "&#128197;", `FULL CARD RECAP &mdash; ${escapeHtmlForEmail(dateLabel)}${originTrackTag}`, "", escapeHtmlForEmail(r.fullCardRecap), "6px")
          : "";
        // r.recap can now be empty — a horse indexed ONLY because that
        // day's full-card recap was written with no specific per-race
        // recap for them (see upsertRaceRecapsBulk's own comment) — so the
        // solid RACE RECAP box only renders when there's real per-race
        // text to put in it, not an empty box under a real recap's heading.
        const raceRecapHtml = r.recap
          ? ribbonBlockHtml(NOTE_TYPE_RIBBON_COLORS.race, theme.ink, "&#127937;", `RACE RECAP &mdash; ${escapeHtmlForEmail(dateLabel)}${r.raceNumber ? ` RACE ${escapeHtmlForEmail(String(r.raceNumber))}` : ""}${originTrackTag}`, "", escapeHtmlForEmail(r.recap), "10px")
          : "";
        return `
        ${fullCardHtml}
        ${raceRecapHtml}
      `;
      }).join("");
      // A dashed rule between horses sharing one race block — without it,
      // two or three tracked horses in the same race ran together with
      // nothing but a little margin between them (design pass 2026-10-21).
      const horseDivider = horseIdx > 0 ? `<div style="border-top:1px dashed ${theme.hairline}; margin:14px 0 10px;"></div>` : "";
      return `
        ${horseDivider}
        <div style="margin:10px 0 3px;">
          ${badge ? `${badge}<span style="display:inline-block; width:6px;">&nbsp;</span>` : ""}<span style="font-family:Arial,Helvetica,sans-serif; font-weight:700; font-size:15px; color:${theme.ink}; vertical-align:middle;">${escapeHtmlForEmail(horse.name || "Horse")}</span>
        </div>
        <div style="font-family:'Courier New',Courier,monospace; font-size:10.5px; color:#000000; margin-bottom:5px;">${escapeHtmlForEmail(horse.trainer || "—")}${horse.jockey ? ` &middot; ${escapeHtmlForEmail(horse.jockey)}` : ""}${horse.mlOdds ? ` &middot; ${escapeHtmlForEmail(horse.mlOdds)}` : ""}</div>
        ${recapsHtml}
        ${notesHtml}
      `;
    }).join("");
    return `
      <div id="${raceAnchorId(race.raceNumber)}" style="padding:16px 30px; border-bottom:1px solid ${theme.hairline};">
        <a name="${raceAnchorId(race.raceNumber)}"></a>
        ${raceNameHtml}
        <span style="display:inline-block; font-family:Arial,Helvetica,sans-serif; font-weight:700; font-size:11px; letter-spacing:0.06em; background:${theme.accent}; color:#ffffff; padding:3px 9px; border-radius:3px; margin-bottom:10px;">${escapeHtmlForEmail(raceTag)}</span>
        ${horsesHtml}
      </div>
    `;
  }).join("");
  const html = `
    <div style="background:${theme.bg}; color:${theme.ink}; font-family:Georgia,'Times New Roman',serif; max-width:640px; margin:0 auto;">
      <div style="padding:26px 30px 20px; text-align:center; border-bottom:3px double ${theme.accent};">
        <div style="font-family:Arial,Helvetica,sans-serif; font-weight:700; font-size:22px; color:${theme.accent}; margin-bottom:6px;">GiddyUpQuotes &mdash; ${escapeHtmlForEmail(displayLabel)} Edition</div>
        <div style="font-family:'Courier New',Courier,monospace; font-size:11px; color:${theme.dim};">${isTest ? "TEST SEND &middot; " : ""}${escapeHtmlForEmail(dateLabel)} &middot; ${horseCount} tracked horse${horseCount === 1 ? "" : "s"} ${cardLabel}</div>
      </div>
      ${tocHtml}
      ${racesHtml}
    </div>
  `;
  return { subject, html };
}

async function sendStyledTestEmail(env, track, trackLabel, date, raceGroups, to) {
  const { subject, html } = buildStyledEntryDigestEmail(track, trackLabel, date, raceGroups, { isTest: true });
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: RESEND_FROM_EMAIL, to, subject, html }),
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
  return await res.json().catch(() => ({}));
}

// The actual job: scans every track in ENTRIES_SOURCE_BY_TRACK for
// entryAlertTodayDate(), and for every non-scratched horse on that day's
// card — tracked trainer or not — bundles it (at most once per horse+race,
// see raceNotifyKvKey()) into that track's single daily digest email,
// grouped by race, with each horse's when/where/conditions plus any
// matching stable note or recap layered on top (2026-11-02: every horse
// gets listed with its saddlecloth/name/trainer/jockey/odds regardless of
// whether a note or recap exists for it — used to skip a horse entirely
// when nothing matched). Called from
// both the real Cron Trigger (scheduled(), below) and the manual
// /debug-run-scheduled route, so this is the one place the actual logic
// lives.
// "scheduled" vs "manual" (the real Cron Trigger vs /debug-run-scheduled)
// is only for telling the two apart in /debug-last-run's own record — it
// doesn't change what this actually does.
// Race-day-only digest — NOT "email the moment a tracked horse with a note
// gets entered." A horse entered five days out for a Saturday stakes race
// doesn't appear in a digest until Saturday morning; the whole point is one
// digest per track on the day its horses actually run, not a batch the
// moment a horse is first discovered somewhere in a lookahead window. That
// timing comes entirely from the Cron Trigger firing once daily around 8am
// Eastern (see the Deploy note's DST caveat) — this function itself doesn't
// gate on the hour, it just checks whatever "today" is whenever it's
// called, real cron or manual alike.
// dayOffset/runLabel added 2026-09-17 for the new evening (day-before) send
// alongside the original morning (day-of) one — dayOffset picks which
// calendar date's card to check (0 = today, 1 = tomorrow), runLabel keeps
// the two sends' dedup state independent (see raceNotifyKvKey()) and tags
// which run's outcome this is in /debug-last-run (see recordEntryAlertsRun()).
async function runEntryAlerts(env, source = "manual", { dayOffset = 0, runLabel = "am", tracksOverride = null } = {}) {
  // Whole body wrapped in one try/catch so a mid-run crash still leaves a
  // record behind — confirmed real gap: before this, an exception anywhere
  // in the per-horse loop would skip the final recordEntryAlertsRun() call
  // entirely, making a genuine bug indistinguishable from "the Cron Trigger
  // never fired at all" when read back from /debug-last-run, which is
  // exactly the ambiguity that made a real scheduling problem hard to tell
  // apart from a code bug.
  let checked = 0;
  let sent = 0;
  try {
    const state = await readNotesAndTrainers(env); // trainerMeta isn't used anywhere in this function
    // Every non-scratched horse on a card gets included now regardless of
    // tracked-trainer status (user request 2026-11-02 — see the matching
    // loop below), so there's no "nothing to match against" case left to
    // bail out early on.
    const date = entryAlertDateForOffset(dayOffset);
    // The real Cron Trigger only ever uses dayOffset 0 or 1 (the 7am
    // same-day/day-before checks), so "today"/"tomorrow" covered every
    // real case until /debug-run-scheduled gained support for an explicit
    // dayOffset — manually firing a card several days out (e.g. an early
    // Breeders' Cup send) needs a real relative label instead of a wrong
    // "tomorrow" sitting next to a date that's clearly days away.
    const cardLabel = dayOffset === 0 ? "today" : dayOffset === 1 ? "tomorrow" : weekdayNameForDate(date);
    // Per-track outcome for this run — confirmed real gap 2026-09-05:
    // Kentucky Downs' entries fetch failed silently on a real cron run (a
    // transient SmartPony hiccup, not a code bug — a manual re-run minutes
    // later succeeded cleanly), and the ONLY record of that run was an
    // aggregate {checked, sent} across every track, so there was no way to
    // tell WHICH track failed without manually re-testing each one by hand.
    // Surfaced in /debug-last-run's own stored summary below so a future
    // "why didn't track X send" question is answerable by just reading
    // that route, no manual re-test needed.
    const trackOutcomes = {};
    // One merged, cross-track recap lookup for the whole run (see
    // readAllRecapIndexes()'s own comment) — read once here, outside the
    // per-track loop below, and reused for every track in this run rather
    // than re-reading all known tracks' indexes once per ALERT_TRACKS
    // entry.
    const recapIndex = await readAllRecapIndexes(env);
    const fullCardRecapCache = {};
    // Side effect, not this function's main purpose — see
    // HORSE_UPCOMING_INDEX_KV_KEY's own comment for why Stable Tour's "By
    // Track" view piggybacks on this already-fetched entries data instead
    // of its own fetch loop. Read once here, merged per track below as
    // each fetch succeeds, written once at the end (after the main loop)
    // so a mid-run crash can't leave it partially written.
    const upcomingIndexRaw = await env.STABLE_KV.get(HORSE_UPCOMING_INDEX_KV_KEY);
    const upcomingIndex = upcomingIndexRaw ? JSON.parse(upcomingIndexRaw) : {};
    const todayForUpcoming = entryAlertDateForOffset(0);
    // Scans ALERT_TRACKS (a deliberate subset of ENTRIES_SOURCE_BY_TRACK —
    // see that constant's own comment on why), dispatched to the same
    // per-source fetcher the /entries route uses so this never drifts out
    // of sync with which parser a track actually needs.
    // tracksOverride lets a manual /debug-run-scheduled?track=... call scope
    // itself to one track (e.g. an early Belmont-only send ahead of the real
    // cron) instead of the real run's full ALERT_TRACKS sweep — every other
    // caller (the real Cron Trigger, the plain manual trigger) passes null
    // and keeps checking every track, same as before this existed.
    for (const track of tracksOverride || ALERT_TRACKS) {
      const sourceType = ENTRIES_SOURCE_BY_TRACK[track];
      const fetchEntries = () => {
        if (sourceType === "nyra") return fetchNyraEntriesDay(track, date);
        if (sourceType === "dmtc") return fetchDmtcEntriesDay(date);
        if (sourceType === "sportinglife") return fetchSportingLifeEntriesDay(track, date);
        if (sourceType === "smartpony") return fetchSmartPonyEntriesDay(track, date);
        return fetchMonmouthEntriesDay(date);
      };
      let result;
      try {
        // One immediate retry on a transient fetch failure (the exact gap
        // that let Kentucky Downs' 2026-09-05 run go silent) — no backoff
        // delay, since the point is just to not give up on a track over a
        // single momentary blip, not to wait out a real outage.
        try {
          result = await fetchEntries();
        } catch (firstErr) {
          console.error(`Entry alerts: ${track} ${date} fetch failed, retrying once`, firstErr.message);
          result = await fetchEntries();
        }
      } catch (err) {
        console.error(`Entry alerts: ${track} ${date} fetch failed twice`, err.message);
        trackOutcomes[track] = { status: "fetch_failed", error: err.message };
        continue;
      }
      mergeHorseUpcomingEntries(upcomingIndex, track, date, result.races, todayForUpcoming);
      // Collect every matched horse first, grouped by race, then send ONE
      // digest email for this track covering the whole card — not one
      // Resend call per horse. Dedup keys are still per-horse-per-race
      // (raceNotifyKvKey), checked here before a horse is added to the
      // digest, but only actually written after the digest send succeeds —
      // so a failed send doesn't silently mark horses as already-notified.
      const raceGroups = [];
      for (const race of result.races || []) {
        const matchedHorses = [];
        for (const horse of race.horses || []) {
          checked++;
          if (horse.scratched) continue;
          const recapsRaw = recapIndex[normalizeHorseNameForRecap(horse.name)] || [];
          const recaps = [];
          for (const r of recapsRaw) {
            // r.track is the recap's own origin track (see
            // readAllRecapIndexes()) — a horse now entered at THIS track
            // can carry a recap from a DIFFERENT track it last ran at, so
            // the matching full-card recap has to come from that same
            // origin track's raceday record, not the track this loop
            // iteration happens to be processing.
            recaps.push({ ...r, fullCardRecap: await readFullCardRecapForDate(env, r.track, r.date, fullCardRecapCache) });
          }
          // Every non-scratched horse gets listed regardless of whether it
          // has a tracked trainer, a note, or a recap — user request
          // 2026-11-02: card/post/name/trainer/jockey/odds is useful on its
          // own, with notes/recaps layered on top when they genuinely
          // exist. Used to skip a horse entirely here when nothing matched,
          // which is the behavior change being reversed.
          const notes = notesForHorse(state.notes, horse.trainer, horse.name);
          const key = raceNotifyKvKey(track, date, race.raceNumber, horse.name, runLabel);
          const already = await env.STABLE_KV.get(key);
          if (already) continue;
          matchedHorses.push({ horse, notes, recaps, key });
        }
        if (matchedHorses.length) raceGroups.push({ race, horses: matchedHorses });
      }
      if (!raceGroups.length) {
        trackOutcomes[track] = { status: "no_matches" };
        continue;
      }
      const trackLabel = ENTRIES_TRACK_LABEL[track] || track;
      try {
        await sendEntryDigestEmail(env, track, trackLabel, date, raceGroups, { cardLabel });
        for (const { horses } of raceGroups) {
          for (const { key } of horses) {
            await env.STABLE_KV.put(key, new Date().toISOString(), { expirationTtl: 60 * 60 * 24 * 30 });
          }
        }
        // Marks every note just sent as "digested" so the email's "NEW"
        // badge (see buildStyledEntryDigestEmail) never shows on it again —
        // only after a REAL send succeeds, same reasoning as the dedup-key
        // writes right above: a failed send shouldn't silently mark
        // anything as already-seen. `notes` here are the exact same object
        // references as state.notes (notesForHorse() filters, doesn't
        // clone), so mutating them in place and writing state.notes back
        // once covers every horse in this track's digest in one KV write.
        let anyNewlyDigested = false;
        const digestedAtIso = new Date().toISOString();
        for (const { notes } of raceGroups.flatMap((g) => g.horses)) {
          for (const n of notes) {
            if (!n.digestedAt) {
              n.digestedAt = digestedAtIso;
              anyNewlyDigested = true;
            }
          }
        }
        if (anyNewlyDigested) {
          await env.STABLE_KV.put("notes", JSON.stringify(state.notes));
        }
        const trackSent = raceGroups.reduce((sum, g) => sum + g.horses.length, 0);
        sent += trackSent;
        trackOutcomes[track] = { status: "sent", horseCount: trackSent };
      } catch (err) {
        console.error(`Entry alerts: digest send failed for ${track} ${date}`, err.message);
        trackOutcomes[track] = { status: "send_failed", error: err.message };
      }
    }
    try {
      await env.STABLE_KV.put(HORSE_UPCOMING_INDEX_KV_KEY, JSON.stringify(upcomingIndex));
    } catch (err) {
      console.error("Horse-upcoming index save failed", err.message);
    }
    const summary = { checked, sent, tracks: trackOutcomes };
    await recordEntryAlertsRun(env, source, summary, runLabel);
    return summary;
  } catch (err) {
    await recordEntryAlertsRun(env, source, { checked, sent, error: err.message }, runLabel);
    throw err;
  }
}

// Written on every run (real cron or manual alike) so /debug-last-run can
// answer "is the Cron Trigger actually firing on its own" with real
// evidence instead of guessing from "did I get an email" — 0 emails sent is
// completely expected once nothing new has entered since the last run, so
// silence alone doesn't tell you whether the schedule itself is working.
// Keyed per runLabel since 2026-09-17 (was one single "entryalerts:lastrun"
// key) — now that there are two daily runs (morning day-of, evening
// day-before), a single shared key would have the second run's record
// silently overwrite the first's a few hours later, losing the ability to
// tell "is the morning trigger still firing on its own" apart from "is the
// evening one."
async function recordEntryAlertsRun(env, source, summary, runLabel = "am") {
  try {
    await env.STABLE_KV.put(`entryalerts:lastrun:${runLabel === "eve" ? "eve" : "am"}`, JSON.stringify({ ranAt: new Date().toISOString(), source, ...summary }));
  } catch (err) {
    // best-effort — don't fail the actual run over a bookkeeping write
  }
}

// Same reasoning as recordEntryAlertsRun() above, extended to every other
// side job (jobs #24-26, #28-31, the once-daily maintenance jobs, and NYRA
// News) — before this, a side job's outcome only ever reached a
// console.error, which Cloudflare gives no way to retrieve after the fact.
// A failure (or a quiet, fully-successful run) was otherwise invisible until
// its downstream symptom showed up days later — confirmed real with the
// 2026-10-04 KV quota-wall incident, only noticed because a cleanup call
// happened to be made at that exact moment. trackedRun() wraps a job call so
// both outcomes get one record each, under one shared key prefix
// (`pipeline:lastrun:`) that /debug-pipeline-health below can list and read
// back without needing every job name hardcoded there too.
// Jobs /pipeline-health-warnings watches for staleness — both are GitHub
// Actions pipelines that shell out to yt-dlp against YouTube, the one
// failure mode (a bot-wall/cookie problem) this check exists for. Not every
// job in pipeline:lastrun: needs this — most of those are the Worker's own
// cron jobs scraping ordinary web pages, a much more reliable source.
const WATCHED_PIPELINES = {
  "nyra-broadcast-quotes": { label: "NYRA Broadcast quotes", maxStaleHours: 72 },
  "kentucky-hbpa": { label: "Kentucky HBPA quotes", maxStaleHours: 48 },
};

async function recordPipelineRun(env, jobName, outcome) {
  try {
    await env.STABLE_KV.put(`pipeline:lastrun:${jobName}`, JSON.stringify({ ranAt: new Date().toISOString(), ...outcome }));
  } catch (err) {
    // best-effort — don't fail the actual job over a bookkeeping write
  }
}

async function trackedRun(env, jobName, fn, label) {
  try {
    const result = await fn();
    await recordPipelineRun(env, jobName, { ok: true, summary: result ?? null });
  } catch (err) {
    await recordPipelineRun(env, jobName, { ok: false, error: err.message });
    console.error(`${label} failed`, err.message);
  }
}

// ---------- Horse Racing Nation news parser ----------
// Source verified directly, same diligence as every other scrape in this
// file. Of three candidate sites checked (BloodHorse, Paulick Report,
// Horse Racing Nation), only this one is actually reachable — BloodHorse
// sits behind an Incapsula bot wall (every page, including /feed/, serves a
// JS challenge shell to a plain fetch) and Paulick Report 403s a plain
// fetch site-wide; horseracingnation.com returns real HTML. No RSS feed
// exists here (/feed/ 404s), so "new article" discovery polls the site's
// own /news listing page instead (HRN_NEWS_LIST_URL), same page a human
// would browse — same MAX_ARTICLES_PER_RUN cap job #7 already uses.
//
// This is deliberately narrower than job #7's TDN parser: the ask was
// specifically trainer QUOTES about horses, not just any factual "trained
// by X" mention — verified directly that HRN publishes plenty of the
// latter with zero quotes (a "Sunday works" breeze-time report names a
// trainer in almost every paragraph and never quotes anyone). So the
// trigger here is a real quoted string attributed by name — `"..." Name
// said` — not a bare mention; a workout-report article correctly yields
// zero sections.
//
// Horse identification prefers a structural source over prose guessing: a
// stakes-preview article usually embeds its own field table (Horse/Sire +
// Trainer/Jockey columns) right after the write-up — extractHrnEntriesTable()
// reads real (trainer -> horse) pairs straight off that table, which is
// what makes multi-horse articles work (verified against a real 4-trainer
// Waya Stakes preview: only the article's own lead horse gets an inline
// <a href=".../horse/...">, so a SECOND trainer's horse deeper in the piece
// is invisible to prose-only matching — the table has it regardless).
// extractHrnSections() falls back to the same paragraph-proximity approach
// job #7 uses (horse link within TDN_PROXIMITY_WINDOW... this file's own
// HRN_PROXIMITY_WINDOW paragraphs of a trainer mention) only when no table
// exists or a quoted trainer isn't in it — e.g. a recap/feature article
// with no field table to lean on.
const HRN_NEWS_LIST_URL = "https://www.horseracingnation.com/news";
const HRN_BASE = "https://www.horseracingnation.com";
const HRN_PROXIMITY_WINDOW = 1;

function hrnStripSuffix(name) {
  return name.replace(/,?\s*(Jr\.?|Sr\.?|II|III|IV)\s*$/i, "").trim();
}

// Splits the article page into its prose (for quote extraction) and its
// embedded field table if one exists (for reliable trainer->horse pairs).
// Both boundaries verified directly against a real article: the prose
// lives in <div class="article-body ...">, and a "race-results" marker
// reliably introduces the entries table immediately after it, ending at
// that table's own </table> — confirmed only one such table per article
// (a stakes preview covers one race). Articles with no table (recaps,
// workout reports) just get an empty entriesTable, handled by the caller's
// fallback path.
function extractHrnArticleBody(html) {
  const marker = 'class="article-body';
  const start = html.indexOf(marker);
  if (start === -1) return { prose: "", entriesTable: "" };
  const openEnd = html.indexOf(">", start) + 1;
  const tableIdx = html.indexOf("race-results", openEnd);
  const prose = html.slice(openEnd, tableIdx === -1 ? openEnd + 20000 : tableIdx);
  let entriesTable = "";
  if (tableIdx !== -1) {
    const tableEnd = html.indexOf("</table>", tableIdx);
    entriesTable = tableEnd === -1 ? "" : html.slice(tableIdx, tableEnd);
  }
  return { prose, entriesTable };
}

function extractHrnEntriesTable(tableHtml) {
  const map = {}; // trainerLastName -> [{ fullName, horses: [horseNames] }, ...]
  for (const rowMatch of tableHtml.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const row = rowMatch[1];
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    // The Horse/Sire cell links both the runner AND its sire (also a
    // /horse/ URL) — class="horse-name" scopes to just the runner, not the
    // sire link that follows it in the same cell.
    const horseCell = cells.find((c) => /class="horse-name/.test(c));
    if (!horseCell) continue;
    const horseMatch = horseCell.match(/class="horse-name[^"]*"[\s\S]*?<a href="https:\/\/www\.horseracingnation\.com\/horse\/[^"]+">([^<]+)<\/a>/);
    if (!horseMatch) continue;
    const horseName = decodeEntities(horseMatch[1]).trim();
    // Trainer/Jockey cell: two /person/ links, trainer always listed
    // first — verified against the real column header ("Trainer / Jockey").
    const personLinks = [...row.matchAll(/<a href="https:\/\/www\.horseracingnation\.com\/person\/[^"]+">([^<]+)<\/a>/g)];
    if (!personLinks.length) continue;
    // A trainer's formal registered name here can carry a suffix ("Claude
    // McGaughey III") the prose never uses (it says "Shug McGaughey" /
    // "McGaughey said") — stripped the same way normalizeTrainerName()
    // already does client-side, otherwise the last CSV token is "III", not
    // the surname, and the whole lookup silently misses.
    const fullName = hrnStripSuffix(decodeEntities(personLinks[0][1]).trim());
    const lastName = fullName.split(/\s+/).pop();
    // Keep an array per surname, not a single slot — two different tracked
    // trainers can share a surname (e.g. "Riley Mott" and "William Mott"),
    // and a single race's field can genuinely include both. Collapsing
    // them into one slot would silently merge one trainer's horses under
    // the other's name — exactly the mis-attribution this full-name
    // tracking exists to prevent, just reintroduced one layer up.
    if (!map[lastName]) map[lastName] = [];
    let entry = map[lastName].find((e) => e.fullName === fullName);
    if (!entry) { entry = { fullName, horses: [] }; map[lastName].push(entry); }
    if (!entry.horses.includes(horseName)) entry.horses.push(horseName);
  }
  return map;
}

function extractHrnSections(bodyHtml, entriesTableHtml, knownHorseNames = []) {
  // Known-horse lexicon fallback for a paragraph's horseNames — confirmed
  // real 2026-11-13: this function's ONLY horse-identification signal was
  // an internal link to that horse's own HRN profile page, which simply
  // doesn't exist for a horse HRN hasn't built a page for (confirmed
  // directly: a real, verified, well-formed quote about Hong Kong's Ka
  // Ying Rising — "He was really good," trainer David Hayes said — had
  // zero HRN horse-page links anywhere in the article; every link found
  // was an unrelated "famous horses" sidebar widget: American Pharoah,
  // Secretariat, Zenyatta, none of them this article's actual subject).
  // Scans each paragraph's plain text against every horse name that's
  // ever appeared on a stored note, same lexicon approach used elsewhere
  // in this file — added alongside the hyperlink signal, not instead of
  // it, since the hyperlink is still a real, trustworthy signal when
  // present.
  const lex = knownHorseNames.length ? nyraLexiconRe(knownHorseNames, 1) : null;
  const paras = [];
  for (const m of bodyHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
    const inner = m[1];
    const plain = decodeEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!plain) continue;
    const horseNames = [];
    for (const sm of inner.matchAll(/<a href="https:\/\/www\.horseracingnation\.com\/horse\/[^"]+">(?:<strong>)?([^<]{2,50}?)(?:<\/strong>)?<\/a>/g)) {
      const name = decodeEntities(sm[1]).trim();
      if (name && !horseNames.includes(name)) horseNames.push(name);
    }
    if (lex) {
      for (const lm of nyraNorm(plain).matchAll(lex.re)) {
        const display = lex.byNorm.get(lm[0].toLowerCase());
        if (display && !horseNames.includes(display)) horseNames.push(display);
      }
    }
    paras.push({ plain, horseNames });
  }

  // The actual "this is a real quote" signal — verified this is what tells
  // a quote-bearing preview apart from a pure workout-report article (which
  // has plenty of "trained by X" and zero of this).
  // Widened 2026-11-13 (user's explicit call — every source should catch
  // every quote, imperfect formatting included): the original pattern only
  // matched quote-then-single-surname-then-literal-"said", no comma even
  // allowed between the quote and the name, no curly quotes, no other
  // verb, no name-first order, no colon style. Same patterns proven out
  // for extractGenericQuoteSections()/the manual-paste feature, adapted
  // here to still capture just the SURNAME (this function's own
  // mentionsByTrainer map is keyed by last name only).
  const quotedLastNames = new Set();
  const HRN_NAME = "[A-Z][A-Za-z.'’-]+(?:\\s[A-Z][A-Za-z.'’-]+){0,2}";
  const HRN_VERB = "(?:said|noted|added|explained|continued|commented|stated|told\\s+\\w[\\w .]*)";
  // Confirmed real 2026-11-13, the actual reason this job's checked count
  // kept coming back 0 even after the widening above: HRN's own dominant
  // house style is `"Quote," trainer NAME said` — a role noun sits BETWEEN
  // the quote and the name ("trainer David Hayes said", not "David Hayes
  // said"), which no pattern here (old or newly widened) accounted for, so
  // the name capture's required leading capital letter never lined up and
  // every single quote in a real, verified article (Ka Ying Rising/David
  // Hayes, confirmed directly) silently matched nothing. Optional, not
  // captured into the name itself.
  const HRN_ROLE_PREFIX = "(?:(?:[Tt]rainer|[Jj]ockey|[Oo]wner|[Cc]o-trainer|[Aa]ssistant(?:\\s+trainer)?)\\s+)?";
  const hrnQuoteFirstRe = new RegExp(`[“"]([^”"]{8,400})[”"],?\\s+${HRN_ROLE_PREFIX}(${HRN_NAME})\\s+${HRN_VERB}\\b`, "g");
  const hrnNameFirstRe = new RegExp(`\\b${HRN_ROLE_PREFIX}(${HRN_NAME})\\s+${HRN_VERB}[,:]?\\s*[“"]([^”"]{8,400})[”"]`, "g");
  const hrnColonRe = new RegExp(`\\b${HRN_ROLE_PREFIX}(${HRN_NAME}):\\s*[“"]([^”"]{8,400})[”"]`, "g");
  for (const p of paras) {
    for (const qm of p.plain.matchAll(hrnQuoteFirstRe)) quotedLastNames.add(qm[2].trim().split(/\s+/).pop());
    for (const qm of p.plain.matchAll(hrnNameFirstRe)) quotedLastNames.add(qm[1].trim().split(/\s+/).pop());
    for (const qm of p.plain.matchAll(hrnColonRe)) quotedLastNames.add(qm[1].trim().split(/\s+/).pop());
  }
  if (!quotedLastNames.size) return [];

  const entriesMap = entriesTableHtml ? extractHrnEntriesTable(entriesTableHtml) : {};

  const mentionsByTrainer = {};
  for (const lastName of quotedLastNames) {
    mentionsByTrainer[lastName] = paras.map((_, i) => i).filter((i) => new RegExp(`\\b${escapeRegExpTdn(lastName)}\\b`).test(paras[i].plain));
  }
  // Prose-only fallback horse lookup, same shape as job #7's own algorithm
  // — used only for a quoted trainer the entries table doesn't cover.
  const horsesByTrainerFromProse = {};
  for (let i = 0; i < paras.length; i++) {
    if (!paras[i].horseNames.length) continue;
    let best = null, bestDist = Infinity, tie = false;
    for (const lastName of quotedLastNames) {
      const dist = Math.min(...mentionsByTrainer[lastName].map((mi) => Math.abs(mi - i)), Infinity);
      if (dist > HRN_PROXIMITY_WINDOW) continue;
      if (dist < bestDist) { bestDist = dist; best = lastName; tie = false; }
      else if (dist === bestDist && lastName !== best) { tie = true; }
    }
    if (!best || tie) continue;
    if (!horsesByTrainerFromProse[best]) horsesByTrainerFromProse[best] = [];
    for (const h of paras[i].horseNames) if (!horsesByTrainerFromProse[best].includes(h)) horsesByTrainerFromProse[best].push(h);
  }

  // Every paragraph within range of ANY mention of this surname (not gated
  // on that paragraph itself naming a horse) — HRN's actual quote
  // paragraphs almost never re-link the horse by name (they use "she"/
  // "her" instead, verified against a real example), so gating the TEXT on
  // horseNames presence the way job #7 does would silently drop the quote
  // itself even once the horse is correctly identified above.
  const textForLastName = (lastName) => {
    const paraIdxSet = new Set();
    for (const mi of mentionsByTrainer[lastName]) {
      for (let d = -HRN_PROXIMITY_WINDOW; d <= HRN_PROXIMITY_WINDOW; d++) {
        const idx = mi + d;
        if (idx >= 0 && idx < paras.length) paraIdxSet.add(idx);
      }
    }
    const sortedIdx = [...paraIdxSet].sort((a, b) => a - b);
    return sortedIdx.map((i) => paras[i].plain).join(" ").slice(0, 1500);
  };

  return [...quotedLastNames].flatMap((lastName) => {
    const tableEntries = entriesMap[lastName];
    if (tableEntries?.length) {
      // One section per distinct full-name candidate the entries table has
      // for this surname, not one merged section — see the comment on
      // extractHrnEntriesTable()'s map shape for why. The prose-proximity
      // text is still surname-scoped (paragraphs mentioning "Mott" don't
      // say which Mott), so it can end up identical across two same-surname
      // sections — an acceptable trade next to filing the wrong trainer's
      // horses under the wrong name entirely.
      const text = textForLastName(lastName);
      return tableEntries.map((entry) => ({ trainerName: entry.fullName, horseNames: entry.horses, text }));
    }
    const horseNames = horsesByTrainerFromProse[lastName] || [];
    if (!horseNames.length) return []; // no identifiable horse — no guessing which one
    // Confirmed real bug (same root cause as job #7's TDN one): with no
    // entries table to fall back on, every horse proximity-matched to this
    // trainer anywhere in the article shares ONE combined text, which then
    // gets filed under EACH of them — a real Chad Brown note ended up
    // identically duplicated under both Ways and Means and Fully
    // Subscribed. HRN's prose here doesn't reliably re-name the horse per
    // paragraph the way DRF's does (see textForLastName's own comment), so
    // there's no reliable way to scope the text to just one of several —
    // safer to drop this trainer's fallback section entirely than credit
    // every horse found nearby with the same words.
    if (horseNames.length > 1) return [];
    return [{ trainerName: lastName, horseNames, text: textForLastName(lastName) }];
  });
}

async function fetchHrnNews(knownHorseNames = []) {
  const listRes = await fetch(HRN_NEWS_LIST_URL, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!listRes.ok) throw new Error(`HRN news list returned HTTP ${listRes.status}`);
  const listHtml = await listRes.text();

  const items = [];
  const seenLinks = new Set();
  for (const m of listHtml.matchAll(/<article class="row news-story[^"]*"[\s\S]*?<h3[^>]*>\s*<a href="([^"]+)">\s*([\s\S]*?)\s*<\/a>/g)) {
    const link = HRN_BASE + m[1];
    if (seenLinks.has(link)) continue;
    seenLinks.add(link);
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    items.push({ link, title });
  }

  const articles = [];
  for (const item of items.slice(0, MAX_ARTICLES_PER_RUN)) {
    let articleRes;
    try {
      articleRes = await fetch(item.link, {
        headers: { "User-Agent": BROWSER_UA },
        cf: { cacheTtl: 3600, cacheEverything: true },
      });
    } catch (err) {
      continue; // skip this one article, don't fail the whole batch
    }
    if (!articleRes.ok) continue;
    const html = await articleRes.text();
    const { prose, entriesTable } = extractHrnArticleBody(html);
    const sections = extractHrnSections(prose, entriesTable, knownHorseNames);
    if (!sections.length) continue;
    const pubDateMatch = html.match(/<time[^>]*datetime="([^"]+)"/);
    articles.push({
      guid: item.link, title: item.title, link: item.link,
      pubDate: pubDateMatch ? pubDateMatch[1] : null,
      sections,
    });
  }

  return { source: HRN_NEWS_LIST_URL, fetchedAt: new Date().toISOString(), articles };
}

// ---------- Daily Racing Form (DRF) news parser (job #19) ----------
// Confirmed real find 2026-08-26: DRF's site is fully scrapable (no bot
// wall, no login/paywall — every article checked has
// "isAccessibleForFree": true in its own JSON-LD) and genuinely carries
// direct trainer quotes, but ONLY in post-win recap and feature articles —
// their race-preview pieces (the majority of what /news/ publishes) are
// DRF-staff third-person handicapping analysis with zero quoted speech,
// verified against several real examples. Same "a real quote, not just a
// mention" gate as job #17's HRN parser handles that distinction
// automatically — a preview article legitimately yields zero sections.
//
// Article discovery uses DRF's own Google-News-style sitemap
// (DRF_SITEMAP_NEWS_URL) rather than /rss.xml — that feed exists but mixes
// in betting-affiliate/promo content and doesn't cover the quote-bearing
// news articles at all, confirmed by inspecting it directly. The news
// sitemap is a rolling ~48-hour window of every article DRF publishes,
// newest first, with title/link/publish-date all in clean XML, no HTML
// parsing needed for discovery.
//
// Second discovery source added 2026-08-27 (requested to widen coverage
// "as much as possible"): DRF's own /news/all-news listing (page 1 only —
// see DRF_ALL_NEWS_LIST_URL's own comment), merged with the sitemap and
// deduped by link. Confirmed real that this catches genuine articles
// already rolled off the sitemap's tighter 48-hour window (e.g. a real
// Phil D'Amato/Jeff Mullins feature found this way during setup). DRF gets
// its own higher DRF_MAX_ARTICLES_PER_RUN rather than sharing
// MAX_ARTICLES_PER_RUN with every other source, since two merged listings
// need more headroom than one to both actually contribute most runs.
//
// Horse identification is DRF's one real weak point next to TDN/HRN: DRF
// never hyperlinks or otherwise marks up a horse's name in article prose
// (confirmed directly — the only in-body <a> tags are nav/footer track
// links), so the paragraph-proximity/table techniques jobs #7 and #17 use
// don't apply here. Instead this leans on a structural signal DRF does
// reliably provide: every article's own <meta name="keywords"> tag, a
// plain comma-separated list mixing the track, the trainer(s), and the
// horse(s) the piece is about (verified against several real articles,
// e.g. "Colonial,Lindsay Schultz,Pink Ruby,Baby Vino"). Horse candidates
// are whatever's left in that list after removing the quoted trainer's own
// name, anything matching DRF_KEYWORD_TRACK_NAMES, and anything whose last
// word matches DRF_RACE_NAME_SUFFIXES (DRF tags a race's own name
// separately from its track — a Colonial Turf Dash piece tags "Colonial"
// AND "Turf Dash" as two different keywords, and without that second
// filter "Turf Dash" reads as a second horse, confirmed directly). Both
// lists are maintained but necessarily incomplete, same "verify what you
// can, document the gap" spirit as every other source here rather than
// pretending this is airtight. A track or race name DRF tags that isn't in
// either list will incorrectly read as a horse; a human glancing at the
// resulting note (same as any other auto-import) is the actual backstop.
const DRF_SITEMAP_NEWS_URL = "https://www.drf.com/sitemap-news.xml";
// Second discovery source (requested 2026-08-27 to widen DRF coverage
// beyond the sitemap's own rolling ~48-hour window) — DRF's own "Latest
// Horse Racing News" listing at /news/all-news, paginated (?page=N; its own
// embedded data reports over 20,000 pages, i.e. DRF's entire archive back
// years — nowhere near relevant to Stable Tour, so this only ever reads
// page 1, just enough to catch anything just outside the sitemap's tighter
// window, e.g. a real find during setup: a Cherie DeVaux feature that had
// already rolled off the sitemap but was still on page 1 here). Article
// pages themselves are identical either way this file discovers them, so
// they flow through the exact same extractDrfKeywords()/extractDrfSections()
// pipeline below regardless of which listing found the link.
//
// The page ships this listing as Next.js RSC stream data, NOT plain HTML —
// confirmed real: no <a>/<h3> markup pairs a title with its link the way a
// normal listing page would. Each item shows up instead as an escaped JSON
// object mid-stream: \"titleSlug\":\"news/SLUG\",\"newsTitle\":\"Title\"
// ...\"postDate\":\"1787765220\" (a Unix-seconds timestamp) — parseDrfAllNewsListing()
// below regexes straight for those three fields rather than trying to
// parse the streaming format properly.
const DRF_ALL_NEWS_LIST_URL = "https://www.drf.com/news/all-news";
const DRF_BASE_URL = "https://www.drf.com";

// Third discovery source (requested 2026-08-27, specifically for Saratoga;
// widened 2026-09-24 to every track with a currently-active meet — see
// runDrfImport()'s own comment for why coverage tracks "which meets are
// actually open" rather than every track this app knows about): DRF's own
// track hub page at /horse-racing-tracks/<slug>. Confirmed real: this is a
// MUCH deeper, track-filtered feed than either the sitemap or
// /news/all-news — a single fetch surfaced 70+ Saratoga-specific articles
// spanning the whole meet (Race Preview/Race Recap/Track Notes categories),
// not just the last day or two. Same RSC-stream escaped-JSON shipping as
// /news/all-news, but a different, richer shape: a "component":
// "tracks_news_section" block containing "news_configuration":
// {"articleList":[{...}, {...}]} — parseDrfTrackNewsListing() below splits
// on each object's own leading \"id\":N field rather than chaining
// field-to-field regexes across the whole blob, since some objects have
// fields in a different order than others (confirmed real: naive
// field-chaining paired titles with the WRONG article's slug on the first
// attempt). Each URL confirmed real via a direct fetch before adding
// (Santa Anita's page, e.g., does NOT follow the "-park" suffix pattern
// Belmont/Gulfstream do — a guessed slug silently 404s or lands on the
// wrong track, so don't add one without checking first). A track whose hub
// page doesn't carry this "tracks_news_section" block just contributes zero
// extra items here — same fault-tolerant per-source try/catch as the
// all-news listing below, not a hard dependency.
const DRF_TRACK_HUB_URLS = {
  saratoga: "https://www.drf.com/horse-racing-tracks/saratoga",
  belmont: "https://www.drf.com/horse-racing-tracks/belmont-park",
  santaanita: "https://www.drf.com/horse-racing-tracks/santa-anita",
  gulfstream: "https://www.drf.com/horse-racing-tracks/gulfstream-park",
};

const DRF_KEYWORD_TRACK_NAMES = new Set([
  "saratoga", "saratoga race course", "belmont", "belmont park", "aqueduct", "del mar", "santa anita", "santa anita park",
  "los alamitos", "golden gate", "golden gate fields", "churchill downs", "churchill", "keeneland",
  "ellis park", "turfway park", "kentucky downs", "gulfstream", "gulfstream park", "tampa bay downs",
  "fair grounds", "delta downs", "louisiana downs", "evangeline downs", "oaklawn", "oaklawn park",
  "monmouth", "monmouth park", "meadowlands", "parx", "parx racing", "penn national", "presque isle",
  "presque isle downs", "colonial", "colonial downs", "charles town", "mountaineer", "laurel",
  "laurel park", "pimlico", "woodbine", "woodbine mohawk park", "fort erie", "assiniboia downs",
  "hastings racecourse", "finger lakes", "canterbury", "canterbury park", "prairie meadows",
  "remington", "remington park", "will rogers downs", "lone star", "lone star park", "sam houston",
  "retama park", "century downs", "century mile", "emerald downs", "turf paradise", "arizona downs",
  "ruidoso downs", "sunland park", "zia park", "fairmount park", "fairmount", "indiana grand",
  "horseshoe indianapolis", "belterra park", "thistledown", "mahoning valley", "northfield park",
  "scioto downs", "hawthorne", "hawthorne race course", "arlington", "yonkers", "red mile",
  "york", "ascot", "epsom downs", "epsom", "newmarket", "curragh", "the curragh", "longchamp",
  "sha tin", "happy valley", "meydan",
]);

// Confirmed real gap in testing: DRF's keyword tags don't cleanly separate
// "the track" from "the race" — a piece on the Colonial Turf Dash tags
// both "Colonial" AND "Turf Dash" as their own separate keywords, and
// without this, "Turf Dash" would read as a second horse. Filtering any
// keyword whose LAST word is a common stakes-race suffix catches that
// (and Derby/Oaks/Cup/Handicap/etc. the same way) at the acceptable cost
// of a real horse coincidentally named e.g. "Grand Slam Dash" also getting
// excluded — same documented-tradeoff spirit as DRF_KEYWORD_TRACK_NAMES
// above, not a claim this is airtight.
const DRF_RACE_NAME_SUFFIXES = new Set([
  "stakes", "derby", "oaks", "cup", "handicap", "dash", "mile", "sprint", "futurity",
  "debutante", "invitational", "championship", "challenge", "classic", "juvenile",
]);

// Confirmed real gap on top of the suffix check above: some marquee stakes
// races get tagged by their bare popular name with no suffix word at all —
// a Castellano profile piece tagged the race he's riding in that Saturday
// as just "Travers" (not "Travers Stakes"), which read as a horse until
// this was added. Necessarily incomplete like the two sets above — a real
// horse coincidentally sharing one of these names would get excluded too —
// grown only as a real case turns up, same as DRF_KEYWORD_TRACK_NAMES.
const DRF_BARE_RACE_NAMES = new Set([
  "travers", "bolton landing", "hall of fame", "haskell", "pegasus", "statue of liberty",
  "skidmore",
]);

function drfKeywordIsTrackOrRace(keywordLower) {
  if (DRF_KEYWORD_TRACK_NAMES.has(keywordLower)) return true;
  if (DRF_BARE_RACE_NAMES.has(keywordLower)) return true;
  const words = keywordLower.split(/\s+/);
  return DRF_RACE_NAME_SUFFIXES.has(words[words.length - 1]);
}

function extractDrfKeywords(html) {
  const m = html.match(/<meta name="keywords" content="([^"]*)"/);
  if (!m) return [];
  return decodeEntities(m[1]).split(",").map((s) => s.trim()).filter(Boolean);
}

// Same "a real quote, not just a mention" gate as extractHrnSections() —
// DRF's articles use actual curly quote characters in the page source (not
// escaped entities, confirmed directly), so this matches either those or
// plain ASCII quotes just in case.
function extractDrfSections(html, keywords) {
  const paras = [];
  for (const m of html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
    const plain = decodeEntities(m[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (plain) paras.push(plain);
  }
  const fullText = paras.join(" ");
  // Every comparison in this file runs through stripDiacritics() (removes
  // accents AND apostrophes) rather than plain .toLowerCase() — confirmed
  // real bug: DRF's own <meta keywords> tag spells a trainer with a
  // straight apostrophe ("Phil D'Amato") while the article's prose quotes
  // him with a curly one ("D'Amato said"), and a plain string compare
  // never matched the two.
  const fullTextNorm = stripDiacritics(fullText);

  // Quote + its speaker in one match — captures BOTH so a paragraph can
  // later be checked for "who is ACTUALLY speaking here" rather than just
  // "does this paragraph mention this trainer's name anywhere" (see
  // paraSpeakerKey below for why that distinction matters). The optional
  // non-capturing first-name group lets a FULL name ("George Weaver said")
  // resolve to the surname the same way a bare surname ("Cox said")
  // already did — confirmed real gap: nothing sat directly after the
  // closing quote but "George", not "Weaver", so the surname was never
  // reached before this. Also recognizes "wrote" alongside "said" — a real
  // trainer quote given by text message ("Morley wrote in a text") was
  // invisible entirely before this, since only "said" was ever checked
  // for.
  const quoteWithSpeakerRe = /[“"]([^”"]{4,600})[”"]\s+(?:[A-Z][A-Za-z'’-]+\s+)?([A-Z][A-Za-z'’-]+)\s+(?:said|wrote)\b/g;
  const quotedLastNames = new Set();
  for (const qm of fullText.matchAll(quoteWithSpeakerRe)) quotedLastNames.add(qm[2]);
  if (!quotedLastNames.size) return [];
  const quotedKeys = new Set([...quotedLastNames].map((n) => stripDiacritics(n).toLowerCase()));

  // Confirmed real bug: DRF's own keywords tag doesn't always include the
  // article's actual subject horse at all — "Wood Island captures Skidmore
  // in turf debut" tagged "Jackie's Warrior" (mentioned exactly once, as
  // "the sire Jackie's Warrior") but never tagged "Wood Island" itself,
  // despite Wood Island being the horse in every other paragraph. With no
  // real candidate available, the sire's own name was the only thing left
  // to fall back to. Scans for the "the sire NAME" / "sired by NAME"
  // construct specifically and excludes any keyword that matches — doesn't
  // help recover the untagged real horse (nothing to fall back to for
  // that), but stops the sire from being mistaken for it.
  const sireKeys = new Set();
  for (const sm of fullTextNorm.matchAll(/\b(?:the sire|sired by)\s+([A-Z][\w'’.-]+(?:\s+[A-Z][\w'’.-]+){0,2})/g)) {
    sireKeys.add(stripDiacritics(sm[1]).toLowerCase());
  }

  const candidateHorsesGlobal = keywords.filter((k) => {
    if (drfKeywordIsTrackOrRace(k.toLowerCase())) return false;
    const keyNorm = stripDiacritics(k).toLowerCase();
    if (sireKeys.has(keyNorm)) return false;
    const lastWordKey = keyNorm.split(/\s+/).pop();
    // Excludes EVERY quoted person's own name found anywhere in the
    // article, not just "the current trainer" — confirmed real bug: a
    // multi-person DRF piece lists every quoted person's full name in the
    // same shared keywords tag, and only excluding one at a time let each
    // OTHER one slip through as if they were a horse.
    return !quotedKeys.has(lastWordKey);
  });
  if (!candidateHorsesGlobal.length) return [];

  // Confirmed real bug: a trainer's OWN quote that happens to mention a
  // jockey/other quoted person BY NAME ("Manny rode him brilliantly...")
  // was making that whole paragraph look like it belonged to the mentioned
  // person too, crediting them with words they never said. paraSpeakerKey
  // records who the attribution regex ACTUALLY resolves to for each
  // individual paragraph, so a quote only ever gets attached to its real
  // speaker — a paragraph mentioning someone's name in passing no longer
  // counts as "their" paragraph for quote-attachment purposes.
  const quoteWithSpeakerReSingle = new RegExp(quoteWithSpeakerRe.source); // same pattern, no /g — .match() returns capture groups directly
  const paraSpeakerKey = new Map();
  for (let i = 0; i < paras.length; i++) {
    const m = paras[i].match(quoteWithSpeakerReSingle);
    if (m) paraSpeakerKey.set(i, stripDiacritics(m[2]).toLowerCase());
  }

  // Global horse ownership — "Trainer NAME ... HORSE" / "Trained by NAME,
  // HORSE" anywhere in the article (prose OR a photo caption, both use
  // this construct). Used two ways below: positively, to anchor a trainer
  // to his own horse when a quote paragraph names no horse of its own;
  // negatively, to exclude a horse already confirmed as someone ELSE's.
  // Confirmed real bug this catches: a recap tagging only the RACE
  // WINNER'S horse as a keyword left a losing trainer's own quote (about
  // his own, untagged horse) with nothing to resolve to but the winner's
  // name mentioned nearby — explicit ownership evidence stops that guess.
  // NOTE: deliberately NOT using the /i flag here — it would make the
  // [A-Z] character classes below match lowercase too (confirmed real:
  // this silently turned "trainer Todd Pletcher and jockey..." into a
  // 3-word capture ending in "and"), so "trainer"/"trained by" are spelled
  // out in both cases explicitly instead.
  const horseOwner = new Map();
  for (const om of fullTextNorm.matchAll(/(?:[Tt]rainer|[Tt]rained by)\s+([A-Z][\w'’.-]+(?:\s+[A-Z][\w'’.-]+){0,2})/g)) {
    // A byline glued directly onto the end of a headline with no space
    // ("...trainer PletcherDavid Grening|Aug 01, 2026") can let the
    // byline's own second name leak into the captured group — confirmed
    // real: this produced a bogus owner key that excluded a horse from
    // literally every trainer in the piece, its real trainer included. A
    // real byline always has "|Mon DD, YYYY" right after; if a "|" shows
    // up within a few chars of the match, it's corrupted — skip it.
    if (fullTextNorm.slice(om.index + om[0].length, om.index + om[0].length + 40).includes("|")) continue;
    const nameKey = stripDiacritics(om[1]).toLowerCase().split(/\s+/).pop();
    const window = fullTextNorm.slice(om.index + om[0].length, om.index + om[0].length + 80);
    for (const horse of candidateHorsesGlobal) {
      if (!horseOwner.has(horse) && new RegExp(`\\b${escapeRegExpTdn(stripDiacritics(horse))}\\b`, "i").test(window)) {
        horseOwner.set(horse, nameKey);
      }
    }
  }

  // Rival-mention detector — a horse that's only ever framed as "beaten by
  // X"/"facing X"/"beat X"/"against X"/"impressed with X when he/she won"/
  // "rival X" anywhere in the article is likely someone ELSE's horse being
  // praised or compared, not the quoted trainer's own (confirmed real: "I
  // was very impressed with Renegade when he won the Arkansas Derby,"
  // Casse said — about HIS OWN horse, referred to only as "him", not about
  // Renegade at all). A horseOwner match already handles the case where
  // that rival's real trainer is named in THIS article; this catches it
  // even when no owner is ever stated for it here.
  const isOpponentMentioned = (horse) => {
    const h = escapeRegExpTdn(stripDiacritics(horse));
    return [
      new RegExp(`beaten[^.]{0,30}\\bby\\s+${h}\\b`, "i"),
      new RegExp(`\\bfacing\\s+${h}\\b`, "i"),
      new RegExp(`\\bbeat\\s+${h}\\b`, "i"),
      new RegExp(`\\bagainst\\s+${h}\\b`, "i"),
      new RegExp(`\\bimpressed with\\s+${h}\\b`, "i"),
      new RegExp(`\\brival\\s+${h}\\b`, "i"),
      new RegExp(`\\brun down[^.]{0,15}\\bby\\s+${h}\\b`, "i"),
    ].some((re) => re.test(fullTextNorm));
  };

  // One note per (trainer, horse) — not one note per trainer covering
  // every horse he's associated with anywhere in the piece. Confirmed real
  // complaint: a DRF stakes-preview covering several of the same trainer's
  // horses was producing ONE combined blob of every quote about every one
  // of his horses, then filing that SAME incoherent blob under EACH
  // horse's name.
  const sections = [];
  for (const lastName of quotedLastNames) {
    const ownKey = stripDiacritics(lastName).toLowerCase();
    const ownParagraphs = [...paraSpeakerKey.entries()].filter(([, spk]) => spk === ownKey).map(([i]) => i);
    if (!ownParagraphs.length) continue;

    const candidateHorses = candidateHorsesGlobal.filter((h) => stripDiacritics(h).toLowerCase() !== ownKey);
    if (!candidateHorses.length) continue;
    const ownAnchors = new Set([...horseOwner.entries()].filter(([h, owner]) => owner === ownKey && candidateHorses.includes(h)).map(([h]) => h));

    // Broader "mentions this trainer's name anywhere" set, for the
    // prev-paragraph horse-fallback below only (NOT for deciding whose
    // quote a paragraph's own text belongs to — that's paraSpeakerKey).
    const nameRe = new RegExp(`\\b${escapeRegExpTdn(ownKey)}\\b`, "i");

    const textByHorse = {};
    for (const i of ownParagraphs) {
      const quoteSpansHere = [...paras[i].matchAll(/[“"]([^”"]{4,600})[”"]/g)].map((m) => m[1].trim());
      if (!quoteSpansHere.length) continue;
      const ownParaNorm = stripDiacritics(paras[i]);
      const horsesInOwnPara = candidateHorses.filter((horse) =>
        new RegExp(`\\b${escapeRegExpTdn(stripDiacritics(horse))}\\b`, "i").test(ownParaNorm)
      );
      let horsesForThisQuote = horsesInOwnPara;
      // Confirmed real bug: "Trainer Lindsay Schultz said 'it was Paco's
      // horse before it was Jorge's horse.'" — Schultz's own quote paragraph
      // names no candidate horse (just two jockeys' possessive "horse"), so
      // the prev-paragraph fallback below kicked in and grabbed "Napoleon
      // Solo" — the only TAGGED horse mentioned there — even though the
      // paragraph's real subject (Baby Vino, the horse actually being
      // discussed) was never a DRF keyword at all and so was invisible as a
      // candidate. A quote phrased as "[Name]'s horse/mount" is inherently
      // about someone else's horse by name, not a horse to guess from
      // surrounding narrative — skip the fallback entirely rather than risk
      // crediting the wrong one.
      const namesThirdPartyMount = /\b[A-Z][a-z]+['’]s\s+(?:horse|mount)\b/.test(paras[i]);
      if (!horsesForThisQuote.length && i > 0 && !namesThirdPartyMount) {
        // Fall back to the paragraph right before — but ONLY when it
        // names exactly one candidate horse. Confirmed real bug: a
        // background-summary paragraph mentioning THREE horses in passing
        // sat right before a generic quote with no horse of its own —
        // every one of those three horses incorrectly got the same
        // generic quote. Ambiguous means don't guess.
        const prevParaNorm = stripDiacritics(paras[i - 1]);
        const horsesInPrevPara = candidateHorses.filter((horse) =>
          new RegExp(`\\b${escapeRegExpTdn(stripDiacritics(horse))}\\b`, "i").test(prevParaNorm)
        );
        if (horsesInPrevPara.length === 1) horsesForThisQuote = horsesInPrevPara;
      }

      const filtered = horsesForThisQuote.filter((horse) => {
        const owner = horseOwner.get(horse);
        if (owner && owner !== ownKey) return false; // confirmed someone else's horse
        if (isOpponentMentioned(horse) && !ownAnchors.has(horse)) return false; // framed as a rival, not confirmed as his own
        return true;
      });
      // If filtering left nothing but this trainer has exactly one
      // confirmed horse in the whole article, attribute the quote to that
      // one rather than losing it — it clearly is about his own horse,
      // just referred to as "he"/"it" in this specific paragraph.
      horsesForThisQuote = filtered.length ? filtered : (ownAnchors.size === 1 ? [...ownAnchors] : []);

      for (const horse of horsesForThisQuote) {
        if (!textByHorse[horse]) textByHorse[horse] = [];
        textByHorse[horse].push(...quoteSpansHere);
      }
    }

    for (const [horse, spans] of Object.entries(textByHorse)) {
      sections.push({ trainerName: lastName, horseNames: [horse], text: spans.join(" ").slice(0, 600) });
    }
  }
  return sections;
}

// Regexes for the ESCAPED quotes (\") the RSC stream ships, not plain JSON
// — this is inside a JS string literal (self.__next_f.push(["..."])), so
// every quote in the actual payload is backslash-escaped. Confirmed
// directly against a real fetch of page 1: titleSlug/newsTitle always
// appear adjacent in that order, postDate follows within a few hundred
// characters (author/teaser/image fields sit between them).
function parseDrfAllNewsListing(html) {
  const items = [];
  const itemRe = /\\"titleSlug\\":\\"(news\/[^\\]+)\\",\\"newsTitle\\":\\"([^\\]*)\\"/g;
  for (const m of html.matchAll(itemRe)) {
    const slug = m[1];
    const title = decodeEntities(m[2]).trim();
    const window = html.slice(m.index, m.index + 800);
    const dateMatch = window.match(/\\"postDate\\":\\"(\d+)\\"/);
    const pubDate = dateMatch ? new Date(parseInt(dateMatch[1], 10) * 1000).toISOString() : null;
    items.push({ link: `${DRF_BASE_URL}/${slug}`, title, pubDate });
  }
  return items;
}

// See DRF_SARATOGA_TRACK_URL's own comment for why this splits into
// individual article objects (on each one's own leading \"id\":N field)
// instead of chasing three fields across the whole blob the way
// parseDrfAllNewsListing() does — this feed's objects don't reliably keep
// newsSlug/newsTitle/listed_at in the same relative order every time.
function parseDrfTrackNewsListing(html) {
  const idx = html.indexOf("articleList");
  if (idx === -1) return [];
  const chunk = html.slice(idx, idx + 200000);
  const objStarts = [...chunk.matchAll(/\\"id\\":\d+/g)].map((m) => m.index);
  objStarts.push(chunk.length);

  const items = [];
  for (let i = 0; i < objStarts.length - 1; i++) {
    const obj = chunk.slice(objStarts[i], objStarts[i + 1]);
    const slugMatch = obj.match(/\\"newsSlug\\":\\"([^\\]+)\\"/);
    const titleMatch = obj.match(/\\"newsTitle\\":\\"([^\\]*)\\"/);
    const listedMatch = obj.match(/\\"listed_at\\":\\"([^\\]+)\\"/);
    if (!slugMatch || !titleMatch) continue;
    items.push({
      link: `${DRF_BASE_URL}/${slugMatch[1]}`,
      title: decodeEntities(titleMatch[1]).trim(),
      pubDate: listedMatch ? listedMatch[1] : null,
    });
  }
  return items;
}

// Discovery only (no article fetch/extraction) — shared by fetchDrfNews()
// (client-facing display route, no dedup, just "give me the current
// merged list") and runDrfImport() (server-side cron job, added
// 2026-09-24, with its own KV seen-tracking — see that function's comment
// for why it needed splitting out of what used to be one combined
// function). Interleaved, not concatenated — confirmed real that the
// sitemap alone usually has 20-30 items (mostly harness/wagering/analysis
// content with zero quotes, per this job's own top comment), which would
// fill an entire per-run budget before the other sources ever got a turn
// if the lists were just appended one after another. Round-robining one
// from each list (now one per TRACK HUB too, not just Saratoga) means every
// source actually gets processed most runs regardless of how many the
// sitemap alone has (a single track hub page can have 70+ articles
// spanning a whole meet, easily the largest single source).
async function discoverDrfArticleLinks() {
  // Best-effort like the other two sources below now (confirmed real
  // 2026-09-24: this specific endpoint started 403ing — a Google-News-style
  // sitemap.xml is exactly the kind of URL a site's bot-detection treats
  // differently from its regular HTML pages, likely expecting a search-
  // crawler UA/IP rather than a generic browser one — while the all-news
  // listing and track hub pages, hit with the same BROWSER_UA, kept working
  // fine). Used to be a hard `throw` that killed discovery entirely on any
  // sitemap hiccup, meaning a block on JUST this one endpoint took down
  // ALL THREE sources at once even though two of them were completely
  // unaffected — this was already fragile before today, just hadn't been
  // exercised by a real failure until now.
  const sitemapItems = [];
  const seenLinks = new Set();
  try {
    const sitemapRes = await fetch(DRF_SITEMAP_NEWS_URL, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (sitemapRes.ok) {
      const sitemapXml = await sitemapRes.text();
      for (const m of sitemapXml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
        const block = m[1];
        const link = block.match(/<loc>(.*?)<\/loc>/)?.[1];
        const title = block.match(/<news:title>(.*?)<\/news:title>/)?.[1];
        const pubDate = block.match(/<news:publication_date>(.*?)<\/news:publication_date>/)?.[1];
        if (!link) continue;
        seenLinks.add(link);
        sitemapItems.push({ link, title: title ? decodeEntities(title).trim() : null, pubDate: pubDate || null });
      }
    } else {
      console.error(`DRF news sitemap returned HTTP ${sitemapRes.status}`);
    }
  } catch (err) {
    console.error("DRF news sitemap fetch failed", err.message);
  }

  // Remaining sources (page 1 of /news/all-news, and every track hub page
  // in DRF_TRACK_HUB_URLS) — all best-effort, so a hiccup fetching or
  // parsing any one of them just means falling back to whatever else
  // succeeded this run, not failing the whole discovery pass.
  //
  // sourceDiagnostics (temporary, see fetchDrfNews()'s own note) records
  // each source's raw outcome — separate from `items.length` because a 200
  // response that yields zero PARSED items (a page structure change broke
  // the regex, e.g.) looks identical to "nothing new to find" without this.
  const sourceDiagnostics = { sitemap: sitemapItems.length ? "ok" : "0 items" };
  const allNewsItems = [];
  try {
    const allNewsRes = await fetch(DRF_ALL_NEWS_LIST_URL, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    sourceDiagnostics.allNews = `HTTP ${allNewsRes.status}`;
    if (allNewsRes.ok) {
      const allNewsHtml = await allNewsRes.text();
      for (const item of parseDrfAllNewsListing(allNewsHtml)) {
        if (seenLinks.has(item.link)) continue;
        seenLinks.add(item.link);
        allNewsItems.push(item);
      }
      sourceDiagnostics.allNews += `, ${allNewsItems.length} parsed, ${allNewsHtml.length} bytes`;
    }
  } catch (err) {
    sourceDiagnostics.allNews = `error: ${err.message}`;
  }

  const trackHubLists = [];
  for (const [trackId, hubUrl] of Object.entries(DRF_TRACK_HUB_URLS)) {
    const hubItems = [];
    try {
      const hubRes = await fetch(hubUrl, {
        headers: { "User-Agent": BROWSER_UA },
        cf: { cacheTtl: 900, cacheEverything: true },
      });
      sourceDiagnostics[`hub:${trackId}`] = `HTTP ${hubRes.status}`;
      if (hubRes.ok) {
        const hubHtml = await hubRes.text();
        for (const item of parseDrfTrackNewsListing(hubHtml)) {
          if (seenLinks.has(item.link)) continue;
          seenLinks.add(item.link);
          hubItems.push(item);
        }
        sourceDiagnostics[`hub:${trackId}`] += `, ${hubItems.length} parsed, ${hubHtml.length} bytes`;
      }
    } catch (err) {
      sourceDiagnostics[`hub:${trackId}`] = `error: ${err.message}`;
    }
    trackHubLists.push(hubItems);
  }

  const sourceLists = [sitemapItems, allNewsItems, ...trackHubLists];
  const items = [];
  const maxLen = Math.max(...sourceLists.map((l) => l.length));
  for (let i = 0; i < maxLen; i++) {
    for (const list of sourceLists) {
      if (list[i]) items.push(list[i]);
    }
  }
  return { items, sourceDiagnostics };
}

async function fetchDrfNews() {
  const { items, sourceDiagnostics } = await discoverDrfArticleLinks();

  // Temporary diagnostics (2026-09-25): DRF's bot detection just started
  // blocking the sitemap specifically (see discoverDrfArticleLinks()'s own
  // comment) — these counts exist to see, from this PUBLIC route with no
  // passphrase needed, whether that's now ALSO affecting individual article
  // fetches (a further escalation) versus discovery itself coming back
  // thin/empty. Safe to remove once job #26 is confirmed reliably finding
  // real articles again.
  let fetchFailed = 0, fetchNotOk = 0, noSections = 0;
  const statusCounts = {};

  const articles = [];
  for (const item of items.slice(0, DRF_MAX_ARTICLES_PER_RUN)) {
    let articleRes;
    try {
      articleRes = await fetch(item.link, {
        headers: { "User-Agent": BROWSER_UA },
        cf: { cacheTtl: 3600, cacheEverything: true },
      });
    } catch (err) {
      fetchFailed++;
      continue; // skip this one article, don't fail the whole batch
    }
    statusCounts[articleRes.status] = (statusCounts[articleRes.status] || 0) + 1;
    if (!articleRes.ok) { fetchNotOk++; continue; }
    const html = await articleRes.text();
    const keywords = extractDrfKeywords(html);
    const sections = extractDrfSections(html, keywords);
    if (!sections.length) { noSections++; continue; }
    articles.push({ guid: item.link, title: item.title, link: item.link, pubDate: item.pubDate, sections });
  }

  return {
    source: DRF_SITEMAP_NEWS_URL,
    fetchedAt: new Date().toISOString(),
    articles,
    _diagnostics: { itemsDiscovered: items.length, itemsChecked: Math.min(items.length, DRF_MAX_ARTICLES_PER_RUN), fetchFailed, fetchNotOk, noSections, statusCounts, sourceDiagnostics },
  };
}

// ---------- DRF server-side import (job #26) ----------
// Migrates DRF quote-scraping off the client-only pattern job #19
// (autoImportDrfNews() in index.html) used — that version only ever runs
// in a browser tab that happens to be open, on a 6-hour timer, so coverage
// silently depended on someone having the app open at the right time.
// Confirmed real gap this caused (2026-09-24): a fresh, on-topic Charlton
// Baker quote about White Smoke Rising sat unscraped for 2+ days with
// nobody the wiser. This follows the exact same server-side pattern
// runBloodHorseImport()/runTdnMainImport() (jobs #24/#25) already
// established: real KV-based "seen" tracking (not localStorage), walks the
// FULL discovered list rather than a fixed top-N slice (same stalled-window
// bug those jobs already had to fix once), and writes notes directly rather
// than depending on a client ever calling /notes/bulk. The client-side
// version is retired now that this exists — see index.html's own comment
// where autoImportDrfNews() used to be.
//
// DRF_TRACK_HUB_URLS is deliberately kept to tracks with an ACTIVE meet
// right now (confirmed via real meet-calendar research, not the full
// 20+ track registry this app knows about) — the sitemap/all-news sources
// above already catch anything DRF publishes about any OTHER track
// incidentally (they aren't track-filtered), so a track only needs its own
// hub-page entry once its meet is actually running and worth the deeper
// coverage. Add an entry here (and confirm the URL with a real fetch first
// — see that map's own comment on why a guessed slug is dangerous) as each
// of this app's other tracks' meets open.
const DRF_BACKFILL_MAX_AGE_DAYS = 7;
function drfSeenKvKey(link) {
  return `drf:seen:${link.replace(/[^a-z0-9]/gi, "").slice(-60)}`;
}
// Permissive on purpose: only REJECTS an article when its pubDate parses to
// something older than the cutoff. A missing or unparseable date (e.g. a
// track-hub source whose listed_at format turns out not to match) never
// silently drops an otherwise-good article — same "no guess beats a wrong
// guess" spirit the rest of this file already applies, just pointed at
// "don't guess this is stale" instead of "don't guess who said this."
function drfArticleTooOld(pubDate) {
  if (!pubDate) return false;
  const parsed = new Date(pubDate);
  if (Number.isNaN(parsed.getTime())) return false;
  const ageMs = Date.now() - parsed.getTime();
  return ageMs > DRF_BACKFILL_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
}

async function runDrfImport(env) {
  let checked = 0;
  let written = 0;
  try {
    const { items } = await discoverDrfArticleLinks();
    const state = await readNotesTrainersAndJockeys(env);
    const notes = state.notes;
    let addedAny = false;

    for (const item of items) {
      if (checked >= DRF_MAX_ARTICLES_PER_RUN) break;
      const seenKey = drfSeenKvKey(item.link);
      if (await env.STABLE_KV.get(seenKey)) continue;
      if (drfArticleTooOld(item.pubDate)) {
        // Too old to backfill, but still real/already-published — mark
        // seen so this doesn't get re-checked forever as discovery keeps
        // surfacing it (a sitemap/all-news item stays listed for a while
        // after publish).
        await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
        continue;
      }
      checked++;
      try {
        let articleRes;
        try {
          articleRes = await fetch(item.link, {
            headers: { "User-Agent": BROWSER_UA },
            cf: { cacheTtl: 3600, cacheEverything: true },
          });
        } catch (err) {
          continue; // transient fetch hiccup — not marked seen, worth retrying next run
        }
        if (!articleRes.ok) continue;
        const html = await articleRes.text();
        const keywords = extractDrfKeywords(html);
        const sections = extractDrfSections(html, keywords);
        for (const section of sections) {
          // DRF's own extraction only ever yields a bare surname (see
          // extractDrfSections()'s "said"/"wrote" attribution regex) —
          // resolveTrackedTrainer() already handles that via its
          // parts.length < 2 branch, same as every other bare-surname
          // caller in this file. Trainer checked first, jockey only as a
          // fallback — see extractGenericQuoteSections()'s own comment on
          // why that order matters (a name that resolves in BOTH rosters
          // stays a trainer match, not silently flipped).
          let matchedTrainer = resolveTrackedTrainer(section.trainerName, state.trainers);
          let matchedJockey = null;
          if (!matchedTrainer) matchedJockey = resolveTrackedTrainer(section.trainerName, state.jockeys);
          if (!matchedTrainer && !matchedJockey) continue;
          for (const horseName of section.horseNames) {
            const dup = notes.find((n) => (matchedTrainer ? n.trainer === matchedTrainer : n.jockey === matchedJockey) && n.horse === horseName && normalizeLinkForDedup(n.link) === normalizeLinkForDedup(item.link));
            if (dup) continue;
            notes.push({
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              trainer: matchedTrainer || "",
              jockey: matchedJockey || "",
              horse: horseName,
              note: section.text,
              date: item.pubDate ? new Date(item.pubDate).toISOString().slice(0, 10) : "",
              source: item.title,
              link: item.link,
              autoImported: true,
              sentiment: null,
              importedVia: "drf",
              capturedAt: new Date().toISOString(),
            });
            addedAny = true;
            written++;
          }
        }
      } finally {
        await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
      }
    }

    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
      await bumpDataVersion(env);
    }
    return { checked, written };
  } catch (err) {
    console.error("DRF import failed", err.message);
    return { checked, written, error: err.message };
  }
}

// ---------- NYRA News (job #20) ----------
// NYRA's own press releases (nyra.com/{track}/news/) — first-party, not
// third-party coverage like TDN/HRN/DRF. Verified directly: plain
// unauthenticated static HTML (a bare curl with no JS execution already
// returns full article text, unlike DRF's Next.js hydration data), no
// robots.txt restriction, and real substantial trainer quotes in the
// site's "Stakes Advance" articles — a single preview piece can profile
// 3+ horses, each with its own trainer and its own run of quote paragraphs.
// Parameterized by track since 2026-09-18 (originally Saratoga-only) —
// verified the same listing-page markup and article template (same
// "format-text" body container, same <a ...class="block"> listing links)
// serves nyra.com/belmont/news/ identically, so this is one parser for
// every NYRA track, not a Belmont-specific rebuild.
//
// Horse identification is the one real wrinkle here: unlike HRN (inline
// horse links) or DRF (a <meta keywords> tag naming every horse), NYRA's
// prose has neither. What it DOES have, verified against a real article:
// every horse besides the article's lead horse gets introduced as
// "OWNER's HORSE NAME [post N, Jockey]" — nyraNameRunBackward() below
// leans on that bracket as a structural marker, and falls back to
// extractNyraTitleHorse() (the article's own headline reliably leads with
// the horse's name, e.g. "Awesome Czech looks to defend her title...") for
// the lead horse, which never gets its own bracket until well after its
// first quote.
//
// Confirmed real need (2026-09-18): NYRA's news mixes in retirement/legacy
// pieces alongside active-race coverage — e.g. "Diversify returns to his
// New York roots in retirement at Old Friends at Cabin Creek" and a
// "Mineshaft: A Jockey Club Gold Cup win that cemented a championship
// season" retrospective on a horse retired for two decades. Neither is
// about a currently-competing horse, so NYRA_RETIRED_HORSE_SIGNAL_RE below
// skips them — checked against the article title (before even fetching the
// body, in fetchNyraNews()) and again per-paragraph (in
// extractNyraSections(), in case an otherwise-current article has a
// retired-horse aside). Biased toward over-excluding rather than guessing:
// a real current-horse quote sharing a paragraph with one of these phrases
// is an acceptable miss given the explicit ask was "only current horses."
// "stud career"/"to stand at [Farm]" added after a real BloodHorse miss
// (job #24's wider 3-feed pull surfaced stallion-announcement headlines
// like "Sandman Will Start Stud Career in 2027 at Rockridge" and
// "Millionaire Valentine Candy to Stand at Leadem Farm" that the original
// phrase list — built against NYRA content — didn't cover).
// "to/will stand ... at" allows one "in COUNTRY" gap between "stand" and
// "at" — added after job #25 (TDN main feed) turned up a real miss
// against a live title, "Antiquarian to Stand in Japan at Arrow Stud"
// (an international stallion-relocation announcement), which the
// original bare "to stand at"/"will stand at" phrases didn't cover.
// Verified this doesn't introduce a false positive against unrelated
// "stands ... at" racing prose ("Horse Stands a Good Chance at Winning
// the Derby") — the optional gap is anchored to look like "in <country>",
// not any arbitrary phrase.
const NYRA_RETIRED_HORSE_SIGNAL_RE = /\bretir(?:ed|ement|es|ing)\b|\bfinal (?:start|race) of (?:his|her) career\b|\bcareer-ending\b|\bhangs? up\b|\bhung up\b|\bpensioned\b|\bOld Friends\b|\bsanctuary for retired\b|\b(?:standing|stands|enters?) at stud\b|\bstud duty\b|\bstud career\b|\b(?:to|will) stand(?:\s+in\s+\w+)?\s+at\b|\bbreeding career\b|\bbroodmare career\b/i;
const NYRA_NEWS_TRACKS = ["saratoga", "belmont"];
const NYRA_BASE = "https://www.nyra.com";
function nyraNewsListUrl(track) { return `${NYRA_BASE}/${track}/news/`; }

// Strips an owner's possessive prefix off the FRONT of a name run, cutting
// at the LAST possessive marker found — an owner name is itself often
// several comma-joined names ("Delta Squad Racing, HRH Prince Faisal...and
// Cosmo Stables' Baby Vino"), so only the rightmost marker (closest to the
// actual horse name) matters. Checks all four forms: a normal possessive
// ("Stables's "/"Stables’s ") AND a bare plural possessive with no
// trailing s ("Stables' "/"Stables’ ") — confirmed real that NYRA uses
// both depending on whether the owner name already ends in "s".
function stripNyraPossessivePrefix(text) {
  const markers = ["’s ", "'s ", "’ ", "' "];
  let bestIdx = -1, bestLen = 0;
  for (const marker of markers) {
    const idx = text.lastIndexOf(marker);
    if (idx > bestIdx) { bestIdx = idx; bestLen = marker.length; }
  }
  return bestIdx === -1 ? text : text.slice(bestIdx + bestLen).trim();
}

// Confirmed real gap this closes: "Blue Heaven Farm's Kentucky homebred Go
// for Launch saved ground..." — stripNyraPossessivePrefix() only removes
// the owner's name, leaving a breeding descriptor ("Kentucky homebred",
// "New York-bred") sitting between it and the actual horse name, which
// then got filed as part of the horse name itself (a real functional bug,
// not cosmetic — notesForHorse()/findHorseStableNotes() need an EXACT
// horse-name match). ".*bred " is greedy, so it strips through the LAST
// "*bred " in the text, i.e. past the descriptor and up to the horse's own
// name — verified against the live article above.
function stripNyraBreedingDescriptor(text) {
  return text.replace(/^.*bred\s+/i, "");
}

// A headline's leading words ARE the horse's name up until the verb phrase
// — but a real horse name can itself contain lowercase filler words ("Sail
// With the Wind", "And One More Time"), so this can't just stop at the
// first lowercase word. Instead it keeps consuming capitalized words, and
// only keeps going through a lowercase word if the word right after it is
// capitalized again (i.e. the lowercase word is bridging two more name
// words, not starting the headline's verb). Verified against every title
// in a real /saratoga/news/ listing pull (see the job's own commit).
//
// Confirmed real bug (2026-09-18): that bridging rule alone treats ANY
// lowercase word followed by a capitalized one as still-part-of-the-name —
// but a headline verb ("tops", "wins", "returns", "eyes"...) is *also*
// lowercase and *also* followed by a capitalized word (the rest of the
// sentence, e.g. a stakes name or "G1"), so "Forever Young tops G1 Jockey
// Club Gold Cup field..." consumed the entire clause as the "horse name"
// instead of stopping at "Young". NYRA_TITLE_BRIDGE_WORDS narrows bridging
// to the small, closed set of connector words real horse names actually
// use — a verb is never in this list, so it now correctly ends the name.
// "homebred" included specifically for "Blue Heaven Farm's Kentucky
// homebred Go for Launch saved ground..." — without it, the loop stops
// right at "Kentucky" (before stripNyraBreedingDescriptor() ever gets a
// "bred " substring to strip through), losing the actual horse name
// entirely instead of just leaving the descriptor in. Confirmed as a real
// regression risk while narrowing this list, not theoretical.
const NYRA_TITLE_BRIDGE_WORDS = new Set(["the", "a", "an", "of", "in", "and", "or", "for", "de", "la", "el", "homebred"]);
function extractNyraTitleHorse(title) {
  const words = title.split(/\s+/);
  const nameWords = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const isCap = /^[A-Z]/.test(w);
    const bridgesToCap = !isCap && NYRA_TITLE_BRIDGE_WORDS.has(w.toLowerCase()) && i + 1 < words.length && /^[A-Z]/.test(words[i + 1]);
    if (isCap || bridgesToCap) { nameWords.push(w); continue; }
    break;
  }
  // A headline that opens with the owner's possessive name before the horse
  // ("Blue Heaven Farm's Kentucky homebred Go for Launch saved...") passes
  // the same capitalized/bridging test as the owner name itself — strip the
  // owner off, then any breeding descriptor between it and the actual horse
  // name, the same two-step the bracket reader (nyraNameRunBackward()) relies on.
  const guess = stripNyraBreedingDescriptor(stripNyraPossessivePrefix(nameWords.join(" ").trim()));
  if (!guess) return null;
  // Confirmed real bug (2026-09-18, caught in production on the very first
  // real BloodHorse run): a headline that Title-Cases EVERY word, verbs
  // included — not this project's own NYRA-house-style assumption of only
  // proper nouns being capitalized — defeats the capitalization-based logic
  // above entirely, since there's no lowercase word to stop at. A real
  // headline, "War Court Must Catch Maycocks Bay to Take Durham Cup" (two
  // horses either side of "Must Catch"), produced the six-word guess "War
  // Court Must Catch Maycocks Bay" as if it were one horse's name, and got
  // written as a real note before this was caught. Every confirmed-real
  // horse name in this codebase's own examples tops out at 4 words after
  // stripping ("Sail With the Wind") — a guess longer than that is more
  // likely a swallowed verb phrase than a real name, so it's discarded
  // rather than risked.
  if (guess.split(/\s+/).length > 4) return null;
  // A single-word guess that's just a capitalized sentence-starting
  // article ("A $25,000 Claim Pays Off at Keeneland for Owner-Trainer Sam
  // Wilensky" guessed bare "A") is never a real horse name — confirmed
  // real on a live TDN title (job #25). Deliberately a tiny, purely
  // grammatical stoplist (not an attempt to catch every bad guess — see
  // extractGenericQuoteSections()'s own body-cross-check for the broader
  // net) since "A"/"An"/"The" alone can never legitimately be what's
  // left after the capitalized-word-run logic above, regardless of source.
  if (["a", "an", "the"].includes(guess.toLowerCase())) return null;
  // Confirmed real (2026-12-11, BloodHorse): every headline of the form
  // "... Breeders' Cup Classic" breaks at the apostrophe's lowercase "'s" run
  // and produced the "horse" "Cup", "Cup Classic" or "Cup Dirt Mile" — one
  // roundup alone filed 8 quotes about several different horses under it.
  // Same family: "Grade 3 Winner ..." -> "Grade", a jockey's possessive
  // ("Saez's 11 Wins ...") and a bare section label ("Broadcast"). None of
  // these can be what's left of a real horse's name, so they're discarded —
  // the article's quotes are skipped rather than filed under a made-up horse.
  // "Cup ..." only ever comes from a "Breeders' Cup ..." headline; the other
  // words are rejected only when they ARE the whole guess, so a real horse
  // like "Classic Q" still passes.
  if (/^cup\b/i.test(guess)) return null;
  if (/^(grade|group|stakes|classic|derby|oaks|handicap|broadcast|breeders)$/i.test(guess)) return null;
  if (/^[^\s]+['’]s$/.test(guess)) return null;
  return guess;
}

// ---------- NYRA News quote extraction (job #20) ----------
// Rewritten 2026-09-25 after a harness audit (automation/nyra-harness/)
// measured the previous version at 7.8% coverage across four real articles
// — 0 of 33 horse-specific quotes in the Sep 24 Belmont Notes column, with
// 19 quotes filed under the wrong horse overall. Root causes, all fixed
// below: the horse "in frame" only ever came from a "[post N, Jockey]"
// bracket or the listing headline (so Notes columns, whose headline leads
// with a trainer, had no horse at all, and a horse set early stuck through
// every later section); only the literal verb "said" counted as
// attribution; no jockeys; no "he said"/continuation paragraphs; a quote had
// to close in the same paragraph; and only the first 20,000 characters of
// the body were ever read.
//
// Guards kept from before: NYRA_RETIRED_HORSE_SIGNAL_RE (title and
// paragraph level), the "don't guess" speaker rule (a quote is only filed
// when its speaker resolves to a trainer, assistant or jockey the article
// itself identifies — or, failing that, to exactly one tracked trainer by
// surname), and the possessive/breeding-descriptor stripping.

const NYRA_ATTRIBUTION_VERBS = "said|says|added|noted|explained|continued|remarked|offered|recalled|stated|commented|admitted|joked|quipped|told";
const NYRA_QUOTE_SPAN_MAX = 1500;
// How many paragraphs a horse stays "in frame" for unlabeled quotes after it
// was last named — past that, a quote that doesn't name a horse is dropped
// rather than filed under a horse from an earlier topic.
const NYRA_FRAME_MAX_AGE = 4;
// A bare surname NYRA uses for one trainer when several tracked trainers
// share it (tracked list has Brad, Clive and Gail Cox; in NYRA's own copy an
// unintroduced "Cox" is always Brad Cox — confirmed by the user 2026-09-25).
const NYRA_SURNAME_DEFAULTS = { cox: "Brad Cox" };
// Jockeys, so a rider is never mistaken for a trainer (confirmed ask
// 2026-09-25: "Franco is Manuel (Manny) Franco and he's a jockey"). First
// block: every rider in NYRA's own 2026 Saratoga and Belmont meet standings
// (nyra.com/{track}/racing/leaders/, fetched 2026-09-25), in NYRA's
// spelling. Second: other leading North American riders who regularly ship
// in for NYRA stakes. Refresh from those leaders pages now and then.
const NYRA_KNOWN_JOCKEYS = [
  "Manuel Franco", "Flavien Prat", "Jose L. Ortiz", "Ricardo Santana, Jr.", "Irad Ortiz, Jr.", "Junior Alvarado", "John R. Velazquez",
  "Tyler Gaffalione", "Kendrick Carmouche", "Dylan Davis", "Luis Saez", "Jose Lezcano", "Javier Castellano", "Jaime Rodriguez",
  "Christopher Elliott", "Edgard J. Zayas", "Katie Davis", "Joel Rosario", "Paco Lopez", "Graham Watters", "Jamie Bargary",
  "Silvestre Gonzalez", "Jose E. Morelos", "Reylu Gutierrez", "Sheldon Russell", "Pietro Moran", "Jomar Torres", "Heman K. Harkie",
  "Nazario Alvarado", "Camila Hargrove", "Samuel Marin", "Ryusei Sakai", "Antonio Fresu",
  "Umberto Rispoli", "Juan Hernandez", "Florent Geroux", "Brian Hernandez, Jr.", "Mike Smith", "Frankie Dettori", "Tiago Pereira",
  "Hector Berrios", "Ramon Vazquez", "Gerardo Corrales", "Cristian Torres", "Julien Leparoux", "Edwin Maldonado", "Antonio Gallardo",
  "Adam Beschizza", "Declan Cannon", "Axel Concepcion", "Jareth Loveberry", "Sonny Leon", "Martin Garcia", "Kazushi Kimura",
  "Hector Diaz, Jr.", "Emisael Jaramillo", "Edgar Morales", "Samy Camacho", "Trevor McCarthy", "Jevian Toledo", "Xavier Perez",
  "Drayden Van Dyke", "Abel Cedillo", "Armando Ayuso", "Corey Lanerie", "Sophie Doyle", "Rafael Bejarano", "Joe Bravo",
];
// nyraKey() is hot here (every name match in every paragraph) and pure,
// so memoize it; cleared if it ever grows large in a long-lived isolate.
const nyraKeyCache = new Map();
function nyraKey(name) {
  let k = nyraKeyCache.get(name);
  if (k === undefined) { if (nyraKeyCache.size > 5000) nyraKeyCache.clear(); k = lastNameKey(name); nyraKeyCache.set(name, k); }
  return k;
}
let nyraJockeyIndex = null; // surname key -> known jockeys, built once
function nyraJockeysBySurname(key) {
  if (!nyraJockeyIndex) {
    nyraJockeyIndex = new Map();
    for (const j of NYRA_KNOWN_JOCKEYS) { const k = nyraKey(j); nyraJockeyIndex.set(k, [...(nyraJockeyIndex.get(k) || []), j]); }
  }
  return nyraJockeyIndex.get(key) || [];
}

// Cheap pre-check: does this text name any known jockey's surname at all?
let nyraJockeySurnameReCache = null;
function nyraJockeySurnameRe() {
  if (!nyraJockeySurnameReCache) {
    const surnames = [...new Set(NYRA_KNOWN_JOCKEYS.map((j) => j.replace(/,?\s+(?:Jr|Sr)\.?$/, "").split(/\s+/).pop()))];
    nyraJockeySurnameReCache = new RegExp(`\\b(?:${surnames.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`);
  }
  return nyraJockeySurnameReCache;
}

// Nickname <-> formal first name, for matching a jockey as NYRA's copy
// writes him ("Manny Franco") against the list ("Manuel Franco").
const NYRA_JOCKEY_NICKNAMES = { manny: "manuel", johnny: "john", joe: "jose", joey: "jose", eddie: "edgard", chris: "christopher", mike: "michael" };
const nyraFirstKey = (name) => { const f = stripDiacritics(name.trim().split(/\s+/)[0]).toLowerCase().replace(/\.$/, ""); return NYRA_JOCKEY_NICKNAMES[f] || f; };
// The known jockey `name` refers to: same surname, and the same first name
// (nickname-aware) — or no first name given and exactly one known jockey
// with that surname. Null otherwise.
function nyraKnownJockey(name, extra = []) {
  const key = nyraKey(name);
  const cands = [...new Set([...nyraJockeysBySurname(key), ...extra.filter((j) => nyraKey(j) === key)])];
  if (!cands.length) return null;
  if (name.trim().split(/\s+/).length < 2 || /^(?:Jr|Sr)\.?$/.test(name.trim().split(/\s+/)[1] || "")) return cands.length === 1 ? cands[0] : null;
  const hit = cands.filter((j) => nyraFirstKey(j) === nyraFirstKey(name));
  return hit.length === 1 ? hit[0] : null;
}

const NYRA_NAME = "[A-Z][A-Za-z’'-]+(?:\\s+[A-Z][A-Za-z’'-]+){0,2}";
const NYRA_SUFFIX = "(?:,?\\s+(?:Jr|Sr)\\.?|\\s+(?:II|III|IV)\\b)?";
const nyraFullNameRe = new RegExp(`\\b(${NYRA_NAME}${NYRA_SUFFIX})`, "g");
// Column/date headlines that lead with capitalized words but never a horse.
const NYRA_COLUMN_MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec";
const NYRA_COLUMN_TITLE_RE = new RegExp(`\\b(?:Notes|Notebook|Stakes Advance|Stakes Recap|Barn Notes|Backstretch|${NYRA_COLUMN_MONTHS})\\b`, "i");
// Capitalized words that can lead a sentence or clause but are never part
// of a horse name found by the scanners below.
const NYRA_NOT_HORSE_WORDS = new Set([
  "the", "a", "an", "he", "she", "his", "her", "they", "it", "this", "that", "trainer", "jockey", "owner", "now", "last", "on", "in", "at", "for",
  "grade", "group", "listed", "stakes", "handicap", "derby", "oaks", "cup", "mile", "classic", "sprint", "turf", "futurity", "belmont", "saratoga",
  "aqueduct", "keeneland", "spa", "park", "race", "course", "breeders", "saturday", "sunday", "monday", "tuesday", "wednesday", "thursday", "friday",
  "hall", "eclipse", "award", "nyra", "new", "york", "kentucky", "general", "additional", "bred", "sire", "dam",
  "when", "while", "after", "before", "as", "if", "with", "also", "both", "so", "but", "and", "or", "of", "from", "his", "then",
  "yet", "still", "however", "meanwhile", "later", "early", "one", "two", "three", "each", "every", "all", "many", "some", "other", "others",
  "another", "there", "here", "today", "yesterday", "tomorrow", "it’s", "it's", "inc", "inc.", "jr.", "sr.", "jr", "sr", "mr.", "mrs.", "dr.",
  "i", "can",
]);
const NYRA_PLACE_OR_RACE_RE = /\b(?:Park|Course|Downs|Racetrack|Racing Association|Stakes|Handicap|Derby|Oaks|Cup|Mile|Classic|Futurity|Sale|Grade|Group|Beyer|Juvenile|Championship|Showcase|Invitational|Turf Sprint|Turf Classic|Bowl|Big A|Spa|Award|Eclipse|Day|Works|Stable|Stables|Farm|Racing|Thoroughbreds)\b/;

// A capitalized name run, allowing the small set of lowercase connector
// words real horse names use ("Ignite the Light", "Sounds Like a Plan") —
// same NYRA_TITLE_BRIDGE_WORDS rule extractNyraTitleHorse() uses.
function nyraNameRunForward(words, i) {
  const out = [];
  for (; i < words.length; i++) {
    const initial = /^[A-Z]\.$/.test(words[i]); // "U. S. S. Valor"
    const w = initial ? words[i] : words[i].replace(/[,.;:!?)\]]+$/, "");
    const endsClause = w !== words[i];
    if (/^[A-Z0-9]/.test(w) && !/^\d/.test(w)) { out.push(w); if (endsClause) break; continue; }
    if (NYRA_TITLE_BRIDGE_WORDS.has(w.toLowerCase()) && w.toLowerCase() !== "homebred" && out.length && i + 1 < words.length && /^[A-Z]/.test(words[i + 1])) { out.push(w); continue; }
    break;
  }
  return out.join(" ");
}
// Same, reading backwards from the word before index `end` (used for the
// "HORSE [post N" bracket). Stops at an owner possessive ("Stables’"),
// a breeding descriptor ("New York-breds", "homebred") or any other
// lowercase word, so a whole clause can't bleed into the name.
function nyraNameRunBackward(words, end) {
  const out = [];
  for (let i = end - 1; i >= 0; i--) {
    const w = words[i].replace(/[,;:]+$/, "");
    if (w !== words[i] && out.length) break;
    if (/\]$/.test(w)) break; // end of the previous "[post N, Jockey]" in a list
    if (/(?:’s|'s|’|')$/.test(w) || /bred?s?$/i.test(w)) break;
    if (/^[A-Z]/.test(w)) { out.unshift(w); continue; }
    if (NYRA_TITLE_BRIDGE_WORDS.has(w.toLowerCase()) && out.length && i > 0 && /^[A-Z]/.test(words[i - 1]) && !/(?:’s|'s)$/.test(words[i - 1])) { out.unshift(w); continue; }
    break;
  }
  while (out.length && NYRA_TITLE_BRIDGE_WORDS.has(out[0].toLowerCase())) out.shift();
  return out.join(" ");
}
function nyraCleanHorse(name) {
  if (!name) return null;
  let n = stripNyraBreedingDescriptor(name).trim();
  // Sentence-ending punctuation, but not an initial ("U. S. S. Valor" ends in a word anyway).
  n = n.replace(/([A-Za-z]{2,})[.,;:!?]+$/, "$1");
  if (!n || n.split(/\s+/).length > 5) return null;
  const w = n.split(/\s+/);
  const leadingArticle = /^(?:A|An|The)$/.test(w[0]) && w.length >= 2 && /^[A-Z]/.test(w[1]);
  if (!leadingArticle && NYRA_NOT_HORSE_WORDS.has(w[0].toLowerCase())) return null;
  if (w.slice(1).some((x) => new RegExp(`^(?:${NYRA_COLUMN_MONTHS})$`).test(x))) return null;
  if (NYRA_PLACE_OR_RACE_RE.test(n)) return null;
  return n;
}
// Headline/subheading horse guess, rejecting column and date titles
// ("Belmont Park Notes", "Saratoga Race Course Notes September 6, 2026").
function nyraTitleHorseGuess(title) {
  if (!title || NYRA_COLUMN_TITLE_RE.test(title.split(/\s+/).slice(0, 6).join(" "))) return null;
  return extractNyraTitleHorse(title);
}

// Normalized copy for matching: curly apostrophes -> straight, so "Howard’s
// Hope" in prose matches "Howard's Hope" inside a quote.
const nyraNorm = (s) => s.replace(/[’‘]/g, "'");

// Step 1 — who is in this article, and in what role. Scans every block
// (headings included: Notes columns often introduce a trainer only in a
// section's subheading, e.g. "Dual Eclipse Award-winning trainer Brad Cox
// on Sunday confirmed..."). Returns lastNameKey -> { name, role, head }.
function nyraPeopleInArticle(texts, trackedJockeys) {
  const found = {}; // key -> { names:Set, roles:Set, head, explicitTrainer }
  const add = (rawName, role, head, explicit) => {
    // Drop leading filler and any owner possessive in front of the name
    // ("the Lows’ Pletcher-trained" -> "Pletcher"; "Neil Howard’s" -> "Neil Howard").
    let name = rawName.replace(/^(?:The|Now|Dual|Eclipse|Award-winning|Award-winner|Trainer|Jockey)\s+/, "").trim();
    name = name.replace(/^(?:\S+(?:’s|'s|’|')\s+)+/, "").replace(/(?:’s|'s|’|')$/, "").trim();
    if (!name || /^(?:He|She|They|It)$/.test(name)) return;
    if (/\b(?:Racing|Stables?|Farms?|Thoroughbreds|Museum|Association|LLC|Inc|Partners|Bloodstock|Stud|Ranch|Club|Park|Course)\b/.test(name)) return;
    const key = nyraKey(name);
    if (!key || NYRA_NOT_HORSE_WORDS.has(key) && !["rice", "cox"].includes(key)) return;
    const e = found[key] || (found[key] = { names: new Set(), roles: new Set(), head: null, explicitTrainer: false, rolesByName: {} });
    e.names.add(name);
    e.roles.add(role);
    (e.rolesByName[name] || (e.rolesByName[name] = new Set())).add(role);
    if (head) e.head = head;
    if (explicit) e.explicitTrainer = true;
  };
  const N = NYRA_NAME, S = NYRA_SUFFIX;
  const patterns = [
    // Filler between "Trained by" and the name is lowercase/accolade words
    // only — never another name ("Trained by Linda Rice and piloted by
    // Ricardo Santana, Jr." must not make Santana the trainer).
    ["trainer", new RegExp(`Trained by\\s+(?:(?:[a-z][\\w-]*|Eclipse|Award-winner|Award-winning)\\s+){0,6}?(${N}${S})(?=[,.]|\\s+(?:for|and)\\b)`, "g")],
    ["jockey", new RegExp(`\\b(?:piloted|ridden) by\\s+(${N}${S})`, "g")],
    ["trainer", new RegExp(`\\b[Tt]rainer\\s+(${N}${S})`, "g"), true],
    ["trainer", new RegExp(`(${N}${S}),\\s+(?:the\\s+)?trainer of\\b`, "g")],
    ["trainer", new RegExp(`(${N})-trained\\b`, "g")],
    ["trainer", new RegExp(`(${N})\\s+trainee\\b`, "g")],
    ["trainer", new RegExp(`\\b(${N}${S})\\s+(?:also\\s+)?(?:sent out|sends out|saddled|saddles|will saddle|will send out)\\b`, "g")],
    ["trainer", new RegExp(`\\btrained and owned by\\s+(${N})`, "g")],
    ["jockey", new RegExp(`\\[post\\s+\\d+(?:-of-\\d+)?,\\s*(${N}${S})\\s*[,\\]]`, "g")],
    ["jockey", new RegExp(`\\b(?:[Jj]ockey|[Rr]ider|pilot),?\\s+(${N}${S})`, "g")],
    ["jockey", new RegExp(`\\b(?:ridden by|in rein to|under)\\s+(${N}${S})`, "g")],
    ["jockey", new RegExp(`\\bwith\\s+(${N}${S})\\s+(?:up|named to ride)\\b`, "g")],
    ["jockey", new RegExp(`(${N}${S}),?\\s+(?:who rode|aboard|was patient aboard)\\b`, "g")],
    ["jockey", new RegExp(`(${N}${S})\\s+(?:has the call|retains the mount|has the mount|named to ride|picks up the mount)\\b`, "g")],
    ["other", new RegExp(`(${N}${S}),\\s+(?:the\\s+)?(?:racing manager|owner|co-owner|breeder|president|CEO|managing partner|bloodstock agent|agent)\\b`, "g")],
    ["other", new RegExp(`\\b(?:racing manager|co-owner|owner|breeder|agent|sales manager|stallion manager|manager)\\s+(${N}${S})`, "g")],
    ["other", new RegExp(`\\b(?:owned|co-owned|bred|campaigned) by\\s+(${N}${S})`, "g")],
  ];
  for (const raw of texts) {
    // Accolades wedge between a trigger word and the name ("Trained by Hall
    // of Famer Steve Asmussen", "under Hall of Famer John Velazquez").
    const t = nyraMaskQuotes(raw).replace(/\bHall of Fam(?:er|e)\s+/g, "");
    for (const [role, re, explicit] of patterns) for (const m of t.matchAll(re)) add(m[1], role, null, explicit);
    // "Scott Blasi, assistant trainer to Asmussen" — quotes get filed under
    // the head trainer (confirmed ask 2026-09-25), so remember who that is.
    for (const m of t.matchAll(new RegExp(`(${N}),\\s+(?:[a-z]+\\s+and\\s+)?(?:an?\\s+)?assistant(?:\\s+trainer)?\\s+(?:to|for)\\s+(${N}${S})`, "g"))) add(m[1], "assistant", m[2]);
    for (const m of t.matchAll(new RegExp(`\\bassistant(?:\\s+trainer)?\\s+(${N})(?:\\s+(?:to|for)\\s+(${N}${S}))?`, "g"))) add(m[1], "assistant", m[2]);
    for (const j of trackedJockeys || []) if (t.includes(j)) add(j, "jockey");
    // Any known jockey named in full ("Manny Franco", "Jose Ortiz").
    if (nyraJockeySurnameRe().test(t)) for (const m of t.matchAll(nyraFullNameRe)) { const kj = nyraKnownJockey(m[1], trackedJockeys); if (kj && m[1].split(/\s+/).length >= 2) add(m[1], "jockey"); }
  }
  const people = {};
  for (const [key, e] of Object.entries(found)) {
    // Longest spelling wins ("Rick Dutrow, Jr." over "Dutrow"). Two
    // different first names on one surname in the same article (Jose vs.
    // Irad Ortiz) makes a bare-surname attribution ambiguous — no guess.
    const names = [...e.names].sort((a, b) => b.length - a.length);
    const full = names.filter((n) => !names.some((o) => o !== n && o.endsWith(` ${n}`)));
    const firsts = new Set(full.filter((n) => n.split(/\s+/).length > 1).map((n) => firstNameKey(n)));
    // A known jockey is a jockey unless the article explicitly calls him a
    // trainer ("trainer X"); otherwise trainer evidence wins over jockey.
    const knownJockey = names.some((n) => nyraKnownJockey(n, trackedJockeys));
    const role = knownJockey && !e.explicitTrainer ? "jockey"
      : e.roles.has("trainer") ? "trainer" : e.roles.has("jockey") ? "jockey" : e.roles.has("assistant") ? "assistant" : "other";
    // With two people on one surname (Rick, Blake and Tony Dutrow), each
    // full name keeps its own role.
    const pick = (roles) => (roles.has("trainer") ? "trainer" : roles.has("jockey") ? "jockey" : roles.has("assistant") ? "assistant" : "other");
    const roleOf = {};
    for (const n of full) roleOf[n] = nyraKnownJockey(n, trackedJockeys) && !e.explicitTrainer ? "jockey" : pick(e.rolesByName[n] || new Set());
    people[key] = { name: names[0], role, head: e.head, ambiguous: firsts.size > 1, fullNames: full, roleOf };
  }
  return people;
}

// Name-run building blocks and the registry's regexes, compiled once per
// isolate rather than once per paragraph (the per-paragraph compile was
// most of this job's CPU time on the free plan's ~10 ms budget).
const NYRA_TOK = "(?:[A-Z]\\.|[A-Z][\\w’'-]*|[a-z][’'][A-Z][\\w’'-]*)";
const NYRA_RUN = `((?:${NYRA_TOK}\\s+(?:(?:the|a|an|of|in|and|for|de|la|on|at|like)\\s+)?){0,4}${NYRA_TOK})`;
const NYRA_SIRE_NEXT = /^\s+(?:colt|filly|gelding|mare|ridgling|horse|son|daughter|bay|chestnut|gray|grey|roan|dark|black|homebred|juvenile|sophomore)\b/;
const NYRA_H = (() => {
  const RUN = NYRA_RUN;
  return {
    aboard: new RegExp(`\\baboard\\s+(?:the\\s+(?:[a-z0-9-]+\\s+){0,4})?${RUN}`, "g"),
    sexAge: new RegExp(`\\b(?:colt|filly|gelding|ridgling|\\d-year-old|juvenile|sophomore|stablemate|stable-mate)\\s+${RUN}`, "g"),
    pedigree: new RegExp(`(?:^|[.!?;]\\s+|,\\s+)${RUN},\\s+(?:also\\s+)?an?\\s+(?:[^,.]{0,40}?\\b)?(?:\\d-year-old|son|daughter|colt|filly|gelding|mare|half-brother|half-sister|full brother|full sister|homebred|[A-Za-z-]+-bred|purchase|graduate|earner)\\b`, "g"),
    byOutOf: new RegExp(`(?:^|[.!?;]\\s+|,\\s+)${RUN}\\s+(?:is|was)\\s+(?:by|out of)\\b`, "g"),
    yearBracket: new RegExp(`${RUN}\\s+\\[(?:[^\\]]*\\b)?(?:19|20)\\d\\d\\b[^\\]]*\\]`, "g"),
    wonBy: new RegExp(`\\bwon by\\s+(?:[a-z-]+\\s+){0,3}${RUN}\\s+(?:under|for|in|by|over)\\b`, "g"),
    sentOut: new RegExp(`\\b(?:sending out|sent out|sends out|saddled|saddles|will saddle)\\s+(?:[a-z0-9$,-]+\\s+){0,3}${RUN}`, "g"),
    point: new RegExp(`\\b(?:point|points|pointed|pointing)\\s+${RUN}\\s+(?:to|toward|for)\\b`, "g"),
    possessive: /((?:[A-Z][\w.-]*,?\s+(?:and\s+)?){1,6}[A-Z][\w.-]*)(?:’s|'s|’|')\s+/g,
    appositive: new RegExp(`(?:^|[.!?]\\s+|,\\s+)${RUN},\\s+(?:also\\s+)?(?:who|which|the|by|with)\\b`, "g"),
    saidAbout: new RegExp(`\\bsaid\\s+(?:the\\s+(?:[\\w’'-]+\\s+){0,4}?)?${RUN},\\s+(?:who|which|a|an)\\b`, "g"),
    subject: new RegExp(`(?:^|[.!?]\\s+|,\\s+)${RUN}\\s+(?:is one of|will exit|will make|will look|returned|finished|exited|enters|has won|has made|captured|improved|landed|was carried|received)\\b`, "g"),
    withIn: new RegExp(`\\b(?:with|has)\\s+${RUN}\\s+(?:in|to|for|entered|pointed|set)\\b`, "g"),
    listItem: new RegExp(`(?:,|\\band)\\s+${RUN}\\s+in\\s+the\\b`, "g"),
    contender: new RegExp(`\\b(?:contender|entrant|runner|starter|representative)s?\\b[^.]{0,40}?\\bin\\s+${RUN}[.,;]`, "g"),
  };
})();
const nyraEsc = (x) => nyraNorm(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Known-horse lexicon regex, compiled once per name list (see
// nyraHorsesInArticle()). Matches the prose spelling with either apostrophe.
const nyraLexiconCache = new WeakMap();
// minOneWordCount: how many stored notes a one-word name needs before it's
// trusted (default 2 — a single stray note, e.g. an owner once filed as a
// horse, isn't enough for the NYRA News extractor's own horse-discovery
// use). The manual-paste horse-guess feature passes 1 instead — confirmed
// real miss 2026-11-02: "Pentathlon" and "Shockletz" are each real, already-
// known one-word horse names with exactly one note on file (quotes added
// earlier that same day), so the default 2+ threshold silently excluded
// them from the lexicon and the horse field never got guessed despite the
// name being right there in the text. A wrong one-word guess is still only
// a false positive the human corrects before saving, same bar every other
// guess in this app already accepts.
function nyraLexiconRe(names, minOneWordCount = 2) {
  // Cache is keyed purely on the names array's identity, not this
  // parameter — only safe because every real caller always passes its own
  // fresh array with its own fixed threshold. Skip the cache entirely for a
  // non-default threshold instead of risking a stale cross-caller hit.
  let c = minOneWordCount === 2 ? nyraLexiconCache.get(names) : null;
  if (!c) {
    const count = new Map();
    for (const n of names) count.set(n, (count.get(n) || 0) + 1);
    const ok = [...count.keys()].filter((h) => {
      const w = h.trim().split(/\s+/);
      if (!/^[A-Z0-9]/.test(h)) return false;
      // A real (if unfortunately-named) horse whose EVERY word is also a
      // common word ("I Can") reads as an ordinary sentence fragment
      // ("...I can never understand...") in free prose — confirmed real
      // false match 2026-11-02 in a manually pasted email. One-word names
      // already got this scrutiny; applying it regardless of word count
      // catches a short multi-word name made entirely of common words too,
      // without touching a legitimate multi-word name that mixes in even
      // one distinctive word ("I Can See That" keeps "see"/"that" — only
      // "that" is common, so it still passes).
      if (w.every((word) => NYRA_NOT_HORSE_WORDS.has(word.toLowerCase()))) return false;
      // One-word names: 5+ letters, not a common capitalized word, and seen
      // on enough stored notes to trust (caller-controlled — see
      // minOneWordCount's own comment).
      if (w.length === 1) return h.length >= 5 && count.get(h) >= minOneWordCount && !NYRA_NOT_HORSE_WORDS.has(h.toLowerCase()) && !NYRA_PLACE_OR_RACE_RE.test(h);
      return !NYRA_PLACE_OR_RACE_RE.test(h);
    }).sort((a, b) => b.length - a.length);
    // Keyed lowercase (not just apostrophe-normalized) and matched
    // case-insensitively ("i" flag, added 2026-11-02) — confirmed real
    // miss: a manually pasted article can name a horse in ALL CAPS (e.g. a
    // bullet-list summary email's own house style, "* PENTATHLON (Forty
    // Niner, G3, won): ..."), which a case-sensitive match against the
    // Title Case spelling stored on every note would silently never find.
    const byNorm = new Map(ok.map((h) => [nyraNorm(h).toLowerCase(), h]));
    const pat = ok.map((h) => nyraNorm(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "['’]"));
    c = { re: pat.length ? new RegExp(`(?<![A-Za-z’'])(?:${pat.join("|")})(?![A-Za-z])`, "gi") : /$^/g, byNorm };
    if (minOneWordCount === 2) nyraLexiconCache.set(names, c);
  }
  return c;
}

// Step 2 — which horses are in this article. Returns names in their prose
// spelling. Two tiers: STRONG patterns (brackets, "-trained", "aboard",
// "colt NAME", pedigree lines like "NAME, a 4-year-old..." / "NAME is out
// of...", subheading leads) are trusted outright; WEAK ones (plain
// appositives, "NAME finished...", bare possessives) only count when the
// name comes up in 2+ paragraphs and doesn't look like a person or a race.
// A person's name can never be registered as a horse.
function nyraHorsesInArticle(blocks, people, extraKnown, why, tracked = {}) {
  const trackedKeys = new Set([...(tracked.trainers || []), ...(tracked.jockeys || []), ...NYRA_KNOWN_JOCKEYS].map((n) => nyraKey(n)));
  const personKeys = new Set([...Object.keys(people), ...trackedKeys]);
  // Every paragraph's narrative (quotes blanked), normalized, joined once so
  // each per-candidate check is one regex pass instead of one per paragraph.
  const SEP = "\n\u0000\n";
  const narr = blocks.map((b) => nyraNorm(nyraMaskQuotes(b.text)));
  const narrAll = narr.join(SEP);
  const full = blocks.map((b) => nyraNorm(b.text));
  const personCache = new Map();
  // `trusted`: the name came from a pattern that can only be a horse (a
  // "[post N, Jockey]" bracket) or the stored notes already file it as a
  // horse — then a tracked trainer who happens to share the last word
  // ("Doc Sullivan") doesn't make it a person; only this article's own
  // people and the "N wins" test still do.
  const personLike = (h, trusted) => {
    const ck = `${trusted ? 1 : 0}|${h}`;
    if (personCache.has(ck)) return personCache.get(ck);
    const w = h.split(/\s+/);
    const halves = h.split(" and ");
    const r = /\b(?:Jr|Sr|Inc|Ltd)\.?$/.test(h)
      || (w.length <= 3 && (trusted ? !!people[nyraKey(h)] && Object.values(people).some((p) => p.name === h || p.name.endsWith(` ${h}`)) : personKeys.has(nyraKey(h))))
      || new RegExp(`(?<![A-Za-z])${nyraEsc(h)}(?![A-Za-z])[^.\\n]{0,40}?\\b\\d+ wins\\b`).test(narrAll)
      || (halves.length === 2 && halves.every((x) => x.split(/\s+/).length >= 2)); // "Jay Graham and David Baggett"
    personCache.set(ck, r);
    return r;
  };
  // A name right after "Listed", "G1", "Grade 3", "$200,000" or "$1 million"
  // is a race ("$200,000 Seeking the Ante", "Listed P.G. Johnson").
  const raceLike = (h) => new RegExp(`(?:\\bListed|\\bG\\d|\\bGr(?:ade|oup) \\d|\\$[\\d,.]+(?: million)?|-furlong|\\bfurlong|-mile|\\bmile) ${nyraEsc(h)}(?![A-Za-z])`).test(narrAll);
  const blockCount = (h) => { const re = new RegExp(`(?<![A-Za-z])${nyraEsc(h)}(?![A-Za-z])`); return full.filter((t) => re.test(t)).length; };
  const strong = new Map(), weak = new Map();
  let rule = "";
  const add = (raw, isStrong, trusted = false) => {
    let h = nyraCleanHorse(raw);
    if (!h) return;
    // "for trainer Riley Mott and Fire Marshal [post 8" — cut at a person.
    if (/ and /.test(h)) { const parts = h.split(" and "); if (parts.slice(0, -1).some((x) => personKeys.has(nyraKey(x)))) h = nyraCleanHorse(parts[parts.length - 1]); }
    if (!h || /(?:’s|'s|’|')$/.test(h)) return;
    // One spelling per horse ("Howard’s Hope" vs "Howard's Hope"): reuse
    // whichever was registered first.
    const same = [...strong.keys(), ...weak.keys()].find((x) => x !== h && nyraNorm(x) === nyraNorm(h));
    if (same) h = same;
    const m = isStrong ? strong : weak;
    if (m.has(h) || personLike(h, trusted)) return;
    m.set(h, `${rule}: ${String(raw).slice(0, 60)}`);
  };
  const R = NYRA_H;
  for (const b of blocks) {
    // Only narrative text registers horses; a word inside a quote ("PPs",
    // "Obviously", "There") never does.
    const t = nyraMaskQuotes(b.text);
    const words = t.split(/\s+/);
    rule = "bracket"; // "HORSE [post N, Jockey]"
    if (t.includes("[post")) words.forEach((w, i) => { if (/^\[post$/i.test(w)) add(nyraNameRunBackward(words, i), true, true); });
    rule = "trained"; // "NAME-trained [descriptor] HORSE"
    if (t.includes("-trained")) words.forEach((w, i) => {
      if (!/-trained$/.test(w)) return;
      let j = i + 1;
      while (j < words.length && (/^[a-z$\d]/.test(words[j]) || /^(?:Grade|Group|Listed|G\d)$/.test(words[j]) || /\d/.test(words[j]))) j++;
      add(nyraNameRunForward(words, j), true);
    });
    rule = "aboard"; // "aboard Leading Change", "aboard the mutuel second choice Renegade"
    if (t.includes("aboard")) for (const m of t.matchAll(R.aboard)) add(m[1], true);
    rule = "sex/age"; // "the Solomini colt Professor Plum", "the 2-year-old Raise the Roof"
    // Not "mare X" (almost always a dam: "out of the First Defence mare
    // Amber Isle"), and not "the 6-year-old War Dancer gelding" (a sire:
    // the run is followed by a sex/colour word).
    for (const m of t.matchAll(R.sexAge)) {
      if (NYRA_SIRE_NEXT.test(t.slice(m.index + m[0].length))) continue;
      add(m[1], true);
    }
    rule = "pedigree"; // "Evershed, a $369,665 purchase", "Awesome Czech, also a New York-homebred", "Howard’s Hope is out of"
    for (const m of t.matchAll(R.pedigree)) add(m[1], true);
    if (/\b(?:is|was) (?:by|out of)\b/.test(t)) for (const m of t.matchAll(R.byOutOf)) add(m[1], true);
    rule = "year bracket"; // "Flat Out [2012]", "Olympiad [2022, at Saratoga]"
    if (/\[[^\]]*\b(?:19|20)\d\d/.test(t)) for (const m of t.matchAll(R.yearBracket)) add(m[1], true);
    rule = "won by"; // "won by international star Forever Young under regular pilot..."
    if (t.includes("won by")) for (const m of t.matchAll(R.wonBy)) add(m[1], true);
    rule = "trainer action"; // "sending out Life’s Dynamic", "saddled X", "point Raise the Roof to"
    if (/\b(?:sen(?:d|ds|ding|t) out|saddle)/.test(t)) for (const m of t.matchAll(R.sentOut)) for (const part of m[1].split(/ and (?=[A-Z])/)) add(part, true);
    if (/\bpoint/.test(t)) for (const m of t.matchAll(R.point)) add(m[1], true);
    rule = "possessive"; // "Jay Em Ess Stable’s Ignite the Light", "Haymarket Farm’s Kentucky homebred Low Country Magic"
    for (const m of t.matchAll(R.possessive)) {
      if (/\b(?:Park|Course|Downs|Racetrack|Association|Stakes|Cup|Belmont|Saratoga|Aqueduct|Keeneland|Spa|NYRA)$/.test(m[1])) continue;
      if (/(?:^|\s)(?:of|by|to)\s*$/.test(t.slice(Math.max(0, m.index - 4), m.index))) continue; // "son of Liam’s Map"
      const rest = t.slice(m.index + m[0].length, m.index + m[0].length + 200).split(/\s+/);
      let j = 0;
      while (j < rest.length && j < 6 && (/^[a-z$\d]/.test(rest[j]) || /^(?:New|York|Kentucky|Florida|Maryland|Virginia|Ohio|California|Irish|French|English|British)$/.test(rest[j]) || /bred$/i.test(rest[j]))) j++;
      const skipped = rest.slice(0, j).join(" ");
      if (j && !/bred$|homebred|popular|lightly-raced|earner|named|\d/i.test(skipped)) continue; // only skip real descriptors
      if (/\$/.test(skipped) && !/earner|purchase|yearling/.test(skipped)) continue; // "Friday’s $200,000 Seeking the Ante" is a race
      const org = /\b(?:Stables?|Farms?|Racing|Thoroughbreds|LLC|Partners|Stud|Ranch|Bloodstock|Holdings)$/.test(m[1]);
      add(nyraNameRunForward(rest, j), org || /bred|homebred/i.test(skipped));
    }
    rule = "appositive"; // "A Little At First, who is dual stakes-placed"
    for (const m of t.matchAll(R.appositive)) add(m[1], false);
    // Reported speech about a horse: "Franco said Bold Leadership, who
    // missed by a nose...", "Lezcano said the Robbie Medina-trained maiden
    // Mel Went Home, a nose runner-up..."
    if (t.includes("said")) for (const m of t.matchAll(R.saidAbout)) add(m[1], false);
    rule = "subject";
    for (const m of t.matchAll(R.subject)) add(m[1], false);
    rule = "with/in"; // "with Evershed in the Grade 2...", "a contender ... in Sounds Like a Plan."
    for (const m of t.matchAll(R.withIn)) {
      add(m[1], false);
      // ...and the rest of that list: "with Fully Subscribed in the Personal
      // Ensign, Ways and Means in the Resorts World Casino Ballerina, ..."
      const sentence = t.slice(m.index).split(/(?<=[.!?])\s/)[0];
      for (const li of sentence.matchAll(R.listItem)) add(li[1], false);
    }
    if (/\b(?:contender|entrant|runner|starter|representative)/.test(t)) for (const m of t.matchAll(R.contender)) add(m[1], false);
    rule = "heading"; // each ";"-clause of a subheading can lead with a horse
    if (b.heading) for (const clause of t.split(/;\s*/)) { const g = nyraTitleHorseGuess(clause); if (g) add(g, true); }
  }
  rule = "extra/title";
  for (const h of extraKnown || []) add(h, true);
  // Horses the stored notes already know, when named (capitalized, exact) in
  // this article's narrative: "...winner Golden Tempo raced as far as 16
  // lengths behind..." matches no structural pattern above, but it's
  // certainly a horse. One-word names need 5+ letters and not be a common
  // capitalized word, so "Hymn"/"Map"-style names can't match stray prose.
  rule = "known horse";
  if (tracked.knownHorseNames && tracked.knownHorseNames.length) {
    const lex = nyraLexiconRe(tracked.knownHorseNames);
    const joined = blocks.map((b) => nyraMaskQuotes(b.text)).join("\n");
    for (const m of joined.matchAll(lex.re)) {
      const after = joined.slice(m.index + m[0].length, m.index + m[0].length + 16);
      if (/^\s+(?:Thoroughbreds|Stables?|Farms?|Racing|colt|filly|gelding|mare|son|daughter|bay|chestnut|gray|grey|roan)\b/.test(after)) continue;
      // A one-word name glued to another capitalized word is part of a
      // longer proper noun ("Finger Lakes"), not the horse.
      if (!/\s/.test(m[0]) && (/^\s+[A-Z]/.test(after) || /[A-Z][\w’'-]*\s+$/.test(joined.slice(Math.max(0, m.index - 20), m.index)))) continue;
      if (lex.byNorm.has(nyraNorm(m[0]).toLowerCase())) add(m[0], true, true); // the article's own spelling
    }
  }
  const accepted = new Map(strong);
  for (const [h, w] of weak) if (!accepted.has(h) && blockCount(h) >= 2) accepted.set(h, `${w} (weak, confirmed by 2+ paragraphs)`);
  for (const h of [...accepted.keys()]) if (raceLike(h)) accepted.delete(h);
  // "Corner" out of "the hard-trying runner-up Harper’s Corner": a lone
  // possessive word (not an owner like "Repole Stable’s") glued to the
  // front means the real name is longer — drop the fragment when every
  // mention of it looks like that.
  for (const h of [...accepted.keys()]) {
    const e = nyraEsc(h);
    const all = [...narrAll.matchAll(new RegExp(`(?<![A-Za-z'])${e}(?![A-Za-z])`, "g"))].length;
    const frag = [...narrAll.matchAll(new RegExp(`(?:^|[^A-Za-z'\\s]\\s*|\\b[a-z][\\w-]*\\s+)(?!(?:Stables?|Farms?|Racing|Thoroughbreds|Stud|Ranch|Partners)'s?)[A-Z][a-z]+'s? ${e}(?![A-Za-z])`, "g"))].length;
    if (frag && frag >= all) accepted.delete(h);
  }
  // Only ever named as a sire or dam ("by Tourist", "out of the ... mare
  // Blue Atlas", "son of Gun Runner") -> pedigree, not a runner.
  const pedigreeOnly = (h) => {
    const occ = [...narrAll.matchAll(new RegExp(`(?<![A-Za-z])${nyraEsc(h)}(?![A-Za-z])`, "g"))].map((m) => narrAll.slice(Math.max(0, m.index - 40), m.index).split(SEP).pop());
    return occ.length > 0 && occ.every((pre) => /(?:\bof|\bby|\bout of(?: the)?(?: [\w'-]+){0,3}|\bmare|\bsire|\bdam|\bstallion)\s+(?:the\s+)?$/i.test(pre));
  };
  for (const h of [...accepted.keys()]) if (pedigreeOnly(h)) accepted.delete(h);
  for (const h of [...accepted.keys()]) {
    const cuts = [...h.matchAll(/ and /g)].map((m) => m.index);
    if (cuts.some((i) => accepted.has(h.slice(0, i)) && accepted.has(h.slice(i + 5)))) accepted.delete(h);
  }
  // "Doc" cut off "Doc Sullivan": a name that never appears except as the
  // start of a longer registered name is a fragment.
  for (const h of [...accepted.keys()]) {
    const longer = [...accepted.keys()].filter((o) => o !== h && nyraNorm(o).startsWith(`${nyraNorm(h)} `));
    if (!longer.length) continue;
    const alone = narrAll.replace(new RegExp(longer.map((o) => nyraEsc(o)).join("|"), "g"), " ");
    if (!new RegExp(`(?<![A-Za-z'])${nyraEsc(h)}(?![A-Za-z])`).test(alone)) accepted.delete(h);
  }
  const all = [...accepted.keys()];
  const OWNERISH = (prefix) => { const w = prefix.trim().split(/\s+/); return w.length >= 2 && !/^(?:My|The|A|An|Our|His|Her)$/.test(w[0]); };
  const keep = all.filter((h) => !all.some((o) => {
    if (o === h) return false;
    const on = nyraNorm(o), hn = nyraNorm(h);
    // "Hope" is a fragment of "Howard’s Hope" -> drop the fragment...
    return on.endsWith(` ${hn}`) && !OWNERISH(on.slice(0, on.length - hn.length).replace(/'s?\s*$/, ""));
  })).filter((h) => !all.some((o) => {
    if (o === h) return false;
    const on = nyraNorm(o), hn = nyraNorm(h);
    // ...but "Susumu Fujita’s Forever Young" is an owner + horse -> drop the long one.
    return hn.endsWith(` ${on}`) && /'s? /.test(hn) && OWNERISH(hn.slice(0, hn.length - on.length).replace(/'s?\s*$/, ""));
  }));
  if (why) for (const h of keep) why[h] = accepted.get(h);
  return keep;
}

// Past winners NYRA introduces with a year bracket ("Cigar [1995]", "Flat
// Out [2012]", "Olympiad [2022, at Saratoga]") — historical, often retired
// or dead (Cigar also has a race named after him, confirmed 2026-09-25) —
// or whose every mention is in a sentence dated to a past year. A quote
// about one is recognized but never filed as a note.
function nyraHistoricalHorses(blocks, horses) {
  const year = new Date().getFullYear();
  const narr = blocks.map((b) => nyraNorm(nyraMaskQuotes(b.text)));
  const allSentences = narr.flatMap((t) => t.split(/(?<=[.!?])\s+/));
  return new Set(horses.filter((h) => {
    const esc = nyraNorm(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (narr.some((t) => [...t.matchAll(new RegExp(`(?<![A-Za-z])${esc}\\s+\\[(?:[^\\]]*\\b)?((?:19|20)\\d\\d)\\b[^\\]]*\\]`, "g"))].some((m) => Number(m[1]) < year))) return true;
    // Or: every narrative mention sits in a sentence dated to a past year
    // ("In 2013, he sent out 21-1 shot Ron the Greek..."). A current runner
    // always has at least one undated mention.
    const re = new RegExp(`(?<![A-Za-z])${esc}(?![A-Za-z])`);
    const sentences = allSentences.filter((x) => re.test(x));
    return sentences.length > 0 && sentences.every((x) => [...x.matchAll(/\b((?:19|20)\d\d)\b/g)].some((m) => Number(m[1]) < year));
  }));
}

// Blanks out horse names right after a "finished behind / beat" phrase or a
// relative ("half-brother to Owen Almighty"), so those mentions don't count
// when deciding a paragraph's horse.
const NYRA_RIVAL_BEFORE_RE = /(?:\bback of|\bbehind|\bbeaten by|\bbeat|\bdefeated by|\b(?:second|third|fourth|runner-up|nose|neck|head|length|lengths) to|\bover|\b(?:half-|full )?(?:brother|sister|sibling)s? to|\b(?:dam|sire|granddam) of|\b(?:pace|foot|lead|speed) of|\b(?:tracked|stalked|pressed|chased|pursued|collared|caught|outfinished|edged|nosed|denied|passed))\s+(?:the\s+)?(?:[\w$,.'’-]+\s+){0,3}$/i;
function nyraMaskRivalMentions(text, horses) {
  const { re } = nyraMentionRe(horses);
  if (!re) return text;
  const t = nyraNorm(text);
  let out = text;
  for (const m of t.matchAll(re)) {
    if (NYRA_RIVAL_BEFORE_RE.test(t.slice(Math.max(0, m.index - 45), m.index))) out = out.slice(0, m.index) + " ".repeat(m[0].length) + out.slice(m.index + m[0].length);
  }
  return out;
}

// Horses the narrative only ever names as the one another horse finished
// behind or beat ("1 1/4-lengths back of 6-year-old Conman", "a distant
// third to Velora") — a rival, so a quote naming it isn't about it.
function nyraRivalOnlyHorses(blocks, horses) {
  const narr = blocks.map((b) => nyraNorm(nyraMaskQuotes(b.text)));
  const RIVAL = /(?:\bback of|\bbehind|\bbeaten by|\bbeat|\bdefeated by|\b(?:second|third|fourth|runner-up|nose|neck|head|length|lengths) to|\bover)\s+(?:the\s+)?(?:[\w$,.'-]+\s+){0,3}$/i;
  return new Set(horses.filter((h) => {
    const esc = nyraNorm(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pres = narr.flatMap((t) => [...t.matchAll(new RegExp(`(?<![A-Za-z])${esc}(?![A-Za-z])`, "g"))].map((m) => t.slice(Math.max(0, m.index - 45), m.index)));
    return pres.length > 0 && pres.every((pre) => RIVAL.test(pre));
  }));
}

// Step 2b — which trainer and jockey the article ties each horse to, from
// its own structural phrasing only. Returns horse -> { trainer, jockey }
// (lastNameKey values). Used to keep a trainer's quote off a horse the
// article says someone else trains (and the same for jockeys).
function nyraConnections(blocks, people, horses) {
  const links = {};
  const link = (horseText, personName, role) => {
    const h = nyraHorsesMentioned(horseText, horses)[0];
    const key = personName && nyraKey(personName);
    if (!h || !key || !people[key]) return;
    const r = people[key].role === "assistant" ? "trainer" : people[key].role;
    if (r !== role) return;
    const e = links[h] || (links[h] = {});
    if (!e[role]) e[role] = key;
  };
  const N = NYRA_NAME, S = NYRA_SUFFIX, H = "((?:[A-Z][\\w’'.-]*\\s+(?:(?:the|a|an|of|in|and|for|on|at|like)\\s+)?){0,4}[A-Z][\\w’'.-]*)";
  const D = "(?:the\\s+)?(?:[a-z0-9$,.-]+\\s+){0,4}"; // lowercase descriptors: "the blossoming", "the mutuel second choice"
  const rules = [
    ["trainer", new RegExp(`Trained by\\s+(?:\\S+\\s+){0,6}?(${N}${S}),\\s+${D}${H}`, "g"), 1, 2],
    ["trainer", new RegExp(`(${N})-trained\\s+(?:(?:Grade|Group|G)\\s*\\d\\S*\\s+)?${D}${H}`, "g"), 1, 2],
    ["trainer", new RegExp(`(${N}${S}),\\s+(?:the\\s+)?trainer of\\s+${D}${H}`, "g"), 1, 2],
    ["trainer", new RegExp(`${H},\\s+trained (?:and owned )?by\\s+(${N}${S})`, "g"), 2, 1],
    ["trainer", new RegExp(`${H}\\s+\\[post[^\\]]*\\]\\s+for trainer\\s+(${N}${S})`, "g"), 2, 1],
    ["jockey", new RegExp(`${H}\\s+\\[post\\s+\\d+(?:-of-\\d+)?,\\s*(${N}${S})\\s*[,\\]]`, "g"), 2, 1],
    ["jockey", new RegExp(`(${N}${S}),?\\s+(?:was\\s+(?:[a-z]+\\s+)?)?aboard\\s+${D}${H}`, "g"), 1, 2],
    ["jockey", new RegExp(`(${N}${S})\\s+has the call[^.]*?\\baboard\\s+${H}`, "g"), 1, 2],
    ["jockey", new RegExp(`${H},\\s+with\\s+(${N}${S})\\s+up\\b`, "g"), 2, 1],
    ["jockey", new RegExp(`(${N})-(?:ridden|piloted)\\s+${D}${H}`, "g"), 1, 2],
    ["trainer", new RegExp(`(${N}${S}),\\s+who\\s+(?:also\\s+)?(?:trains|conditions|gallops|saddles|saddled|oversees)\\s+${D}${H}`, "g"), 1, 2],
    ["jockey", new RegExp(`(${N}${S}),\\s+who\\s+(?:also\\s+)?(?:rides|rode|piloted|pilots|has ridden)\\s+${D}${H}`, "g"), 1, 2],
  ];
  for (const b of blocks) {
    const t = nyraMaskQuotes(b.text).replace(/\bHall of Fam(?:er|e)\s+/g, "");
    for (const [role, re, pi, hi] of rules) for (const m of t.matchAll(re)) link(m[hi], m[pi], role);
    // "The Good Life made his stakes debut ... under the Spa's leading rider
    // Manny Franco" — the sentence's subject horse, ridden by the first
    // known jockey within six words after "under".
    if (t.includes("under ")) for (const sentence of t.split(/(?<=[.!?])\s+/)) {
      if (!sentence.includes("under ")) continue;
      const subj = nyraHorsesMentioned(sentence.slice(0, 60), horses).find((h) => nyraNorm(sentence).startsWith(nyraNorm(h)));
      const um = subj && sentence.match(/\bunder\s+((?:\S+\s+){0,6}\S+)/);
      if (!um) continue;
      // Same clause only: no other horse named between the subject and
      // "under" ("Leading Change ... but Napoleon Solo ... under John
      // Velazquez" is Napoleon Solo's jockey).
      const between = sentence.slice(0, um.index);
      if (nyraHorsesMentioned(between, horses).some((h) => h !== subj)) continue;
      const words = um[1].split(/\s+/);
      for (let i = 0; i < words.length; i++) {
        const hit = [3, 2, 1].map((n) => words.slice(i, i + n).join(" ").replace(/[,.;:]+$/, "")).find((c) => people[nyraKey(c)] && people[nyraKey(c)].role === "jockey" && people[nyraKey(c)].name.endsWith(c.split(/\s+/).pop()));
        if (hit) { link(subj, hit, "jockey"); break; }
      }
    }
  }
  return links;
}

// Known horses named in `text`, in the order they first appear (longest
// name wins an overlap, so "Howard’s Hope" isn't also read as "Hope").
// One alternation regex per horse list (longest name first, so at any
// position the longest name wins), compiled once and reused — this runs for
// every paragraph and every quote.
const nyraMentionReCache = new WeakMap();
function nyraMentionRe(horses) {
  let c = nyraMentionReCache.get(horses);
  if (!c) {
    const sorted = [...horses].sort((a, b) => b.length - a.length);
    const byNorm = new Map(sorted.map((h) => [nyraNorm(h), h]));
    const re = sorted.length ? new RegExp(`(?<![A-Za-z])(?:${sorted.map((h) => nyraNorm(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![A-Za-z])`, "g") : null;
    c = { re, byNorm };
    nyraMentionReCache.set(horses, c);
  }
  return c;
}
function nyraHorsesMentioned(text, horses) {
  const { re, byNorm } = nyraMentionRe(horses);
  if (!re) return [];
  const found = [];
  for (const m of nyraNorm(text).matchAll(re)) { const h = byNorm.get(m[0]); if (h && !found.includes(h)) found.push(h); }
  return found;
}

// The known horse a headline/subheading STARTS with, if any — handles names
// the capitalized-run guess mangles ("Liam’s Law points to..." would strip
// "Liam’s" as if it were an owner's possessive).
function nyraLeadingHorse(text, horses) {
  const t = nyraNorm(text || "");
  return [...horses].sort((a, b) => b.length - a.length).find((h) => t.startsWith(nyraNorm(h)) && !/^[A-Za-z]/.test(t.slice(nyraNorm(h).length))) || null;
}

// "the Solomini colt Professor Plum", "the Greatest Honour filly B Yutiful
// Carly", "Awesome Czech ... is a 5-year-old daughter of..." -> horse -> "m"/"f".
function nyraHorseSexes(blocks, horses) {
  const sex = {};
  const word = (w) => (/^(?:colt|gelding|horse|son|ridgling|stallion)$/i.test(w) ? "m" : "f");
  for (const b of blocks) {
    const t = nyraNorm(nyraMaskQuotes(b.text));
    for (const h of horses) {
      const hn = nyraNorm(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = t.match(new RegExp(`\\b(colt|gelding|son|ridgling|filly|mare|daughter)\\s+${hn}(?![A-Za-z])`, "i"))
        || t.match(new RegExp(`${hn},\\s+(?:also\\s+)?an?\\s+[^,.]{0,60}?\\b(colt|gelding|son|ridgling|filly|mare|daughter)\\b`, "i"));
      if (m && !sex[h]) sex[h] = word(m[1]);
    }
  }
  return sex;
}

// Every quoted span in a paragraph. Either closing mark ends a span (NYRA
// mixes straight and curly marks within one paragraph); a quote left open
// at the end of a paragraph runs to the paragraph's end (NYRA's
// multi-paragraph quote style: the next paragraph re-opens with “).
function nyraQuoteSpans(text) {
  const spans = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== "“" && ch !== '"') { i++; continue; }
    const closers = ["”", '"'].map((c) => text.indexOf(c, i + 1)).filter((x) => x !== -1);
    const end = closers.length ? Math.min(...closers) : text.length;
    const inner = text.slice(i + 1, end).trim();
    if (inner.length >= 4 && inner.length <= NYRA_QUOTE_SPAN_MAX) spans.push({ start: i, end, text: inner, unclosed: !closers.length });
    i = end + 1;
  }
  return spans;
}

const nyraMaskCache = new Map();
function nyraMaskQuotes(text) {
  const hit = nyraMaskCache.get(text);
  if (hit !== undefined) return hit;
  if (nyraMaskCache.size > 2000) nyraMaskCache.clear();
  let masked = text;
  for (const s of nyraQuoteSpans(text)) masked = masked.slice(0, s.start) + " ".repeat(s.end + 1 - s.start) + masked.slice(s.end + 1);
  nyraMaskCache.set(text, masked);
  return masked;
}

// Attributions in the non-quote text of a paragraph, with positions:
// "NAME said", "NAME, Jr. said", "said NAME", "he said", "she added".
function nyraAttributions(masked) {
  const V = NYRA_ATTRIBUTION_VERBS;
  const out = [];
  for (const m of masked.matchAll(new RegExp(`\\b(${NYRA_NAME})${NYRA_SUFFIX},?\\s+(?:${V})\\b`, "g"))) out.push({ at: m.index, end: m.index + m[0].length, name: m[1] });
  for (const m of masked.matchAll(new RegExp(`\\b(?:${V})\\s+(${NYRA_NAME})`, "g"))) out.push({ at: m.index, end: m.index + m[0].length, name: m[1] });
  for (const m of masked.matchAll(new RegExp(`\\b(?:[Hh]e|[Ss]he)\\s+(?:${V})\\b|\\b(?:${V})\\s+(?:he|she)\\b`, "g"))) out.push({ at: m.index, end: m.index + m[0].length, pronoun: true });
  // "He said"/"She added" at a sentence start matches the NAME form too.
  return out.map((a) => (a.name && /^(?:He|She|They|It)$/.test(a.name) ? { at: a.at, end: a.end, pronoun: true } : a)).sort((a, b) => a.at - b.at);
}

// Every quoted trainer/assistant/jockey remark in one NYRA article, merged
// into one section per (speaker, horse). `blocks` are {text, heading} in
// page order. options: trackedTrainers (for the surname-only fallback),
// trackedJockeys, knownHorses (extra horse names, e.g. an entries card),
// knownTrainerKeyByHorse (see nyraKnownTrainerKeyByHorse()), knownHorseNames
// (every horse name the stored notes have — a lexicon, see
// nyraHorsesInArticle()),
// title (the raw listing headline), trace (array: one entry per quote span
// with the decision made).
function extractNyraSections(blocks, titleHorseGuess, options = {}) {
  const { trackedTrainers = [], trackedJockeys = [], knownHorses = [], trace = null } = options;
  blocks = blocks.map((b) => (typeof b === "string" ? { text: b, heading: false } : b));
  const people = nyraPeopleInArticle(blocks.map((b) => b.text), trackedJockeys);
  const trackedByKey = new Map();
  for (const t of trackedTrainers) { const k = nyraKey(t); trackedByKey.set(k, [...(trackedByKey.get(k) || []), t]); }
  const horses = nyraHorsesInArticle(blocks, people, [...knownHorses, ...(titleHorseGuess ? [titleHorseGuess] : [])], null, { trainers: trackedTrainers, jockeys: trackedJockeys, knownHorseNames: options.knownHorseNames });
  let traceBlock = -1;
  const note = (span, decision, extra) => { if (trace) trace.push({ block: traceBlock, text: span.text, decision, ...extra }); };

  // Resolve an attributed name to a filing target, or null + reason.
  const resolve = (name) => {
    const key = nyraKey(name);
    const p = people[key];
    if (p) {
      if (p.ambiguous && name.split(/\s+/).length < 2) {
        // Two people share the surname: take the one named in the last two
        // paragraphs, if only one of them was ("The colt's regular pilot,
        // Jose Ortiz, offered similar sentiments." -> "Ortiz said").
        const recent = p.fullNames.filter((n) => blocks.slice(Math.max(0, traceBlock - 2), traceBlock + 1).some((b) => b.text.includes(n)));
        if (recent.length !== 1) return { reason: `ambiguous surname "${name}" (two people in this article)` };
        name = recent[0];
      }
      // With two people on one surname, file under the full name that
      // matches, not the article's longest spelling of the surname.
      const own = p.ambiguous ? p.fullNames.find((n) => firstNameKey(n) === firstNameKey(name)) || name : p.name;
      const role = p.ambiguous && p.roleOf[own] ? p.roleOf[own] : p.role;
      if (role === "trainer") return { role: "trainer", trainerName: own, speaker: own };
      if (role === "jockey") return { role: "jockey", jockeyName: own, speaker: own };
      if (role === "assistant") {
        const head = p.head && (people[nyraKey(p.head)]?.name || p.head);
        return head ? { role: "assistant", trainerName: head, speaker: own } : { reason: `assistant "${own}" with no head trainer named` };
      }
      return { reason: `speaker "${p.name}" is not a trainer/jockey` };
    }
    const kj = nyraKnownJockey(name, trackedJockeys);
    if (kj) return { role: "jockey", jockeyName: name.split(/\s+/).length >= 2 ? name : kj, speaker: name };
    if (NYRA_SURNAME_DEFAULTS[key]) return { role: "trainer", trainerName: NYRA_SURNAME_DEFAULTS[key], speaker: name };
    const tracked = trackedByKey.get(key) || [];
    if (tracked.length === 1) return { role: "trainer", trainerName: tracked[0], speaker: name };
    return { reason: tracked.length > 1 ? `surname "${name}" matches ${tracked.length} tracked trainers` : `unknown speaker "${name}"` };
  };

  const links = nyraConnections(blocks, people, horses);
  const rivals = nyraRivalOnlyHorses(blocks, horses);
  const historical = nyraHistoricalHorses(blocks, horses);
  // Named only ever as "aboard X" -> a jockey's other mount that day ("the
  // rider took the Grade 3 Prioress in Race 4 aboard Mashallah"): known,
  // but never the horse a paragraph is about.
  const asideOnly = new Set(horses.filter((h) => {
    const esc = nyraNorm(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pres = blocks.flatMap((b) => { const t = nyraNorm(nyraMaskQuotes(b.text)); return [...t.matchAll(new RegExp(`(?<![A-Za-z])${esc}(?![A-Za-z])`, "g"))].map((m) => t.slice(Math.max(0, m.index - 12), m.index)); });
    return pres.length > 0 && pres.every((pre) => /\baboard\s+$/.test(pre));
  }));
  // Where the article itself doesn't say who trains a horse, fall back to
  // what the stored notes already say (options.knownTrainerKeyByHorse:
  // normalized horse name -> trainer surname key, only for horses the notes
  // file under exactly one trainer) — a roundup that never repeats "the
  // Cox-trained Leading Change" still can't file Summers' or DeVaux's
  // quotes under Leading Change.
  const knownTrainer = options.knownTrainerKeyByHorse || {};
  const linkedTo = (h, role) => (links[h] && links[h][role]) || (role === "trainer" ? knownTrainer[nyraNorm(h).toLowerCase()] || null : null);
  const sexCache = {};
  const sexOf = (h) => (h in sexCache ? sexCache[h] : (sexCache[h] = nyraHorseSexes(blocks, [h])[h] || null));
  const titleIsPerson = titleHorseGuess && (people[nyraKey(titleHorseGuess)] || Object.values(people).some((p) => titleHorseGuess.includes(p.name)));
  const titleClean = titleIsPerson ? null : nyraCleanHorse(titleHorseGuess);
  const headlineHorse = nyraLeadingHorse(options.title, horses) || (titleClean && horses.includes(titleClean) ? titleClean : null);
  let currentHorse = headlineHorse;
  let frameAlternatives = []; // the 2+ horses the last narrative paragraph named, when the frame was kept among them
  let lastSpeaker = null; // most recent resolved speaker (quoted or reported speech)
  let prevQuote = null; // { target, horse } of the previous block's last quote
  const lastMention = {}; // horse -> block index it was last named in (narrative)
  const sections = {};

  // Which horse a resolved speaker's quote is about. `named` = the one horse
  // the quote itself names (if exactly one), `inherited` = the horse from an
  // earlier quote by the same speaker in this paragraph (or the previous
  // one, for a continuation paragraph).
  const pickHorse = (target, named, inherited, pronounText) => {
    const role = target.role === "jockey" ? "jockey" : "trainer";
    const key = nyraKey(target.role === "jockey" ? target.jockeyName : target.trainerName);
    const othersHorse = (h) => { const k = linkedTo(h, role); return !!k && k !== key; };
    if (named && !othersHorse(named) && !rivals.has(named)) return { horse: named, via: "named in quote" };
    if (inherited && !othersHorse(inherited) && !(frameAlternatives.length === 2 && pronounText)) return { horse: inherited, via: "same speaker, earlier quote" };
    const stale = currentHorse && lastMention[currentHorse] !== undefined && traceBlock - lastMention[currentHorse] > NYRA_FRAME_MAX_AGE;
    if (currentHorse && !othersHorse(currentHorse) && !stale) {
      // Two horses of different sex in frame (e.g. a trainer comparing his
      // colt and filly): a quote using only "she/her" is about the filly,
      // only "he/him/his" about the colt; both -> it's about both, keep.
      const alts = frameAlternatives.filter((h) => !othersHorse(h));
      if (alts.length === 2 && pronounText && sexOf(alts[0]) && sexOf(alts[1]) && sexOf(alts[0]) !== sexOf(alts[1])) {
        const f = /\b(?:she|her|hers|herself)\b/i.test(pronounText), m = /\b(?:he|him|his|himself)\b/i.test(pronounText);
        if (f !== m) return { horse: alts.find((h) => sexOf(h) === (f ? "f" : "m")), via: "pronoun sex" };
      }
      return { horse: currentHorse, via: "in frame" };
    }
    // The horse in frame belongs to someone else (or there is none): fall
    // back to this speaker's own horse — but only when exactly one horse the
    // article ties to them was named in the last NYRA_FRAME_MAX_AGE paragraphs (the
    // article's headline horse breaks a tie; anything else is a guess).
    // ...and only right after the article has introduced this speaker (named
    // in the previous paragraph or this one) — a quote that just appears
    // mid-topic isn't pinned to one of their horses from elsewhere.
    const surname = (target.speaker || "").split(/\s+/).pop();
    const introduced = [traceBlock - 1, traceBlock].some((i) => i >= 0 && blocks[i] && nyraMaskQuotes(blocks[i].text).includes(surname));
    const own = introduced ? horses.filter((h) => linkedTo(h, role) === key && lastMention[h] !== undefined && traceBlock - lastMention[h] <= NYRA_FRAME_MAX_AGE) : [];
    if (own.length === 1) return { horse: own[0], via: "speaker's own horse" };
    if (own.length > 1 && headlineHorse && own.includes(headlineHorse)) return { horse: headlineHorse, via: "speaker's own horse (headline)" };
    return { reason: !currentHorse ? "no horse in frame" : stale ? `horse in frame (${currentHorse}) last named ${traceBlock - lastMention[currentHorse]} paragraphs back` : `horse in frame (${currentHorse}) is another ${role}'s` };
  };

  blocks.forEach((b, bi) => {
    traceBlock = bi;
    const text = b.text;
    const narrative = nyraMaskQuotes(text);
    // "…said Franco, who captured the Travers last weekend with the
    // Cox-trained Leading Change" — a past horse in a clause about the
    // speaker, not the horse this paragraph is about.
    const frameText = narrative.replace(new RegExp(`(${NYRA_NAME})${NYRA_SUFFIX},\\s+who\\b[^“"”.]*`, "g"), (m, name) => (people[nyraKey(name)] ? " " : m));
    // A rival named as the one this horse finished behind or beat ("a
    // distant third to ... Velora") isn't what the paragraph is about.
    const mentioned = nyraHorsesMentioned(nyraMaskRivalMentions(frameText, horses), horses).filter((h) => !asideOnly.has(h));
    for (const h of nyraHorsesMentioned(narrative, horses)) lastMention[h] = bi;
    if (b.heading) {
      // A subheading starts a new section of a Notes column: nothing
      // carries over. Only a horse LEADING the subheading sets the frame
      // ("Velora eyes G1 Frizette..."); one named later in it doesn't
      // ("Dutrow, Jr. reaches 2,000 wins, has Ignite the Light in...").
      const g = nyraCleanHorse(nyraTitleHorseGuess(text.split(/;\s*/)[0]));
      currentHorse = nyraLeadingHorse(text, horses) || (g && horses.includes(g) ? g : null);
      frameAlternatives = [];
      lastSpeaker = null;
      prevQuote = null;
      return;
    }
    if (NYRA_RETIRED_HORSE_SIGNAL_RE.test(text)) {
      for (const s of nyraQuoteSpans(text)) note(s, "retired-horse filter");
      prevQuote = null;
      return;
    }
    // Horse in frame, from the narrative (never from inside a quote):
    // exactly one known horse named -> it; two or more -> keep the current
    // one only if it's among them, else none (no guess).
    // A list ("Grade 2 Shuvee [Fully Subscribed], Grade 3 Kelso [Zulu
    // Kingdom], ...", or 3+ known horses) is about no single horse: it
    // keeps the current one only if that's its subject (named first).
    const isList = mentioned.length >= 3 || (frameText.match(/\[[A-Z][^\]]{1,40}\]/g) || []).length >= 3;
    if (isList) { if (mentioned[0] !== currentHorse) currentHorse = null; frameAlternatives = []; }
    else if (mentioned.length === 1) { currentHorse = mentioned[0]; frameAlternatives = []; }
    else if (mentioned.length > 1) { if (!mentioned.includes(currentHorse)) currentHorse = null; frameAlternatives = currentHorse ? mentioned : []; }

    const spans = nyraQuoteSpans(text);
    const attributions = nyraAttributions(narrative);
    if (!spans.length) {
      // Reported speech ("Cox added there are no immediate plans...")
      // still establishes who "he said" refers to next.
      const named = attributions.filter((a) => a.name).pop();
      if (named) { const r = resolve(named.name); lastSpeaker = r.role ? r : null; }
      prevQuote = null;
      return;
    }

    const opensWithQuote = /^[“"]/.test(text);
    let paraQuote = null; // last filed quote in this paragraph
    let paraSpeaker = null; // last resolved speaker in this paragraph, filed or not
    spans.forEach((s, idx) => {
      const nextStart = idx + 1 < spans.length ? spans[idx + 1].start : text.length;
      const prevEnd = idx > 0 ? spans[idx - 1].end : -1;
      // An attribution belongs to a quote only when it sits right against
      // it: `”, NAME said` / `” said NAME` / `” an emotional NAME said`
      // after, or `NAME said, “` before.
      const after = attributions.find((a) => a.at > s.end && a.at < nextStart && /^[”",\s]*(?:(?:an?|the)\s+)?(?:[a-z-]+\s+){0,2}$/.test(text.slice(s.end + 1, a.at)));
      const before = [...attributions].reverse().find((a) => a.end <= s.start && a.at > prevEnd && /^[\s,:]*$/.test(text.slice(a.end, s.start)));
      const a = after || before;
      let target = null, how = "";
      if (a && a.name) {
        const r = resolve(a.name);
        if (!r.role) { note(s, r.reason); lastSpeaker = null; paraQuote = null; paraSpeaker = null; return; }
        target = r; how = "attributed";
      } else if (a && a.pronoun) {
        if (!lastSpeaker) { note(s, "pronoun with no speaker named before it"); return; }
        target = lastSpeaker; how = "pronoun";
      } else if (paraSpeaker) {
        target = paraSpeaker; how = "same paragraph"; // `“A,” De Paz said. “B.”`
      } else if (idx === 0 && opensWithQuote && prevQuote && !attributions.length) {
        target = prevQuote.target; how = "continuation";
      } else { note(s, "no attribution"); return; }

      // "[Sea Strike] got to him": a bracketed name is the editor clarifying
      // a pronoun — often a rival — so it only picks the horse when nothing
      // else does (no horse in frame).
      const unbracketed = nyraHorsesMentioned(s.text.replace(/\[[^\]]*\]/g, " "), horses);
      const inSpan = unbracketed.length || currentHorse ? unbracketed : nyraHorsesMentioned(s.text, horses);
      const inherited = paraQuote && paraQuote.target === target ? paraQuote.horse : how === "continuation" && !mentioned.length ? prevQuote.horse : null;
      const pick = pickHorse(target, inSpan.length === 1 ? inSpan[0] : null, inherited, s.text);
      lastSpeaker = target;
      paraSpeaker = target;
      if (!pick.horse) { note(s, pick.reason); return; }
      if (historical.has(pick.horse)) { note(s, `historical horse (${pick.horse}), not filed`); return; }
      const horse = pick.horse;
      paraQuote = { target, horse };
      const sk = `${target.role}|${target.trainerName || target.jockeyName}|${horse}`;
      if (!sections[sk]) sections[sk] = { target, horse, parts: [] };
      sections[sk].parts.push(s.text);
      note(s, "captured", { role: target.role, trainerName: target.trainerName || "", jockeyName: target.jockeyName || "", speaker: target.speaker, horse, how, via: pick.via });
    });
    prevQuote = paraQuote;
  });

  return Object.values(sections).map((s) => ({
    trainerName: s.target.trainerName || "",
    jockeyName: s.target.jockeyName || "",
    role: s.target.role,
    speakerName: s.target.speaker,
    horseNames: [s.horse],
    text: s.parts.join(" "),
  }));
}

// Parses one NYRA article page into ordered text blocks. The body runs from
// the "format-text" container to the "All News" back-link that always
// follows it (confirmed on Notes columns, stakes advances and recaps at both
// tracks) — the old fixed 20,000-char cut-off dropped the last sections of
// every long Notes column. 60,000 chars is only a fallback bound.
// A look-back feature ("Mineshaft: A Jockey Club Gold Cup win that cemented
// a championship season", about 2003): one year 10+ years old is named 4+
// times and more often than the last two years combined. Its horses are
// historical (often retired or dead), so it yields no notes at all.
function nyraIsRetrospective(blocks) {
  const year = new Date().getFullYear();
  const counts = {};
  for (const b of blocks) for (const m of b.text.matchAll(/\b((?:19|20)\d\d)\b/g)) counts[m[1]] = (counts[m[1]] || 0) + 1;
  const recent = Object.entries(counts).filter(([y]) => Number(y) >= year - 1).reduce((a, [, n]) => a + n, 0);
  return Object.entries(counts).some(([y, n]) => Number(y) <= year - 10 && n >= 4 && n > recent);
}

function parseNyraArticle(html, track) {
  const bodyIdx = html.indexOf('class="format-text"');
  if (bodyIdx === -1) return [];
  let endIdx = html.indexOf(`<a href="/${track}/news/" class="uppercase`, bodyIdx);
  if (endIdx === -1) endIdx = Math.min(bodyIdx + 60000, html.length);
  const bodyHtml = html.slice(bodyIdx, endIdx);
  return [...bodyHtml.matchAll(/<(p|h[2-4])[^>]*>([\s\S]*?)<\/\1>/g)]
    .map((m) => ({ heading: m[1] !== "p", text: decodeEntities(m[2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim() }))
    .filter((b) => b.text);
}

// One NYRA news listing page -> its articles (link, title, pubDate), newest
// first, retirement/legacy titles already dropped (see
// NYRA_RETIRED_HORSE_SIGNAL_RE's own comment). One subrequest.
async function listNyraNews(track) {
  if (!NYRA_NEWS_TRACKS.includes(track)) throw new Error(`Unknown NYRA news track: ${track}`);
  const listUrl = nyraNewsListUrl(track);
  const listRes = await fetch(listUrl, {
    headers: { "User-Agent": BROWSER_UA },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!listRes.ok) throw new Error(`NYRA News list returned HTTP ${listRes.status}`);
  const listHtml = await listRes.text();

  const items = [];
  const seenLinks = new Set();
  const linkPattern = new RegExp(`<a href="(/${track}/news/[^"]+/)" class="block">[\\s\\S]*?<h2[^>]*>\\s*([\\s\\S]*?)\\s*</h2>[\\s\\S]*?<span>([^<]+)</span>`, "g");
  for (const m of listHtml.matchAll(linkPattern)) {
    const link = NYRA_BASE + m[1];
    if (seenLinks.has(link)) continue;
    seenLinks.add(link);
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (NYRA_RETIRED_HORSE_SIGNAL_RE.test(title)) continue;
    const dateLabel = m[3].trim(); // e.g. "Aug 26 2026"
    const pubDate = new Date(dateLabel);
    items.push({ link, title, pubDate: isNaN(pubDate) ? null : pubDate.toISOString() });
  }
  return { listUrl, items };
}

// One article -> its quote sections. One subrequest. `status` is "network"
// when the fetch itself threw (worth retrying later), "http" for a non-OK
// response, "ok" otherwise (sections may still be empty).
async function fetchNyraArticleSections(item, track, options = {}) {
  let articleRes;
  try {
    articleRes = await fetch(item.link, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 3600, cacheEverything: true },
    });
  } catch (err) {
    return { status: "network", sections: [] };
  }
  if (!articleRes.ok) return { status: "http", sections: [] };
  const blocks = parseNyraArticle(await articleRes.text(), track);
  if (!blocks.length || nyraIsRetrospective(blocks)) return { status: "ok", sections: [] };
  return { status: "ok", sections: extractNyraSections(blocks, nyraTitleHorseGuess(item.title), { ...options, title: item.title }) };
}

// GET /nyra-news route (the browser's autoImportNyraNews()): newest
// NYRA_NEWS_MAX_ARTICLES_PER_RUN articles, every call, no KV.
async function fetchNyraNews(track, options = {}) {
  const { listUrl, items } = await listNyraNews(track);
  const articles = [];
  for (const item of items.slice(0, NYRA_NEWS_MAX_ARTICLES_PER_RUN)) {
    const { sections } = await fetchNyraArticleSections(item, track, options);
    if (!sections.length) continue;
    articles.push({ guid: item.link, title: item.title, link: item.link, pubDate: item.pubDate, sections });
  }
  return { source: listUrl, track, fetchedAt: new Date().toISOString(), articles };
}

// ---------- NYRA News server-side import (job #20, scheduled) ----------
// Confirmed ask 2026-09-25: "auto scrape this and any future articles on the
// NYRA Belmont news site" (scope: NYRA_IMPORT_TRACKS, NYRA_IMPORT_START_DATE)
// — the browser-only autoImportNyraNews() in
// index.html only ever ran while someone had the dashboard open. This runs
// on its OWN Cron Trigger (NYRA_NEWS_CRON), twice a day at 7am and 3pm
// Eastern, fully inside the Worker, same shape as runDrfImport(): fetch,
// extract, match against the tracked lists, write.
//
// Budget (Workers Free: 50 external subrequests and ~10 ms CPU per
// invocation): 2 listing fetches + at most NYRA_IMPORT_MAX_NEW_PER_RUN new
// article fetches. Articles already imported (nyra:seen:<link>) or older
// than NYRA_IMPORT_MAX_AGE_DAYS are skipped BEFORE fetching (no backfill
// past that, confirmed ask), and the multi-MB notes key is only read when
// at least one article is new — so the usual "nothing new" run is ~1-2 ms
// of CPU. Extraction costs ~7 ms CPU per article, which is why the cap is
// per run; a backlog drains over the next runs, newest first. Articles are
// marked imported only after the notes write, so a run that gets cut short
// loses nothing (the next run redoes it; dedupe prevents duplicates).
//
// Filing (the horse is what a note hangs off, so a section is only ever
// filed under the horse extractNyraSections() resolved — it drops anything
// it can't pin to one horse rather than guessing):
//   - trainer / assistant quotes -> resolveTrackedTrainer() against the
//     tracked trainers (assistants are already mapped to their head
//     trainer by the extractor);
//   - jockey quotes -> same matching against the tracked jockeys list;
//   - no tracked match -> NOT added (never auto-adds a trainer/jockey,
//     same rule as SmartPony, job #18); collected in KV "nyra:untracked"
//     for review at GET /debug-nyra-untracked instead.
// Each note's link gets a per-horse fragment (#slug) so one article
// covering several horses keeps one note per horse; dedupe is on
// (trainer, jockey, horse, link-without-fragment), same as /notes/bulk.
// The notes key is written once per run, only if something was added.
const NYRA_NEWS_CRON = "0 11,12,19,20 * * *"; // 7am + 3pm Eastern in both EDT (11/19 UTC) and EST (12/20 UTC)
// 2026-10-07: SmartPony, then BloodHorse, both hit "Too many subrequests by
// single Worker invocation" sharing SIDE_JOBS_CRON's batch with the other
// news-import jobs — this Worker was on the free plan then, capped at 50
// subrequests/invocation, and the combined batch had grown past it. Tried
// splitting the batch across multiple Cron Triggers, then discovered this
// Worker was already AT the (separate, plan-independent) 5-trigger-per-
// Worker cap, so that approach didn't fit either. Resolved for good
// 2026-10-09 by upgrading to Workers Paid, which raises the subrequest cap
// to 10,000/invocation — the original single-batch design (below) is safe
// again and no longer needs splitting. Full incident detail in git history
// if this ever needs revisiting (e.g. a future job growing enormous enough
// to matter again even at 10,000).
// Confirmed real 2026-10-02: /debug-last-run showed the entry-alert emails
// themselves sending 0, with tracks failing on "Too many subrequests by
// single Worker invocation" -- scheduled() was starting runEntryAlerts() in
// the SAME invocation as six other jobs (BloodHorse/TDN-main/DRF on both
// fires, backfill/dedupe/trainer-angle-stats on the morning fire), all
// sharing one subrequest budget. The entry-alert emails are the most
// important thing this Worker does, so they now get a run to themselves --
// every import/maintenance job that used to piggyback on job #16's Cron
// Trigger (jobs #21/#24/#25/#28-31, plus backfillRaceDayResults/
// dedupeStableTourNotes/computeTrainerAngleStats) moved here instead. Fixed
// UTC times (not NY-local like job #16 itself) since this has no "send at
// 8am Eastern" requirement to track across DST -- see runSideJobs() for the
// actual dispatch, keyed off event.scheduledTime's minute/hour rather than
// the literal cron string for the same DST-safety reason NYRA_NEWS_CRON's
// own check above uses nyNowParts() instead of matching its cron verbatim.
const SIDE_JOBS_CRON = "0,30 13,21 * * *";
// Added 2026-10-09, using the Cron Trigger slot freed up by merging
// SmartPony back into SIDE_JOBS_CRON (see that constant's own comment) —
// see autoResyncRaceRecapsFromDoc()'s own comment for what this runs and
// why a 30-min cadence specifically. Own trigger (not folded into
// SIDE_JOBS_CRON) since it needs to run far more often than anything
// else here, and the Google Doc fetch+parse this does is cheap/self-
// contained — no reason to share an invocation with the news-import batch.
const RECAP_SYNC_CRON = "*/30 * * * *";
// Stable-mail (entry-alert) daily check — redesigned 2026-10-10 per user
// request to replace the old separate ~8am/~4pm Cron Triggers with one
// trigger covering both "7am day of" and "7am day before" together (see the
// scheduled() handler's own comment for the full reasoning, including where
// the third piece — "day of draw, send immediately" — actually lives).
// Same dual-UTC-hour DST-safe trick as NYRA_NEWS_CRON: the dashboard
// trigger should be configured for "0 11,12 * * *" (7am EDT and 7am EST),
// and ENTRY_ALERTS_DAILY_RUN_HOUR_ET filters to the real current Eastern
// hour so it never needs a twice-yearly manual flip.
const ENTRY_ALERTS_DAILY_CRON = "0 11,12 * * *";
const ENTRY_ALERTS_DAILY_RUN_HOUR_ET = 7;
const NYRA_NEWS_RUN_HOURS_ET = [7, 15];
const NYRA_IMPORT_MAX_NEW_PER_RUN = 5; // ~7 ms CPU each; a backlog drains over a few runs
const NYRA_IMPORT_MAX_AGE_DAYS = 28;
// Scope (confirmed asks 2026-09-25): "the Sep 24 article and any future NYRA
// Belmont notes", plus Saratoga ("that will start being added as it gets
// closer to summer and I want it to be auto as well"). Nothing published
// before the Sep 24 Belmont Notes column is imported, at either track (no
// backfill) — new Saratoga articles get picked up whenever they appear.
const NYRA_IMPORT_TRACKS = ["belmont", "saratoga"];
const NYRA_IMPORT_START_DATE = "2026-09-24";
const NYRA_UNTRACKED_KV_KEY = "nyra:untracked";
const NYRA_UNTRACKED_MAX = 300;
// Normalized horse name -> trainer surname key, for every horse the stored
// notes file under exactly one trainer surname (horses under more than one,
// e.g. after a barn change, are left out).
function nyraKnownTrainerKeyByHorse(notes) {
  const seen = {};
  for (const n of notes) {
    if (!n.trainer || !n.horse) continue;
    const h = nyraNorm(n.horse).toLowerCase();
    (seen[h] || (seen[h] = new Set())).add(nyraKey(n.trainer));
  }
  const out = {};
  for (const [h, keys] of Object.entries(seen)) if (keys.size === 1) out[h] = [...keys][0];
  return out;
}
// Exact spelling first (case-insensitive), then the usual surname +
// first-name matching — so an article's "Bill Mott" lands on a tracked
// "Bill Mott" even when a separate "William Mott" entry makes the fuzzy
// match ambiguous.
function nyraResolveTracked(name, list) {
  if (!name) return null;
  const exact = list.find((t) => t.toLowerCase() === name.trim().toLowerCase());
  return exact || resolveTrackedTrainer(name, list);
}

function nyraSeenKvKey(link) {
  return `nyra:seen:${link.replace(/^https?:\/\/[^/]+/, "").replace(/[^a-z0-9]/gi, "").slice(-80)}`;
}
function nyraHorseSlug(horse) {
  return stripDiacritics(horse).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

async function runNyraNewsImport(env, { force = false } = {}) {
  const summary = { tracks: {}, fetched: 0, sections: 0, written: 0, duplicates: 0, untracked: 0, rosterChanged: false };
  try {
    // Pass 1 — cheap: listing pages + one small KV read per recent article.
    // The multi-MB notes key isn't touched unless something is new, so the
    // usual "nothing new" run costs ~1-2 ms of CPU.
    const cutoff = Math.max(Date.now() - NYRA_IMPORT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000, Date.parse(`${NYRA_IMPORT_START_DATE}T00:00:00Z`));
    const todo = [];
    for (const track of NYRA_IMPORT_TRACKS) {
      const t = { listed: 0, tooOld: 0, alreadySeen: 0, queued: 0, fetched: 0, articlesWithQuotes: 0 };
      summary.tracks[track] = t;
      let items;
      try { ({ items } = await listNyraNews(track)); } catch (err) { t.error = err.message; continue; }
      t.listed = items.length;
      for (const item of items) { // newest first
        if (todo.length >= NYRA_IMPORT_MAX_NEW_PER_RUN) break;
        if (item.pubDate && Date.parse(item.pubDate) < cutoff) { t.tooOld++; continue; }
        if (!force && (await env.STABLE_KV.get(nyraSeenKvKey(item.link)))) { t.alreadySeen++; continue; }
        todo.push({ track, item });
        t.queued++;
      }
    }
    if (!todo.length) return summary;

    // Pass 2 — only now read the notes and build the lookups extraction needs.
    const state = await readNotesAndTrainers(env);
    const jockeyState = await readJockeysAndMeta(env);
    const jockeys = jockeyState.jockeys;
    const notes = state.notes;
    const trainerMetaRaw = await env.STABLE_KV.get("trainerMeta");
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    const knownTrainerKeyByHorse = nyraKnownTrainerKeyByHorse(notes);
    const knownHorseNames = notes.map((n) => n.horse).filter(Boolean); // repeats kept: the lexicon counts them
    const untrackedFound = [];
    const done = []; // articles to mark imported — only AFTER the notes are saved
    let addedAny = false;
    let rosterChanged = false;

    for (const { track, item } of todo) {
      const t = summary.tracks[track];
      const { status, sections } = await fetchNyraArticleSections(item, track, {
        trackedTrainers: state.trainers, trackedJockeys: jockeys, knownTrainerKeyByHorse, knownHorseNames,
      });
      if (status === "network") continue; // not marked: retried next run
      t.fetched++;
      summary.fetched++;
      done.push(item.link);
      if (!sections.length) continue;
      t.articlesWithQuotes++;
      const date = item.pubDate ? new Date(item.pubDate).toISOString().slice(0, 10) : "";
      for (const section of sections) {
        summary.sections++;
        const horse = section.horseNames[0];
        let trainer = section.trainerName ? nyraResolveTracked(section.trainerName, state.trainers) : null;
        let jockey = !section.trainerName && section.jockeyName ? nyraResolveTracked(section.jockeyName, jockeys) : null;
        if (!trainer && !jockey) {
          // Auto-track added 2026-10-11, user request — see
          // autoTrackUnverifiedSection()'s own comment. Unlike the other
          // news sources, this one already knows whether the unresolved
          // name was meant as a trainer or a jockey (section.role), set by
          // fetchNyraArticleSections()'s own connections-parsing — no
          // role-guessing needed here. Still logged to the existing
          // untracked-mentions review list below for visibility, even
          // though it's no longer blocking the note from being written.
          const rawName = section.trainerName || section.jockeyName;
          if (section.role === "jockey") {
            if (!jockeys.some((j) => j.toLowerCase() === rawName.toLowerCase())) {
              jockeys.push(rawName);
              jockeyState.jockeyMeta = jockeyState.jockeyMeta || {};
              jockeyState.jockeyMeta[rawName] = { source: "nyranews-auto-unverified", addedAt: new Date().toISOString() };
              rosterChanged = true;
            }
            jockey = rawName;
          } else {
            if (!state.trainers.some((t) => t.toLowerCase() === rawName.toLowerCase())) {
              state.trainers.push(rawName);
              state.trainerMeta[rawName] = { source: "nyranews-auto-unverified", addedAt: new Date().toISOString() };
              rosterChanged = true;
            }
            trainer = rawName;
          }
          untrackedFound.push({ track, role: section.role, name: rawName, speaker: section.speakerName, horse, link: item.link, title: item.title, seenAt: new Date().toISOString() });
          summary.untracked++;
        }
        const link = `${item.link}#${nyraHorseSlug(horse)}`;
        const dup = notes.find((n) => (n.trainer || "") === (trainer || "") && (n.jockey || "") === (jockey || "") && n.horse === horse && normalizeLinkForDedup(n.link) === normalizeLinkForDedup(link));
        if (dup) { summary.duplicates++; continue; }
        notes.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          trainer: trainer || "",
          jockey: jockey || "",
          horse,
          note: section.text,
          date,
          source: item.title,
          link,
          autoImported: true,
          sentiment: null,
          importedVia: "nyra-news",
          capturedAt: new Date().toISOString(),
        });
        addedAny = true;
        summary.written++;
      }
    }

    // Save first, THEN mark articles imported: if this run is ever cut short
    // (e.g. a CPU limit), nothing is marked and the next run simply redoes
    // them — dedupe above keeps that from creating duplicates.
    if (rosterChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await env.STABLE_KV.put("jockeys", JSON.stringify(jockeyState.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(jockeyState.jockeyMeta || {}));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes)); // one write for the whole run
    }
    if (addedAny || rosterChanged) await bumpDataVersion(env);
    summary.rosterChanged = rosterChanged;
    for (const link of done) await env.STABLE_KV.put(nyraSeenKvKey(link), "1", { expirationTtl: 60 * 60 * 24 * 60 });
    if (untrackedFound.length) {
      // Merge into the review list; written only if it actually changed.
      const raw = await env.STABLE_KV.get(NYRA_UNTRACKED_KV_KEY);
      const list = raw ? JSON.parse(raw) : [];
      const keyOf = (u) => `${u.name}|${u.horse}|${u.link}`;
      const known = new Set(list.map(keyOf));
      const fresh = untrackedFound.filter((u) => !known.has(keyOf(u)));
      if (fresh.length) await env.STABLE_KV.put(NYRA_UNTRACKED_KV_KEY, JSON.stringify([...fresh, ...list].slice(0, NYRA_UNTRACKED_MAX)));
    }
    return summary;
  } catch (err) {
    console.error("NYRA News import failed", err.message);
    return { ...summary, error: err.message };
  }
}

// ---------- BloodHorse News (job #24) ----------
// Confirmed real ask 2026-09-18: "pull quotes from these rss feeds as well"
// (https://www.bloodhorse.com/horse-racing/pages/rss — a landing page
// listing several category feeds, not a feed itself; BLOODHORSE_FEED_URL
// below is the real one, verified directly). Existing prior research in
// this codebase (see job #17's own comment) flagged bloodhorse.com as
// Incapsula-blocked — re-verified 2026-09-18 and that's now stale: both the
// RSS feed and individual article pages return real content to a plain
// fetch with a browser User-Agent, no challenge shell. Worth re-checking
// occasionally rather than trusting either finding forever.
//
// Architecturally different from jobs #7/#17/#19/#20 on purpose. Those are
// entirely client-triggered (index.html polls the Worker's read-only
// endpoint, matches trainers, dedupes via localStorage, writes the notes
// itself) — which is exactly what caused a real incident this same day:
// opening the app in a browser that had never run those polls before
// replayed the ENTIRE import history from scratch, since localStorage is
// per-device with no server memory of what had already been processed.
// This job instead runs entirely inside the Worker — fetch, parse, match
// against tracked trainers (resolveTrackedTrainer(), same function jobs
// #7/#17 rely on client-side), and write, all in one place — running on
// SIDE_JOBS_CRON's twice-daily slot (see that cron's own comment; moved off
// job #16's Cron Trigger 2026-10-02) rather than depending on anyone's
// browser ever being open.
// Dedup is server-side KV, one key per article ID (bloodhorseSeenKvKey(),
// same one-flag-per-item shape as raceNotifyKvKey() — deliberately NOT one
// big JSON set, which would need a read-modify-write on every single check
// and reintroduce exactly the KV race this project has already hit more
// than once), TTL'd so the keys don't accumulate forever. GET
// /debug-run-bloodhorse triggers this on demand.
//
// Horse identification: BloodHorse's own house style doesn't use NYRA's
// "[post N, Jockey]" bracket convention, so this doesn't attempt NYRA's
// multi-horse-per-article tracking — extractNyraTitleHorse() (a generic
// "does this headline lead with a capitalized name" heuristic despite the
// name, already reused across sources the same way lastNameKey() and
// resolveTrackedTrainer() are) supplies ONE lead horse per article from its
// headline, and every quote found gets attached to that horse. An article
// whose headline isn't horse-led (most BloodHorse content — facilities,
// sales, policy news) correctly yields nothing, same "no guess" acceptance
// as every other job here. NYRA_RETIRED_HORSE_SIGNAL_RE (also reused as-is)
// filters retirement/legacy pieces the same way it does for job #20.
// Widened from a single feed ("thoroughbred-racing") after a direct
// same-day comparison of all 5 of BloodHorse's category feeds: confirmed
// most of the real race-recap trainer-quote content (post-race stakes
// wrap-ups like "Leading Change Pulls the Upset in Travers Stakes") lives
// in "thoroughbred-breaking-news" and "todays-headlines" instead, which
// "thoroughbred-racing" alone was missing entirely. Left off
// "thoroughbred-breeding" and "thoroughbred-sales" — confirmed those two
// don't carry race-recap trainer-quote content, just breeding/sales news.
const BLOODHORSE_FEED_URLS = [
  "https://www.bloodhorse.com/horse-racing/feeds/news/thoroughbred-racing",
  "https://www.bloodhorse.com/horse-racing/feeds/news/thoroughbred-breaking-news",
  "https://www.bloodhorse.com/horse-racing/feeds/news/todays-headlines",
];
const BLOODHORSE_MAX_ARTICLES_PER_RUN = 40; // was 15 — see MAX_ARTICLES_PER_RUN's own comment on why these all went up 2026-11-13

// Title-level topic filter, checked before extractNyraTitleHorse() (and
// before the article fetch, saving a wasted request) — added after
// BloodHorse's widened 3-feed pull's first real backlog run produced two
// live false positives: a Keeneland yearling-sale purchase ("Amo Racing
// Lands $1.65M Up to the Mark Colt") got its buyer's name extracted as a
// "horse," and a jockey-hospitalization story ("Geroux 'In Good Spirits'
// While Remaining in ICU") got the JOCKEY's surname extracted as a horse
// entirely — neither is a race-recap trainer quote, and the second isn't
// even about a horse. Same "no guess beats a wrong guess" philosophy as
// NYRA_RETIRED_HORSE_SIGNAL_RE, just aimed at a different pair of off-topic
// categories a wide industry-news feed pulls in that a single race-only
// feed didn't. Not BloodHorse-specific despite where it was first needed —
// TDN's main feed (job #25) is the same kind of general industry-news mix
// (sale recaps, injury news, race recaps all mixed together) and hits the
// exact same two categories, so this is shared across both rather than
// duplicated per source.
const NON_RACE_SIGNAL_RE =
  /\$[\d,.]+\s?(?:million|thousand|[MK]\b)|\bKeeneland Sale\b|\byearling\b|\bauction\b|\bsale-topping\b|\bBook \d\b|\bhospitalized\b|\bhospital\b|\bICU\b|\bintensive care\b|\bsurgery\b|\bcritical condition\b/i;


function bloodhorseSeenKvKey(articleId) {
  return `bloodhorse:seen:${String(articleId).replace(/[^a-z0-9]/gi, "").slice(0, 40)}`;
}

// Quote-attribution gate, either order ("X said Y" is the "before" form
// here from the reader's perspective — quote first, name after — since
// that's the dominant house style at both sources this is used for
// (BloodHorse and TDN's main feed, confirmed directly against real
// articles from each); the reverse ("said X: 'quote'") is checked as a
// fallback). Matches HRN's own "quote is the relevance filter" approach
// (job #17) — an article with plenty of "trainer X" mentions but zero
// actual quoted speech yields nothing, rather than guessing at
// unattributed prose. Not BloodHorse-specific despite the name it was
// first written under — genuinely generic given paragraphs/a title
// horse guess/the tracked trainer list, so job #25 (TDN main feed) reuses
// it as-is rather than duplicating the same regex pair a second time.
function extractGenericQuoteSections(paragraphs, titleHorseGuess, trackedTrainers, trackedJockeys = [], knownHorseNames = []) {
  // Fallback for a headline that doesn't lead with the horse at all (a
  // trainer-led or event-led title — "Aidan O'Brien Eyes Group 1 Record
  // With Lambourn In Bahrain" never produces a usable extractNyraTitleHorse()
  // guess) — added 2026-11-13, user's explicit call to stop silently
  // skipping real quote-bearing articles just because their headline isn't
  // horse-first. Scans the WHOLE body against every horse name that's ever
  // appeared on a stored note (same lexicon nyraHorsesInArticle() and the
  // manual-paste horse-guess both already use), trusted only when exactly
  // one distinct known horse turns up — same "no guess beats a wrong guess"
  // bar as every other fallback in this file.
  let horseGuess = titleHorseGuess;
  if (!horseGuess && knownHorseNames.length) {
    const lex = nyraLexiconRe(knownHorseNames, 1);
    const matches = new Set();
    for (const para of paragraphs) {
      for (const m of nyraNorm(para).matchAll(lex.re)) {
        const display = lex.byNorm.get(m[0].toLowerCase());
        if (display) matches.add(display);
      }
    }
    if (matches.size === 1) horseGuess = [...matches][0];
  }
  if (!horseGuess) return [];
  titleHorseGuess = horseGuess;
  // Body cross-check: the guessed phrase must actually appear somewhere in
  // the article's own paragraphs, verbatim, or it's discarded — added
  // after testing job #25 (TDN main feed) against a real random batch of
  // fetched titles turned up a materially higher garbage-guess rate than
  // BloodHorse ever showed (TDN's headlines are far more editorial/punny —
  // "Daughter Of Group 1 Winner Ballydoyle Set For Gowran Debut" guessed
  // "Daughter Of Group" instead of the real horse "Ballydoyle"; "Render
  // Judgment Vet Scratch from Jockey Club Gold Cup" over-captured "Vet
  // Scratch" onto the real horse "Render Judgment"; "Stewart Elliott
  // Reaches 6000 Win Milestone..." guessed a JOCKEY's own name, not a
  // horse at all). Confirmed directly against these three real articles:
  // the bad guess appears ZERO times in the body in every case, while a
  // real horse name (even one only mentioned once in a short article,
  // like "Render Judgment") still clears a >=1 bar — so ">=1 occurrence"
  // is the right threshold, not >=2, which would have wrongly rejected
  // that legitimate single-mention case. This check is here (not only in
  // the BloodHorse/TDN callers) so every current and future caller of this
  // shared function gets the same safety net for free.
  const guessAppearsInBody = paragraphs.some((p) => p.includes(titleHorseGuess));
  if (!guessAppearsInBody) return [];
  // Same contamination check added to extractNyraSections() earlier this
  // same day, for the same reason: extractNyraTitleHorse() (reused as-is
  // here) can't tell a trainer-led headline from a horse-led one on its
  // own — confirmed real on a live BloodHorse title ("Our Moneyman Brings
  // Calhoun Back to Pennsylvania Derby"), which produced the guess "Our
  // Moneyman Brings Calhoun Back" instead of stopping at the horse's name.
  // Rather than guess which word range is real, discard the whole guess
  // when a tracked trainer's name shows up inside it — no note beats a
  // wrong one. Checked by LAST NAME, not the full tracked string: the real
  // headline above contains only "Calhoun," never the full tracked
  // "William Bret Calhoun," so a full-string .includes() (what
  // extractNyraSections() itself uses, working from surname-only
  // attributions built up locally per article) missed it entirely in
  // testing — confirmed real, not theoretical.
  const guessWords = titleHorseGuess.split(/\s+/).map((w) => w.toLowerCase().replace(/[.,]/g, ""));
  if (trackedTrainers.some((name) => guessWords.includes(lastNameKey(name)))) return [];
  // Confirmed real gap testing against a live article (2026-09-18): the
  // dominant BloodHorse house style is `"Quote," Name said.` — the name
  // sits BETWEEN the quote and the verb, not after it. quoteFirstRe
  // originally expected the verb before the name (matched nothing on a
  // real article that had 18 clearly-quoted paragraphs); fixed to require
  // the name immediately after the quote's closing punctuation, verb last.
  // nameFirstRe covers the other real style, `Name said, "Quote."`.
  // Widened 2026-11-13 (user's explicit call: catch every quote even with
  // imperfect formatting) — same patterns already proven out for the
  // manual-paste feature's extractManualQuoteCandidates(): more verbs
  // (explained/continued/commented/stated/told X), a bare colon
  // attribution with no verb at all ("Name: 'Quote'"), a trailing em-dash
  // byline, and the inverted AP-style "Quote," said Name (verb before the
  // name, which neither quoteFirstRe nor nameFirstRe below can match since
  // both expect the verb immediately next to the name).
  const sections = {}; // "trainer:key" / "jockey:key" -> { role, name, parts: [] }
  const NAME_RUN = "[A-Z][A-Za-z.’'-]+(?:\\s[A-Z][A-Za-z.’'-]+){0,2}";
  const VERB_RUN = "(?:said|noted|added|wrote|explained|continued|commented|stated|told\\s+\\w[\\w .]*)";
  // Optional role noun between the quote/verb and the name ("trainer NAME
  // said", "said trainer NAME") — confirmed real 2026-11-13, the actual
  // reason HRN's own extractor was matching zero quotes even after the
  // verb/format widening above: this house style is common across sources,
  // not HRN-specific, see extractHrnSections()'s identical comment for the
  // real example that caught it.
  const ROLE_PREFIX = "(?:(?:[Tt]rainer|[Jj]ockey|[Oo]wner|[Cc]o-trainer|[Aa]ssistant(?:\\s+trainer)?)\\s+)?";
  // Trailing optional continuation quote — confirmed real 2026-11-13 (user
  // report: manual-paste "cuts off whenever the quote ends and says 'Morley
  // said'"): a very common convention splits one person's quote across TWO
  // quoted segments with the attribution sitting in between — `"First
  // part," Morley said. "Second part."` — the second segment is the SAME
  // quote continuing, not a new one. Without this, quoteFirstRe only ever
  // captured the first segment and silently dropped everything after
  // "Morley said." Optional (0 or 1) so a quote with no continuation still
  // matches exactly as before.
  const quoteFirstRe = new RegExp(`[“"]([^”"]{8,600})[”"],?\\s*${ROLE_PREFIX}(${NAME_RUN})\\s+${VERB_RUN}\\b[.:]?\\s*(?:[“"]([^”"]{0,600})[”"])?`, "g");
  const nameFirstRe = new RegExp(`\\b${ROLE_PREFIX}(${NAME_RUN})\\s+${VERB_RUN}[,:]?\\s*[“"]([^”"]{8,600})[”"]`, "g");
  const colonAttributionRe = new RegExp(`\\b${ROLE_PREFIX}(${NAME_RUN}):\\s*[“"]([^”"]{8,600})[”"]`, "g");
  const dashBylineRe = new RegExp(`[“"]([^”"]{8,600})[”"]\\s*[—–]\\s*${ROLE_PREFIX}(${NAME_RUN})\\b`, "g");
  const invertedVerbFirstRe = new RegExp(`[“"]([^”"]{8,600})[”"],?\\s+(?:said|added|noted|explained|continued|commented|stated)\\s+${ROLE_PREFIX}(${NAME_RUN})\\b`, "g");
  // A sentence that opens with a capitalized pronoun directly before the
  // attribution verb ("She said, '...'") matches either regex exactly like
  // a real name would, and since 2026-10-11's auto-track-everyone-
  // unverified policy, an unresolved "name" gets filed as a brand new
  // trainer rather than discarded — confirmed real on a live Sky Sports
  // article (job #32's first real quote after its title-guess fix landed):
  // "She" got auto-tracked as a trainer. A real human name is never a bare
  // pronoun, so this is a safe, universal reject with no false-negative
  // risk — placed here (not only in a per-source caller) so every current
  // and future caller of this shared function gets the same safety net for
  // free, same reasoning as the body-presence and trainer-collision checks
  // above.
  const COMMON_PRONOUN_RE = /^(he|she|it|they|his|her|their|him|them|i|we|you)$/i;
  for (const para of paragraphs) {
    if (NYRA_RETIRED_HORSE_SIGNAL_RE.test(para)) continue;
    const found = [];
    for (const m of para.matchAll(quoteFirstRe)) found.push({ quote: m[1].trim() + (m[3] ? " " + m[3].trim() : ""), name: m[2].trim() });
    for (const m of para.matchAll(nameFirstRe)) found.push({ quote: m[2].trim(), name: m[1].trim() });
    for (const m of para.matchAll(colonAttributionRe)) found.push({ quote: m[2].trim(), name: m[1].trim() });
    for (const m of para.matchAll(dashBylineRe)) found.push({ quote: m[1].trim(), name: m[2].trim() });
    for (const m of para.matchAll(invertedVerbFirstRe)) found.push({ quote: m[1].trim(), name: m[2].trim() });
    for (const { quote, name } of found) {
      if (COMMON_PRONOUN_RE.test(name)) continue;
      // Trainer checked first, same priority order as before this jockey
      // fallback existed — a name that happens to resolve against BOTH
      // rosters (same last+first name, different people, confirmed
      // possible though rare) keeps going to the trainer, not silently
      // flipping to jockey depending on fallback order.
      let role = "trainer";
      let resolved = resolveTrackedTrainer(name, trackedTrainers);
      if (!resolved) {
        resolved = resolveTrackedTrainer(name, trackedJockeys);
        role = "jockey";
      }
      let verified = true;
      if (!resolved) {
        // Unmatched in EITHER roster — added 2026-10-11, user request ("we
        // want all quotes, even for a non-tracked trainer... auto-import
        // every quote and trainer and jockey, audit Sunday mornings"): use
        // the raw extracted name as-is rather than discarding, defaulting
        // to role "trainer" since nothing here can tell a new trainer apart
        // from a new jockey — the caller auto-tracks it and tags the
        // resulting note/roster entry unverified so the weekly audit can
        // find it. Still skipped when `name` is ambiguous rather than
        // simply absent (resolveTrackedTrainer returns null for both, so
        // this can't tell them apart either — accepted, same reasoning as
        // the rest of this function's "don't guess further" posture).
        resolved = name;
        verified = false;
        // 2026-12-11: a speaker that can't be a person's full name (a bare
        // surname or first name — "Brown", "Chris" — or a placeholder) must
        // not become a roster entry or a note label: the quote is kept on
        // the horse with no trainer/jockey, and the speaker's label stays in
        // the text. verified=true so no caller auto-tracks it.
        if (!isPlausiblePersonName(name)) {
          role = "unattributed";
          verified = true;
        }
      }
      // Known accepted limitation, not a bug: every quote found anywhere in
      // the article gets attached to the ONE lead horse from the headline —
      // no NYRA-style bracket convention exists here to track a horse
      // change mid-article. A multi-horse piece that quotes a second
      // trainer about a DIFFERENT horse (confirmed this happens in
      // practice — a rival's reaction quote in the same recap) will
      // misfile that second quote under the lead horse. Accepted for now
      // given this source's unverified-in-advance structure; revisit if it
      // turns out to happen often once this is actually running.
      const key = role === "unattributed" ? `unattributed:${resolved.toLowerCase()}` : `${role}:${lastNameKey(resolved)}`;
      if (!sections[key]) sections[key] = { role, name: resolved, verified, parts: [] };
      sections[key].parts.push(quote);
    }
  }
  return Object.values(sections).map((s) => ({
    trainerName: s.role === "trainer" ? s.name : null,
    jockeyName: s.role === "jockey" ? s.name : null,
    verified: s.verified,
    horseNames: [titleHorseGuess],
    text: s.role === "unattributed" ? `${s.name}: ${s.parts.join(" ")}` : s.parts.join(" "),
  }));
}

// Auto-tracks a newly-discovered, unverified trainer/jockey name surfaced
// by extractGenericQuoteSections() (or any future caller with the same
// {trainerName|jockeyName, verified} shape) — user request 2026-10-11:
// "auto import every quote and trainer and jockey," with a weekly manual
// audit taking the place of upfront verification. Mutates
// state.trainers/trainerMeta or state.jockeys/jockeyMeta IN PLACE; the
// caller still owns persisting the change afterward (and re-sorting/
// rebuilding any resolver built off the old array). `sourceTag` should be
// source-specific (e.g. "bloodhorse-auto-unverified") so the roster UI and
// a future audit view can tell which pipeline vouched for which name.
// Returns true only when something was actually newly added.
function autoTrackUnverifiedSection(state, section, sourceTag) {
  if (section.verified !== false) return false;
  const isJockey = !!section.jockeyName;
  const name = isJockey ? section.jockeyName : section.trainerName;
  if (!name) return false;
  const list = isJockey ? state.jockeys : state.trainers;
  if (list.some((n) => n.toLowerCase() === name.toLowerCase())) return false;
  list.push(name);
  const meta = isJockey ? (state.jockeyMeta ??= {}) : (state.trainerMeta ??= {});
  meta[name] = { source: sourceTag, addedAt: new Date().toISOString() };
  return true;
}

// ---------- Manual article import (job #27) ----------
// Added 2026-09-24 specifically as a legitimate path around DRF's new
// bot-detection block (see project_drf_server_side_import_blocked memory) —
// a human reading the article in their own browser pastes its text in, no
// fetch/proxy on this app's end at all, same "no scraping, just typing
// faster" spirit as the existing per-trainer paste-and-extract workflow
// (stablePasteInput/stable-extract-btn in index.html). Deliberately generic
// (works for ANY source's prose, not just DRF) rather than another
// source-specific parser.
//
// Unlike extractGenericQuoteSections() above, this does NOT require or use
// a guessed lead horse — that function's one-horse-per-article assumption
// doesn't fit a manual multi-horse article, and there's no <meta keywords>
// crutch to lean on for a plain-text paste the way extractDrfSections() has.
// Instead every found quote is returned on its own, with a nullable
// resolved trainer, and the CLIENT asks a human to type in the horse name
// (and fix the trainer, if it didn't resolve) before saving — same
// "human confirms, no guess beats a wrong guess" backstop the paste-and-
// extract workflow already uses for its own horse field.
// Widened 2026-11-02 — confirmed real misses: the original two patterns only
// caught "said/noted/added/wrote" directly next to the name, so a LOT of
// real press-quote styles this app's own sources actually use (interview
// transcripts, Q&A-style notebooks, a straight "Name: "Quote"" attribution
// with no verb at all, "told [outlet]", "explained", "continued",
// "commented", an em-dash byline after the quote, the inverted AP-style
// "Quote," said Name) silently produced zero candidates even when the
// pasted text obviously had quotes in it. Five patterns now, covering:
// verb-attribution in both name-first and name-last order (verb list
// expanded), colon-attribution with no verb, and quote-then-em-dash-name.
// Still just generates editable candidate cards for a human to confirm/
// discard — a looser regex here is low-risk, not a direct-to-storage write.
function extractManualQuoteCandidates(bodyText, trackedTrainers, knownHorseNames = []) {
  const paragraphs = bodyText.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  // Same known-horse lexicon nyraHorsesInArticle() uses (see this
  // function's caller) — lets a candidate's horse field get pre-filled from
  // its OWN paragraph's text instead of leaving every single candidate
  // blank (the only horse guess available before this was a single
  // whole-article title guess, useless for a manual paste with no title at
  // all, and useless once an article covers more than one horse). Only
  // trusted when exactly one distinct known horse turns up in that
  // paragraph — same "no guess beats a wrong guess" rule used everywhere
  // else in this app's auto-extraction.
  const lex = knownHorseNames.length ? nyraLexiconRe(knownHorseNames, 1) : null;
  const NAME = "[A-Z][A-Za-z.’'-]+(?:\\s[A-Z][A-Za-z.’'-]+){0,2}";
  const VERB = "(?:said|noted|added|wrote|explained|continued|commented|stated|told\\s+\\w[\\w .]*)";
  // Optional role noun between the quote/verb and the name ("trainer NAME
  // said", "said trainer NAME") — confirmed real 2026-11-13 (see
  // extractHrnSections()'s identical comment for the real example that
  // caught this): common enough across real articles that a pasted one can
  // easily hit it too. Not captured into the name itself.
  const ROLE_PREFIX = "(?:(?:[Tt]rainer|[Jj]ockey|[Oo]wner|[Cc]o-trainer|[Aa]ssistant(?:\\s+trainer)?)\\s+)?";
  // Trailing optional continuation quote — confirmed real 2026-11-13 (user
  // report: "it cuts off whenever the quote ends and says 'Morley said'"):
  // a very common convention splits one person's quote across TWO quoted
  // segments with the attribution in between — `"First part," Morley
  // said. "Second part."` — the second segment is the SAME quote
  // continuing, not a new one. Without this, quoteFirstRe only ever
  // captured the first segment and silently dropped everything after
  // "Morley said." Optional (0 or 1) so a quote with no continuation
  // still matches exactly as before.
  const quoteFirstRe = new RegExp(`[“"]([^”"]{8,600})[”"],?\\s*${ROLE_PREFIX}(${NAME})\\s+${VERB}\\b[.:]?\\s*(?:[“"]([^”"]{0,600})[”"])?`, "g");
  const nameFirstRe = new RegExp(`\\b${ROLE_PREFIX}(${NAME})\\s+${VERB}[,:]?\\s*[“"]([^”"]{8,600})[”"]`, "g");
  // "Name: "Quote"" — no verb at all, the plain interview-transcript/
  // notebook style this app's own Kentucky HBPA/NYRA Broadcast pipelines
  // already produce (see e.g. the Brad Cox Q&A notes) and that a human
  // pasting a similar transcript runs into constantly.
  const colonRe = new RegExp(`\\b${ROLE_PREFIX}(${NAME}):\\s*[“"]([^”"]{8,600})[”"]`, "g");
  // "Quote" — Name — a trailing em/en-dash byline, common in pull-quotes
  // and some wire-style copy.
  const dashFirstRe = new RegExp(`[“"]([^”"]{8,600})[”"]\\s*[—–]\\s*${ROLE_PREFIX}(${NAME})\\b`, "g");
  // "Quote," said Name — the inverted AP-style order (verb BEFORE the name,
  // itself right after the quote) that plain name-first/quote-first
  // attribution misses entirely since those both expect the verb right
  // next to the name, not between the quote and the name.
  const invertedRe = new RegExp(`[“"]([^”"]{8,600})[”"],?\\s+(?:said|added|noted|explained|continued|commented|stated)\\s+${ROLE_PREFIX}(${NAME})\\b`, "g");
  const candidates = [];
  const seenSpans = new Set(); // dedupe a quote matched by more than one pattern (rare but possible on ambiguous punctuation)
  for (const para of paragraphs) {
    const found = [];
    for (const m of para.matchAll(quoteFirstRe)) found.push({ quote: m[1].trim() + (m[3] ? " " + m[3].trim() : ""), rawName: m[2].trim() });
    for (const m of para.matchAll(nameFirstRe)) found.push({ quote: m[2].trim(), rawName: m[1].trim() });
    for (const m of para.matchAll(colonRe)) found.push({ quote: m[2].trim(), rawName: m[1].trim() });
    for (const m of para.matchAll(dashFirstRe)) found.push({ quote: m[1].trim(), rawName: m[2].trim() });
    for (const m of para.matchAll(invertedRe)) found.push({ quote: m[1].trim(), rawName: m[2].trim() });
    let horseGuess = null;
    if (lex) {
      const matches = new Set();
      for (const m of nyraNorm(para).matchAll(lex.re)) {
        const display = lex.byNorm.get(m[0].toLowerCase());
        if (display) matches.add(display);
      }
      if (matches.size === 1) horseGuess = [...matches][0];
    }
    for (const { quote, rawName } of found) {
      const dedupeKey = `${quote}|${rawName}`;
      if (seenSpans.has(dedupeKey)) continue;
      seenSpans.add(dedupeKey);
      const resolved = resolveTrackedTrainer(rawName, trackedTrainers);
      candidates.push({ rawName, resolvedTrainer: resolved, quote, horseGuess });
    }
  }
  return candidates;
}

// Domains the manual-import "just paste a link" auto-fetch (added
// 2026-09-25) refuses to even try — checked BEFORE attempting a fetch, so
// a domain that's asked to be left alone (drf.com, currently cooling down
// from a bot-detection block — see project_drf_server_side_import_blocked
// memory) never gets one more request from this app while that's ongoing,
// auto-fetch or not. Add a domain here (and remove once resolved) rather
// than letting auto-fetch discover a fresh block the hard way.
const MANUAL_IMPORT_NO_FETCH_DOMAINS = new Set(["drf.com"]);

// Guesses ONE horse name from a page/article title for the manual-import
// auto-fetch path (added 2026-09-25) — same extractNyraTitleHorse() already
// proven for BloodHorse/TDN, with the SAME two safety checks
// extractGenericQuoteSections() already applies (kept as a separate small
// function rather than refactoring that one, to avoid any risk to its
// already-proven BloodHorse/TDN behavior): the guess must actually appear
// in the article's own body text, and must not collide with a tracked
// trainer's surname (a headline naming the trainer before the horse reads
// as a "capitalized word run" identically to a real horse name otherwise).
function guessHorseFromTitleSafely(title, paragraphs, trackedTrainers) {
  const guess = extractNyraTitleHorse(title);
  if (!guess) return null;
  if (!paragraphs.some((p) => p.includes(guess))) return null;
  const guessWords = guess.split(/\s+/).map((w) => w.toLowerCase().replace(/[.,]/g, ""));
  if (trackedTrainers.some((name) => guessWords.includes(lastNameKey(name)))) return null;
  return guess;
}

// Runs on SIDE_JOBS_CRON's twice-daily slot (moved off job #16's Cron
// Trigger 2026-10-02 — see that cron's own comment) — unlike
// backfillRaceDayResults()/dedupeStableTourNotes(), which are gated to the
// once-daily slot, this is cheap enough (BLOODHORSE_MAX_ARTICLES_PER_RUN
// caps it) and benefits from checking twice a day, not once. Also reachable
// on demand at GET /debug-run-bloodhorse.
async function runBloodHorseImport(env) {
  let checked = 0;
  let written = 0;
  try {
    // One article (e.g. a Travers recap) routinely appears in more than one
    // of these feeds — dedupe by article id across all of them BEFORE the
    // per-article seen-check below, so a cross-listed article is only
    // fetched/processed once per run.
    const itemsById = new Map();
    for (const feedUrl of BLOODHORSE_FEED_URLS) {
      const listRes = await fetch(feedUrl, {
        headers: { "User-Agent": BROWSER_UA },
        cf: { cacheTtl: 900, cacheEverything: true },
      });
      if (!listRes.ok) {
        console.error(`BloodHorse feed ${feedUrl} returned HTTP ${listRes.status}`);
        continue; // one bad feed shouldn't sink the whole run
      }
      const listXml = await listRes.text();
      for (const m of listXml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const block = m[1];
        const link = (block.match(/<link>(.*?)<\/link>/) || [])[1];
        const title = decodeEntities((block.match(/<title>(.*?)<\/title>/) || [])[1] || "").trim();
        const idMatch = link && link.match(/\/articles\/(\d+)\//);
        if (!link || !title || !idMatch) continue;
        if (!itemsById.has(idMatch[1])) itemsById.set(idMatch[1], { link, title, id: idMatch[1] });
      }
    }
    // Sorted newest-first by article id before the per-run cap below —
    // without this, merged-in-feed-order meant the cap could fill up
    // entirely from one feed's (already-seen) items before ever reaching
    // the other feeds' items, confirmed real on the first live run after
    // widening to 3 feeds (checked:0 while 39 genuinely new articles sat
    // unprocessed in the other two feeds).
    const items = [...itemsById.values()].sort((a, b) => Number(b.id) - Number(a.id));

    const state = await readNotesTrainersAndJockeys(env);
    const notes = state.notes;
    // readNotesTrainersAndJockeys() doesn't carry trainerMeta/jockeyMeta
    // (most of its callers never need them) — read separately here since
    // auto-tracking a new name (autoTrackUnverifiedSection) needs to record
    // provenance the same way POST /trainers and /jockeys do. Initialized
    // as real objects (not left undefined) so they're always safe to
    // JSON.stringify even on a run that never actually adds anyone.
    const [trainerMetaRaw, jockeyMetaRaw] = await Promise.all([
      env.STABLE_KV.get("trainerMeta"),
      env.STABLE_KV.get("jockeyMeta"),
    ]);
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    state.jockeyMeta = jockeyMetaRaw ? JSON.parse(jockeyMetaRaw) : {};
    let addedAny = false;
    let rosterChanged = false;

    // Walks the FULL merged/sorted list, not just its first
    // BLOODHORSE_MAX_ARTICLES_PER_RUN entries — an already-seen item costs
    // only a cheap KV read and doesn't count against the cap, so the run
    // keeps advancing past a seen prefix into older unseen articles rather
    // than idling once the newest N happen to already be seen. Confirmed
    // real: with the top 15 (by id) already marked seen, the old
    // items.slice(0, 15) version returned checked:0 forever even with ~49
    // genuinely unseen older articles still sitting further down the list.
    for (const item of items) {
      if (checked >= BLOODHORSE_MAX_ARTICLES_PER_RUN) break;
      const seenKey = bloodhorseSeenKvKey(item.id);
      if (await env.STABLE_KV.get(seenKey)) continue;
      checked++;
      try {
        if (NYRA_RETIRED_HORSE_SIGNAL_RE.test(item.title)) continue;
        if (NON_RACE_SIGNAL_RE.test(item.title)) continue;
        // No "if (!titleHorseGuess) continue" here anymore (removed
        // 2026-11-13) — a trainer-led or event-led headline still gets its
        // body fetched now, since extractGenericQuoteSections() can fall
        // back to a known-horse lexicon scan of the body itself. Only a
        // title that also fails the NON_RACE/retired-horse signal checks
        // above AND the lexicon fallback inside that function ends up with
        // nothing, same as before, just a wider net.
        const titleHorseGuess = extractNyraTitleHorse(item.title);
        const articleRes = await fetch(item.link, {
          headers: { "User-Agent": BROWSER_UA },
          cf: { cacheTtl: 3600, cacheEverything: true },
        });
        if (!articleRes.ok) continue;
        const html = await articleRes.text();
        const bodyIdx = html.indexOf('class="article-body"');
        if (bodyIdx === -1) continue;
        const bodyHtml = html.slice(bodyIdx, Math.min(bodyIdx + 20000, html.length));
        const paragraphs = [...bodyHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
          .map((pm) => decodeEntities(pm[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim())
          .filter(Boolean);
        if (!paragraphs.length) continue;
        const sections = extractGenericQuoteSections(paragraphs, titleHorseGuess, state.trainers, state.jockeys, notes.map((n) => n.horse).filter(Boolean));
        for (const section of sections) {
          if (autoTrackUnverifiedSection(state, section, "bloodhorse-auto-unverified")) rosterChanged = true;
          for (const horseName of section.horseNames) {
            const dup = notes.find((n) => (section.trainerName ? n.trainer === section.trainerName : n.jockey === section.jockeyName) && n.horse === horseName && normalizeLinkForDedup(n.link) === normalizeLinkForDedup(item.link));
            if (dup) continue;
            notes.push({
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              trainer: section.trainerName || "",
              jockey: section.jockeyName || "",
              horse: horseName,
              note: section.text,
              date: "",
              source: item.title,
              link: item.link,
              autoImported: true,
              sentiment: null,
              importedVia: "bloodhorse",
              capturedAt: new Date().toISOString(),
            });
            addedAny = true;
            written++;
          }
        }
      } finally {
        // Marked seen even on a no-match article (0 sections, no horse
        // guess, retirement-filtered, fetch failure) — same reasoning as
        // every other seen-flag in this file: an article that yielded
        // nothing today won't yield anything on a re-check either, and not
        // marking it would mean re-fetching it forever.
        await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
      }
    }

    if (rosterChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await env.STABLE_KV.put("jockeys", JSON.stringify(state.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
    }
    if (addedAny || rosterChanged) await bumpDataVersion(env);
    return { checked, written, rosterChanged };
  } catch (err) {
    console.error("BloodHorse import failed", err.message);
    return { checked, written, error: err.message };
  }
}

// ---------- TDN main feed (job #25) ----------
// Widens job #7's TDN coverage beyond just the Saratoga Notebook tag feed
// (TDN_NOTEBOOK_FEED_URL) — that job's parser (extractTdnSections) is
// finely tuned to the Notebook column's own sequential-blurb format
// (multiple trainers back to back, "trainer NAME" triggers), which
// doesn't fit TDN's general news articles at all. This instead treats
// TDN's main feed the same generic way BloodHorse (job #24) is treated:
// one lead horse guessed from the headline, every quote found in the body
// attached to it — reusing extractGenericQuoteSections() as-is rather
// than writing a third copy of the same quote-attribution regex pair.
//
// Confirmed directly against real fetched articles (2026-09-18): TDN's
// main-feed articles use the SAME itemprop="articleBody" marker job #7's
// extractTdnArticleBody() already parses (reused as-is here — it returns
// the raw body HTML, so the <p> extraction/decode step below matches
// BloodHorse's own inline version exactly, not something new), and the
// SAME dominant "Quote," Name said. attribution style BloodHorse uses.
//
// Dedup key is the URL SLUG, not a numeric article ID — TDN's RSS <item>
// carries no <guid> separate from its <link>, and the link itself has no
// number anywhere (https://www.thoroughbreddailynews.com/some-slug/,
// confirmed real), unlike BloodHorse's /articles/NNNN/ convention. A
// WordPress permalink slug doesn't change once published, so it's just as
// stable a per-article key as a numeric ID would be.
const TDN_MAIN_FEED_URL = "https://www.thoroughbreddailynews.com/feed/";
const TDN_MAIN_MAX_ARTICLES_PER_RUN = 40; // was 15 — see MAX_ARTICLES_PER_RUN's own comment on why these all went up 2026-11-13

function tdnMainSlugFromLink(link) {
  const m = /\/([a-z0-9-]+)\/?$/i.exec((link || "").split(/[?#]/)[0]);
  return m ? m[1] : null;
}
function tdnMainSeenKvKey(slug) {
  return `tdnmain:seen:${String(slug).replace(/[^a-z0-9]/gi, "").slice(0, 40)}`;
}

// Runs on SIDE_JOBS_CRON's twice-daily slot the same way BloodHorse (job
// #24) does — see that job's own comment on why both daily fires (not just
// the once-daily slot) make sense here. Also reachable on demand at GET
// /debug-run-tdn-main.
async function runTdnMainImport(env) {
  let checked = 0;
  let written = 0;
  try {
    const listRes = await fetch(TDN_MAIN_FEED_URL, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 900, cacheEverything: true },
    });
    if (!listRes.ok) throw new Error(`TDN main feed returned HTTP ${listRes.status}`);
    const listXml = await listRes.text();
    const items = [];
    for (const m of listXml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const block = m[1];
      const link = (block.match(/<link>(.*?)<\/link>/) || [])[1];
      const title = decodeEntities((block.match(/<title>(.*?)<\/title>/) || [])[1] || "").trim();
      const slug = link ? tdnMainSlugFromLink(link) : null;
      if (!link || !title || !slug) continue;
      items.push({ link, title, slug });
    }

    const state = await readNotesTrainersAndJockeys(env);
    const notes = state.notes;
    // See runBloodHorseImport()'s identical comment — trainerMeta/
    // jockeyMeta aren't part of readNotesTrainersAndJockeys()'s return
    // shape, read separately for autoTrackUnverifiedSection()'s provenance.
    const [trainerMetaRaw, jockeyMetaRaw] = await Promise.all([
      env.STABLE_KV.get("trainerMeta"),
      env.STABLE_KV.get("jockeyMeta"),
    ]);
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    state.jockeyMeta = jockeyMetaRaw ? JSON.parse(jockeyMetaRaw) : {};
    let addedAny = false;
    let rosterChanged = false;

    // Feed's own order is already newest-first (standard RSS convention,
    // confirmed against a real fetch) — no cross-feed merge/re-sort needed
    // the way BloodHorse's 3-feed pull required, since this job only
    // watches one feed. Still walks the FULL list rather than a fixed
    // top-N slice, same fix BloodHorse needed for its own stalled-window
    // bug — an already-seen item costs only a cheap KV read and doesn't
    // block the run from reaching older unseen articles further down.
    for (const item of items) {
      if (checked >= TDN_MAIN_MAX_ARTICLES_PER_RUN) break;
      const seenKey = tdnMainSeenKvKey(item.slug);
      if (await env.STABLE_KV.get(seenKey)) continue;
      checked++;
      try {
        if (NYRA_RETIRED_HORSE_SIGNAL_RE.test(item.title)) continue;
        if (NON_RACE_SIGNAL_RE.test(item.title)) continue;
        // No "if (!titleHorseGuess) continue" here anymore (removed
        // 2026-11-13) — see BloodHorse's identical comment on why.
        const titleHorseGuess = extractNyraTitleHorse(item.title);
        const articleRes = await fetch(item.link, {
          headers: { "User-Agent": BROWSER_UA },
          cf: { cacheTtl: 3600, cacheEverything: true },
        });
        if (!articleRes.ok) continue;
        const html = await articleRes.text();
        const bodyHtml = extractTdnArticleBody(html);
        if (!bodyHtml) continue;
        const paragraphs = [...bodyHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
          .map((pm) => decodeEntities(pm[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim())
          .filter(Boolean);
        if (!paragraphs.length) continue;
        const sections = extractGenericQuoteSections(paragraphs, titleHorseGuess, state.trainers, state.jockeys, notes.map((n) => n.horse).filter(Boolean));
        for (const section of sections) {
          if (autoTrackUnverifiedSection(state, section, "tdnmain-auto-unverified")) rosterChanged = true;
          for (const horseName of section.horseNames) {
            const dup = notes.find((n) => (section.trainerName ? n.trainer === section.trainerName : n.jockey === section.jockeyName) && n.horse === horseName && normalizeLinkForDedup(n.link) === normalizeLinkForDedup(item.link));
            if (dup) continue;
            notes.push({
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              trainer: section.trainerName || "",
              jockey: section.jockeyName || "",
              horse: horseName,
              note: section.text,
              date: "",
              source: item.title,
              link: item.link,
              autoImported: true,
              sentiment: null,
              importedVia: "tdn-main",
              capturedAt: new Date().toISOString(),
            });
            addedAny = true;
            written++;
          }
        }
      } finally {
        // Same "an article that yielded nothing today won't yield anything
        // on a re-check either" reasoning as every other seen-flag here.
        await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
      }
    }

    if (rosterChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await env.STABLE_KV.put("jockeys", JSON.stringify(state.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
    }
    if (addedAny || rosterChanged) await bumpDataVersion(env);
    return { checked, written, rosterChanged };
  } catch (err) {
    console.error("TDN main feed import failed", err.message);
    return { checked, written, error: err.message };
  }
}

// ---------- 32. Sky Sports Racing news ----------
// Confirmed real 2026-10-20: three UK sources were checked for this (user
// specifically asked about Racing Post first) — Racing Post 406s every
// plain fetch (confirmed again, consistent with the existing hard boundary
// documented in CLAUDE.md; its only real API is a paid commercial product,
// not a fit for this project's free/keyless-only sources), At The Races
// 403s, and Racing TV returns 200 but is a JS-rendered SPA shell with no
// content in the raw HTML. Sky Sports Racing returns a real 200, is plain
// server-rendered HTML, and a live fetched article was confirmed to carry
// direct trainer AND jockey quotes about a named horse — same shape as
// BloodHorse/TDN main. No RSS feed found for this section, so discovery is
// a listing-page scrape (HRN's shape), but the actual quote/horse
// extraction reuses extractNyraTitleHorse()/extractGenericQuoteSections()
// completely unchanged — both are already markup-agnostic and proven
// across three other sources, so there was no reason to write new
// extraction logic just because the HTML tags differ.
const SKYSPORTS_NEWS_LIST_URL = "https://www.skysports.com/racing/news";
const SKYSPORTS_MAX_ARTICLES_PER_RUN = 30; // was 15 — see MAX_ARTICLES_PER_RUN's own comment on why these all went up 2026-11-13 (kept lower than the US sources — see feedback_nyra_track_priority memory, UK/Intl tracks are opportunistic-only here)

function skysportsArticleIdFromLink(link) {
  const m = /\/racing\/news\/(\d+)\//.exec(link || "");
  return m ? m[1] : null;
}
function skysportsSeenKvKey(articleId) {
  return `skysports:seen:${articleId}`;
}

// Confirmed real 2026-10-20 against a live fetched article: the title sits
// in an h1's own data-short-title="..." attribute as plain text — simpler
// and more robust than parsing the nested <h1><span> markup around it. The
// body lives in a <div class="sdc-article-body ...">; indexOf-bounded by
// the related-articles widget's own "sdc-site-tile" marker that reliably
// follows it, same approach as extractTdnArticleBody() above. A 20KB hard
// cap stands in for that marker on the rare page where it's missing (same
// "slice to the rest of the document" fallback spirit as TDN's version,
// just bounded here since Sky Sports pages run long with lots of
// boilerplate below the fold).
// Sky Sports headlines often lead with a venue or race name before a colon
// ("Ascot: Ombudsman simply supreme...", "Cesarewitch: Alphonse Le Grande
// edges..." — confirmed real on this job's first live run 2026-10-20: 8
// articles checked, 0 written). extractNyraTitleHorse()'s plain
// capitalized-word-run logic doesn't know the colon is there and swallows
// the venue into the guess ("Ascot: Ombudsman" instead of "Ombudsman"),
// which then never matches the body text verbatim and silently kills the
// whole extraction via extractGenericQuoteSections()'s own body-presence
// check. Guessing off the colon-stripped remainder fixes the dominant case;
// falling back to the plain full-title guess covers headlines with no
// colon at all.
//
// One more real failure mode this guards against: sometimes the
// colon-prefix IS the horse's own name ("Constitution Hill: Rossa Ryan to
// partner Nicky Henderson's star at San Siro"), and the remainder-only
// guess would then wrongly pick up the JOCKEY's name instead ("Rossa
// Ryan") — extractGenericQuoteSections()'s own safety net only rejects a
// guess colliding with a tracked TRAINER's surname, not a jockey's, so that
// one would otherwise slip through. Rejecting a guess that collides with
// either roster here closes that gap for this source specifically, same
// "no note beats a wrong one" principle as everywhere else in this file.
function skysportsTitleHorseGuess(title, trackedTrainers, trackedJockeys) {
  const colonMatch = title.match(/^[^:]{2,40}:\s*(.+)$/);
  const guess = (colonMatch && extractNyraTitleHorse(colonMatch[1])) || extractNyraTitleHorse(title);
  if (!guess) return null;
  const guessWords = guess.split(/\s+/).map((w) => w.toLowerCase().replace(/[.,]/g, ""));
  if (trackedJockeys.some((name) => guessWords.includes(lastNameKey(name)))) return null;
  if (trackedTrainers.some((name) => guessWords.includes(lastNameKey(name)))) return null;
  return guess;
}

function extractSkySportsTitle(html) {
  const m = html.match(/data-short-title="([^"]*)"/);
  return m ? decodeEntities(m[1]).trim() : "";
}
function extractSkySportsArticleBody(html) {
  const start = html.indexOf("sdc-article-body");
  if (start === -1) return "";
  const openEnd = html.indexOf(">", start) + 1;
  const end = html.indexOf("sdc-site-tile", openEnd);
  return end === -1 ? html.slice(openEnd, openEnd + 20000) : html.slice(openEnd, end);
}

// Runs on SIDE_JOBS_CRON's twice-daily slot, same as BloodHorse/TDN main —
// a news source benefits from twice-daily freshness the same way those do.
// Also reachable on demand at GET /debug-run-skysports.
async function runSkySportsImport(env) {
  let checked = 0;
  let written = 0;
  try {
    const listRes = await fetch(SKYSPORTS_NEWS_LIST_URL, {
      headers: { "User-Agent": BROWSER_UA },
      cf: { cacheTtl: 900, cacheEverything: true },
    });
    if (!listRes.ok) throw new Error(`Sky Sports Racing news list returned HTTP ${listRes.status}`);
    const listHtml = await listRes.text();
    const items = [];
    const seenLinks = new Set();
    for (const m of listHtml.matchAll(/href="(\/racing\/news\/\d+\/[a-z0-9-]+)"/g)) {
      const link = "https://www.skysports.com" + m[1];
      if (seenLinks.has(link)) continue;
      seenLinks.add(link);
      const id = skysportsArticleIdFromLink(link);
      if (!id) continue;
      items.push({ link, id });
    }

    const state = await readNotesTrainersAndJockeys(env);
    const notes = state.notes;
    // trainerMeta/jockeyMeta aren't part of readNotesTrainersAndJockeys()'s
    // return shape — read separately for autoTrackUnverifiedSection()'s
    // provenance, same as every other caller of that function.
    const [trainerMetaRaw, jockeyMetaRaw] = await Promise.all([
      env.STABLE_KV.get("trainerMeta"),
      env.STABLE_KV.get("jockeyMeta"),
    ]);
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    state.jockeyMeta = jockeyMetaRaw ? JSON.parse(jockeyMetaRaw) : {};
    let addedAny = false;
    let rosterChanged = false;

    // Listing page's own order is newest-first — walks the full list rather
    // than a fixed top-N slice, same fix BloodHorse/TDN main needed for
    // their own stalled-window bug (an already-seen item costs only a cheap
    // KV read and doesn't block the run from reaching older unseen articles
    // further down).
    for (const item of items) {
      if (checked >= SKYSPORTS_MAX_ARTICLES_PER_RUN) break;
      const seenKey = skysportsSeenKvKey(item.id);
      if (await env.STABLE_KV.get(seenKey)) continue;
      checked++;
      try {
        const articleRes = await fetch(item.link, {
          headers: { "User-Agent": BROWSER_UA },
          cf: { cacheTtl: 3600, cacheEverything: true },
        });
        if (!articleRes.ok) continue;
        const html = await articleRes.text();
        const title = extractSkySportsTitle(html);
        if (!title) continue;
        if (NYRA_RETIRED_HORSE_SIGNAL_RE.test(title)) continue;
        if (NON_RACE_SIGNAL_RE.test(title)) continue;
        // No "if (!titleHorseGuess) continue" here anymore (removed
        // 2026-11-13) — see BloodHorse's identical comment on why; the
        // body's already fetched by this point anyway for this source.
        const titleHorseGuess = skysportsTitleHorseGuess(title, state.trainers, state.jockeys);
        const bodyHtml = extractSkySportsArticleBody(html);
        if (!bodyHtml) continue;
        const paragraphs = [...bodyHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
          .map((pm) => decodeEntities(pm[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim())
          .filter(Boolean);
        if (!paragraphs.length) continue;
        // Confirmed real on a live article (2026-10-20): Sky Sports' house
        // style opens a quote mark on one <p> and doesn't close it until a
        // LATER <p> (a traditional multi-paragraph block-quote convention —
        // confirmed directly: a real paragraph had exactly one quote
        // character, not a matching pair). extractGenericQuoteSections()
        // matches quote+attribution within ONE paragraph at a time, so
        // every quote split this way was silently invisible to it — real
        // Gosden/Buick quotes on that article matched zero times per-
        // paragraph but matched correctly once the paragraphs were joined
        // into one search window. Merging is scoped to this source's own
        // call site only (NOT a change to extractGenericQuoteSections()
        // itself, which the other 3 callers still use per-paragraph) —
        // accepted tradeoff: NYRA_RETIRED_HORSE_SIGNAL_RE's per-paragraph
        // skip (inside that shared function) now applies to the whole
        // article at once rather than isolating just the retirement-
        // related paragraph, a real but much smaller risk than the total
        // extraction failure this fixes.
        const sections = extractGenericQuoteSections([paragraphs.join(" ")], titleHorseGuess, state.trainers, state.jockeys, notes.map((n) => n.horse).filter(Boolean));
        for (const section of sections) {
          if (autoTrackUnverifiedSection(state, section, "skysports-auto-unverified")) rosterChanged = true;
          for (const horseName of section.horseNames) {
            const dup = notes.find((n) => (section.trainerName ? n.trainer === section.trainerName : n.jockey === section.jockeyName) && n.horse === horseName && normalizeLinkForDedup(n.link) === normalizeLinkForDedup(item.link));
            if (dup) continue;
            notes.push({
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              trainer: section.trainerName || "",
              jockey: section.jockeyName || "",
              horse: horseName,
              note: section.text,
              date: "",
              source: title,
              link: item.link,
              autoImported: true,
              sentiment: null,
              importedVia: "skysports",
              capturedAt: new Date().toISOString(),
            });
            addedAny = true;
            written++;
          }
        }
      } finally {
        // Same "an article that yielded nothing today won't yield anything
        // on a re-check either" reasoning as every other seen-flag here.
        await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
      }
    }

    if (rosterChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await env.STABLE_KV.put("jockeys", JSON.stringify(state.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
    }
    if (addedAny || rosterChanged) await bumpDataVersion(env);
    return { checked, written, rosterChanged };
  } catch (err) {
    console.error("Sky Sports Racing import failed", err.message);
    return { checked, written, error: err.message };
  }
}

// ---------- Jobs #28-31: server-side migration of the last 4 client-only
// auto-import jobs (This Is Horse Racing [job #2], TDN Saratoga Notebook
// [job #7], Horse Racing Nation [job #17], SmartPony partner quotes [job
// #18]) ----------
// All four used to run ONLY as a client-side setInterval in index.html,
// meaning they only ever fired in a browser tab that happened to be open —
// the exact same gap already confirmed and fixed for DRF (job #19->#26) and
// NYRA News (job #20): real coverage holes (a quote sitting unscraped for
// days with nobody's tab open), and in SmartPony's case specifically, a
// real misattribution bug (confirmed 2026-09-30, 677 bad notes) that a
// client-only job has no way to get patched everywhere at once — a stale
// browser tab just keeps running the OLD code until that tab reloads. Moved
// here so all four run on SIDE_JOBS_CRON's twice-daily slot (same as
// BloodHorse/TDN-main/DRF below — originally job #16's existing Cron
// Trigger, moved 2026-10-02, see that cron's own comment) regardless of
// whether the app is open anywhere. The client-side
// originals are retired in index.html in the SAME change (see each one's
// own retirement comment there) — not doing that in the same deploy is
// exactly how job #20's old client version kept running in parallel and
// silently duplicating notes for weeks before anyone noticed.
function stableTourFeedSeenKvKey(guid) {
  return `stabletour:seen:${String(guid).replace(/[^a-z0-9]/gi, "").slice(-60)}`;
}
// Job #2's server-side counterpart — same feed, same trainerFromTitle()/
// extractHorseChunks() parsing the existing GET / route already uses, just
// with KV-backed dedup and a direct write instead of returning raw articles
// for the client to dedupe/write itself. Unlike jobs #29-31 below, this one
// DOES auto-add a new trainer (matching the original client behavior) —
// every Stable Tour article genuinely profiles one real trainer by the
// site's own naming, unlike SmartPony's much broader/noisier national
// coverage (see job #18's own "why SmartPony doesn't auto-add" comment).
async function runStableTourFeedImport(env) {
  let checked = 0;
  let written = 0;
  try {
    const feedRes = await fetch(FEED_URL, { headers: { "User-Agent": BROWSER_UA }, cf: { cacheTtl: 900, cacheEverything: true } });
    if (!feedRes.ok) throw new Error(`Stable Tour feed returned HTTP ${feedRes.status}`);
    const feedXml = await feedRes.text();
    const items = parseFeedItems(feedXml);

    const state = await readNotesAndTrainers(env);
    const notes = state.notes;
    const trainers = state.trainers;
    let notesChanged = false;
    let trainersChanged = false;

    for (const item of items) {
      if (checked >= MAX_ARTICLES_PER_RUN) break;
      let trainer = trainerFromTitle(item.title);
      if (!trainer) continue; // "Stable Tour Rewind" or an unrecognized title format — not a single-trainer piece
      // Confirmed real 2026-10-01: this is the ONLY one of the 8 import
      // jobs that auto-adds a brand-new trainer name rather than only
      // matching an already-tracked one (see this job's own comment above)
      // — every other job is safe by construction as long as the tracked
      // list itself stays clean, but THIS one needs the same denylist gate
      // the client-facing /trainers, /notes, and /notes/bulk routes already
      // have. Caught live: "The Little Guys" (a real thisishorseracing.com
      // article title, not a real person) got auto-added as a tracked
      // trainer with 35 notes on this job's very first run.
      trainer = sanitizeDenylistedTrainer(trainer);
      if (!trainer) continue;
      const seenKey = stableTourFeedSeenKvKey(item.guid || item.link);
      if (await env.STABLE_KV.get(seenKey)) continue;
      checked++;
      try {
        let articleRes;
        try {
          articleRes = await fetch(item.link, { headers: { "User-Agent": BROWSER_UA }, cf: { cacheTtl: 3600, cacheEverything: true } });
        } catch (err) {
          continue; // transient fetch hiccup — not marked seen, worth retrying next run
        }
        if (!articleRes.ok) continue;
        const horses = await extractHorseChunks(articleRes, trainer);
        if (!horses.length) continue;

        if (!trainers.some((t) => t.toLowerCase() === trainer.toLowerCase())) {
          trainers.push(trainer);
          trainersChanged = true;
        }
        for (const h of horses) {
          notes.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            trainer,
            horse: h.horse,
            note: h.text,
            date: item.pubDate ? new Date(item.pubDate).toISOString().slice(0, 10) : "",
            source: item.title,
            link: item.link,
            autoImported: true,
            sentiment: null,
            importedVia: "stable-tour-feed",
            capturedAt: new Date().toISOString(),
          });
          written++;
          notesChanged = true;
        }
      } finally {
        await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
      }
    }

    if (trainersChanged) {
      trainers.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
      await env.STABLE_KV.put("trainers", JSON.stringify(trainers));
    }
    if (notesChanged) await env.STABLE_KV.put("notes", JSON.stringify(notes));
    if (trainersChanged || notesChanged) await bumpDataVersion(env);
    return { checked, written };
  } catch (err) {
    console.error("Stable Tour feed import failed", err.message);
    return { checked, written, error: err.message };
  }
}

function tdnNotebookSeenKvKey(link, trainer, horse) {
  return `tdnnb:seen:${String(`${link}|${trainer}|${horse}`).replace(/[^a-z0-9]/gi, "").slice(-80)}`;
}
// Job #7's server-side counterpart — fetchTdnNotebook() already does all
// the fetching/section-parsing (unchanged, still used by GET /tdn-notebook
// too); this just adds the resolve-against-tracked-trainers + KV dedup +
// write steps the client used to do itself. Never auto-adds a trainer (see
// that function's own original comment on why "trainer NAME" in prose isn't
// reliable enough to trust for that).
async function runTdnNotebookImport(env) {
  let checked = 0;
  let written = 0;
  try {
    const state = await readNotesTrainersAndJockeys(env);
    const notes = state.notes;
    const [trainerMetaRaw, jockeyMetaRaw] = await Promise.all([
      env.STABLE_KV.get("trainerMeta"),
      env.STABLE_KV.get("jockeyMeta"),
    ]);
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    state.jockeyMeta = jockeyMetaRaw ? JSON.parse(jockeyMetaRaw) : {};
    let addedAny = false;
    let rosterChanged = false;
    const data = await fetchTdnNotebook();
    for (const article of data.articles || []) {
      for (const section of article.sections || []) {
        // Trainer checked first, jockey only as a fallback — see
        // extractGenericQuoteSections()'s own comment on why that order
        // matters (a name that resolves in BOTH rosters stays a trainer
        // match, not silently flipped).
        let matchedTrainer = resolveTrackedTrainer(section.trainerName, state.trainers);
        let matchedJockey = null;
        if (!matchedTrainer) matchedJockey = resolveTrackedTrainer(section.trainerName, state.jockeys);
        if (!matchedTrainer && !matchedJockey) {
          // Auto-track added 2026-10-11, user request — see
          // autoTrackUnverifiedSection()'s own comment. extractTdnSections()
          // always returns the raw "trainer NAME"/"trained by NAME" text
          // directly (never gated on the tracked list itself), so there's
          // always a real name here to use, just unconfirmed.
          if (autoTrackUnverifiedSection(state, { trainerName: section.trainerName, verified: false }, "tdnnotebook-auto-unverified")) {
            rosterChanged = true;
          }
          matchedTrainer = section.trainerName;
        }
        for (const horseName of section.horseNames || []) {
          const seenKey = tdnNotebookSeenKvKey(article.link, matchedTrainer || matchedJockey, horseName);
          if (await env.STABLE_KV.get(seenKey)) continue;
          checked++;
          notes.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            trainer: matchedTrainer || "",
            jockey: matchedJockey || "",
            horse: horseName,
            note: section.text,
            date: article.pubDate ? new Date(article.pubDate).toISOString().slice(0, 10) : "",
            source: article.title,
            link: article.link,
            autoImported: true,
            sentiment: null,
            importedVia: "tdn-notebook",
            capturedAt: new Date().toISOString(),
          });
          written++;
          addedAny = true;
          await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
        }
      }
    }
    if (rosterChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await env.STABLE_KV.put("jockeys", JSON.stringify(state.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
    }
    if (addedAny || rosterChanged) await bumpDataVersion(env);
    return { checked, written, rosterChanged };
  } catch (err) {
    console.error("TDN Saratoga Notebook import failed", err.message);
    return { checked, written, error: err.message };
  }
}

function hrnSeenKvKey(link, trainer, horse) {
  return `hrn:seen:${String(`${link}|${trainer}|${horse}`).replace(/[^a-z0-9]/gi, "").slice(-80)}`;
}
// Job #17's server-side counterpart — same shape as runTdnNotebookImport()
// above, pointed at fetchHrnNews() instead (see autoImportHrnNews()'s own
// comment in index.html for why this stays a separate copy rather than one
// shared function).
async function runHrnNewsImport(env) {
  let checked = 0;
  let written = 0;
  try {
    const state = await readNotesTrainersAndJockeys(env);
    const notes = state.notes;
    const [trainerMetaRaw, jockeyMetaRaw] = await Promise.all([
      env.STABLE_KV.get("trainerMeta"),
      env.STABLE_KV.get("jockeyMeta"),
    ]);
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    state.jockeyMeta = jockeyMetaRaw ? JSON.parse(jockeyMetaRaw) : {};
    let addedAny = false;
    let rosterChanged = false;
    const data = await fetchHrnNews(notes.map((n) => n.horse).filter(Boolean));
    for (const article of data.articles || []) {
      for (const section of article.sections || []) {
        // Trainer checked first, jockey only as a fallback — see
        // extractGenericQuoteSections()'s own comment on why that order
        // matters (a name that resolves in BOTH rosters stays a trainer
        // match, not silently flipped).
        let matchedTrainer = resolveTrackedTrainer(section.trainerName, state.trainers);
        let matchedJockey = null;
        if (!matchedTrainer) matchedJockey = resolveTrackedTrainer(section.trainerName, state.jockeys);
        if (!matchedTrainer && !matchedJockey) {
          // Auto-track added 2026-10-11, user request — see
          // autoTrackUnverifiedSection()'s own comment. section.trainerName
          // here is either HRN's own structured Trainer/Jockey field-table
          // value (confident) or a bare-surname prose-proximity fallback
          // (less so, see extractHrnSections()'s own comment) — this code
          // doesn't currently distinguish the two, so both default to
          // trainer role same as the table's own column header would
          // suggest. Accepted imprecision, same as every other source here;
          // the weekly audit is the backstop, not upfront certainty.
          if (autoTrackUnverifiedSection(state, { trainerName: section.trainerName, verified: false }, "hrn-auto-unverified")) {
            rosterChanged = true;
          }
          matchedTrainer = section.trainerName;
        }
        for (const horseName of section.horseNames || []) {
          const seenKey = hrnSeenKvKey(article.link, matchedTrainer || matchedJockey, horseName);
          if (await env.STABLE_KV.get(seenKey)) continue;
          checked++;
          notes.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            trainer: matchedTrainer || "",
            jockey: matchedJockey || "",
            horse: horseName,
            note: section.text,
            date: article.pubDate ? new Date(article.pubDate).toISOString().slice(0, 10) : "",
            source: article.title,
            link: article.link,
            autoImported: true,
            sentiment: null,
            importedVia: "hrn-news",
            capturedAt: new Date().toISOString(),
          });
          written++;
          addedAny = true;
          await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
        }
      }
    }
    if (rosterChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
      await env.STABLE_KV.put("jockeys", JSON.stringify(state.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(state.jockeyMeta));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
    }
    if (addedAny || rosterChanged) await bumpDataVersion(env);
    return { checked, written, rosterChanged };
  } catch (err) {
    console.error("Horse Racing Nation import failed", err.message);
    return { checked, written, error: err.message };
  }
}

// Same embedded-speaker guard as index.html's client-side version (added
// 2026-10-01 after the 2026-09-30 cleanup, 677 notes — see that cleanup's
// own notes): SmartPony's own article extraction sometimes pulls the quote
// text correctly but credits the wrong person — a multi-speaker article (a
// roundup, a rival trainer's reaction, an owner/agent quote) gets every
// quote in it bound to whichever ONE tracked trainer SmartPony's own
// matching found anywhere in the piece. Kept as its own server-side copy
// rather than shared with index.html's version — same "don't risk a
// refactor across a working client/server split" reasoning as
// autoImportHrnNews()'s own comment there. No attempt to re-attribute to the
// real speaker — confirming the embedded name is even a tracked trainer/
// jockey AND is actually talking about THIS horse needs a human read, not a
// guess. Skip, same "no guess beats a wrong guess" behavior as every other
// check in this file.
const SMARTPONY_EMBEDDED_SPEAKER_RE = /^([A-Z][a-zA-Z'.]+(?:\s+[A-Z][a-zA-Z'.]+){1,2}):\s/;
function smartPonyQuoteMisattributed(text, trainerName) {
  const m = SMARTPONY_EMBEDDED_SPEAKER_RE.exec(text || "");
  if (!m) return false;
  return lastNameKey(m[1]) !== lastNameKey(trainerName || "");
}
// Job #18's server-side counterpart — fetchSmartPonyQuotes() already
// resolves against the tracked list internally where it can; this re-checks
// via resolveTrackedTrainer() anyway (cheap, and correct either way) before
// applying the embedded-speaker guard above and writing. Never auto-adds a
// trainer (see fetchSmartPonyQuotes()'s own section and the client's
// original comment on why SmartPony's national/international coverage
// makes that unsafe).
// Confirmed real 2026-10-01: with a 120-day lookback, fetchSmartPonyQuotes()
// can return several thousand rows (4,598 the day this was found) — walking
// the FULL list here, even just for the cheap-looking `seenKey` check,
// means one KV read per quote, and Cloudflare's free-plan cap on total
// binding operations (KV/D1/etc.) per invocation is real: this hit "Too
// many API requests by single Worker invocation" partway through (at 576
// of 4,598). Bounding the per-run LOOP ITERATION count keeps this job
// safely under that cap.
//
// First version of that fix (same day) just took quotes.slice(0, 300) —
// confirmed real bug 2026-10-03: since quotes are always refetched
// newest-first with no cursor, this always re-examines the SAME top-300
// window every run. Untracked-trainer quotes in that window never get
// marked seen (deliberate — see below), so they permanently occupy slots
// in that fixed window forever (confirmed directly: two manual runs in a
// row both reported "checked: 81", the IDENTICAL count), and the other
// ~4,500 older quotes were NEVER reached by any number of scheduled runs.
// Fixed with a real cursor (SMARTPONY_DRAIN_CURSOR_KV_KEY) storing the
// quoteId of the last quote walked, not a raw array index or offset —
// robust to new quotes landing at the newest end and shifting everything
// below them, since position is located by ID each run, not assumed
// stable. Once a full pass reaches the end of the list, it wraps back to
// the newest and starts over (quotes.findIndex returns -1 for a cursor
// that's since aged out of the 120-day window too, which the same
// wrap-to-start fallback handles) — at this cadence a full pass takes
// roughly (total quotes / 300 / fires-per-day) days, after which an
// untracked-trainer quote DOES get reconsidered (unlike before, forever),
// just once per pass instead of every single run.
//
// Confirmed real gap 2026-10-08: with the cursor alone, a brand-new quote at
// the newest end waits for the drain to finish its whole pass and wrap —
// ~4,860 quotes / 300 per run / 2 runs a day ≈ 8 days. Fixed by giving every
// run a fixed "head" window (the newest SMARTPONY_HEAD_PER_RUN quotes,
// checked every time, no cursor) ahead of the drain slice, so fresh quotes
// land same-day while the drain keeps sweeping the backlog. The drain slice
// shrinks by the same amount so total loop iterations — and so KV ops per
// invocation, the actual limit above — stay at 300 per run. A quote that
// falls in both windows is only processed once.
const SMARTPONY_MAX_PER_RUN = 300;
const SMARTPONY_HEAD_PER_RUN = 50;
const SMARTPONY_DRAIN_PER_RUN = SMARTPONY_MAX_PER_RUN - SMARTPONY_HEAD_PER_RUN;
const SMARTPONY_DRAIN_CURSOR_KV_KEY = "smartpony:drain:cursor";
async function runSmartPonyImport(env) {
  let checked = 0;
  let written = 0;
  let skippedMisattributed = 0;
  let trainersAdded = 0;
  try {
    const state = await readNotesAndTrainers(env);
    const notes = state.notes;
    // readNotesAndTrainers() doesn't carry trainerMeta (most of its callers
    // never need it) — read it separately here since auto-tracking a new
    // trainer (below) needs to record provenance the same way POST
    // /trainers does.
    const trainerMetaRaw = await env.STABLE_KV.get("trainerMeta");
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    let addedAny = false;
    let trainersChanged = false;
    const quotes = await fetchSmartPonyQuotes(env);

    const cursorId = await env.STABLE_KV.get(SMARTPONY_DRAIN_CURSOR_KV_KEY);
    let startIdx = 0;
    if (cursorId) {
      const idx = quotes.findIndex((q) => q.quoteId === cursorId);
      startIdx = idx === -1 ? 0 : idx + 1; // -1 means the cursor quote aged out of the 120-day window — restart from the top
    }
    let slice = quotes.slice(startIdx, startIdx + SMARTPONY_DRAIN_PER_RUN);
    if (!slice.length && quotes.length) {
      // Reached the end of a full pass — wrap around so previously-untracked
      // quotes get a fresh look. (Brand-new quotes no longer depend on this
      // wrap — the head window below picks those up every run.)
      startIdx = 0;
      slice = quotes.slice(0, SMARTPONY_DRAIN_PER_RUN);
    }
    const head = quotes.slice(0, SMARTPONY_HEAD_PER_RUN);
    const sliceIds = new Set(slice.map((q) => q.quoteId));
    const toProcess = [...head.filter((q) => !sliceIds.has(q.quoteId)), ...slice];
    let resolveTracked = makeTrackedTrainerResolver(state.trainers);
    // Seen flags are written only AFTER the notes blob is saved (end of
    // run). Confirmed real 2026-10-09: when a run died mid-loop (CPU limit,
    // error 1102), quotes already flagged seen were never saved, and every
    // later run skipped them as done; 23 quotes were lost that way and had to
    // be re-added by hand. Saving notes first means a crash can only cause a
    // re-check, never a loss, and the existingNoteKeys check below turns
    // that re-check into a no-op instead of a duplicate note.
    const seenKeysToWrite = [];
    const noteKey = (trainer, jockey, horse, text) => `${trainer || ""}|${jockey || ""}|${horse}|${text}`;
    const existingNoteKeys = new Set(notes.map((n) => noteKey(n.trainer, n.jockey, n.horse, n.note)));
    // Jockey quotes (see fetchSmartPonyQuotes()): filed under the jockey,
    // and a jockey not on the roster yet is added — but only when SmartPony's
    // race_entries confirm they rode this horse (jockeyFromRaceEntries).
    const jockeyState = await readJockeysAndMeta(env);
    let resolveJockey = makeTrackedTrainerResolver(jockeyState.jockeys, false);
    let jockeysAdded = 0;
    let jockeyNotes = 0;

    for (const q of toProcess) {
      const seenKey = `smartpony:seen:${q.quoteId}`;
      if (await env.STABLE_KV.get(seenKey)) continue;
      checked++;
      if (q.jockeyName) {
        let jockey = resolveJockey(q.jockeyName);
        if (!jockey) {
          if (!q.jockeyFromRaceEntries) continue; // can't happen today (roster-only matches are already tracked), kept as the guard
          jockey = q.jockeyName;
          // Same unguarded-push bug as the trainer branch below — see its
          // own comment.
          if (!jockeyState.jockeys.some((j) => stripDiacritics(j).toLowerCase() === stripDiacritics(jockey).toLowerCase())) {
            jockeyState.jockeys.push(jockey);
            jockeyState.jockeyMeta[jockey] = { source: "smartpony", addedAt: new Date().toISOString() };
            resolveJockey = makeTrackedTrainerResolver(jockeyState.jockeys, false);
          }
          jockeysAdded++;
        }
        const key = noteKey("", jockey, q.horseName, q.text);
        seenKeysToWrite.push(seenKey);
        if (existingNoteKeys.has(key)) continue;
        existingNoteKeys.add(key);
        notes.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          trainer: "",
          jockey,
          horse: q.horseName,
          note: q.text,
          date: q.date || "",
          source: q.source || "SmartPony",
          link: q.link || "",
          autoImported: true,
          sentiment: q.sentiment || null,
          importedVia: "SmartPony",
          capturedAt: new Date().toISOString(),
        });
        written++;
        jockeyNotes++;
        addedAny = true;
        continue;
      }
      let matchedTrainer = resolveTracked(q.trainerName);
      if (!matchedTrainer) {
        // Auto-track added 2026-10-11, user request: "we want all quotes,
        // even for a non-tracked trainer" — revised same day to auto-add
        // EVERY untracked name (not gated on entries confirmation), with
        // the user explicitly taking on a weekly manual audit to clean up
        // mistakes instead of preventing them upfront. The real 306-trainer
        // flood that got auto-add turned off in the first place never had
        // that kind of review cadence — it just silently accumulated. The
        // source tag here still distinguishes HOW confident this add is
        // (SmartPony's own race_entries table independently confirmed this
        // exact person trains this horse, vs. just the quote's own byline)
        // so the Sunday audit can filter straight to the riskier ones
        // instead of re-checking everything blind.
        matchedTrainer = q.trainerName;
        // Confirmed real bug 2026-11-02: this push had NO existence check at
        // all — resolveTracked() returning null here doesn't mean the name
        // is truly new, it can also mean the roster already has enough
        // duplicate/misspelled copies of this exact person that resolution
        // itself broke (see resolveTrackedTrainer()'s own dedupeBySpelling
        // comment). Pushing unconditionally in that case just adds ANOTHER
        // duplicate, making the next run's resolution worse, not better —
        // "Aidan O'Brien" alone reached ~30 copies this way. Guard with the
        // same normalized-spelling check so a dirty roster can't keep
        // growing dirtier.
        if (!state.trainers.some((t) => stripDiacritics(t).toLowerCase() === stripDiacritics(matchedTrainer).toLowerCase())) {
          state.trainers.push(matchedTrainer);
          state.trainerMeta[matchedTrainer] = {
            source: q.entriesConfirmedTrainer ? "smartpony-auto-confirmed" : "smartpony-auto-unverified",
            addedAt: new Date().toISOString(),
          };
          state.trainers.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
          resolveTracked = makeTrackedTrainerResolver(state.trainers);
        }
        trainersAdded++;
        trainersChanged = true;
      }
      // Real bug fixed 2026-10-05: fetchSmartPonyQuotes()'s own race-entries
      // cross-reference already verifies+rewrites a misattributed quote
      // (see its own comment) — that rewrite is BY CONSTRUCTION the same
      // "embedded name differs from credited trainer" shape this guard
      // looks for, so every one of those legitimate, already-correct
      // rewrites was being caught here and silently discarded. Skip the
      // guard entirely for anything already verified that way.
      if (!q.reattributedFromRaceEntries && smartPonyQuoteMisattributed(q.text, matchedTrainer)) {
        skippedMisattributed++;
        seenKeysToWrite.push(seenKey);
        continue; // embedded speaker doesn't match the credited trainer — see smartPonyQuoteMisattributed()'s own comment
      }
      const key = noteKey(matchedTrainer, "", q.horseName, q.text);
      if (existingNoteKeys.has(key)) {
        seenKeysToWrite.push(seenKey); // already saved (by a crashed earlier run, or added by hand), just flag it
        continue;
      }
      existingNoteKeys.add(key);
      notes.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        trainer: matchedTrainer,
        horse: q.horseName,
        note: q.text,
        date: q.date || "",
        source: q.source || "SmartPony",
        link: q.link || "",
        autoImported: true,
        sentiment: q.sentiment || null,
        importedVia: "SmartPony",
        reattributedFromRaceEntries: q.reattributedFromRaceEntries || false,
        capturedAt: new Date().toISOString(),
      });
      written++;
      addedAny = true;
      seenKeysToWrite.push(seenKey);
    }
    if (jockeysAdded) {
      jockeyState.jockeys.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
      await env.STABLE_KV.put("jockeys", JSON.stringify(jockeyState.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(jockeyState.jockeyMeta));
    }
    if (trainersChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
    }
    if (addedAny || jockeysAdded || trainersChanged) await bumpDataVersion(env);
    for (const seenKey of seenKeysToWrite) {
      await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
    }
    if (slice.length) {
      await env.STABLE_KV.put(SMARTPONY_DRAIN_CURSOR_KV_KEY, slice[slice.length - 1].quoteId, { expirationTtl: 60 * 60 * 24 * 180 });
    }
    return { checked, written, jockeyNotes, jockeysAdded, trainersAdded, skippedMisattributed, scanned: toProcess.length, headScanned: head.length, startIdx, totalQuotes: quotes.length };
  } catch (err) {
    console.error("SmartPony import failed", err.message);
    return { checked, written, skippedMisattributed, error: err.message };
  }
}

// One-time manual catch-up — same exact per-quote logic as
// runSmartPonyImport() above (jockey/trainer resolution, misattribution
// guard, dedup-by-key), over the whole current quote list, but in BOUNDED,
// RESUMABLE batches via its own cursor — built 2026-10-09 after
// auditSmartPonyQuoteBacklog() found 1,309 of 4,652 quotes genuinely not
// yet written as notes (far more than the twice-daily drain could have
// left outstanding on its own; most likely some got smartpony:seen-flagged
// and permanently skipped by the misattribution false-positive bug fixed
// 2026-10-05, before that fix landed).
//
// Confirmed real 2026-10-09: a first version tried the WHOLE list in one
// invocation (even dispatched via ctx.waitUntil, same as scheduled() uses
// for cron jobs) and never completed at all within 300s+ — nearly every
// quote gets at least one KV put here (almost all of the 4,652, not just
// the 1,309 missing ones — the "already added" and "misattributed" paths
// both still write a seen flag), several thousand sequential round trips
// in one invocation, which hit some real platform ceiling on background
// task duration with no error, just silence. Chunked into
// SMARTPONY_FULLSWEEP_BATCH_SIZE-sized batches via their own cursor (not
// the regular drain's) fixes that — each call is a normal, fast, inline
// (awaited, not backgrounded) request, and repeated calls walk the whole
// list. Call it (or `?reset=1` first to restart the pass) repeatedly until
// the response's `remaining` is 0. Safe to re-run — existingNoteKeys dedup
// means anything already written is a no-op. After a quote is swept, it
// gets its seen flag set (so the regular twice-daily job doesn't redo this
// work) EXCEPT untracked-trainer ones, matching runSmartPonyImport()'s own
// deliberate choice to keep reconsidering those in case the trainer gets
// tracked later.
const SMARTPONY_FULLSWEEP_BATCH_SIZE = 500;
const SMARTPONY_FULLSWEEP_CURSOR_KV_KEY = "smartpony:fullsweep:cursor";
async function runSmartPonyFullSweep(env, { reset = false } = {}) {
  let checked = 0;
  let written = 0;
  let skippedMisattributed = 0;
  let trainersAdded = 0;
  try {
    const state = await readNotesAndTrainers(env);
    const notes = state.notes;
    // See runSmartPonyImport()'s identical comment — readNotesAndTrainers()
    // doesn't carry trainerMeta, read separately for auto-track provenance.
    const trainerMetaRaw = await env.STABLE_KV.get("trainerMeta");
    state.trainerMeta = trainerMetaRaw ? JSON.parse(trainerMetaRaw) : {};
    let addedAny = false;
    let trainersChanged = false;
    const quotes = await fetchSmartPonyQuotes(env);
    let resolveTracked = makeTrackedTrainerResolver(state.trainers);
    const seenKeysToWrite = [];
    const noteKey = (trainer, jockey, horse, text) => `${trainer || ""}|${jockey || ""}|${horse}|${text}`;
    const existingNoteKeys = new Set(notes.map((n) => noteKey(n.trainer, n.jockey, n.horse, n.note)));
    const jockeyState = await readJockeysAndMeta(env);
    let resolveJockey = makeTrackedTrainerResolver(jockeyState.jockeys, false);
    let jockeysAdded = 0;
    let jockeyNotes = 0;

    const cursorId = reset ? null : await env.STABLE_KV.get(SMARTPONY_FULLSWEEP_CURSOR_KV_KEY);
    let startIdx = 0;
    if (cursorId) {
      const idx = quotes.findIndex((q) => q.quoteId === cursorId);
      startIdx = idx === -1 ? 0 : idx + 1;
    }
    const batch = quotes.slice(startIdx, startIdx + SMARTPONY_FULLSWEEP_BATCH_SIZE);
    const remaining = Math.max(0, quotes.length - (startIdx + batch.length));

    for (const q of batch) {
      const seenKey = `smartpony:seen:${q.quoteId}`;
      checked++;
      if (q.jockeyName) {
        let jockey = resolveJockey(q.jockeyName);
        if (!jockey) {
          if (!q.jockeyFromRaceEntries) continue;
          jockey = q.jockeyName;
          // Same unguarded-push bug as the trainer branch below — see its
          // own comment.
          if (!jockeyState.jockeys.some((j) => stripDiacritics(j).toLowerCase() === stripDiacritics(jockey).toLowerCase())) {
            jockeyState.jockeys.push(jockey);
            jockeyState.jockeyMeta[jockey] = { source: "smartpony", addedAt: new Date().toISOString() };
            resolveJockey = makeTrackedTrainerResolver(jockeyState.jockeys, false);
          }
          jockeysAdded++;
        }
        const key = noteKey("", jockey, q.horseName, q.text);
        seenKeysToWrite.push(seenKey);
        if (existingNoteKeys.has(key)) continue;
        existingNoteKeys.add(key);
        notes.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          trainer: "",
          jockey,
          horse: q.horseName,
          note: q.text,
          date: q.date || "",
          source: q.source || "SmartPony",
          link: q.link || "",
          autoImported: true,
          sentiment: q.sentiment || null,
          importedVia: "SmartPony",
          capturedAt: new Date().toISOString(),
        });
        written++;
        jockeyNotes++;
        addedAny = true;
        continue;
      }
      let matchedTrainer = resolveTracked(q.trainerName);
      if (!matchedTrainer) {
        // Auto-track, same as runSmartPonyImport() (2026-10-11) — this is
        // specifically the "go back and find quotes we skipped in the past"
        // catch-up, so recovering previously-untracked-trainer quotes is
        // the whole point of running this. See autoTrackUnverifiedSection()
        // and runSmartPonyImport()'s own comment for the full reasoning.
        matchedTrainer = q.trainerName;
        // Confirmed real bug 2026-11-02: this push had NO existence check at
        // all — resolveTracked() returning null here doesn't mean the name
        // is truly new, it can also mean the roster already has enough
        // duplicate/misspelled copies of this exact person that resolution
        // itself broke (see resolveTrackedTrainer()'s own dedupeBySpelling
        // comment). Pushing unconditionally in that case just adds ANOTHER
        // duplicate, making the next run's resolution worse, not better —
        // "Aidan O'Brien" alone reached ~30 copies this way. Guard with the
        // same normalized-spelling check so a dirty roster can't keep
        // growing dirtier.
        if (!state.trainers.some((t) => stripDiacritics(t).toLowerCase() === stripDiacritics(matchedTrainer).toLowerCase())) {
          state.trainers.push(matchedTrainer);
          state.trainerMeta[matchedTrainer] = {
            source: q.entriesConfirmedTrainer ? "smartpony-auto-confirmed" : "smartpony-auto-unverified",
            addedAt: new Date().toISOString(),
          };
          state.trainers.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
          resolveTracked = makeTrackedTrainerResolver(state.trainers);
        }
        trainersAdded++;
        trainersChanged = true;
      }
      if (!q.reattributedFromRaceEntries && smartPonyQuoteMisattributed(q.text, matchedTrainer)) {
        skippedMisattributed++;
        seenKeysToWrite.push(seenKey);
        continue;
      }
      const key = noteKey(matchedTrainer, "", q.horseName, q.text);
      if (existingNoteKeys.has(key)) {
        seenKeysToWrite.push(seenKey);
        continue;
      }
      existingNoteKeys.add(key);
      notes.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        trainer: matchedTrainer,
        horse: q.horseName,
        note: q.text,
        date: q.date || "",
        source: q.source || "SmartPony",
        link: q.link || "",
        autoImported: true,
        sentiment: q.sentiment || null,
        importedVia: "SmartPony",
        reattributedFromRaceEntries: q.reattributedFromRaceEntries || false,
        capturedAt: new Date().toISOString(),
      });
      written++;
      addedAny = true;
      seenKeysToWrite.push(seenKey);
    }
    if (jockeysAdded) {
      jockeyState.jockeys.sort((a, b) => lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b));
      await env.STABLE_KV.put("jockeys", JSON.stringify(jockeyState.jockeys));
      await env.STABLE_KV.put("jockeyMeta", JSON.stringify(jockeyState.jockeyMeta));
    }
    if (trainersChanged) {
      await env.STABLE_KV.put("trainers", JSON.stringify(state.trainers));
      await env.STABLE_KV.put("trainerMeta", JSON.stringify(state.trainerMeta));
    }
    if (addedAny) {
      await env.STABLE_KV.put("notes", JSON.stringify(notes));
    }
    if (addedAny || jockeysAdded || trainersChanged) await bumpDataVersion(env);
    for (const seenKey of seenKeysToWrite) {
      await env.STABLE_KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 90 });
    }
    if (batch.length) {
      await env.STABLE_KV.put(SMARTPONY_FULLSWEEP_CURSOR_KV_KEY, batch[batch.length - 1].quoteId, { expirationTtl: 60 * 60 * 24 * 30 });
    }
    return { checked, written, jockeyNotes, jockeysAdded, trainersAdded, skippedMisattributed, batchSize: batch.length, startIdx, totalQuotes: quotes.length, remaining, done: remaining === 0 };
  } catch (err) {
    console.error("SmartPony full sweep failed", err.message);
    return { checked, written, skippedMisattributed, error: err.message };
  }
}

// Read-only, whole-backlog version of runSmartPonyImport()'s own
// classification logic — answers "of every SmartPony quote in the current
// 120-day window, which ones are actually missing as a note, and why" in
// one pass, instead of inferring it from scattered per-run `checked`/
// `written` counts. Changes nothing (no KV writes, no notes/jockeys
// mutated) — safe to call any time. Built because the per-run numbers
// alone can't tell "still waiting for the drain cursor to reach it" apart
// from "permanently stuck on an untracked trainer" apart from "genuinely
// already added" — this does the full compare directly.
async function auditSmartPonyQuoteBacklog(env) {
  const quotes = await fetchSmartPonyQuotes(env);
  const state = await readNotesAndTrainers(env);
  const notes = state.notes;
  const resolveTracked = makeTrackedTrainerResolver(state.trainers);
  const jockeyState = await readJockeysAndMeta(env);
  const resolveJockey = makeTrackedTrainerResolver(jockeyState.jockeys, false);
  const noteKey = (trainer, jockey, horse, text) => `${trainer || ""}|${jockey || ""}|${horse}|${text}`;
  const existingNoteKeys = new Set(notes.map((n) => noteKey(n.trainer, n.jockey, n.horse, n.note)));

  let alreadyAdded = 0;
  const pending = []; // resolvable against a tracked trainer/jockey, not yet a note — just waiting on the next scheduled run to reach it
  const untrackedTrainerCounts = {}; // trainer name -> {count, horses:Set, newestDate}
  const untrackedJockeyCounts = {};
  let misattributedSkipped = 0;

  for (const q of quotes) {
    if (q.jockeyName) {
      const jockey = resolveJockey(q.jockeyName) || (q.jockeyFromRaceEntries ? q.jockeyName : null);
      if (!jockey) {
        const bucket = untrackedJockeyCounts[q.jockeyName] || { count: 0, horses: new Set(), newestDate: null };
        bucket.count++;
        bucket.horses.add(q.horseName);
        if (!bucket.newestDate || (q.date || "") > bucket.newestDate) bucket.newestDate = q.date;
        untrackedJockeyCounts[q.jockeyName] = bucket;
        continue;
      }
      const key = noteKey("", jockey, q.horseName, q.text);
      if (existingNoteKeys.has(key)) { alreadyAdded++; continue; }
      pending.push({ kind: "jockey", jockey, horse: q.horseName, date: q.date, text: q.text.slice(0, 160), source: q.source });
      continue;
    }
    const matchedTrainer = resolveTracked(q.trainerName);
    if (!matchedTrainer) {
      const bucket = untrackedTrainerCounts[q.trainerName] || { count: 0, horses: new Set(), newestDate: null };
      bucket.count++;
      bucket.horses.add(q.horseName);
      if (!bucket.newestDate || (q.date || "") > bucket.newestDate) bucket.newestDate = q.date;
      untrackedTrainerCounts[q.trainerName] = bucket;
      continue;
    }
    if (!q.reattributedFromRaceEntries && smartPonyQuoteMisattributed(q.text, matchedTrainer)) {
      misattributedSkipped++;
      continue;
    }
    const key = noteKey(matchedTrainer, "", q.horseName, q.text);
    if (existingNoteKeys.has(key)) { alreadyAdded++; continue; }
    pending.push({ kind: "trainer", trainer: matchedTrainer, horse: q.horseName, date: q.date, text: q.text.slice(0, 160), source: q.source });
  }

  const toSortedList = (counts) => Object.entries(counts)
    .map(([name, b]) => ({ name, count: b.count, distinctHorses: b.horses.size, newestDate: b.newestDate }))
    .sort((a, b) => b.count - a.count);

  return {
    totalQuotes: quotes.length,
    alreadyAdded,
    pendingNotYetWritten: pending.length,
    pendingSample: pending
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
      .slice(0, 50),
    misattributedSkipped,
    untrackedTrainers: toSortedList(untrackedTrainerCounts),
    untrackedJockeys: toSortedList(untrackedJockeyCounts),
  };
}

// ---------- SmartPony partner quotes (job #18) ----------
// SmartPony (smartpony.ai) is a partner site — a friend's AI handicapping
// project, separately also building its own trainer-quote pipeline from
// news articles. Rather than duplicate that scraping work, this reads
// their already-extracted quotes straight from their database via a real
// authenticated API call (Supabase's standard REST interface), not by
// scraping their HTML. Confirmed directly (their site's own public JS
// bundle, not anything behind the login — reading a site's own client-side
// code is not the same as accessing gated data) that this is a stock
// Supabase app: project ref jtyraplxburkdacqialz, a `trainer_quotes` table
// with columns including trainer_name_raw/trainer_name, mentioned_horse_name,
// quote_text, status, created_at, and raw_article_id (joined to
// raw_articles for url/title/source/published_at). The anon key below is
// SmartPony's own public client key (meant to be public — Supabase's actual
// access control is row-level security enforced server-side, not secrecy
// of this key), not a credential of ours.
const SMARTPONY_SUPABASE_URL = "https://jtyraplxburkdacqialz.supabase.co";
const SMARTPONY_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imp0eXJhcGx4YnVya2RhY3FpYWx6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NDg3MTczODMsImV4cCI6MjA2NDI5MzM4M30.Xw88xiCO96cisTGiMYLU8yE8bjAHUvlNtC-YuLPvgWE";

// Logs in fresh on every call rather than persisting/refreshing a session
// token in KV — a Supabase password-grant login is one lightweight REST
// call, this job only runs on the same schedule/manual-trigger cadence as
// every other import in this file (nowhere near a rate-limit concern), and
// re-authenticating every time avoids the added failure modes of storing a
// refresh token across runs (expiry, revocation, races between two
// concurrent runs). Throws with SmartPony's own error detail on failure —
// most commonly, the SMARTPONY_EMAIL/SMARTPONY_PASSWORD secrets aren't set
// yet, or the password changed on their end.
async function smartponyLogin(env) {
  if (!env.SMARTPONY_EMAIL || !env.SMARTPONY_PASSWORD) {
    throw new Error("SMARTPONY_EMAIL/SMARTPONY_PASSWORD secrets not set");
  }
  const res = await fetch(`${SMARTPONY_SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SMARTPONY_ANON_KEY },
    body: JSON.stringify({ email: env.SMARTPONY_EMAIL, password: env.SMARTPONY_PASSWORD }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(body.error_description || body.msg || `SmartPony login returned HTTP ${res.status}`);
  }
  return body.access_token;
}

// SmartPony's own race_entries rows store person names "LASTNAME FIRST[
// MIDDLE]" (all caps) — reformats to "First [Middle] Lastname" so it's
// comparable against this file's own "First Last" convention (and so
// resolveTrackedTrainer()'s nickname aliasing, e.g. Steve/Steven, still
// applies on the client).
function titleCaseName(s) {
  return s.toLowerCase().split(/\s+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}
// Continuation particles for multi-word surnames (Spanish/Portuguese/
// French/Dutch naming conventions, common among jockeys and trainers) —
// confirmed real: taking only the FIRST token as the surname mangled
// "DE PAZ HORACIO" (jockey Horacio De Paz) into "Paz Horacio De", a
// recurring false-positive in the SmartPony audit.
const SURNAME_PARTICLES = new Set(["de", "del", "dela", "la", "van", "von", "der", "di", "du", "dos", "das", "el"]);
function reformatLastFirstName(raw) {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return titleCaseName(raw);
  // Surname starts as just the first token, then grows by one more token
  // for every particle encountered — "DE PAZ HORACIO" grows past "De" into
  // "De Paz" before stopping, leaving "Horacio" as the given name. Always
  // leaves at least one trailing token for the given name, even if that
  // means under-extending a compound surname on a malformed/nameless input.
  let splitAt = 1;
  while (splitAt < parts.length - 1 && SURNAME_PARTICLES.has(parts[splitAt - 1].toLowerCase())) {
    splitAt++;
  }
  const surname = parts.slice(0, splitAt);
  const given = parts.slice(splitAt);
  return titleCaseName([...given, ...surname].join(" "));
}

// Shared by fetchSmartPonyQuotes() and auditNotesAgainstSmartPony() — both
// need "given a set of horse names, find their SmartPony horse_id" and
// "given a set of horse_ids, find each one's most recent race_entries row."
// SmartPony stores horse_name in ALL CAPS — batched exact-match lookup (not
// one query per horse, of which there can be hundreds). PostgREST's in.()
// list syntax needs each value double-quoted since horse names contain
// spaces; the whole list is percent-encoded as one unit and decoded back to
// literal syntax server-side, same as any other query string value.
// Raised from 40 to 250 (2026-10-01) after confirming real: with a 120-day
// lookback and the backlog this big by now, the number of unique horses
// referenced routinely runs into the thousands, which at a batch of 40 was
// 25+ requests for THIS lookup alone, before even counting the quotes
// pagination, the race_entries lookup below, and the login call — Cloudflare
// Workers' free-plan cap is 50 subrequests per invocation, and this was
// blowing well past it ("Too many subrequests by single Worker invocation"),
// silently failing every single call site (the client's own 6-hourly poll
// included — confirmed the exact same error via the plain GET /smartpony-
// quotes route, so this wasn't new, just never surfaced). 250 names/ids at
// ~15-20 chars each plus quoting is still a comfortably short URL (Supabase/
// PostgREST handles query strings far longer than this) while cutting the
// request count by 6x+.
const SMARTPONY_LOOKUP_BATCH = 250;
async function lookupHorseIdsByName(accessToken, horseNames) {
  const nameToHorseId = {};
  for (let i = 0; i < horseNames.length; i += SMARTPONY_LOOKUP_BATCH) {
    const batch = horseNames.slice(i, i + SMARTPONY_LOOKUP_BATCH);
    const inList = batch.map((n) => `"${n.toUpperCase().replace(/"/g, '\\"')}"`).join(",");
    const res = await fetch(
      `${SMARTPONY_SUPABASE_URL}/rest/v1/horses?horse_name=in.(${encodeURIComponent(inList)})&select=id,horse_name`,
      { headers: { apikey: SMARTPONY_ANON_KEY, Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) continue; // best-effort — skip a bad batch rather than failing the whole lookup
    const rows = await res.json();
    for (const row of rows) {
      const match = batch.find((n) => n.toUpperCase() === row.horse_name);
      if (match) nameToHorseId[match] = row.id;
    }
  }
  return nameToHorseId;
}
async function lookupRaceEntriesByHorseId(accessToken, horseIds) {
  const entryByHorseId = {};
  for (let i = 0; i < horseIds.length; i += SMARTPONY_LOOKUP_BATCH) {
    const batch = horseIds.slice(i, i + SMARTPONY_LOOKUP_BATCH);
    const res = await fetch(
      `${SMARTPONY_SUPABASE_URL}/rest/v1/race_entries?horse_id=in.(${batch.join(",")})&select=horse_id,trainer,jockey,owner,created_at&order=created_at.desc`,
      { headers: { apikey: SMARTPONY_ANON_KEY, Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) continue;
    const rows = await res.json();
    for (const e of rows) {
      if (!entryByHorseId[e.horse_id]) entryByHorseId[e.horse_id] = { ...e, jockeys: [] }; // newest first — first hit per horse wins
      // Every distinct rider on record, not just the latest — a jockey's
      // quote about last month's ride still has to be recognized as theirs.
      const j = (e.jockey || "").trim();
      if (j && !entryByHorseId[e.horse_id].jockeys.includes(j)) entryByHorseId[e.horse_id].jockeys.push(j);
    }
  }
  return entryByHorseId;
}

async function fetchSmartPonyQuotes(env) {
  const accessToken = await smartponyLogin(env);
  const trainers = await readTrainers(env); // see the tracked-spelling snap below — this is all fetchSmartPonyQuotes() ever needs, no reason to also pull+parse the (much larger) notes blob
  const { jockeys } = await readJockeysAndMeta(env);
  // All three of SmartPony's own review states (needs_review, auto_matched,
  // verified) — originally scoped to verified-only, but that missed most
  // of what's actually on their site (confirmed real: several Chad Brown
  // quotes visible on smartpony.ai never made it through since they were
  // still needs_review/auto_matched). User's explicit call: broader
  // coverage matters more here than only importing SmartPony's own final
  // human-reviewed queue — this file's usual "don't guess" standard is
  // about horse/trainer identification, which SmartPony has already done
  // for us, not about their internal review-workflow status.
  // Confirmed real bug: a flat &limit=500 with no pagination silently
  // capped this at SmartPony's 500 MOST RECENT quotes forever, no matter
  // how many older ones existed beneath that — with their own backlog past
  // 800 and growing, several hundred quotes older than the current top-500
  // were permanently invisible to this whole pipeline, not just slow to
  // arrive. Paginates via PostgREST's offset/limit until a page comes back
  // short (the standard "that was the last page" signal), so the true
  // total gets pulled every run regardless of how large the backlog gets.
  //
  // Also confirmed real, discovered the moment pagination above actually
  // worked: with NO bound at all, SmartPony's full table goes back years —
  // 3,188 rows total, not the ~800 on their own current-season view — and
  // this app auto-adds any unmatched full-name trainer as a new tracked
  // trainer (see the loop below), so an unbounded fetch would have silently
  // flooded the tracked list with ~700 mostly-historical, mostly-irrelevant
  // trainers on the very next import run. A stable-tour app only ever cares
  // about the CURRENT meet, so bounding to a trailing window is the correct
  // fix here, not just a stopgap — pick something a full season plus buffer
  // comfortably fits inside.
  const SMARTPONY_LOOKBACK_DAYS = 120;
  const lookbackCutoff = new Date(Date.now() - SMARTPONY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const query = "select=id,quote_text,trainer_name_raw,trainer_name,mentioned_horse_name,sentiment,created_at,matched_horse_id,raw_articles(url,title,source,published_at)"
    + `&status=in.(needs_review,auto_matched,verified)&created_at=gte.${lookbackCutoff}&order=created_at.desc`;
  const SMARTPONY_QUOTES_PAGE_SIZE = 1000;
  const rows = [];
  for (let offset = 0; ; offset += SMARTPONY_QUOTES_PAGE_SIZE) {
    const res = await fetch(`${SMARTPONY_SUPABASE_URL}/rest/v1/trainer_quotes?${query}&limit=${SMARTPONY_QUOTES_PAGE_SIZE}&offset=${offset}`, {
      headers: { apikey: SMARTPONY_ANON_KEY, Authorization: `Bearer ${accessToken}` },
      cf: { cacheTtl: 300, cacheEverything: false }, // per-user auth header — never a shared cache key
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `SmartPony quotes fetch returned HTTP ${res.status}`);
    }
    const page = await res.json();
    rows.push(...page);
    if (page.length < SMARTPONY_QUOTES_PAGE_SIZE) break; // short page — that was the last one
  }

  // Cross-references against SmartPony's own race_entries table (real
  // trainer/jockey/owner per horse, from their own past-performance data —
  // not just whoever got quoted) — added after confirming real
  // mis-attribution: trainer_name_raw sometimes names the JOCKEY or OWNER
  // instead of the trainer (confirmed real: a "Jose Ortiz" quote — actually
  // Counting Stars' jockey — and a "Terry Finley" quote — actually
  // Powerline's owner — both got treated as if they were the trainer's own
  // name before this fix, adding real people who aren't trainers at all to
  // the tracked-trainer list). One bulk lookup for every horse referenced
  // in this batch, not one query per quote — KV/API-call discipline this
  // file follows everywhere else too.
  //
  // matched_horse_id is SmartPony's own pre-computed match and is sometimes
  // null even when the horse genuinely exists in their horses table —
  // confirmed real via a later full-backlog audit (auditNotesAgainstSmartPony,
  // which looks horses up by name instead) finding real mis-attributions
  // that this cross-reference had missed. So: use matched_horse_id where
  // present, and fall back to the same name-based lookup the audit uses for
  // every row that's missing one — maximizes how many quotes get verified
  // against a real trainer before ever reaching the client's auto-add path,
  // rather than relying solely on SmartPony's own match quality.
  const namedHorseNames = [...new Set(
    rows.filter((r) => !r.matched_horse_id).map((r) => (r.mentioned_horse_name || "").trim()).filter(Boolean)
  )];
  const nameToHorseId = namedHorseNames.length ? await lookupHorseIdsByName(accessToken, namedHorseNames) : {};
  const horseIds = [...new Set([
    ...rows.map((r) => r.matched_horse_id).filter(Boolean),
    ...Object.values(nameToHorseId),
  ])];
  const entryByHorseId = horseIds.length ? await lookupRaceEntriesByHorseId(accessToken, horseIds) : {};

  // SmartPony's coverage includes Standardbred (harness) racing alongside
  // Thoroughbred — this app is Thoroughbred-only. Confirmed real and
  // recurring (2026-10-20 audit): 34 of 53 trainers auto-added in one
  // ~10-day window were harness people (Ron Burke, Tim Tetrick, Nancy
  // Takter, etc.), via quotes from Red Mile/Scioto/Breeders Crown articles.
  // Filters on the SOURCE ARTICLE's title/URL (specific track and event
  // names), not quote-text keywords like "pace" or "trot" — those are
  // ambiguous (a Thoroughbred recap routinely says a horse "pressed the
  // pace") and gave real false positives when tried against quote content
  // during that same audit. A track/event name in the article's own title
  // is a much more precise signal and was 100% consistent across every
  // confirmed-harness case found.
  // breeders['’]?\s*crown (not a literal "breeders crown") — confirmed real
  // 2026-10-26: this pattern never actually matched "Breeders' Crown" (the
  // apostrophe always present in every real title/channel name) until now,
  // so this specific signal had silently never fired since it was added.
  const HARNESS_SOURCE_RE = /\b(red mile|scioto|northfield|harrah'?s philadelphia|yonkers|woodbine mohawk|\bmohawk\b|dover downs|pocono downs|the meadows\b|freehold raceway|tioga downs|vernon downs|batavia downs|monticello raceway|breeders['’]?\s*crown|hambletonian|little brown jug|grand circuit|\bharness\b)/i;

  const quotes = [];
  const resolveTracked = makeTrackedTrainerResolver(trainers);
  const resolveJockey = makeTrackedTrainerResolver(jockeys, false);
  for (const row of rows) {
    const horseName = (row.mentioned_horse_name || "").trim();
    const text = (row.quote_text || "").trim();
    if (!horseName || !text) continue; // no identifiable horse — no guessing which one, same rule every other import job here follows
    let trainerName = (row.trainer_name_raw || row.trainer_name || "").trim();
    if (!trainerName) continue;
    const sourceArticle = row.raw_articles || {};
    if (HARNESS_SOURCE_RE.test(`${sourceArticle.title || ""} ${sourceArticle.url || ""}`)) continue;
    let noteText = text;
    // Set when the block below rewrites noteText/trainerName — lets
    // runSmartPonyImport() tell this deliberate, race-data-verified rewrite
    // apart from a genuinely misattributed quote. Both produce the exact
    // same "EmbeddedName: text" + credited-trainer-differs shape, which is
    // real-confirmed to matter: without this flag, smartPonyQuoteMisattributed()
    // (added 2026-10-01, after this reattribution logic already existed)
    // flagged EVERY quote rewritten here as misattributed and silently
    // discarded it — the embedded name is BY CONSTRUCTION different from
    // the real trainer this block just resolved to, so that check always
    // fired. Every legitimate reattribution done here was being thrown away.
    let reattributedFromRaceEntries = false;

    const horseId = row.matched_horse_id || nameToHorseId[horseName];
    const entry = horseId ? entryByHorseId[horseId] : null;
    const article = row.raw_articles || {};
    const date = article.published_at ? article.published_at.slice(0, 10) : (row.created_at ? row.created_at.slice(0, 10) : null);

    // Jockey quotes (added 2026-10-09, user request): SmartPony files every
    // quote under a "trainer" field, but a real share of them are the
    // jockey talking. Two ways a quote counts as the jockey's:
    //   1. SmartPony's own race_entries list the credited person as having
    //      ridden this horse (any ride on record, not only the latest), or
    //   2. the credited person is already on the tracked jockey roster (no
    //      race data needed for someone the user already confirmed is a
    //      jockey). A full name on the jockey roster wins even if the same
    //      name is also on the trainer roster (34 jockeys were added there
    //      by mistake on 2026-10-09); a bare surname only counts when it
    //      isn't also a tracked trainer's, since "Rosario" alone could be
    //      either.
    // Only (1) may add a brand-new jockey to the roster in
    // runSmartPonyImport() — that race-entry match is what keeps owners and
    // reporters off it. Before this, case (1) was filed under the trainer
    // with the jockey's name prefixed to the text ("Kendrick Carmouche: …").
    const riders = (entry?.jockeys || []).map(reformatLastFirstName);
    const rodeIt = riders.length ? resolveTrackedTrainer(trainerName, riders, false) : null;
    let jockeyName = null;
    if (rodeIt) {
      // Prefer the roster's spelling, then SmartPony's quote credit (natural
      // "First Last" order) when it's a full name, then race_entries'.
      jockeyName = resolveJockey(trainerName) || resolveJockey(rodeIt) || (trainerName.split(/\s+/).length > 1 ? trainerName : rodeIt);
    } else if (trainerName.split(/\s+/).length > 1 || !resolveTracked(trainerName)) {
      jockeyName = resolveJockey(trainerName);
    }
    if (jockeyName) {
      const realTrainer = entry?.trainer ? reformatLastFirstName(entry.trainer) : "";
      quotes.push({
        quoteId: row.id,
        trainerName: realTrainer ? (resolveTracked(realTrainer) || realTrainer) : "",
        jockeyName,
        jockeyFromRaceEntries: !!rodeIt,
        horseName,
        text,
        reattributedFromRaceEntries: false,
        sentiment: row.sentiment || null,
        date,
        source: article.title || article.source || "SmartPony",
        link: article.url || null,
      });
      continue;
    }

    // Independent confirmation signal, separate from reattributedFromRace-
    // Entries below — true whenever SmartPony's OWN race_entries table (not
    // just the quote's own byline) names a real trainer of record for this
    // horse, whether or not that happens to match the credited name. Added
    // 2026-10-11 so runSmartPonyImport() can safely auto-track a trainer
    // it's never seen before: reattributedFromRaceEntries alone only covers
    // the CORRECTION case (byline disagreed with entries), not the — far
    // more common — case where entries data simply CONFIRMS the byline was
    // already right. Without this, auto-tracking off reattributedFrom-
    // RaceEntries alone would miss the majority of entries-confirmed names.
    let entriesConfirmedTrainer = false;
    if (entry?.trainer) {
      entriesConfirmedTrainer = true;
      const realTrainer = reformatLastFirstName(entry.trainer);
      if (lastNameKey(trainerName) !== lastNameKey(realTrainer)) {
        // Whoever's quoted isn't the trainer on record for this horse —
        // most often the jockey or owner. Files under the real trainer
        // regardless (that's who this note belongs to), but keeps the
        // actual speaker's name in the note text so that context isn't
        // lost — a jockey's read on a horse is different information than
        // the trainer's own, worth knowing it wasn't the trainer talking.
        noteText = `${trainerName}: ${text}`;
        trainerName = realTrainer;
        reattributedFromRaceEntries = true;
      }
    }
    // Snap to an already-tracked trainer's exact spelling whenever one
    // matches — confirmed real: SmartPony's own two fields disagree with
    // each other on spelling (their quote attribution vs. their
    // race_entries table sometimes drop an apostrophe differently), so
    // trusting either blindly lets the same real trainer spawn a new
    // near-duplicate tracked entry every time a slightly different spelling
    // comes through (e.g. "Philip Damato" repeatedly re-appearing alongside
    // the already-tracked "Phil D'Amato"). The tracked roster itself is the
    // more stable source of truth once a trainer's already been added
    // correctly, so it wins over both of SmartPony's own fields here.
    const tracked = resolveTracked(trainerName);
    if (tracked) trainerName = tracked;

    quotes.push({
      quoteId: row.id,
      trainerName,
      jockeyName: null,
      jockeyFromRaceEntries: false,
      horseName,
      text: noteText,
      reattributedFromRaceEntries,
      entriesConfirmedTrainer,
      sentiment: row.sentiment || null,
      date,
      source: article.title || article.source || "SmartPony",
      link: article.url || null,
    });
  }
  return quotes;
}

// A window of YYYY-MM-DD date strings starting today (NY time), `days`
// more after it — same lookahead NYRA's own entries posting horizon
// covers. Used to cross-check notes against LIVE current entries, which
// take precedence over SmartPony's own race_entries table when both are
// available — confirmed real: they disagreed for Glen Airy (SmartPony's
// race_entries said Michael Maker, NYRA's own live card said Linda Rice),
// and NYRA's own current posting is the more trustworthy "who trains this
// right now" signal.
function nyDateWindow(days) {
  const { year, month, day } = nyNowParts();
  const start = new Date(Date.UTC(year, month - 1, day));
  const out = [];
  for (let i = 0; i <= days; i++) {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i);
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`);
  }
  return out;
}

// Scans NYRA_ENTRIES_BASE's tracks over the next 7 days for real, live
// entries, building horseName (lowercased) -> {trainer, track, date} —
// first hit per horse wins, i.e. the soonest-posted entry. Bounded by the
// same tracks/window runEntryAlerts() already checks daily, so this stays
// a small, predictable number of fetches even though it's live data, not
// a KV read.
async function lookupNyraEntriesTrainerByHorse() {
  const dates = nyDateWindow(6);
  const byHorse = {};
  for (const track of Object.keys(NYRA_ENTRIES_BASE)) {
    for (const date of dates) {
      let result;
      try {
        result = await fetchNyraEntriesDay(track, date);
      } catch (err) {
        continue; // best-effort — a bad fetch for one day/track shouldn't kill the whole audit
      }
      for (const race of result.races || []) {
        for (const horse of race.horses || []) {
          if (horse.scratched || !horse.trainer || !horse.name) continue;
          const key = stripHorseCountrySuffix(horse.name.trim().toLowerCase());
          if (!byHorse[key]) byHorse[key] = { trainer: horse.trainer, track, date };
        }
      }
    }
  }
  return byHorse;
}

// Checks EVERY currently tracked trainer's notes against real trainer data
// — NYRA's own live entries first (see lookupNyraEntriesTrainerByHorse()
// above for why that wins when available), falling back to SmartPony's
// race_entries data (broader historical coverage, but sometimes stale or
// wrong) for a horse with no current NYRA entry. Keyed by horse NAME — not
// by quote id, so this covers the whole existing note backlog (including
// notes from TDN/HRN/News Wire/thisishorseracing.com, not just
// SmartPony-sourced ones), unlike fetchSmartPonyQuotes()'s own race_entries
// check which only ever applies to a fresh SmartPony quote at import time.
// Built after repeatedly finding pre-existing mis-attributed notes one at a
// time via user reports (jockeys, owners, assistants, a reporter, duplicate
// name variants) — this checks it all in one pass instead. Read-only:
// reports mismatches, changes nothing itself.
async function auditNotesAgainstSmartPony(env) {
  const accessToken = await smartponyLogin(env);
  const notes = await readNotes(env); // trainers/trainerMeta aren't used anywhere below

  const horseNames = [...new Set(notes.map((n) => (n.horse || "").trim()).filter(Boolean))];
  const nameToHorseId = await lookupHorseIdsByName(accessToken, horseNames);
  const horseIds = [...new Set(Object.values(nameToHorseId))];
  const entryByHorseId = await lookupRaceEntriesByHorseId(accessToken, horseIds);
  const nyraByHorse = await lookupNyraEntriesTrainerByHorse();

  const mismatches = [];
  let checked = 0;
  for (const n of notes) {
    if (!n.trainer) continue; // deliberately trainer-less (see /notes POST) — not a mismatch, nothing to compare
    const nyraHit = nyraByHorse[stripHorseCountrySuffix((n.horse || "").trim().toLowerCase())];

    let realTrainer, realJockey, realOwner, checkedAgainst;
    if (nyraHit?.trainer) {
      realTrainer = nyraHit.trainer;
      realJockey = null;
      realOwner = null;
      checkedAgainst = "nyra-entries";
    } else {
      const horseId = nameToHorseId[(n.horse || "").trim()];
      if (!horseId) continue; // not found in either source — nothing to check against
      const entry = entryByHorseId[horseId];
      if (!entry?.trainer) continue;
      realTrainer = reformatLastFirstName(entry.trainer);
      realJockey = entry.jockey ? reformatLastFirstName(entry.jockey) : null;
      realOwner = entry.owner || null;
      checkedAgainst = "smartpony";
    }
    checked++;
    if (lastNameKey(n.trainer || "") !== lastNameKey(realTrainer)) {
      mismatches.push({
        noteId: n.id,
        horse: n.horse,
        currentTrainer: n.trainer,
        realTrainer,
        realJockey,
        realOwner,
        checkedAgainst,
        source: n.source || null,
        noteSnippet: (n.note || "").slice(0, 120),
      });
    }
  }

  return {
    totalNotes: notes.length,
    distinctHorses: horseNames.length,
    horsesFoundInSmartPony: Object.keys(nameToHorseId).length,
    horsesFoundInNyraEntries: Object.keys(nyraByHorse).length,
    checked,
    mismatchCount: mismatches.length,
    mismatches,
  };
}

// ---------- SmartPony entries (job #23) ----------
// Separate from job #18's trainer-quote lookups above (which query
// race_entries by an ALREADY-KNOWN horse_id, for note-matching only) —
// this queries races+race_entries+horses directly by track+date to pull
// a genuine full day's card, for tracks with no other free source at all
// (confirmed 2026-09-04: Churchill Downs, Santa Anita, Oaklawn Park,
// Keeneland, Gulfstream Park, Colonial Downs, Kentucky Downs, Ellis Park,
// Fair Grounds — every track this app couldn't get real entries for any
// other way, after a full day of checking each track's own site plus
// DRF/Horse Racing Nation/TwinSpires). Deliberately NOT used for
// Saratoga/Belmont/Del Mar/Monmouth, which already have their own
// track-run sources — those stay as-is, this only fills real gaps.
//
// No login needed for these three tables specifically (races,
// race_entries, horses) — confirmed directly: the same public anon key
// used everywhere else in this file reads them fine with no Authorization
// bearer token, unlike job #18's trainer_quotes table, which does need
// the real smartponyLogin() session. Row-level security evidently scopes
// these three tables as public-read; smartponyLogin() is NOT called here.
//
// This is a heavier, ongoing reliance on a friend's own (very likely
// BRIS/Equibase-licensed) data than job #18's occasional quote lookups —
// confirmed OK with SmartPony's operator directly before building this
// (2026-09-04), not assumed. The whole thing could disappear if that RLS
// policy ever gets locked down on their end with no warning — there's no
// way to detect that in advance, only handle the resulting fetch failure
// the same as any other source going down.
const SMARTPONY_TRACK_CODE = {
  churchilldowns: "CD", santaanita: "SA", oaklawnpark: "OP", keeneland: "KEE",
  gulfstreampark: "GP", colonialdowns: "CNL", kentuckydowns: "KD",
  ellispark: "ELP", fairgrounds: "FG",
  // Woodbine (Toronto) — confirmed real, current data under this code
  // (2026-09-12), not assumed: race classes match real Woodbine stakes
  // ("BullPageB150k" = Bull Page Stakes, a genuine Woodbine race).
  woodbine: "WO",
  // Parx Racing (Bensalem, PA) — confirmed real 2026-09-19: real trainer
  // Robert E. Reid Jr. and real leading rider Mychel Sanchez, with
  // plausible meet-stat totals (jockey_sts_meet in the hundreds) for a
  // track that races almost daily year-round.
  parx: "PRX",
};
// IANA timezone per SmartPony-sourced track — needed to convert
// races.post_time_utc (a real timestamptz) into the local naive
// "YYYY-MM-DDTHH:MM:SS" shape formatPostTimeLabel()/weatherAtPostTime()
// already expect from every other track's postTimeIso (see
// toTrackLocalIso() below). Matches each track's own TRACKS.timezone in
// index.html.
const SMARTPONY_TRACK_TIMEZONE = {
  churchilldowns: "America/New_York", santaanita: "America/Los_Angeles",
  oaklawnpark: "America/Chicago", keeneland: "America/New_York",
  gulfstreampark: "America/New_York", colonialdowns: "America/New_York",
  kentuckydowns: "America/Chicago", ellispark: "America/Chicago",
  fairgrounds: "America/Chicago", woodbine: "America/Toronto",
  parx: "America/New_York",
};

function toTrackLocalIso(utcIso, timeZone) {
  if (!utcIso) return null;
  const d = new Date(utcIso);
  if (isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

// 220 yards = 1 furlong, 1760 yards = 1 mile — real racing distances only
// ever land on halves (furlongs) or sixteenths (miles), so this covers
// every actual distance without needing a general fraction reducer.
function yardsToDistanceLabel(yards) {
  if (yards == null) return null;
  const furlongs = yards / 220;
  if (furlongs < 8) {
    const whole = Math.floor(furlongs);
    const isHalf = Math.round((furlongs - whole) * 2) === 1;
    return `${whole}${isHalf ? " 1/2" : ""} Furlong${whole === 1 && !isHalf ? "" : "s"}`;
  }
  const miles = yards / 1760;
  let whole = Math.floor(miles);
  let sixteenths = Math.round((miles - whole) * 16);
  if (sixteenths === 16) { whole += 1; sixteenths = 0; }
  const fracMap = { 1: "1/16", 2: "1/8", 3: "3/16", 4: "1/4", 5: "5/16", 6: "3/8", 7: "7/16", 8: "1/2", 9: "9/16", 10: "5/8", 11: "11/16", 12: "3/4", 13: "13/16", 14: "7/8", 15: "15/16" };
  const fracLabel = fracMap[sixteenths];
  return `${whole}${fracLabel ? " " + fracLabel : ""} Mile${whole === 1 && !fracLabel ? "" : "s"}`;
}

// SmartPony stores morning-line odds as a decimal "profit per $1" number
// (e.g. "3.50" = 7-2) rather than the traditional fractional display used
// everywhere else here. Only the fraction denominators real morning lines
// actually use are covered — anything else falls back to a plain decimal
// display rather than a wrong fraction.
const ML_ODDS_FRACTION_DENOMINATORS = [1, 2, 4, 5, 10, 20];
function smartponyGcd(a, b) { return b === 0 ? a : smartponyGcd(b, a % b); }
function formatSmartPonyMlOdds(decimalStr) {
  if (decimalStr == null) return null;
  const val = parseFloat(decimalStr);
  if (!isFinite(val) || val <= 0) return null;
  for (const denom of ML_ODDS_FRACTION_DENOMINATORS) {
    const numerator = Math.round(val * denom);
    if (numerator > 0 && Math.abs(numerator / denom - val) < 0.01) {
      const g = smartponyGcd(numerator, denom);
      return `${numerator / g}-${denom / g}`;
    }
  }
  return `${val.toFixed(2)}-1`;
}

// SmartPony's medication field is a bare "0"/"1" flag in this feed (not
// the multi-character code some other feeds use) — 1 is assumed to mean
// Lasix (by far the most common flagged race-day medication in North
// American racing), 0 means none. Genuinely uncertain for any other
// value, so those pass through as-is rather than guessing.
function smartponyMedicationLabel(code) {
  if (code == null) return null;
  if (code === "1") return "L";
  if (code === "0") return null;
  return code;
}

// Confirmed real 2026-10-02: this used to be TWO fetches (races, then
// race_entries filtered by the race IDs from the first) — with 11 of
// ALERT_TRACKS' 13 tracks routed through this function, that alone was
// ~22 subrequests in one runEntryAlerts() invocation, enough by itself
// (before even counting Saratoga/Belmont/Del Mar or a retry) to exceed
// Cloudflare's 50-subrequest-per-invocation cap — confirmed directly via
// /debug-last-run showing "Too many subrequests" on most tracks even
// AFTER runEntryAlerts() got its own isolated Cron Trigger (2026-10-02),
// proving the problem was never just "sharing a budget with other jobs."
// Combined into ONE request via PostgREST's embedded-resource join
// (race_entries -> races), confirmed directly against the live API: the
// relationship name has to be explicit (races!fk_race_entries_race_id,
// not just races) since race_entries carries two separate FKs to races —
// PostgREST's own error without it ("more than one relationship was
// found") names the exact fix. The `!inner` modifier is what makes the
// races.track/races.race_date filter actually restrict which race_entries
// rows come back at all — without it those fields come back null but
// every race_entries row in the table is still returned.
// One real behavior change from the old two-query version: a race that
// exists in SmartPony's `races` table but has zero `race_entries` rows yet
// no longer appears at all (the old version still listed it with
// horses: []). Accepted deliberately — a race with literally nothing
// entered has nothing for entry-alerts to match anyway, and showing it as
// an empty placeholder on the Entries tab (this function's other caller)
// isn't meaningfully more useful than it simply not being there yet.
async function fetchSmartPonyEntriesDay(track, date) {
  const code = SMARTPONY_TRACK_CODE[track];
  if (!code) return { date, races: [] };
  const timeZone = SMARTPONY_TRACK_TIMEZONE[track] || "America/New_York";

  const entriesRes = await fetch(
    `${SMARTPONY_SUPABASE_URL}/rest/v1/race_entries?select=race_id,post_position,program_number,jockey,trainer,owner,weight,medication,ml_odds,is_scratched,entry_condition,` +
      `horses!fk_race_entries_horse_id(horse_name,sex,birth_year),` +
      `races!fk_race_entries_race_id!inner(id,race_num,distance_yards,surface,race_class,purse,post_time_utc,is_hurdle_race)` +
      `&races.track=eq.${code}&races.race_date=eq.${date}&order=post_position.asc`,
    { headers: { apikey: SMARTPONY_ANON_KEY }, cf: { cacheTtl: 300, cacheEverything: true } }
  );
  if (!entriesRes.ok) throw new Error(`SmartPony race_entries returned HTTP ${entriesRes.status}`);
  const entryRows = await entriesRes.json();
  if (!entryRows.length) return { date, races: [] };

  const raceYear = parseInt(date.slice(0, 4), 10);
  const entriesByRace = {};
  const raceInfoById = {};
  for (const e of entryRows) {
    const horse = e.horses || {};
    const age = horse.birth_year ? raceYear - horse.birth_year : null;
    if (e.races && !raceInfoById[e.race_id]) raceInfoById[e.race_id] = e.races;
    (entriesByRace[e.race_id] ??= []).push({
      postPosition: e.program_number || (e.post_position != null ? String(e.post_position) : null),
      name: horse.horse_name ? titleCaseName(horse.horse_name) : "Unknown",
      jockey: e.jockey ? reformatLastFirstName(e.jockey) : null,
      trainer: e.trainer ? reformatLastFirstName(e.trainer) : null,
      owner: e.owner ? titleCaseName(e.owner) : null,
      weight: e.weight != null ? String(e.weight) : null,
      medication: smartponyMedicationLabel(e.medication),
      ageSex: age != null && horse.sex ? `${age} ${horse.sex}` : null,
      scratched: !!e.is_scratched,
      currentOdds: null, // SmartPony has no live tote feed, only morning line
      mlOdds: formatSmartPonyMlOdds(e.ml_odds),
      // Real flag, not inferred from a high program number — SmartPony's
      // entry_condition also carries "Main Track Only" (a turf-course
      // condition, unrelated to AE status), so only this exact value counts.
      alsoEligible: e.entry_condition === "Also Eligible",
    });
  }

  // Woodbine's real main track is synthetic Tapeta, but SmartPony's feed
  // just calls it "Dirt" the same as every other track's real dirt surface
  // (confirmed directly, 2026-09-12 — a real Woodbine card's races came back
  // "Dirt"/"Turf" only, no "Tapeta" value at all). Relabeled here so the app
  // doesn't show a factually wrong surface specifically for this track — no
  // other SmartPony-sourced track needs this today.
  const rawSurface = (r) => (r.is_hurdle_race ? `${r.surface || ""} (Hurdle)`.trim() : (r.surface || null));
  const surfaceLabel = (r) => {
    const s = rawSurface(r);
    return track === "woodbine" && s === "Dirt" ? "Tapeta" : s;
  };

  const raceRows = Object.values(raceInfoById).sort((a, b) => a.race_num - b.race_num);
  const races = raceRows.map((r) => ({
    raceNumber: r.race_num,
    postTimeIso: toTrackLocalIso(r.post_time_utc, timeZone),
    mtpLabel: null,
    purse: r.purse != null ? `$${Number(r.purse).toLocaleString()}` : null,
    raceType: r.race_class || null,
    raceName: null, // SmartPony's feed has no stakes-name field to draw from
    distanceLabel: yardsToDistanceLabel(r.distance_yards),
    surface: surfaceLabel(r),
    horses: entriesByRace[r.id] || [],
  }));
  return { date, races };
}

// SmartPony's race_results table, same public-anon-key access as races/
// race_entries/horses above (see fetchSmartPonyEntriesDay's own comment on
// why that's OK) — one row per horse per race, horse_name pre-resolved (no
// join needed, unlike race_entries). Real gaps confirmed directly against
// live data (Kentucky Downs/Gulfstream Park/Colonial Downs, 2026-09-06):
// `trainer` is null on every row seen so far, `jockey` only populated for
// the top 3 finishers, `final_time`/`margin` always null, and payouts
// (win/place/show) only appear on the placing horses — same real-world
// pattern as DMTC's results (no exotic-wager payout data either), so
// `payouts` here is always `[]`. `finish_position` itself can be null on a
// row that still exists — see the isFinal/alsoRan logic below for how that
// case is told apart from a race that just hasn't been backfilled at all.
async function fetchSmartPonyResultsDay(track, date) {
  const code = SMARTPONY_TRACK_CODE[track];
  if (!code) return { date, races: [] };

  const racesRes = await fetch(
    `${SMARTPONY_SUPABASE_URL}/rest/v1/races?track=eq.${code}&race_date=eq.${date}&select=id,race_num&order=race_num.asc`,
    { headers: { apikey: SMARTPONY_ANON_KEY }, cf: { cacheTtl: 90, cacheEverything: true } } // short — a race can go final mid-poll-interval, same as NYRA/DMTC results
  );
  if (!racesRes.ok) throw new Error(`SmartPony races returned HTTP ${racesRes.status}`);
  const raceRows = await racesRes.json();
  if (!raceRows.length) return { date, races: [] };

  const raceIdList = raceRows.map((r) => r.id).join(",");
  const resultsRes = await fetch(
    `${SMARTPONY_SUPABASE_URL}/rest/v1/race_results?race_id=in.(${raceIdList})` +
      `&select=race_id,finish_position,post_position,program_number,horse_name,jockey,trainer,win_payout,place_payout,show_payout` +
      `&order=finish_position.asc`,
    { headers: { apikey: SMARTPONY_ANON_KEY }, cf: { cacheTtl: 90, cacheEverything: true } }
  );
  if (!resultsRes.ok) throw new Error(`SmartPony race_results returned HTTP ${resultsRes.status}`);
  const resultRows = await resultsRes.json();

  const moneyLabel = (v) => (v != null ? `$${Number(v).toFixed(2)}` : null);
  const rowsByRace = {};
  for (const r of resultRows) (rowsByRace[r.race_id] ??= []).push(r);

  const races = raceRows.map((r) => {
    const rows = rowsByRace[r.id] || [];
    // A results row can exist with finish_position null for two very
    // different reasons, confirmed by directly comparing real races: (1) a
    // real, final race where a beaten horse finished too far back for an
    // exact call — real racing's "also ran" — verified against a genuine
    // completed Gulfstream Park race (2026-09-04) where the top 4 had a
    // numbered finish and 3 trailing horses were null; or (2) the results
    // for that race just haven't been backfilled at all yet, even though
    // its actual post time has long passed — verified live for Gulfstream
    // Park and Colonial Downs (2026-09-06): EVERY row for every race that
    // day was null, hours after post time. Telling these apart: if ANY row
    // has a real finish_position, the race is genuinely final and the null
    // rows are "also ran"; if EVERY row is null, nothing is known yet and
    // the whole race is treated as not final (same as NYRA/DMTC when no
    // results table exists at all) rather than misrepresenting an
    // unfinished race as final with everyone "also ran".
    const ranked = rows.filter((row) => row.finish_position != null);
    const isFinal = ranked.length > 0;
    const finishOrder = isFinal
      ? ranked
          .sort((a, b) => a.finish_position - b.finish_position)
          .map((row) => ({
            finishPosition: row.finish_position,
            postPosition: row.program_number || (row.post_position != null ? String(row.post_position) : null),
            horseName: row.horse_name ? titleCaseName(row.horse_name) : "Unknown",
            // Unlike race_entries (see fetchSmartPonyEntriesDay), race_results'
            // jockey/trainer are already "First Last" ("Flavien Prat"), not
            // "LAST FIRST" — verified directly against the same real race in
            // both tables ("PRAT FLAVIEN" in race_entries vs "Flavien Prat"
            // here). reformatLastFirstName() would incorrectly flip these,
            // so just normalize casing instead.
            jockey: row.jockey ? titleCaseName(row.jockey) : null,
            trainer: row.trainer ? titleCaseName(row.trainer) : null,
            winPayout: moneyLabel(row.win_payout),
            placePayout: moneyLabel(row.place_payout),
            showPayout: moneyLabel(row.show_payout),
          }))
      : [];
    const alsoRan = isFinal
      ? rows.filter((row) => row.finish_position == null && row.horse_name).map((row) => titleCaseName(row.horse_name))
      : [];
    return { raceNumber: r.race_num, isFinal, finishOrder, alsoRan, payouts: [] };
  });
  races.sort((a, b) => a.raceNumber - b.raceNumber);
  return { date, races };
}
