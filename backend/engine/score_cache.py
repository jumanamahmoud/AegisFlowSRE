"""
backend/engine/score_cache.py
==============================
Cache of Jev scores for calibration runs, so repeated evaluation, threshold
and calibration runs don't spend Jev quota on answers we already have.

An entry is keyed by **(wording version, alert id)**, where:

* the wording version is a SHA-256 of the question set's exact wording
  (``wording_hash``), so any change to the wording is a new version
* the alert id is the sample's id, and the key also hashes the alert text,
  service id, service facts and Jev model, so an edited alert or a new Jev
  model is a miss even under the same id

Only successful answers are cached. The file is JSON Lines, appended one
entry at a time, so an interrupted run keeps everything it already paid for.

Note: Jev doesn't answer identically every time. A cached score is one
sample of its answer, reused on purpose so that re-runs compare like with
like. Use a fresh cache file (or none) to measure Jev's run-to-run noise.
"""

from __future__ import annotations

import hashlib
import json
import logging
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

logger = logging.getLogger(__name__)


def _sha(data) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def wording_hash(spec: dict) -> str:
    """The wording version of a question set: same wording, same hash."""
    return _sha(spec)[:16]


class ScoreCache:
    """Jev answers by (wording version, alert id). ``path=None`` keeps them in memory only."""

    def __init__(self, path: Path | str | None = None) -> None:
        self.path = Path(path) if path else None
        self.hits = 0
        self.misses = 0
        self._entries: dict[str, dict] = {}
        self._lock = threading.Lock()
        if self.path and self.path.exists():
            for n, line in enumerate(self.path.read_text(encoding="utf-8").splitlines(), 1):
                if not line.strip():
                    continue
                try:
                    entry = json.loads(line)
                    self._entries[entry["key"]] = entry
                except (json.JSONDecodeError, KeyError, TypeError):
                    logger.warning("score cache: skipping unreadable line", extra={"line": n})

    def __len__(self) -> int:
        return len(self._entries)

    @staticmethod
    def key(wording: str, alert_id: str, alert: str, service_id: str, facts: dict | None, model: str) -> str:
        content = _sha({"alert": alert, "service_id": service_id, "facts": facts or {}, "model": model})[:16]
        return f"{wording}:{alert_id}:{content}"

    def get(self, key: str) -> dict | None:
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                self.misses += 1
                return None
            self.hits += 1
            return dict(entry["result"])

    def put(self, key: str, wording: str, alert_id: str, model: str, result: dict) -> None:
        entry = {"key": key, "wording": wording, "alert_id": alert_id, "model": model, "result": result,
                 "cached_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        with self._lock:
            self._entries[key] = entry
            if self.path:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                with self.path.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(entry, ensure_ascii=False) + "\n")


def cached_classifier(classify_fn: Callable, cache: ScoreCache, samples: list[dict], model: str) -> Callable:
    """Wrap ``classify_fn`` (engine.jev_check.classify) so it answers from
    ``cache`` when it can. ``samples`` maps each alert back to its id; an
    alert that isn't one of them is never cached."""
    from engine.prompt_safety import sanitize_alert

    ids = {(sanitize_alert(s["alert"]).text, s["service_id"]): s["id"] for s in samples}

    def classify(alert: str, service_id: str, facts: dict | None = None, question_set=None) -> dict:
        alert_id = ids.get((alert, service_id))
        if alert_id is None or question_set is None:
            return classify_fn(alert, service_id, facts=facts, question_set=question_set)
        wording = wording_hash(question_set.spec)
        key = cache.key(wording, alert_id, alert, service_id, facts, model)
        hit = cache.get(key)
        if hit is not None:
            # The version number is the caller's, not the one the score was first made under.
            return {**hit, "question_set_version": question_set.version}
        result = classify_fn(alert, service_id, facts=facts, question_set=question_set)
        cache.put(key, wording, alert_id, model, result)
        return result

    return classify
