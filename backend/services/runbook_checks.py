"""
backend/services/runbook_checks.py
===================================
Answers a runbook's checks from live data (module 10, FR-11), so a responder
and the AI analysis start from the same facts. docs/knowledge.md explains it.

Kinds
-----
* metric: a metric set up for a service is above or below a number, now.
* logs:   a service's log query found a text in the last 30 minutes.
* deploy: a service was deployed in the hours before the incident opened.

Rules
-----
* Read-only, and only what the system profile already sets up for the service:
  a runbook names a metric, it never holds a query.
* AegisFlow compares the numbers, not the AI.
* A check that can't be read is "unknown", with the reason. It counts neither
  for nor against the runbook. Nothing here raises.
"""

from __future__ import annotations

import json
import logging
import math
import re
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

import httpx

from services.evidence import (
    LOG_LINES, EvidenceSettings, _failure_text, _iso, _minutes, clean_text, format_value, loki_lines, parse_time,
    profile_evidence_config, prometheus_value,
)

logger = logging.getLogger(__name__)

MAX_CHECKS = 5
LOG_WINDOW = timedelta(minutes=30)
YES, NO, UNKNOWN = "yes", "no", "unknown"
UNITS = {"percent": "%", "ratio": "%", "ms": " ms", "s": " s", "per_second": "/s"}


class Unreadable(Exception):
    """Why a check has no answer, in words for a person."""


def service_of(check: dict, incident_service: str | None = None) -> str:
    return check.get("service_id") or incident_service or "the affected service"


def _hours(hours: float) -> str:
    return "hour" if hours == 1 else f"{hours:g} hours"


def label(check: dict, incident_service: str | None = None) -> str:
    """The check in words, as a statement that is true or not."""
    service = service_of(check, incident_service)
    if check["kind"] == "metric":
        return f"{check['metric']} on {service} is {check['op']} {check['value']:g}{UNITS.get(check.get('unit'), '')}"
    if check["kind"] == "logs":
        return f"The logs of {service} contain “{check['contains']}”"
    return f"{service} was deployed in the {_hours(check['hours'])} before the incident"


def verdict(results: list[dict]) -> Optional[str]:
    """'confirmed' when every readable check that identifies the problem says
    yes, 'against' when they all say no, otherwise None."""
    answers = {r["answer"] for r in results if r.get("confirms")} - {UNKNOWN}
    if answers == {YES}:
        return "confirmed"
    return "against" if answers == {NO} else None


def _same_unit(a: str | None, b: str | None) -> bool:
    return UNITS.get(a, a) == UNITS.get(b, b)  # a ratio is shown, and compared, as a percentage


class RunbookChecker:
    """Every outside call is injected, so tests never touch the network."""

    def __init__(
        self,
        settings: EvidenceSettings | None = None,
        config_lookup: Callable[[], dict] | None = None,
        deploy_lookup: Callable[[list[str], str, str], list[dict]] | None = None,
        deploys_known: Callable[[str], bool] | None = None,
        http_client: Callable[[], httpx.Client] | None = None,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self.settings = settings or EvidenceSettings.from_env()
        self._config_lookup = config_lookup or (lambda: {})
        self._deploy_lookup = deploy_lookup
        self._deploys_known = deploys_known or (lambda service_id: True)
        self._http = http_client or (lambda: httpx.Client(timeout=self.settings.timeout_s))
        self._clock = clock or (lambda: datetime.now(timezone.utc))

    # --- one check: (answer, what was seen) ---------------------------------------
    def _metric(self, check: dict, service: str, config: dict, now: datetime) -> tuple[str, str]:
        if self.settings.mode("metrics") == "off":
            raise Unreadable("Prometheus isn't connected")
        metric = next((m for m in config.get("metrics") or [] if m["name"] == check["metric"]), None)
        if metric is None:
            raise Unreadable(f"{service} has no metric called {check['metric']} any more")
        unit = metric.get("unit")
        if not _same_unit(unit, check.get("unit")):
            raise Unreadable("The metric's unit has changed since this check was written")
        with self._http() as client:
            value = prometheus_value(client, self.settings, metric["query"], now)
        if value is None or not math.isfinite(value):
            raise Unreadable("Prometheus has no value for it right now")
        shown = value * 100 if unit == "ratio" else value
        met = shown > check["value"] if check["op"] == "above" else shown < check["value"]
        return (YES if met else NO), f"{format_value(value, unit)} now"

    def _logs(self, check: dict, service: str, config: dict, now: datetime,
              since: datetime | None = None) -> tuple[str, str]:
        if self.settings.mode("logs") == "off":
            raise Unreadable("Loki isn't connected")
        if not config.get("logs"):
            raise Unreadable(f"{service} has no log query in the system profile")
        # The text is matched as it is, in any case: escaped for the pattern, then quoted for LogQL.
        pattern = json.dumps("(?i)" + re.escape(check["contains"]), ensure_ascii=False)
        start = max(now - LOG_WINDOW, since) if since else now - LOG_WINDOW
        when = "since the action" if since and start == since else "in the last 30 min"
        with self._http() as client:
            lines = loki_lines(client, self.settings, f"{config['logs']} |~ {pattern}", start, now)
        if not lines:
            return NO, f"No such line {when}"
        count = f"{len(lines)} or more lines" if len(lines) >= LOG_LINES else (
            "1 line" if len(lines) == 1 else f"{len(lines)} lines")
        return YES, f"{count} {when}, newest: “{clean_text(lines[0][1], 160)}”"

    def _deploy(self, check: dict, service: str, opened: datetime) -> tuple[str, str]:
        if self._deploy_lookup is None:
            raise Unreadable("Deploys aren't available")
        rows = self._deploy_lookup([service], _iso(opened - timedelta(hours=check["hours"])), _iso(opened))
        if not rows:
            if not self._deploys_known(service):
                raise Unreadable(f"No deploy of {service} has ever been reported")
            return NO, f"No deploy was reported in the {_hours(check['hours'])} before it opened"
        last = max(rows, key=lambda r: parse_time(r.get("deployed_at")) or opened)
        ago = _minutes(opened - (parse_time(last.get("deployed_at")) or opened))
        when = f"{ago} min" if ago < 120 else f"{ago / 60:.0f} h"
        return YES, f"{clean_text(last.get('version'), 60) or 'A deploy'}, {when} before it opened"

    # --- all of them ----------------------------------------------------------------
    def run(self, runbooks: list[dict], incident: dict, logs_since: datetime | None = None) -> Optional[dict]:
        """``logs_since``: leave out older log lines (after an action, only what
        came since counts).
        ``{"checked_at", "runbooks": {id: {"version", "verdict", "results"}}}``,
        or None when none of the runbooks has a check."""
        runbooks = [rb for rb in runbooks if rb.get("checks")]
        if not runbooks:
            return None
        now = self._clock()
        opened = min(parse_time(incident.get("created_at")) or now, now)
        needs_profile = any(c["kind"] != "deploy" for rb in runbooks for c in rb["checks"])
        try:
            config = (self._config_lookup() or {}) if needs_profile else {}
        except Exception:
            logger.warning("runbook checks: could not read the profile's evidence settings", exc_info=True)
            config = None

        def answer(check: dict) -> tuple[str, str]:
            service = service_of(check, incident["service_id"])
            if check["kind"] == "deploy":
                return self._deploy(check, service, opened)
            if config is None:
                raise Unreadable("The system profile couldn't be read")
            if check["kind"] == "metric":
                return self._metric(check, service, config.get(service) or {}, now)
            return self._logs(check, service, config.get(service) or {}, now, logs_since)

        # Two runbooks often ask the same thing: ask once.
        def key(check: dict) -> str:
            asked = {k: check.get(k) for k in ("kind", "service_id", "metric", "unit", "op", "value", "contains", "hours")}
            return json.dumps(asked, sort_keys=True)

        unique = {key(c): c for rb in runbooks for c in rb["checks"]}
        pool = ThreadPoolExecutor(max_workers=min(8, len(unique)), thread_name_prefix="runbook-check")
        answers: dict[str, tuple[str, str]] = {}
        try:
            futures = {k: pool.submit(answer, c) for k, c in unique.items()}
            wait(futures.values(), timeout=self.settings.timeout_s)
            for k, future in futures.items():
                if not future.done():
                    answers[k] = (UNKNOWN, f"No answer within {self.settings.timeout_s:g} s")
                    continue
                try:
                    answers[k] = future.result()
                except Unreadable as exc:
                    answers[k] = (UNKNOWN, str(exc))
                except Exception as exc:
                    logger.warning("runbook checks: a check failed", extra={"error_type": type(exc).__name__})
                    answers[k] = (UNKNOWN, _failure_text(exc))
        finally:
            pool.shutdown(wait=False, cancel_futures=True)

        out = {}
        for rb in runbooks:
            results = []
            for c in rb["checks"]:
                said, detail = answers[key(c)]
                results.append({
                    "label": label(c, incident["service_id"]), "answer": said, "detail": detail,
                    "confirms": bool(c.get("confirms")),
                    "then": (c.get("if_yes") if said == YES else c.get("if_no") if said == NO else None) or None,
                })
            out[rb["id"]] = {"version": rb.get("version") or 1, "verdict": verdict(results), "results": results}
        return {"checked_at": _iso(now), "runbooks": out}


def counts(run: dict | None) -> dict | None:
    """How many checks said yes, no and unknown, for the timeline."""
    if not run:
        return None
    said = [r["answer"] for rb in run["runbooks"].values() for r in rb["results"]]
    return {a: said.count(a) for a in (YES, NO, UNKNOWN)}


def default_checker() -> RunbookChecker:
    from database.evidence_store import EvidenceStore
    from database.supabase_client import get_supabase

    return RunbookChecker(
        config_lookup=profile_evidence_config,
        deploy_lookup=lambda ids, since, until: EvidenceStore(get_supabase()).recent_deployments(ids, since, until),
        deploys_known=lambda sid: bool(EvidenceStore(get_supabase()).list_deployments(sid, limit=1)),
    )


def run_checks(runbooks: list[dict], incident: dict, logs_since: datetime | None = None) -> Optional[dict]:
    """None without touching anything when no runbook has a check."""
    return default_checker().run(runbooks, incident, logs_since) if any(rb.get("checks") for rb in runbooks) else None
