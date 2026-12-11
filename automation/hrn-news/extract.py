"""Pull horse quotes out of one Horse Racing Nation article with Claude.

The old Worker extractor (regex + proximity rules) mislabeled horses and
speakers often enough to be worse than nothing — it filed "Moore" quotes under
the wrong horse and read "Innovative" and "Nearly" as horse names. HRN stories
mix horse quotes with industry news, so a model call that actually reads the
story is the right tool, same as Keeneland Barn Notes. Output is constrained to
a JSON schema.
"""
import json

import anthropic

import config

QUOTE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["quotes"],
    "properties": {
        "quotes": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["horse", "speaker", "speaker_role", "horse_trainer", "quote"],
                "properties": {
                    "horse": {"type": "string"},
                    "speaker": {"type": "string"},
                    "speaker_role": {"type": "string", "enum": ["trainer", "jockey", "owner", "other"]},
                    "horse_trainer": {"type": ["string", "null"]},
                    "quote": {"type": "string"},
                },
            },
        }
    },
}

PROMPT = """Below is the text of a Horse Racing Nation news story. Headline: "{title}".

Extract every direct quote that is about a specific, named racehorse. For each one return:
- horse: the horse the quote is about, spelled exactly as in the story. It must be the name of a
  real racehorse that appears in the story text — never a race, track, person, farm, or phrase.
  If a quote is about several horses, or you cannot tell which horse it is about, skip it.
- speaker: the full name (first and last) of the person quoted, as the story identifies them. If a
  quote is attributed by surname only ("Ennis said"), use the full name given elsewhere in the
  story. If the story never gives a full name, use what it gives.
- speaker_role: "trainer" if the speaker trains that horse, "jockey" if they ride or rode it,
  "owner" for an owner, breeder or ownership-group representative, otherwise "other".
- horse_trainer: that horse's trainer's full name if the story states it, else null.
- quote: the speaker's exact words about that horse. If the same speaker has several quotes about
  the same horse in this story, return them as ONE item joined with " […] " in story order. Do not
  paraphrase, add words, or include the attribution ("Ennis said").

Pronouns matter: when a quote says "him"/"her"/"he"/"she", resolve it to the horse the speaker
actually means in context (a story can discuss two horses in one paragraph); if it is not clear,
skip the quote rather than guess. Skip quotes about long-dead or retired-historic horses told as
history, and commentary about the horse market or a sale as a business.

Skip: quotes that are not about a specific horse (industry news, rules, business, a person's
career, sales commentary about the market, tweets and social posts); anything not a direct quote;
and quotes whose speaker you cannot identify at all. Be careful that quotes in a story about
several horses are attached to the horse each one is actually about. If there are no qualifying
quotes, return an empty list.

<story>
{text}
</story>"""


class ExtractionRefused(Exception):
    pass


def extract_quotes(title, article_text):
    client = anthropic.Anthropic()
    response = client.beta.messages.create(
        model=config.ANTHROPIC_MODEL,
        max_tokens=8000,
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        output_config={
            "effort": "medium",
            "format": {"type": "json_schema", "schema": QUOTE_SCHEMA},
        },
        messages=[{"role": "user", "content": PROMPT.format(title=title, text=article_text)}],
    )
    if response.stop_reason == "refusal":
        category = response.stop_details.category if response.stop_details else None
        raise ExtractionRefused(f"model declined ({category})")
    if response.stop_reason == "max_tokens":
        raise RuntimeError("extraction hit max_tokens; output incomplete")
    text = "".join(block.text for block in response.content if block.type == "text")
    return json.loads(text)["quotes"]
