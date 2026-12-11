"""Shared config for the Horse Racing Nation news quote pipeline."""
import os

HRN_BASE = "https://www.horseracingnation.com"
NEWS_LIST_URL = HRN_BASE + "/news"  # page 2+ is /news?page=N, 15 stories a page, newest first
WORKER_BASE = "https://stable-tour-feed.jvilla10214.workers.dev"

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)

HERE = os.path.dirname(__file__)
STATE_DIR = os.path.join(HERE, "state")
PROCESSED_PATH = os.path.join(STATE_DIR, "processed_articles.json")
# Only the newest N processed links are kept so the state file stays small;
# the listing pages only ever reach back a few days, far less than this.
KEEP_PROCESSED = 600

ANTHROPIC_MODEL = "claude-sonnet-5"

# Pages of the news listing to read each run (15 stories a page). The site
# publishes roughly 20-30 stories a day, so 3 pages comfortably covers the
# gap between runs; already-processed articles cost nothing.
LIST_PAGES = int(os.environ.get("LIST_PAGES", "3"))

DRY_RUN = os.environ.get("DRY_RUN", "").strip().lower() in ("1", "true", "yes")
ONLY_ARTICLE = os.environ.get("ONLY_ARTICLE", "").strip()

# Safety cap per run so a site change that makes every article look "new"
# can't flood the notes store (or the API bill) in one go. The first run on an
# empty state is bounded by this too.
MAX_ARTICLES_PER_RUN = int(os.environ.get("MAX_ARTICLES_PER_RUN", "45"))
