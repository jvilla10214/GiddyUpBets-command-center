"""Horse Racing Nation news -> Stable Tour notes.

Reads the first few pages of https://www.horseracingnation.com/news for
articles not yet processed, has Claude pick out the quotes about named horses
(extract.py), and saves them through the Worker. Runs from GitHub Actions
(.github/workflows/hrn-news.yml); runnable by hand too. Replaces the Worker's
own regex HRN importer, which mislabeled horses and speakers.

Filing rules (the horse is what matters — notes link to entries and emails by
horse name, so a quote is kept whenever its horse is clear):
- a trainer talking about their horse -> note under that trainer;
- a jockey -> jockey note (no trainer);
- an owner or anyone else -> note under the horse's trainer when the story
  names one, speaker's name in front ("Tom Belhouse: ..."); otherwise filed
  on the horse with no trainer, same prefix.
A trainer or jockey named in full who isn't on the roster is added (tagged
hrn-auto-unverified for the weekly audit). A bare surname or anything that
doesn't look like a person's name is never added to a roster.
Quotes already in the store for that horse (SmartPony, etc.) are skipped, and
the horse must actually appear in the story text.
"""
import json
import os
import re
import sys
import time
import unicodedata

import requests

import config
import extract

SESSION = requests.Session()
SESSION.headers["User-Agent"] = config.USER_AGENT

SUFFIXES = {"jr", "sr", "ii", "iii", "iv"}


def log(msg):
    print(msg, flush=True)


# ---------- name matching (mirrors the Worker's resolveTrackedTrainer) ----------

def _load_worker_name_rules():
    path = os.path.join(config.HERE, "..", "..", "workers", "stable-tour-feed.js")
    src = open(path, encoding="utf-8").read()

    def block(name):
        m = re.search(r"const " + name + r" = \{(.*?)\n\};", src, re.S)
        return m.group(1) if m else ""

    aliases = dict(re.findall(r'\b([a-z]+):\s*"([a-z]+)"', block("TRAINER_FIRST_NAME_ALIASES")))
    successors = dict(re.findall(r'"([a-z]+\|[a-z\-]+)":\s*"([^"]+)"', block("TRAINER_SUCCESSORS")))
    return aliases, successors


ALIASES, SUCCESSORS = _load_worker_name_rules()

_NON_PERSON_RE = re.compile(
    r"\b(unclear|unknown|likely|possibly|probably|addressed|referred|relay|trainer|jockey|owner|breeder|club|racing|stable|"
    r"stables|farm|farms|stud|bloodstock|association|commission|network|llc|inc|group|partners|syndicate|thoroughbreds?|"
    r"hbpa|nyra|staff|team|connections)\b", re.I)


def is_plausible_person_name(name):
    """Mirror of the Worker's isPlausiblePersonName(): first AND last name, no
    parentheses/digits, no organization words."""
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


def _strip(s):
    s = unicodedata.normalize("NFD", s)
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"['‘’ʼʻ]", "", s)


def _tokens(name):
    toks = [t.lower().rstrip(".,") for t in _strip(name).split()]
    while len(toks) > 1 and toks[-1] in SUFFIXES:
        toks.pop()
    return toks


def last_key(name):
    toks = _tokens(name)
    return toks[-1] if toks else ""


def norm_token(tok):
    t = tok.lower().rstrip(".")
    return ALIASES.get(t, t)


def resolve(name, roster, use_successors=True):
    if not name:
        return None
    toks = _tokens(name)
    if not toks:
        return None
    if use_successors:
        target = SUCCESSORS.get(f"{norm_token(toks[0])}|{toks[-1]}")
        if target:
            name, toks = target, _tokens(target)
    candidates = [t for t in roster if last_key(t) == toks[-1]]
    if not candidates:
        return None
    if len(toks) < 2:
        return candidates[0] if len(candidates) == 1 else None
    want = norm_token(toks[0])
    hits = [t for t in candidates if any(norm_token(x) == want for x in _strip(t).split())]
    return hits[0] if len(hits) == 1 else None


def is_full_name(name):
    return len(_tokens(name or "")) >= 2


def _norm_text(s):
    return re.sub(r"[^a-z0-9]", "", _strip(s or "").lower())


def _slug(s):
    return re.sub(r"[^a-z0-9]+", "-", _strip(s).lower()).strip("-")


# ---------- HRN listing / articles ----------

def list_articles():
    """[(url, title)] newest first, across the first LIST_PAGES listing pages."""
    out, seen = [], set()
    for page in range(1, config.LIST_PAGES + 1):
        url = config.NEWS_LIST_URL if page == 1 else f"{config.NEWS_LIST_URL}?page={page}"
        r = SESSION.get(url, timeout=30)
        r.raise_for_status()
        for m in re.finditer(r'<article class="row news-story[^"]*"[\s\S]*?<h3[^>]*>\s*<a href="([^"]+)">\s*([\s\S]*?)\s*</a>', r.text):
            link = config.HRN_BASE + m.group(1)
            if link in seen:
                continue
            seen.add(link)
            title = re.sub(r"\s+", " ", _unescape(re.sub(r"<[^>]+>", "", m.group(2)))).strip()
            out.append((link, title))
    return out


def _unescape(s):
    import html
    return html.unescape(s)


def fetch_article(url):
    """(text, iso_date) — paragraphs of the story body, ad/script junk removed."""
    r = SESSION.get(url, timeout=30)
    r.raise_for_status()
    page = r.text
    start = page.find('class="article-body')
    if start == -1:
        return "", ""
    body = page[page.find(">", start) + 1:]
    end = body.find("race-results")
    body = body[: end if end != -1 else 24000]
    body = re.sub(r"<script[\s\S]*?</script>", " ", body)
    paras = []
    for pm in re.finditer(r"<p[^>]*>([\s\S]*?)</p>", body):
        t = re.sub(r"\s+", " ", _unescape(re.sub(r"<[^>]+>", "", pm.group(1)))).strip()
        if t and "pageWidth" not in t and "document.documentElement" not in t:
            paras.append(t)
    dm = re.search(r'<time[^>]*datetime="(\d{4}-\d{2}-\d{2})', page)
    return "\n\n".join(paras), (dm.group(1) if dm else "")


# ---------- Worker I/O ----------

def worker(method, path, body=None):
    for attempt in range(4):
        try:
            r = SESSION.request(method, config.WORKER_BASE + path, json=body, timeout=120)
            r.raise_for_status()
            return r.json()
        except requests.RequestException as e:
            if attempt == 3:
                raise
            log(f"  retrying {path}: {e}")
            time.sleep(3 * (attempt + 1))


# ---------- filing ----------

def build_notes(quotes, data, article_text, url, title, date):
    """Returns (notes, new_trainers, new_jockeys, skipped). Nothing is written."""
    trainers, jockeys = list(data["trainers"]), list(data["jockeys"])
    new_trainers, new_jockeys, notes, skipped = [], [], [], []
    existing, spelling = {}, {}
    for n in data["notes"]:
        existing.setdefault(_norm_text(n.get("horse")), []).append(_norm_text(n.get("note")))
        spelling.setdefault(_norm_text(n.get("horse")), (n.get("horse") or "").strip())
    story_norm = _norm_text(article_text)
    people = {_norm_text(p) for p in trainers + jockeys}
    source = f"Horse Racing Nation – {title}"

    def trainer_for(name):
        t = resolve(name, trainers)
        if t or not (is_full_name(name) and is_plausible_person_name(name)):
            return t
        trainers.append(name)
        new_trainers.append(name)
        return name

    for q in quotes:
        horse, speaker, role = q["horse"].strip(), q["speaker"].strip(), q["speaker_role"]
        text = q["quote"].strip()
        hk = _norm_text(horse)
        if not hk or hk not in story_norm:
            skipped.append((q, "horse not found in story text"))
            continue
        if hk in people:
            skipped.append((q, "horse name is a rostered person"))
            continue
        horse = spelling.get(hk, horse)
        probe = _norm_text(text)[:60]
        if any(probe and probe in old for old in existing.get(hk, [])):
            skipped.append((q, "already in notes"))
            continue
        note = {"horse": horse, "date": date, "source": source, "autoImported": True,
                "importedVia": "hrn-news", "sentiment": None}
        label = speaker if speaker and speaker.lower() != "unclear" else ""
        trainer, jockey, body = "", "", text
        if role == "jockey":
            j = resolve(speaker, jockeys, use_successors=False)
            if not j and is_full_name(speaker) and is_plausible_person_name(speaker):
                j = speaker
                jockeys.append(j)
                new_jockeys.append(j)
            if j:
                jockey = j
            elif label:
                body = f"{label}: {text}"
        elif role == "trainer":
            t = trainer_for(speaker)
            if t:
                trainer = t
            elif label:
                body = f"{label}: {text}"
        else:
            t = trainer_for(q.get("horse_trainer") or "")
            if t:
                trainer = t
            if label:
                body = f"{label}: {text}"
        note.update(trainer=trainer, jockey=jockey, note=body)
        # One link per speaker: the Worker dedupes on (trainer, jockey, horse,
        # link), so two people's quotes on one horse in one story must differ.
        note["link"] = f"{url}?speaker={_slug(speaker) or 'unknown'}"
        notes.append(note)
        existing.setdefault(hk, []).append(_norm_text(body))
    return notes, new_trainers, new_jockeys, skipped


def load_state():
    if not os.path.exists(config.PROCESSED_PATH):
        return []
    with open(config.PROCESSED_PATH) as f:
        return json.load(f)


def save_state(processed):
    os.makedirs(config.STATE_DIR, exist_ok=True)
    with open(config.PROCESSED_PATH, "w") as f:
        json.dump(processed[-config.KEEP_PROCESSED:], f, indent=2)
        f.write("\n")


def save_notes(notes):
    """Attributed notes go through /notes/bulk. /notes/bulk skips anything with
    neither a trainer nor a jockey, so trainer-less notes (horse is clear, the
    speaker isn't a trainer/jockey) are posted one by one through /notes."""
    attributed = [n for n in notes if n["trainer"] or n["jockey"]]
    horse_only = [n for n in notes if not (n["trainer"] or n["jockey"])]
    saved = 0
    if attributed:
        res = worker("POST", "/notes/bulk", {"notes": attributed})
        saved += sum(1 for r in res.get("results", []) if not r.get("duplicate"))
    for n in horse_only:
        res = worker("POST", "/notes", n)  # n always carries trainer "" and jockey ""
        if not res.get("duplicate"):
            saved += 1
        time.sleep(0.5)
    return saved


def main():
    processed = load_state()
    if config.ONLY_ARTICLE:
        todo = [(config.ONLY_ARTICLE, config.ONLY_ARTICLE.rsplit("/", 1)[-1])]
    else:
        listing = list_articles()
        todo = [(u, t) for u, t in reversed(listing) if u not in processed][: config.MAX_ARTICLES_PER_RUN]
    log(f"{len(todo)} HRN article(s) to process{' (DRY RUN)' if config.DRY_RUN else ''}")
    failures = 0
    for url, title in todo:
        log(f"\n=== {title}")
        try:
            text, date = fetch_article(url)
            quotes = extract.extract_quotes(title, text) if len(text) > 200 and '"' in text.replace("“", '"') else []
            data = worker("GET", "/data")
            notes, new_trainers, new_jockeys, skipped = build_notes(quotes, data, text, url, title, date)
            for n in notes:
                who = n["trainer"] or (f"jockey {n['jockey']}" if n["jockey"] else "(no trainer)")
                log(f"  + {n['horse']} | {who} | {n['note'][:110]}")
            for q, why in skipped:
                log(f"  - skipped {q['horse']} / {q['speaker']}: {why}")
            if new_trainers:
                log(f"  new trainers: {', '.join(new_trainers)}")
            if new_jockeys:
                log(f"  new jockeys: {', '.join(new_jockeys)}")
            if config.DRY_RUN:
                continue
            if new_trainers:
                worker("POST", "/trainers/bulk", {"names": new_trainers, "source": "hrn-auto-unverified"})
            if new_jockeys:
                worker("POST", "/jockeys/bulk", {"names": new_jockeys, "source": "hrn-auto-unverified"})
            if notes:
                log(f"  saved {save_notes(notes)} of {len(notes)} note(s)")
            if url not in processed:
                processed.append(url)
                save_state(processed)
        except Exception as e:  # leave the article unprocessed so the next run retries it
            failures += 1
            log(f"  FAILED: {type(e).__name__}: {e}")
    if failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
