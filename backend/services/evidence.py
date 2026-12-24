"""
backend/services/evidence.py
=============================
Evidence for an incident (module 9, FR-10): recent deploys, metrics and
error log lines, gathered just before the AI analysis so it can cite them.
docs/evidence.md explains the setup.

Sources
-------
* Deploys come from AegisFlow's own ``deployments`` table (sent by a deploy
  script or CI, or by a GitHub webhook). They are looked up for the alerting
  service and the services it depends on, for every incident, AI or not.
* Metrics come from Prometheus (PROMETHEUS_URL), logs from Loki (LOKI_URL),
  using the queries in each service's ``evidence`` block of the system
  profile. They are only gathered when the AI analysis runs or a person asks.
* A source that isn't connected is reported as missing, to responders and to
  the AI. (monitoring/ has a small running service to try all three with.)

Rules
-----
* Gathering never fails the analysis: a source that is missing, failing or
  slower than the time budget (AEGIS_EVIDENCE_TIMEOUT_S, default 5 s) is
  reported in ``sources`` and skipped.
* Log lines and deploy text are untrusted: they are cleaned like alert text
  (engine/prompt_safety.py) and shortened before anyone or any AI sees them.
* Evidence goes to the AI analysis only, never to Jev's triage, so
  calibration results stay valid.
* Each item gets a tag, E1, E2…, which the AI analysis cites.
"""

from __future__ import annotations

import logging
import math
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

import httpx

from engine.prompt_safety import as_untrusted_block, sanitize_alert

logger = logging.getLogger(__name__)

#: A runbook check only needs to know whether a line is there.
LOG_LINES = 5
#: Evidence reads up to this many lines, and groups the ones that say the same.
LOG_READ = 500
LOG_GROUPS = 8
LINE_LIMIT = 300
TEXT_LIMIT = 200
#: Metrics: the value an hour before the incident opened is the "before".
METRIC_LOOKBACK = timedelta(hours=1)
#: Log lines: from this long before the incident opened until now.
LOG_LOOKBACK = timedelta(minutes=30)
#: The line drawn for a metric: about this many points, and no further than
#: this long after the incident opened, so its start stays readable.
CHART_POINTS = 120
CHART_AFTER = timedelta(hours=6)
#: An incident still open this long after it opened also gets a "now" value.
NOW_AFTER = timedelta(minutes=5)

#: Source names, in the order items are tagged.
SOURCES = ("deploys", "metrics", "logs")
SOURCE_LABELS = {"deploys": "Deploys", "metrics": "Metrics (Prometheus)", "logs": "Logs (Loki)"}

#: Per source: ok (found something), none (looked, found nothing), not_set_up,
#: failed, timed_out, skipped (not part of this gathering).
STATUSES = ("ok", "none", "not_set_up", "failed", "timed_out", "skipped")

def _env_float(env: dict, name: str, default: float, low: float, high: float) -> float:
    try:
        return min(high, max(low, float(env.get(name, default))))
    except (TypeError, ValueError):
        return default


@dataclass(frozen=True)
class EvidenceSettings:
    prometheus_url: Optional[str] = None
    prometheus_token: Optional[str] = None
    loki_url: Optional[str] = None
    loki_token: Optional[str] = None
    loki_org: Optional[str] = None
    timeout_s: float = 5.0
    deploy_hours: float = 6.0

    @classmethod
    def from_env(cls, env: dict | None = None) -> "EvidenceSettings":
        env = dict(os.environ) if env is None else env

        def url(name: str) -> Optional[str]:
            value = (env.get(name) or "").strip().rstrip("/")
            return value or None

        return cls(
            prometheus_url=url("PROMETHEUS_URL"),
            prometheus_token=(env.get("PROMETHEUS_TOKEN") or "").strip() or None,
            loki_url=url("LOKI_URL"),
            loki_token=(env.get("LOKI_TOKEN") or "").strip() or None,
            loki_org=(env.get("LOKI_ORG_ID") or "").strip() or None,
            timeout_s=_env_float(env, "AEGIS_EVIDENCE_TIMEOUT_S", 5.0, 0.5, 30.0),
            deploy_hours=_env_float(env, "AEGIS_EVIDENCE_DEPLOY_HOURS", 6.0, 0.5, 72.0),
        )

    def mode(self, source: str) -> str:
        """'real' or 'off' for metrics and logs; deploys are always 'real'."""
        if source == "deploys":
            return "real"
        url = self.prometheus_url if source == "metrics" else self.loki_url
        return "real" if url else "off"


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_time(value) -> Optional[datetime]:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def clean_text(value, limit: int = TEXT_LIMIT) -> Optional[str]:
    """Untrusted text from a deploy, a log line or a metric name: cleaned
    like alert text and cut to ``limit`` characters."""
    if value is None:
        return None
    text = " ".join(str(value).split())
    if not text:
        return None
    text = sanitize_alert(text[: limit * 2]).text
    return text if len(text) <= limit else text[: limit - 1] + "…"


def format_value(value: Optional[float], unit: Optional[str]) -> str:
    if value is None:
        return "no data"
    if unit == "ratio":
        value, unit = value * 100, "percent"
    if unit == "percent":
        return f"{value:.1f}%"
    if unit == "ms":
        return f"{value:.0f} ms"
    if unit == "s":
        return f"{value:.2f} s"
    if unit == "per_second":
        return f"{value:.1f}/s"
    if unit == "count":
        return f"{value:.0f}"
    return f"{value:.3g}"


def _minutes(delta: timedelta) -> int:
    return int(round(delta.total_seconds() / 60))


def _when(minutes_before: int) -> str:
    if minutes_before > 0:
        return f"{minutes_before} min before it opened"
    if minutes_before < 0:
        return f"{-minutes_before} min after it opened"
    return "as it opened"


# ---------------------------------------------------------------------------
# Deploys
# ---------------------------------------------------------------------------

def deploy_item(row: dict, anchor: datetime) -> dict:
    deployed_at = parse_time(row.get("deployed_at")) or anchor
    before = _minutes(anchor - deployed_at)
    version = clean_text(row.get("version"), 60)
    commit = clean_text((row.get("commit_sha") or "")[:12], 12)
    parts = [p for p in (
        f"commit {commit}" if commit else None,
        f"by {clean_text(row.get('deployed_by'), 80)}" if row.get("deployed_by") else None,
        f"to {clean_text(row.get('environment'), 40)}" if row.get("environment") else None,
    ) if p]
    description = clean_text(row.get("description"))
    service = row.get("service_id")
    return {
        "kind": "deploy",
        "service_id": service,
        "title": f"{service} {version} deployed" if version else f"{service} deployed",
        "detail": " · ".join(parts + ([f"“{description}”"] if description else [])) or None,
        "at": _iso(deployed_at),
        "url": row.get("url") if isinstance(row.get("url"), str) and row["url"].startswith(("http://", "https://")) else None,
        "source": "github" if row.get("source") == "github" else "deployments",
        "data": {"minutes_before": before, "version": version, "commit": commit},
    }


# ---------------------------------------------------------------------------
# Metrics and logs: real sources
# ---------------------------------------------------------------------------

class SourceError(RuntimeError):
    """A source answered, but not with something usable."""


def _headers(token: Optional[str], org: Optional[str] = None) -> dict:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if org:
        headers["X-Scope-OrgID"] = org
    return headers


def prometheus_value(client: httpx.Client, settings: EvidenceSettings, query: str, at: datetime) -> Optional[float]:
    """The query's value at ``at`` (the first series if there are several)."""
    resp = client.get(f"{settings.prometheus_url}/api/v1/query", params={"query": query, "time": at.timestamp()},
                      headers=_headers(settings.prometheus_token))
    resp.raise_for_status()
    body = resp.json()
    if body.get("status") != "success":
        raise SourceError(body.get("error") or "Prometheus did not answer with a result")
    data = body.get("data") or {}
    if data.get("resultType") == "scalar":
        value = float(data["result"][1])
    else:
        result = data.get("result") or []
        if not result:
            return None
        value = float(result[0]["value"][1])
    # 0/0 is NaN in PromQL: no value, and not something JSON can hold.
    return value if math.isfinite(value) else None


def prometheus_series(client: httpx.Client, settings: EvidenceSettings, query: str,
                      start: datetime, end: datetime, timeout: float) -> list[list[float]]:
    """[unix seconds, value] points for a chart (the first series if there are several)."""
    step = max(15, round((end - start).total_seconds() / CHART_POINTS))
    resp = client.get(f"{settings.prometheus_url}/api/v1/query_range",
                      params={"query": query, "start": start.timestamp(), "end": end.timestamp(), "step": step},
                      headers=_headers(settings.prometheus_token), timeout=timeout)
    resp.raise_for_status()
    result = (resp.json().get("data") or {}).get("result") or []
    points = [(int(float(t)), float(v)) for t, v in (result[0].get("values") or [])] if result else []
    return [[t, float(f"{v:.6g}")] for t, v in points if math.isfinite(v)]


def loki_lines(client: httpx.Client, settings: EvidenceSettings, query: str,
               start: datetime, end: datetime, limit: int = LOG_LINES) -> list[tuple[datetime, str]]:
    """The newest log lines for ``query`` between ``start`` and ``end``."""
    resp = client.get(
        f"{settings.loki_url}/loki/api/v1/query_range",
        params={"query": query, "start": int(start.timestamp() * 1e9), "end": int(end.timestamp() * 1e9),
                "limit": limit, "direction": "backward"},
        headers=_headers(settings.loki_token, settings.loki_org),
    )
    resp.raise_for_status()
    body = resp.json()
    if body.get("status") != "success":
        raise SourceError(body.get("error") or "Loki did not answer with a result")
    lines: list[tuple[datetime, str]] = []
    for stream in (body.get("data") or {}).get("result") or []:
        for ts, line in stream.get("values") or []:
            lines.append((datetime.fromtimestamp(int(ts) / 1e9, tz=timezone.utc), str(line)))
    lines.sort(key=lambda pair: pair[0], reverse=True)
    return lines[:limit]


#: What differs between two lines that say the same thing: ids and numbers. A
#: version is kept: which release said it matters.
_VARYING = re.compile(r"(?P<version>(?<![\w.])v?\d+\.\d+\.\d+(?![\w.]*\.\d))|\b(?:[0-9a-f]{8}-[0-9a-f-]{27}|0x[0-9a-f]+|(?=[0-9a-f]*\d)[0-9a-f]{8,})\b|\d+", re.I)
_SERIOUS = re.compile(r"\b(?:fatal|critical|panic|error|exception)\b", re.I)


def group_lines(lines: list[tuple[datetime, str]]) -> list[dict]:
    """Lines that differ only in numbers and ids, counted together. ``lines``
    is newest first, and so the newest line speaks for its group. Errors come
    first, then the most frequent, so a rare error isn't lost behind noise."""
    groups: dict[str, dict] = {}
    for at, line in lines:
        group = groups.setdefault(_VARYING.sub(lambda m: m["version"] or "#", line).strip(), {"line": line, "at": at, "count": 0})
        group["count"] += 1
        group["first_at"] = at
    return sorted(groups.values(), key=lambda g: (not _SERIOUS.search(g["line"]), -g["count"]))


# ---------------------------------------------------------------------------
# Items from metrics and log lines
# ---------------------------------------------------------------------------

def metric_item(service_id: str, m: dict, source: str) -> dict:
    unit = m.get("unit")
    before, at_open, now = m.get("before"), m.get("at_open"), m.get("now")
    name = clean_text(m["name"], 60)
    title = f"{name}: {format_value(before, unit)} an hour before → {format_value(at_open, unit)} when it opened"
    detail = f"Now {format_value(now, unit)}." if now is not None else None
    change = None
    if before not in (None, 0) and at_open is not None:
        change = round(at_open / before, 2)
    return {
        "kind": "metric", "service_id": service_id, "title": title, "detail": detail, "at": None, "url": None,
        "source": source,
        "data": {"name": name, "unit": unit, "before": before, "at_open": at_open, "now": now, "change": change,
                 "series": m.get("series") or []},
    }


def log_item(service_id: str, group: dict, source: str) -> dict:
    at, line = group["at"], group["line"]
    return {
        "kind": "log", "service_id": service_id, "title": clean_text(line, LINE_LIMIT) or "(empty line)",
        "detail": None, "at": _iso(at), "url": None, "source": source,
        "data": {"count": group["count"], "first_at": _iso(group["first_at"])},
    }


# ---------------------------------------------------------------------------
# Gathering
# ---------------------------------------------------------------------------

def _status(source: str, status: str, detail: str, count: int = 0) -> dict:
    return {"source": source, "label": SOURCE_LABELS[source], "status": status, "detail": detail, "count": count}


class EvidenceGatherer:
    """Gathers evidence for one incident. Every outside call is injected, so
    tests never touch the network or the database."""

    def __init__(
        self,
        settings: EvidenceSettings | None = None,
        deploy_lookup: Callable[[list[str], str, str], list[dict]] | None = None,
        config_lookup: Callable[[], dict] | None = None,
        http_client: Callable[[], httpx.Client] | None = None,
        clock: Callable[[], datetime] | None = None,
        deploys_known: Callable[[str], bool] | None = None,
    ) -> None:
        self.settings = settings or EvidenceSettings.from_env()
        self._deploy_lookup = deploy_lookup
        #: Whether any deploy of a service was ever reported. Without one, "no
        #: recent deploys" would claim something AegisFlow can't know.
        self._deploys_known = deploys_known or (lambda service_id: True)
        self._config_lookup = config_lookup
        self._http = http_client or (lambda: httpx.Client(timeout=self.settings.timeout_s))
        self._clock = clock or (lambda: datetime.now(timezone.utc))

    # --- each source --------------------------------------------------------------
    def _deploys(self, service_id: str, dependencies: list[str], anchor: datetime, now: datetime):
        if self._deploy_lookup is None:
            return [], _status("deploys", "not_set_up", "No deploy store")
        since = anchor - timedelta(hours=self.settings.deploy_hours)
        rows = self._deploy_lookup([service_id, *dependencies], _iso(since), _iso(now))
        items = [deploy_item(r, anchor) for r in rows]
        hours = f"{self.settings.deploy_hours:g}"
        if not items and not self._deploys_known(service_id):
            return [], _status("deploys", "not_set_up",
                               f"No deploy of {service_id} has ever been reported, so recent changes are unknown")
        if not items:
            return [], _status("deploys", "none", f"No deploys of {service_id} or its dependencies were reported "
                                                  f"in the {hours} hours before it opened")
        return items, _status("deploys", "ok", f"{len(items)} in the {hours} hours before it opened, until now",
                              len(items))

    def _metrics(self, service_id: str, config: dict, anchor: datetime, now: datetime):
        mode = self.settings.mode("metrics")
        metrics = list(config.get("metrics") or [])
        late = now if now - anchor >= NOW_AFTER else None
        if mode == "off":
            return [], _status("metrics", "not_set_up", "Add PROMETHEUS_URL to backend/.env")
        if not metrics:
            return [], _status("metrics", "not_set_up", f"No metric queries for {service_id} in the system profile")
        found = []
        started = time.monotonic()
        with self._http() as client:
            for m in metrics:
                found.append({
                    "name": m["name"], "unit": m.get("unit"),
                    "before": prometheus_value(client, self.settings, m["query"], anchor - METRIC_LOOKBACK),
                    "at_open": prometheus_value(client, self.settings, m["query"], anchor),
                    "now": prometheus_value(client, self.settings, m["query"], late) if late else None,
                })
            # The charts come after every number, in the time that is left:
            # a slow chart must not cost the numbers.
            end = min(now, anchor + CHART_AFTER)
            for m, values in zip(metrics, found):
                left = self.settings.timeout_s * 0.8 - (time.monotonic() - started)
                if left < 0.2:
                    break
                try:
                    values["series"] = prometheus_series(client, self.settings, m["query"],
                                                         anchor - METRIC_LOOKBACK, end, left)
                except Exception as exc:
                    logger.warning("evidence: no chart", extra={"error_type": type(exc).__name__})
                    break
        items = [metric_item(service_id, values, "prometheus") for values in found]
        return items, _status("metrics", "ok", f"{len(items)} from Prometheus", len(items))

    def _logs(self, service_id: str, config: dict, anchor: datetime, now: datetime):
        mode = self.settings.mode("logs")
        if mode == "off":
            return [], _status("logs", "not_set_up", "Add LOKI_URL to backend/.env")
        query = config.get("logs")
        if not query:
            return [], _status("logs", "not_set_up", f"No log query for {service_id} in the system profile")
        with self._http() as client:
            lines = loki_lines(client, self.settings, query, anchor - LOG_LOOKBACK, now, LOG_READ)
        if not lines:
            return [], _status("logs", "none", "No matching log lines from 30 min before it opened until now")
        groups = group_lines(lines)
        items = [log_item(service_id, group, "loki") for group in groups[:LOG_GROUPS]]
        more = len(lines) >= LOG_READ
        detail = f"{'The newest ' if more else ''}{len(lines)} matching line{'' if len(lines) == 1 else 's'} from Loki"
        if len(groups) > LOG_GROUPS:
            detail += f". {len(groups) - LOG_GROUPS} more kinds of line aren't shown"
        # lines: how many were read; more: Loki may hold older ones.
        return items, {**_status("logs", "ok", detail, len(items)), "lines": len(lines), "kinds": len(groups),
                       "more": more}

    # --- all of it ----------------------------------------------------------------
    def gather(self, service_id: str, opened_at=None, dependencies: list[str] | None = None,
               scope: str = "full") -> dict:
        """Evidence for an incident on ``service_id`` that opened at
        ``opened_at`` (default now). ``scope`` 'deploys' looks at deploys
        only (routine incidents the AI skips). Never raises."""
        now = self._clock()
        anchor = min(parse_time(opened_at) or now, now)
        dependencies = [d for d in dict.fromkeys(dependencies or []) if d and d != service_id]
        try:
            config = ((self._config_lookup() if self._config_lookup else {}) or {}).get(service_id) or {}
        except Exception:
            logger.warning("evidence: could not read the profile's evidence settings", exc_info=True)
            config = {}

        tasks = {"deploys": lambda: self._deploys(service_id, dependencies, anchor, now)}
        if scope == "full":
            tasks["metrics"] = lambda: self._metrics(service_id, config, anchor, now)
            tasks["logs"] = lambda: self._logs(service_id, config, anchor, now)

        results: dict[str, tuple[list, dict]] = {}
        pool = ThreadPoolExecutor(max_workers=len(tasks), thread_name_prefix="evidence")
        try:
            futures = {name: pool.submit(fn) for name, fn in tasks.items()}
            wait(futures.values(), timeout=self.settings.timeout_s)
            for name, future in futures.items():
                if not future.done():
                    future.cancel()
                    results[name] = ([], _status(name, "timed_out",
                                                 f"No answer within {self.settings.timeout_s:g} s"))
                    continue
                try:
                    results[name] = future.result()
                except Exception as exc:
                    logger.warning("evidence: source failed", extra={"source": name, "error_type": type(exc).__name__})
                    results[name] = ([], _status(name, "failed", _failure_text(exc)))
        finally:
            pool.shutdown(wait=False, cancel_futures=True)

        items: list[dict] = []
        sources: list[dict] = []
        for name in SOURCES:
            if name not in results:
                sources.append(_status(name, "skipped", "Only gathered when the AI analysis runs"))
                continue
            found, status = results[name]
            items.extend(found)
            sources.append(status)
        for i, item in enumerate(items, start=1):
            item["id"] = f"E{i}"
        return {
            "scope": scope,
            "service_id": service_id,
            "gathered_at": _iso(now),
            "opened_at": _iso(anchor),
            "window_start": _iso(anchor - timedelta(hours=self.settings.deploy_hours)),
            "window_end": _iso(now),
            "items": items,
            "sources": sources,
        }


def _failure_text(exc: Exception) -> str:
    if isinstance(exc, httpx.HTTPStatusError):
        return f"Answered with HTTP {exc.response.status_code}"
    if isinstance(exc, httpx.TimeoutException):
        return "Timed out"
    if isinstance(exc, httpx.HTTPError):
        return "Couldn't be reached"
    if isinstance(exc, SourceError):
        return clean_text(str(exc), 120) or "Unexpected answer"
    return f"Failed ({type(exc).__name__})"


def summary(evidence: dict | None) -> dict:
    """Counts for the timeline event."""
    items = (evidence or {}).get("items") or []
    return {
        "scope": (evidence or {}).get("scope"),
        "deploys": sum(1 for i in items if i["kind"] == "deploy"),
        "metrics": sum(1 for i in items if i["kind"] == "metric"),
        "logs": sum((i.get("data") or {}).get("count") or 1 for i in items if i["kind"] == "log"),
        "sources": {s["source"]: s["status"] for s in (evidence or {}).get("sources") or []},
    }


# ---------------------------------------------------------------------------
# For the AI prompt
# ---------------------------------------------------------------------------

def evidence_for_prompt(evidence: dict | None) -> str:
    """The evidence as tagged lines for the AI. Everything in it is data from
    outside systems, so it goes in an untrusted block."""
    items = (evidence or {}).get("items") or []
    lines = []
    for item in items:
        if item["kind"] == "deploy":
            when = _when((item.get("data") or {}).get("minutes_before") or 0)
            text = f"Deploy: {item['title']}, {when}" + (f" ({item['detail']})" if item.get("detail") else "")
        elif item["kind"] == "metric":
            text = f"Metric, {item['service_id']}: {item['title']}" + (f". {item['detail']}" if item.get("detail") else "")
        else:
            count = (item.get("data") or {}).get("count") or 1
            seen = f"{count} like it, newest {item['at'][11:19]} UTC" if count > 1 else f"{item['at'][11:19]} UTC"
            text = f"Log line, {item['service_id']}, {seen}: {item['title']}"
        lines.append(f"[{item['id']}] {text}")
    body = "\n".join(lines) if lines else "No evidence was found."
    # "Looked and found nothing" and "couldn't look" mean different things.
    sources = (evidence or {}).get("sources") or []
    empty = [s["detail"] for s in sources if s["status"] == "none"]
    unknown = [f"{s['label']}: {_unknown_text(s)}" for s in sources if s["status"] in _UNKNOWN]
    if empty:
        body += "\nChecked, nothing found: " + "; ".join(empty)
    if unknown:
        body += "\nUnknown (could not be checked): " + "; ".join(unknown)
    return as_untrusted_block(body, tag="untrusted_evidence")


#: Statuses that mean the AI must not conclude anything from the gap.
_UNKNOWN = {"not_set_up": "not connected", "failed": "did not answer properly", "timed_out": "did not answer in time"}


def _unknown_text(source: dict) -> str:
    """Why a source is a gap, for the AI: setup hints like file names stay out."""
    if source["source"] == "deploys" and source["status"] == "not_set_up":
        return source["detail"]
    return _UNKNOWN[source["status"]]


EVIDENCE_INSTRUCTIONS = (
    "Cite the evidence by its tag, like [E2], after each statement it supports. "
    "Only cite an item that really supports the statement. If no evidence points "
    "to a cause, say so in section 2 instead of guessing. A deploy shortly before "
    "the incident is a likely suspect, not proof. Anything listed as Unknown was "
    "not checked: never use it to rule a cause in or out, and say what is unknown "
    "if it matters. Refer to evidence only by tags like [E2]; never mention the "
    "names of the blocks or sections of this message."
)


# ---------------------------------------------------------------------------
# The real wiring: profile settings and the deploy table
# ---------------------------------------------------------------------------

def profile_evidence_config() -> dict[str, dict]:
    """service id → its evidence block, from the profile the service map was
    last loaded from. Empty when there is none."""
    from database.question_set_store import QuestionSetStore
    from database.supabase_client import get_supabase

    store = QuestionSetStore(get_supabase())
    profile_id = store.service_map_profile_id()
    row = store.get_profile(profile_id) if profile_id else None
    services = ((row or {}).get("content") or {}).get("services") or []
    return {s["id"]: (s.get("evidence") or {}) for s in services if isinstance(s, dict) and s.get("id")}


def repo_services(config: dict[str, dict], repo: str) -> list[str]:
    """Services whose evidence block names GitHub repository ``repo``."""
    wanted = (repo or "").lower()
    return sorted(sid for sid, ev in config.items() if (ev.get("repo") or "").lower() == wanted)


def default_gatherer() -> EvidenceGatherer:
    from database.evidence_store import EvidenceStore
    from database.supabase_client import get_supabase

    def deploys(service_ids, since, until):
        return EvidenceStore(get_supabase()).recent_deployments(service_ids, since, until)

    def deploys_known(service_id):
        return bool(EvidenceStore(get_supabase()).list_deployments(service_id, limit=1))

    return EvidenceGatherer(deploy_lookup=deploys, config_lookup=profile_evidence_config, deploys_known=deploys_known)


def gather_evidence(service_id: str, opened_at=None, dependencies: list[str] | None = None,
                    scope: str = "full") -> dict:
    return default_gatherer().gather(service_id, opened_at=opened_at, dependencies=dependencies, scope=scope)


def test_source(source: str, settings: EvidenceSettings | None = None,
                http_client: Callable[[], httpx.Client] | None = None) -> dict:
    """Try a source with a harmless request. ``{"ok": bool, "detail": str}``."""
    settings = settings or EvidenceSettings.from_env()
    if settings.mode(source) != "real":
        return {"ok": False, "detail": "Not set up"}
    make = http_client or (lambda: httpx.Client(timeout=settings.timeout_s))
    try:
        with make() as client:
            if source == "metrics":
                prometheus_value(client, settings, "1", datetime.now(timezone.utc))
            else:
                end = datetime.now(timezone.utc)
                resp = client.get(f"{settings.loki_url}/loki/api/v1/labels",
                                  params={"start": int((end - timedelta(hours=1)).timestamp() * 1e9),
                                          "end": int(end.timestamp() * 1e9)},
                                  headers=_headers(settings.loki_token, settings.loki_org))
                resp.raise_for_status()
    except Exception as exc:
        return {"ok": False, "detail": _failure_text(exc)}
    return {"ok": True, "detail": "Connected"}


test_source.__test__ = False  # not a pytest test
