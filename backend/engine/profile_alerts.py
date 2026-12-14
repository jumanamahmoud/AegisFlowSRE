"""
backend/engine/profile_alerts.py
=================================
Labelled test alerts that match a system profile, for the calibration gate.

The standard calibration alerts (samples/calibration/alerts.json) were written
for one example system. Scored against a different profile they skew the
result: alerts on services the profile doesn't have get no service facts, the
tailored category wording can't apply to them, and the alert count changes.

``build_alert_set`` makes one set of alerts for a profile, from five sources:

* ``standard`` – the standard alerts that fit the profile (their service is in
  it and they name no system outside it). The rest are listed as excluded.
  A standard alert about a system the profile lists as external (e.g.
  ``redis-cache: evictions ...``) is filed under a service that uses it and
  labelled as that service's ``dependency`` (or ``database``) problem, since
  that is how the profile describes it; the change is listed on the alert.
* ``derived``  – alerts made from the profile's own services: one per known
  failure mode, one per dependency the failure modes don't already cover, a
  full outage of each critical service, a minor host fault with no impact per
  tier and one vague alert that only a person can classify. Their labels come
  from fixed, explained rules (``label_basis``), never from an AI. A failure
  mode whose wording doesn't show its category, or that the profile's own
  sample alerts already cover, is left out rather than labelled by a guess.
* ``rubric``   – alerts on the boundaries between severity levels, made from
  the profile's own services (its critical service, its background work, its
  security control): an outage of a fifth of requests and one of 3%, a disk
  filling up within minutes and a certificate expiring in weeks, a blip that
  recovered and a planned restart, failing background jobs, a brute-force
  attempt that is held off and a control that lets everything through. Their
  labels come from ``engine.severity_rubric.RULES``, the same rules the
  severity wording is built from, so the test asks what the wording says.
* ``profile``  – the profile's ``sample_alerts``, labelled by its author.
* ``override`` – explicit corrections by a person: change the label of an
  alert by id, leave an alert out, or add a new labelled alert.

Every alert is checked (``audit_alert``). Problems that would skew the
comparison (unknown service, names a system the profile doesn't have, invalid
label) exclude the alert; doubtful labels (e.g. a low-tier service labelled
Critical, a category the text gives no reason for, or a label that contradicts
how the profile describes the system the alert is about) are kept and reported
as warnings, since labels are a person's call.

Pure functions, no I/O.
"""

from __future__ import annotations

import re
from typing import Iterable

from engine.question_sets import CATEGORY_IDS, service_like_ids
from engine.service_facts import service_facts
from engine.severity_rubric import RULES
from engine.system_profile import ProfileService, SystemProfile

SOURCES = ("standard", "derived", "rubric", "profile", "override")
SEVERITY_NAMES = {0: "Low", 1: "Moderate", 2: "High", 3: "Critical"}

#: Severity of a derived failure-mode or dependency alert, by service tier.
TIER_SEVERITY = {"critical": 2, "standard": 1, "low": 1, None: 1}

# Keyword rules for a derived alert's category, checked in this order.
_SECURITY = ("unauthori", "brute-force", "brute force", "replay", "breach", "credential stuffing", "intrusion",
             "exploit", "privilege", "injection", "suspicious login")
_DATABASE = ("database", "deadlock", "lock contention", "row-level lock", "lock wait", "replica", "replication",
             "query", "connection pool", "transaction log")
_DEPENDENCY = ("upstream", "downstream", "third-party", "third party", "provider", "502", "504", "rate limit")
_INFRA = ("cpu", "memory", "disk", "node ", "pod", "network", "dns", "tls", "certificate", "host", "kernel",
          "container")
_APPLICATION = ("bug", "regression", "exception", "crash", "inference", "model", "validation", "idempotency",
                "duplicate", "retries", "cleanup", "stale", "logic", "deploy", "null pointer", "memory leak",
                "serializ", "panic")
# A reading with no fault in it ("memory at 72% with no dropped messages").
_READING = ("cpu", "memory", "disk")
_NO_FAULT = ("no dropped", "are normal", "is normal", "no errors", "no impact", "healthy")
_FAULT = ("fail", "restart", "down", "crash", "lost", "evict", "error rate up", "timing out", "timeout")
_STOP = {"with", "from", "when", "after", "during", "that", "this", "their", "into", "over", "last", "minutes"}


# ---------------------------------------------------------------------------
# Facts the live pipeline would give Jev, answered from the profile
# ---------------------------------------------------------------------------


class ProfileGraph:
    """The two service-map reads ``service_facts`` needs, answered from a
    profile, so calibration sees exactly the facts the profile describes."""

    def __init__(self, profile: SystemProfile) -> None:
        self._services = {s.id: s for s in profile.services}

    def get_service(self, service_id: str) -> dict | None:
        s = self._services.get(service_id)
        return s and {"id": s.id, "tier": s.tier, "purpose": s.purpose,
                      "known_failure_modes": list(s.known_failure_modes)}

    def get_service_context(self, service_id: str) -> list[dict]:
        s = self._services.get(service_id)
        if s is None:
            return []
        names = {sid: svc.name or sid for sid, svc in self._services.items()}
        return [{"id": d.target, "name": names.get(d.target, d.target) if d.kind == "service" else d.target,
                 "kind": d.kind, "type": d.type, "protocol": d.protocol} for d in s.depends_on]


def profile_facts(profile: SystemProfile):
    """``facts_fn`` for calibration: the facts the live pipeline would send."""
    graph = ProfileGraph(profile)

    def facts(service_id: str) -> dict | None:
        return service_facts(graph, service_id, graph.get_service_context(service_id)) or None

    return facts


# ---------------------------------------------------------------------------
# Checking one alert against the profile
# ---------------------------------------------------------------------------


def _norm(text: str) -> str:
    return text.lower().replace("–", "-").replace("—", "-")


def _database_targets(svc: ProfileService) -> set[str]:
    return {d.target for d in svc.depends_on if d.kind == "external" and (d.type or "").lower() == "database"}


def _connected(service_id: str, profile: SystemProfile) -> set[str]:
    """Names an alert on ``service_id`` may mention: the service, what it
    depends on (and what those depend on: failures cascade), and the services
    that depend on it."""
    services = {s.id: s for s in profile.services}
    names = {service_id}
    frontier = [service_id]
    for _ in range(2):
        nxt = []
        for sid in frontier:
            for d in services[sid].depends_on if sid in services else []:
                if d.target not in names:
                    names.add(d.target)
                    nxt.append(d.target)
        frontier = nxt
    names |= {s.id for s in profile.services if any(d.target == service_id for d in s.depends_on)}
    return {n.lower() for n in names}


def audit_alert(alert: dict, profile: SystemProfile) -> tuple[list[str], list[str]]:
    """``(problems, warnings)`` for one labelled alert. A problem excludes it
    from the set; a warning is shown but the alert is kept."""
    problems: list[str] = []
    warnings: list[str] = []
    services = {s.id: s for s in profile.services}
    sid = alert.get("service_id")
    text = alert.get("alert")
    category = alert.get("expected_category")
    severity = alert.get("expected_severity")

    if not isinstance(text, str) or not text.strip():
        problems.append("the alert has no text")
        text = ""
    if category not in CATEGORY_IDS:
        problems.append(f"expected_category {category!r} must be one of {', '.join(CATEGORY_IDS)}")
    if isinstance(severity, bool) or not isinstance(severity, int) or not 0 <= severity <= 3:
        problems.append(f"expected_severity {severity!r} must be 0, 1, 2 or 3")
        severity = None
    svc = services.get(sid) if isinstance(sid, str) else None
    if svc is None:
        problems.append(f"service {sid!r} is not in this profile, so it gets no service facts")
    foreign = sorted(service_like_ids(text) - {i.lower() for i in profile.known_ids()})
    if foreign:
        problems.append(f"names {', '.join(foreign)}, which this profile doesn't have")
    if svc is None or problems:
        return problems, warnings
    unrelated = sorted(service_like_ids(text) - _connected(svc.id, profile))
    if unrelated:
        problems.append(f"names {', '.join(unrelated)}, which {svc.id} isn't connected to in the profile")
        return problems, warnings

    lowered = _norm(text)
    warnings += _label_warnings(text, category, svc, profile)
    if category == "database" and not _database_targets(svc) and "database" not in lowered and "-db" not in lowered:
        warnings.append("labelled database, but the service has no database dependency and the text names none")
    if category == "dependency" and not svc.depends_on and not any(k in lowered for k in _DEPENDENCY):
        warnings.append("labelled dependency, but the service has no dependencies in the profile")
    if severity is not None:
        if svc.tier == "low" and severity == 3:
            warnings.append("a low-tier service labelled Critical")
        if category == "security" and severity < 2:
            warnings.append("a security alert labelled below High")
    return problems, warnings


def _externals(profile: SystemProfile) -> dict[str, tuple[str, list[str]]]:
    """External systems in the profile: id -> (type, services that use it)."""
    out: dict[str, tuple[str, list[str]]] = {}
    for s in profile.services:
        for d in s.depends_on:
            if d.kind == "external":
                kind, users = out.get(d.target.lower(), ((d.type or "").lower(), []))
                out[d.target.lower()] = (kind or (d.type or "").lower(), users + [s.id])
    return out


def _subject(text: str) -> str | None:
    """The system an alert is about when it starts with "<id>: ..."."""
    m = re.match(r"\s*([A-Za-z0-9._-]+)\s*:", text or "")
    return m.group(1).lower() if m else None


def _external_category(kind: str) -> str:
    return "database" if kind == "database" else "dependency"


def _label_warnings(text: str, category, svc: ProfileService, profile: SystemProfile) -> list[str]:
    """Labels that the text or the profile itself argue against."""
    out: list[str] = []
    lowered = _norm(text)
    subject = _subject(text)
    ext = _externals(profile).get(subject or "")
    if ext and subject != svc.id.lower():
        kind, users = ext
        want = _external_category(kind)
        if category not in (want, "security", "unknown"):
            out.append(f"labelled {category}, but the profile lists {subject} as an external "
                       f"{kind or 'system'}, so its failures are '{want}' for the services that use it")
        if svc.id not in users:
            out.append(f"{svc.id} doesn't use {subject}; in the profile it is used by {', '.join(users)}")
    if (category != "unknown" and any(k in lowered for k in _READING) and "%" in lowered
            and any(k in lowered for k in _NO_FAULT) and not any(k in lowered for k in _FAULT)):
        out.append("describes a normal reading with no fault, so 'unknown' is a fair answer; "
                   "reword it to name a fault or label it unknown")
    elif category in ("application", "infrastructure", "database", "dependency") and \
            _category_for(text, svc) is None and not (subject and subject in _externals(profile)):
        out.append(f"the text doesn't say what caused it, so '{category}' is a judgement call "
                   f"the wording can't be tested on")
    return out


def _words(text: str) -> set[str]:
    return {w[:5] for w in re.findall(r"[a-z0-9-]+", _norm(text)) if len(w) >= 4 and w not in _STOP}


def _same_failure(mode: str, text: str) -> bool:
    """Does alert ``text`` describe the failure mode ``mode``?"""
    mine = _words(mode)
    return len(mine) >= 2 and len(mine & _words(text)) / len(mine) >= 0.75


def _fit_to_profile(alert: dict, profile: SystemProfile) -> dict:
    """A standard alert about an external system, filed and labelled the way
    the profile describes that system (see the module docstring)."""
    subject = _subject(alert.get("alert") or "")
    ext = _externals(profile).get(subject or "")
    if not ext:
        return alert
    kind, users = ext
    changes: list[str] = []
    out = dict(alert)
    if alert.get("service_id") not in users:
        words = _words(alert["alert"])
        services = {s.id: s for s in profile.services}
        best = max(users, key=lambda sid: len(words & _words(f"{services[sid].name or ''} "
                                                               f"{services[sid].purpose or ''}")))
        out["service_id"] = best
        changes.append(f"filed under {best} instead of {alert.get('service_id')}: {subject} is a dependency "
                       f"of {', '.join(users)} in the profile")
    want = _external_category(kind)
    if alert.get("expected_category") not in (want, "security", "unknown"):
        out["expected_category"] = want
        changes.append(f"relabelled {alert.get('expected_category')} → {want}: the profile lists {subject} "
                       f"as an external {kind or 'system'}")
    if changes:
        out["adjustments"] = changes
        out["label_basis"] = "; ".join(changes)
    return out


# ---------------------------------------------------------------------------
# Deriving alerts from the profile
# ---------------------------------------------------------------------------


def _category_for(text: str, svc: ProfileService) -> tuple[str, str] | None:
    """(category, why) for a derived alert's text, or None when the wording
    doesn't show the category."""
    t = _norm(text)
    if any(k in t for k in _SECURITY):
        return "security", "describes unauthorised or abusive access"
    for target in sorted(_database_targets(svc)):
        if target.lower() in t:
            return "database", f"names {target}, a database the service depends on"
    if any(k in t for k in _DATABASE):
        return "database", "describes a database problem (locks, queries, connections)"
    for d in svc.depends_on:
        if d.target.lower() in t:
            return "dependency", f"names {d.target}, which the service depends on"
    if any(k in t for k in _DEPENDENCY):
        return "dependency", "describes a failing upstream or third-party system"
    if any(k in t for k in _INFRA):
        return "infrastructure", "describes hosts, network or certificates"
    if any(k in t for k in _APPLICATION):
        return "application", "describes a fault in the service's own code or jobs"
    return None


def _impact(tier: str | None) -> str:
    return {
        "critical": "Customer-facing requests are affected.",
        "standard": "Some requests are slower or retried; most customers are not affected.",
        "low": "Background work is delayed; no customer-facing request fails.",
    }.get(tier or "", "Impact is not yet known.")


def _alert(svc_id: str, n: int, text: str, category: str, severity: int, basis: str) -> dict:
    return {"id": f"gen-{svc_id}-{n:02}", "service_id": svc_id, "alert": text, "expected_category": category,
            "expected_severity": severity, "source": "derived", "label_basis": basis}


def derive_alerts(profile: SystemProfile) -> list[dict]:
    """Labelled alerts made only from the profile's services (no AI)."""
    out: list[dict] = []
    tiers_with_quiet: set[str | None] = set()
    for svc in profile.services:
        n = 0
        tier_sev = TIER_SEVERITY.get(svc.tier, 1)
        tier_name = svc.tier or "unset"
        covered = set()

        for mode in svc.known_failure_modes:
            n += 1
            covered |= {d.target for d in svc.depends_on if d.target.lower() in _norm(mode)}
            text = f"{svc.id}: {mode} for the last 10 minutes. {_impact(svc.tier)}"
            found = _category_for(mode, svc)
            if found is None:
                out.append({**_alert(svc.id, n, text, None, tier_sev, "known failure mode"),
                            "failure_mode": mode,
                            "skip": "its wording doesn't show the category (no cause, system or symptom "
                                    "that decides it); add a sample alert with your own label instead"})
                continue
            category, why = found
            sev = max(tier_sev, 2) if category == "security" else tier_sev
            out.append({**_alert(svc.id, n, text, category, sev,
                                 f"known failure mode; {why} → {category}; tier {tier_name} → "
                                 f"{SEVERITY_NAMES[tier_sev]}" + (", raised to High for a security event"
                                                                  if sev != tier_sev else "")),
                        "failure_mode": mode})

        for d in svc.depends_on:
            if d.target in covered:
                continue
            n += 1
            is_db = d.kind == "external" and (d.type or "").lower() == "database"
            what = "connections refused and queries timing out" if is_db else "requests timing out or failing"
            proto = f" ({d.protocol})" if d.protocol else ""
            text = f"{svc.id}: calls to {d.target}{proto}: {what} for 5 minutes. {_impact(svc.tier)}"
            category = "database" if is_db else "dependency"
            out.append(_alert(svc.id, n, text, category, tier_sev,
                              f"dependency {d.target} failing → {category}; tier {tier_name} → "
                              f"{SEVERITY_NAMES[tier_sev]}"))

        if svc.tier == "critical":
            n += 1
            out.append(_alert(svc.id, n,
                              f"{svc.id}: 100% of requests failing with HTTP 503 for 6 minutes. "
                              f"No request has succeeded since the last deploy.",
                              "application", 3, "full outage of a critical service → application, Critical"))

        if svc.tier not in tiers_with_quiet:
            tiers_with_quiet.add(svc.tier)
            n += 1
            out.append(_alert(svc.id, n,
                              f"{svc.id}: one instance was restarted after failing a host health check; "
                              f"traffic moved to the other instances. Latency and error rate are normal.",
                              "infrastructure", 0, f"a host fault with no impact → infrastructure, Low "
                                                   f"(one per tier: {tier_name})"))

    first = next((s for s in profile.services if s.tier == "critical"), profile.services[0])
    out.append({"id": "gen-vague-01", "service_id": first.id,
                "alert": f"{first.id}: something looks off with the numbers since this morning, "
                         f"not sure what yet.",
                "expected_category": "unknown", "expected_severity": 1, "source": "derived",
                "label_basis": "no symptom or cause given → unknown; a person must look at it"})
    return out


#: Words in a service's id, name or purpose that make it a security control.
_PROTECTION = re.compile(r"\b(fraud\w*|auth|authentication|authn|authz|log-?in|sign-?in|sign in|identity|"
                         r"access control|permissions?|credentials?|risk|security|tokens?)\b")


def _protection_service(profile: SystemProfile) -> ProfileService | None:
    """The service that keeps bad actors out (sign-in, fraud, access checks), if any; not a low-tier one."""
    for svc in sorted(profile.services, key=lambda s: {"critical": 0, "standard": 1}.get(s.tier or "", 2)):
        words = _norm(f"{svc.id} {svc.name or ''} {svc.purpose or ''}")
        if svc.tier != "low" and _PROTECTION.search(words):
            return svc
    return None


def _rubric(svc_id: str, n: int, text: str, category: str, rule: str) -> dict:
    level, why = RULES[rule]
    return {"id": f"gen-rubric-{n:02}", "service_id": svc_id, "alert": text, "expected_category": category,
            "expected_severity": level, "source": "rubric", "rubric_rule": rule,
            "label_basis": f"severity rubric '{rule}': {why} → {SEVERITY_NAMES[level]}"}


def rubric_alerts(profile: SystemProfile) -> list[dict]:
    """Alerts on the boundaries between severity levels, labelled by
    ``engine.severity_rubric.RULES`` (no AI). Only the kinds of service the
    profile has get alerts: a critical one (the core customer actions), a
    low-tier one (background work), a standard one that depends on another
    system, and a security control (``_PROTECTION``)."""
    out: list[dict] = []

    def add(svc_id: str, text: str, category: str, rule: str) -> None:
        out.append(_rubric(svc_id, len(out) + 1, text, category, rule))

    core = next((s for s in profile.services if s.tier == "critical"), None)
    if core:
        c = core.id
        add(c, f"{c}: since the 14:05 deploy, 25% of requests fail with an unhandled exception in the new "
               f"release; those customers can't finish what they were doing.", "application", "core-large")
        add(c, f"{c}: since the 14:05 deploy, 3% of requests fail with an unhandled exception; the rest "
               f"succeed.", "application", "core-partial")
        add(c, f"{c}: disk on the primary host is 97% full and filling about 1% a minute; writes will start "
               f"failing within minutes.", "infrastructure", "runs-out-minutes")
        add(c, f"{c}: the TLS certificate expires in 12 days. Nothing is failing yet.", "infrastructure",
            "later-harm")
        add(c, f"{c}: error rate rose to 4% for 40 seconds after one pod was evicted from its node, then went "
               f"back to normal on its own.", "infrastructure", "recovered-blip")
        add(c, f"{c}: one host was restarted for planned maintenance, on schedule; error rate and latency "
               f"are normal.", "infrastructure", "planned-event")
    background = next((s for s in profile.services if s.tier == "low"), None)
    if background:
        add(background.id, f"{background.id}: background jobs failing with an exception since 09:00 and piling "
                           f"up for retry. No customer-facing request is affected.", "application",
            "background-failing")
    for svc in profile.services:
        if svc.tier == "standard" and svc.depends_on:
            d = svc.depends_on[0]
            is_db = d.kind == "external" and (d.type or "").lower() == "database"
            add(svc.id, f"{svc.id}: error rate 2% against a usual 0.3%, mostly timeouts calling {d.target}; "
                        f"most requests succeed.", "database" if is_db else "dependency", "errors-above-normal")
            break
    guard = _protection_service(profile)
    if guard:
        g = guard.id
        add(g, f"{g}: brute-force attempts from a few IP ranges, thousands a minute; all of them are being "
               f"blocked so far.", "security", "protection-attacked")
        add(g, f"{g}: since 10:12 a bug in the new release makes it skip its checks and let every request "
               f"through unchecked.", "application", "protection-off")
    return out


# ---------------------------------------------------------------------------
# The whole set
# ---------------------------------------------------------------------------


def _with_checks(alert: dict, profile: SystemProfile, kept: list[dict], excluded: list[dict]) -> None:
    if "skip" in alert:
        alert = {k: v for k, v in alert.items() if k != "failure_mode"}
        reason = alert.pop("skip")
        excluded.append({**alert, "reasons": [reason]})
        return
    problems, warnings = audit_alert(alert, profile)
    if problems:
        excluded.append({**alert, "reasons": problems})
    else:
        kept.append({**alert, "warnings": list(alert.get("adjustments", [])) + warnings})


def build_alert_set(profile: SystemProfile, standard: Iterable[dict] = (), overrides: Iterable[dict] = (),
                    *, include_standard: bool = True, include_derived: bool = True,
                    include_rubric: bool = True) -> dict:
    """Every test alert for ``profile``, with what was left out and why.

    ``overrides``: ``{"id": ..., "exclude": true}`` leaves an alert out;
    ``{"id": ..., "expected_category": ..., "expected_severity": ...}`` relabels
    it; an id that isn't in the set adds a new alert (it needs service_id,
    alert, expected_category and expected_severity).
    """
    candidates: list[dict] = []
    if include_standard:
        candidates += [_fit_to_profile({**{k: s[k] for k in ("id", "service_id", "alert", "expected_category",
                                                              "expected_severity")}, "source": "standard"},
                                       profile) for s in standard]
    if include_derived:
        candidates += derive_alerts(profile)
    if include_rubric:
        candidates += rubric_alerts(profile)
    candidates += [{"id": f"profile-{i:02}", **s.model_dump(), "source": "profile"}
                   for i, s in enumerate(profile.sample_alerts, 1)]

    by_id = {a["id"]: a for a in candidates}
    order = [a["id"] for a in candidates]
    override_notes: list[str] = []
    for o in overrides:
        oid = o.get("id")
        if not isinstance(oid, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", oid):
            override_notes.append(f"override {oid!r}: needs an id of letters, digits, '.', '_' or '-'")
            continue
        if o.get("exclude"):
            if by_id.pop(oid, None) is None:
                override_notes.append(f"override {oid}: there is no such alert to leave out")
            else:
                override_notes.append(f"{oid}: left out by a person")
            continue
        fields = {k: o[k] for k in ("service_id", "alert", "expected_category", "expected_severity") if k in o}
        if oid in by_id:
            by_id[oid] = {**by_id[oid], **fields, "source": "override", "overrides": by_id[oid]["source"]}
            if "expected_category" in fields:
                by_id[oid].pop("skip", None)
            override_notes.append(f"{oid}: relabelled by a person")
        else:
            by_id[oid] = {"id": oid, **fields, "source": "override"}
            order.append(oid)
            override_notes.append(f"{oid}: added by a person")

    # A failure mode the profile's own sample alerts already cover would count twice.
    samples = [a for a in by_id.values() if "profile" in (a["source"], a.get("overrides"))]
    for oid in order:
        a = by_id.get(oid)
        if a and a.get("failure_mode") and "skip" not in a and a["source"] == "derived":
            same = next((s["id"] for s in samples if s.get("service_id") == a["service_id"]
                         and _same_failure(a["failure_mode"], s.get("alert") or "")), None)
            if same:
                by_id[oid] = {**a, "skip": f"the same failure as {same}, the profile's own sample alert, "
                                           f"so it would be counted twice"}

    kept: list[dict] = []
    excluded: list[dict] = []
    for oid in order:
        if oid in by_id:
            _with_checks(by_id[oid], profile, kept, excluded)

    counts = {src: sum(1 for a in kept if a["source"] == src) for src in SOURCES}
    return {"alerts": kept, "excluded": excluded, "counts": counts, "overrides": override_notes,
            "services": sorted({a["service_id"] for a in kept})}


def samples_for_calibration(alert_set: dict, hold_out_modes: bool = False) -> list[dict]:
    """The labelled samples ``engine.calibration`` needs, in the set's order.

    ``hold_out_modes``: an alert made from a known failure mode is scored
    without that failure mode in its facts. Otherwise the facts repeat the
    alert's own text, and "do facts help?" partly measures text matching.
    Experiments use it; the dashboard doesn't (live triage gets every mode)."""
    out = []
    for a in alert_set["alerts"]:
        s = {k: a[k] for k in ("id", "service_id", "alert", "expected_category", "expected_severity")}
        if hold_out_modes and a.get("failure_mode"):
            s["hold_out_mode"] = a["failure_mode"]
        out.append(s)
    return out
