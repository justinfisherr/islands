#!/usr/bin/env python3
"""Nudge him when learning cards come back due and are left sitting.

New cards here graduate one 60-minute step at a time. If a step comes due while
the phone is elsewhere, the card waits — the import is wasted until he opens
Anki. So a kairi timer runs this every few minutes: it reads the live
collection, finds learning cards whose step came due and are still waiting, and
posts one push through the islands app.

    ~/anki-venv/bin/python3 recall.py [--dry-run] [--verbose]

Silent and exit 0 when nothing is waiting. State lives in
~/.islands-recall-state.json so a card is announced once per due time.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from anki.collection import Collection

DECK = os.environ.get("ANKI_DECK", "Korean-lingq")
COLLECTION = Path(
    os.environ.get("ANKI_COLLECTION", "")
    or Path.home() / ".local/share/Anki2/User 1/collection.anki2"
).expanduser()
STATE = Path(os.environ.get("ISLANDS_RECALL_STATE", "~/.islands-recall-state.json")).expanduser()
SECRET = Path(os.environ.get("ISLANDS_PUSH_SECRET_FILE", "~/.islands_push_secret")).expanduser()
URL = os.environ.get("ISLANDS_RECALL_URL", "https://islands-green.vercel.app/api/push/recall")
SITE = os.environ.get("ISLANDS_SITE", "https://islands-green.vercel.app")

# A step this fresh may still have him on the card; give him a moment to answer.
GRACE = 2 * 60
# Older than this and the card is not news any more — let the next step carry it.
MAX_AGE = 6 * 60 * 60
# At most one reminder per window, however many cards land at once.
COOLDOWN = 15 * 60
QUIET_START, QUIET_END = 8, 23  # San Diego hours, as on the word sender


def local_hour() -> int:
    # The phone (and he) are in San Diego whatever this box's clock is set to.
    return datetime.now(ZoneInfo("America/Los_Angeles")).hour


def in_quiet_hours(hour: int) -> bool:
    return not (QUIET_START <= hour < QUIET_END)


def load_state() -> dict:
    try:
        return json.loads(STATE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(state: dict) -> None:
    # Keep the file small: drop entries whose due time is long past.
    cutoff = int(time.time()) - MAX_AGE
    cards = {cid: due for cid, due in (state.get("cards") or {}).items() if int(due) > cutoff}
    state["cards"] = cards
    STATE.write_text(json.dumps(state, indent=1), encoding="utf-8")


def waiting_cards(col: Collection, now: int) -> list[dict]:
    out: list[dict] = []
    for cid in col.find_cards(f'deck:"{DECK}" is:learn'):
        card = col.get_card(cid)
        if card.queue not in (1, 3):  # learning or relearning
            continue
        age = now - int(card.due)
        if age < GRACE or age > MAX_AGE:
            continue
        term = (card.note()["Term"] or "").strip()
        if not term:
            continue
        out.append({"card_id": int(cid), "due": int(card.due), "term": term})
    out.sort(key=lambda c: c["due"])
    return out


def message(cards: list[dict]) -> tuple[str, str, str]:
    terms = [c["term"] for c in cards]
    shown = " · ".join(terms[:4])
    if len(terms) > 4:
        shown += f" and {len(terms) - 4} more"
    one = len(terms) == 1
    title = f"{terms[0]} is waiting" if one else f"{len(terms)} words waiting"
    body = f"{shown} — due again in Anki."
    url = f"/w/{urllib.parse.quote(terms[0])}"
    return title, body, url


def send(title: str, body: str, url: str) -> dict:
    secret = SECRET.read_text(encoding="utf-8").strip()
    payload = json.dumps({"title": title, "body": body, "url": url, "tag": "recall"}).encode()
    request = urllib.request.Request(
        URL,
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {secret}"},
    )
    with urllib.request.urlopen(request, timeout=25) as response:
        return json.loads(response.read().decode() or "{}")


def main() -> int:
    dry_run = "--dry-run" in sys.argv
    verbose = "--verbose" in sys.argv

    if not COLLECTION.exists():
        print(f"no Anki collection at {COLLECTION}", file=sys.stderr)
        return 1

    now = int(time.time())
    state = load_state()
    announced = {str(cid): int(due) for cid, due in (state.get("cards") or {}).items()}

    col = Collection(str(COLLECTION))
    try:
        queued = waiting_cards(col, now)
    finally:
        col.close()

    cards = [c for c in queued if announced.get(str(c["card_id"])) != c["due"]]
    if not cards:
        if verbose:
            print("nothing waiting")
        return 0

    if in_quiet_hours(local_hour()):
        if verbose:
            print(f"{len(cards)} waiting, quiet hours — holding")
        return 0

    last_sent = int(state.get("last_sent") or 0)
    if now - last_sent < COOLDOWN:
        if verbose:
            print(f"{len(cards)} waiting, inside cooldown — holding")
        return 0

    title, body, url = message(cards)
    if dry_run:
        print(json.dumps({"title": title, "body": body, "url": url, "cards": cards}, ensure_ascii=False))
        return 0

    try:
        result = send(title, body, url)
    except urllib.error.HTTPError as error:
        print(f"push failed: {error.code} {error.read()[:200].decode(errors='replace')}", file=sys.stderr)
        return 1
    except Exception as error:  # network, DNS, timeout
        print(f"push failed: {error}", file=sys.stderr)
        return 1

    if not result.get("sent"):
        print(f"push not delivered: {json.dumps(result, ensure_ascii=False)}", file=sys.stderr)
        return 1

    for card in cards:
        state.setdefault("cards", {})[str(card["card_id"])] = card["due"]
    state["last_sent"] = now
    save_state(state)
    print(json.dumps({"sent": result.get("sent"), "cards": [c["term"] for c in cards]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())