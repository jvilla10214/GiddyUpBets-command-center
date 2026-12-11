"""Write extracted trainer/jockey Q&A entries into the shared Stable Tour
store as notes.

Two real differences from automation/podcast-quotes/write_notes.py, both
found by testing extract_quotes.py against real samples before writing this:

- **Auto-track instead of requiring a pre-tracked name.** The Byk pipeline
  only ever processes a trainer it already knows is tracked (the title-match
  filter guarantees that). This channel has no such filter — a name here can
  be completely new. Current standing policy (2026-10-11) is to auto-add any
  trainer/jockey a real quote names rather than drop the quote, tagged
  `kentuckyhbpa-auto-unverified` for the weekly audit. See
  project_auto_track_trainers_shipped_2026-10-11 in memory.
- **Link uniqueness can't trust the model's timestamp alone.** Confirmed with
  a real sample (6 Q&A bullets about "The Puma," all stamped the same
  [00:26] because the source was one continuous flowing answer, not discrete
  questions) — the Worker dedupes on (trainer/jockey, horse, link), so an
  identical timestamp for the same horse would silently collapse distinct
  quotes into one, the exact failure mode the Byk pipeline's own comment
  warns about. Fixed by appending a running per-(horse, timestamp) counter to
  the link instead of trusting the timestamp to already be unique.

Only trainer/jockey entries get filed — the note schema has no field for an
owner/agent/broadcaster's commentary. Those are real content, not noise, so
they're recorded in the dropped-quotes log (reason "non_trainer_jockey_role")
rather than silently discarded, same as every other skip reason this
project already tracks.
"""
import os
import re
import time
import unicodedata
from collections import defaultdict

import requests

import config

NOTES_URL = f"{config.WORKER_BASE}/notes"
TRAINERS_URL = f"{config.WORKER_BASE}/trainers"
JOCKEYS_URL = f"{config.WORKER_BASE}/jockeys"


def fetch_data():
    r = requests.get(f"{config.WORKER_BASE}/data", timeout=30)
    r.raise_for_status()
    return r.json()


# ---------- name resolution (mirrors the Worker's resolveTrackedTrainer) ----
#
# Found by comparing this pipeline against automation/keeneland-barn-notes/
# (built the same day, same repo): a plain exact/case-insensitive match
# would auto-track a brand-new duplicate trainer for a nickname ("Rusty
# Arnold"), a different-generation family member filed under the head
# trainer ("Justin Casse" -> Mark Casse), or a deceased trainer's barn
# handoff (Christophe -> Miguel Clement) — all real, already-solved cases
# the Worker's own nickname/successor tables cover. Reading those tables
# straight out of workers/stable-tour-feed.js (same approach the Barn Notes
# pipeline uses) keeps this in sync with the live app without a copy to
# drift out of date.

SUFFIXES = {"jr", "sr", "ii", "iii", "iv"}


def _load_worker_name_rules():
    path = os.path.join(os.path.dirname(__file__), "..", "..", "workers", "stable-tour-feed.js")
    src = open(path, encoding="utf-8").read()

    def block(name):
        m = re.search(r"const " + name + r" = \{(.*?)\n\};", src, re.S)
        return m.group(1) if m else ""

    aliases = dict(re.findall(r'\b([a-z]+):\s*"([a-z]+)"', block("TRAINER_FIRST_NAME_ALIASES")))
    successors = dict(re.findall(r'"([a-z]+\|[a-z\-]+)":\s*"([^"]+)"', block("TRAINER_SUCCESSORS")))
    return aliases, successors


ALIASES, SUCCESSORS = _load_worker_name_rules()


def _strip(s):
    s = unicodedata.normalize("NFD", s)
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"['‘’ʼʻ]", "", s)


def _tokens(name):
    toks = [t.lower().rstrip(".,") for t in _strip(name).split()]
    while len(toks) > 1 and toks[-1] in SUFFIXES:
        toks.pop()
    return toks


def _last_key(name):
    toks = _tokens(name)
    return toks[-1] if toks else ""


def _norm_token(tok):
    t = tok.lower().rstrip(".")
    return ALIASES.get(t, t)


def resolve_name(candidate, tracked_names):
    """Exact match first, then alias/successor-aware token matching (trainer
    successions only apply when the roster being checked is trainers —
    harmless no-op for jockeys since SUCCESSORS never matches a jockey
    surname in practice), falling back to plain case-insensitive match."""
    if candidate in tracked_names:
        return candidate
    toks = _tokens(candidate)
    if toks:
        target = SUCCESSORS.get(f"{_norm_token(toks[0])}|{toks[-1]}")
        if target and target in tracked_names:
            return target
        last = toks[-1]
        candidates = [t for t in tracked_names if _last_key(t) == last]
        if len(candidates) == 1 and len(toks) < 2:
            return candidates[0]
        if len(toks) >= 2:
            want = _norm_token(toks[0])
            hits = [t for t in candidates if any(_norm_token(x) == want for x in _strip(t).split())]
            if len(hits) == 1:
                return hits[0]
    lowered = {t.lower(): t for t in tracked_names}
    return lowered.get(candidate.lower())


def ensure_tracked(name, tracked_names, add_url, source_tag):
    """Returns the resolved tracked name, auto-adding it first if it's
    genuinely new. Mirrors the Worker's own auto-track behavior for its
    import jobs (SmartPony, BloodHorse, etc.) — this pipeline runs outside
    the Worker, so it has to do the same POST /trainers or /jockeys call
    itself rather than relying on server-side auto-add logic that only
    exists for those jobs."""
    resolved = resolve_name(name, tracked_names)
    if resolved:
        return resolved
    r = requests.post(add_url, json={"name": name, "source": source_tag}, timeout=30)
    r.raise_for_status()
    return name


_NON_PERSON_RE = re.compile(
    r"\b(unclear|unknown|likely|possibly|probably|addressed|referred|relay|trainer|jockey|owner|breeder|club|racing|stable|"
    r"stables|farm|farms|stud|bloodstock|association|commission|network|llc|inc|group|partners|syndicate|thoroughbreds?|"
    r"hbpa|nyra|staff|team|connections)\b", re.I)


def is_plausible_person_name(name):
    """Python copy of the Worker's isPlausiblePersonName(): a first AND last
    name, nothing in parentheses, no organization words. A bare "Chris" or
    "Brown", or "unclear (Ty)", must never become a trainer/jockey roster
    entry — the quote is still kept, on the horse (see write_video_notes)."""
    s = re.sub(r",\s+(Jr|Sr|II|III|IV)\.?$", r" \1", (name or "").strip(), flags=re.I)
    if not s or len(s) > 50:
        return False
    if re.search(r"[()\[\]{}<>\d@/\\:;,!?&]", s) or re.search(r"\.(com|net|org|co|tv)\b", s, re.I):
        return False
    if _NON_PERSON_RE.search(s):
        return False
    toks = s.split()
    if not 2 <= len(toks) <= 5:
        return False
    if not all(re.fullmatch(r"[\"'‘“]?[^\W\d_][\w'’.\-]*[\"'’”]?", t) for t in toks):
        return False
    return len(re.sub(r"[^A-Za-zÀ-ɏ]", "", s)) >= 5


def speaker_label(speaker, role):
    """Label to put in front of a quote that is filed with no trainer/jockey,
    so the reader still knows who is talking when the name is known."""
    if speaker and speaker.lower() != "unclear":
        return speaker
    if role and role.lower() not in ("trainer", "jockey", "unclear", "other", ""):
        return role.capitalize()
    return ""


def post_note(payload):
    r = requests.post(NOTES_URL, json=payload, timeout=30)
    r.raise_for_status()
    return r.json()


def post_note_verified(payload, max_attempts=5):
    """Same race-safe pattern as the Byk pipeline: retry the POST itself (not
    just re-check) since the dedup key means a retry either creates the note
    for real or matches the dedup and hands back the original — either way
    converges on the note actually existing. A real KV read-modify-write
    race has repeatedly dropped notes under rapid sequential writes in this
    project even with a delay between them."""
    last_note = None
    for attempt in range(max_attempts):
        result = post_note(payload)
        last_note = result["note"]
        if result.get("duplicate") and attempt > 0:
            return last_note, "confirmed_after_retry"
        data = fetch_data()
        if any(n["id"] == last_note["id"] for n in data.get("notes", [])):
            return last_note, "duplicate" if result.get("duplicate") else "confirmed"
        time.sleep(3 * (attempt + 1))
    return last_note, "lost"


def write_video_notes(video, entries):
    """video: {id, title, upload_date}; entries: parsed list from
    extract_quotes.py (each with speaker/role/horse/question/quote/timestamp).
    """
    data = fetch_data()
    tracked_trainers = data.get("trainers", [])
    tracked_jockeys = data.get("jockeys", [])

    confirmed, duplicates, lost, failed, skipped = [], [], [], [], []

    # De-dupe-safe link suffixes: count how many times (horse, timestamp)
    # repeats in this video's entries and append the running index, so a
    # flat/non-incrementing model timestamp can't collapse distinct quotes.
    seen_counts = defaultdict(int)

    for entry in entries:
        role = entry.get("role", "")
        horse = (entry.get("horse") or "").strip()
        speaker = (entry.get("speaker") or "").strip()

        if not horse or "unclear" in horse.lower() or "/" in horse:
            skipped.append({"entry": entry, "reason": "no_clear_horse"})
            continue

        # The horse is what matters (user, 2026-12-11): a quote about a clearly
        # identified horse is kept even when we can't say who spoke. It used to
        # be dropped for an unclear speaker (145 quotes) or an owner/agent
        # speaker (37). Such a quote is filed with no trainer/jockey, with the
        # speaker's label in front when we have one — the entry and the emails
        # find notes by horse name, so it still lands on the right horse.
        attributable = (
            role in ("trainer", "jockey")
            and bool(speaker)
            and speaker.lower() != "unclear"
            and is_plausible_person_name(speaker)
        )
        field_name, field_value, label = None, "", ""
        if attributable:
            try:
                if role == "trainer":
                    resolved_name = ensure_tracked(
                        speaker, tracked_trainers, TRAINERS_URL, config.TRAINER_SOURCE_TAG
                    )
                    if resolved_name not in tracked_trainers:
                        tracked_trainers.append(resolved_name)
                    field_name, field_value = "trainer", resolved_name
                else:
                    resolved_name = ensure_tracked(
                        speaker, tracked_jockeys, JOCKEYS_URL, config.JOCKEY_SOURCE_TAG
                    )
                    if resolved_name not in tracked_jockeys:
                        tracked_jockeys.append(resolved_name)
                    field_name, field_value = "jockey", resolved_name
            except requests.HTTPError as e:
                failed.append({"entry": entry, "error": f"auto-track failed: {e}"})
                continue
        else:
            label = speaker_label(speaker, role)

        dedup_key = (horse.lower(), entry["timestamp"])
        idx = seen_counts[dedup_key]
        seen_counts[dedup_key] += 1
        ts_suffix = entry["timestamp"].replace(":", "")
        link = f"https://www.youtube.com/watch?v={video['id']}&t={ts_suffix}"
        if idx > 0:
            link += f"-{idx}"

        note_text = f"{entry['question']} {entry['quote']}".strip()
        if label:
            note_text = f"{label}: {note_text}"
        # Both fields are always sent (empty when not attributed): the Worker
        # de-dupes on (trainer, jockey, horse, link), and an omitted field is
        # `undefined`, which never equals the stored "" — so a retry would
        # have saved a second copy instead of being recognized as the same note.
        payload = {
            "trainer": "",
            "jockey": "",
            **({field_name: field_value} if field_name else {}),
            "horse": horse,
            "note": note_text,
            "link": link,
            "date": video.get("upload_date", ""),
            "source": f"Kentucky HBPA — {video['title']}",
            "autoImported": True,
            "importedVia": "kentucky-hbpa",
        }

        try:
            note, status = post_note_verified(payload)
            if status == "lost":
                lost.append({"entry": entry, "note": note})
            elif status == "duplicate":
                duplicates.append(note)
            else:
                confirmed.append(note)
        except requests.HTTPError as e:
            failed.append({"entry": entry, "error": str(e)})
        time.sleep(0.6)

    return {
        "confirmed": confirmed,
        "missing": lost,
        "failed": failed,
        "duplicates": duplicates,
        "skipped": skipped,
    }


if __name__ == "__main__":
    print("This module is meant to be called from run.py with real extracted entries.")
