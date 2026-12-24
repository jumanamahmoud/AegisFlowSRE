"""
backend/services/knowledge.py
==============================
Runbooks and similar past incidents for one incident (module 10: FR-11,
FR-12): what its page shows, and what the AI analysis is given.
docs/knowledge.md explains it; engine/knowledge.py has the matching rules.

Rules
-----
* Items given to the AI are tagged R1… (runbooks) and P1… (past incidents),
  and it cites them like evidence.
* The AI only gets past incidents with a recorded cause and fix, so it never
  learns from one nobody explained.
* Runbooks and past fixes are written by people, but they still go to the AI
  as data, cleaned like alert text, never as instructions.
* Like evidence, they never reach Jev's triage, and a failure here never
  fails the analysis.
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Callable

import yaml

from database.incident_store import IncidentStore
from database.knowledge_store import KnowledgeStore, not_migrated
from engine.knowledge import rank_incidents, rank_runbooks, runbook_ref
from engine.prompt_safety import as_untrusted_block, sanitize_document
from models.incident import incident_ref
from services import runbook_checks

logger = logging.getLogger(__name__)

#: On the incident page.
SHOW_RUNBOOKS = 3
SHOW_PAST = 5
#: Given to the AI: fewer, so the prompt stays short.
AI_RUNBOOKS = 2
AI_PAST = 3
#: The best matches whose checks are run.
CHECK_RUNBOOKS = 10
#: The parts of a runbook, in the order it is read, with the most characters of
#: each the AI gets. Each has its own limit so long steps can't push out the
#: rollback plan.
RUNBOOK_SECTIONS = (
    ("trigger_note", "when_to_use_it", 300),
    ("prerequisites", "needed_first", 400),
    ("body", "steps", 3000),
    ("rollback", "how_to_undo_it", 1000),
    ("escalation", "if_it_does_not_work", 300),
)
PAST_CHARS = 600
#: What a runbook can recommend (services/actions.py), as the AI reads it.
ACTION_WORDS = {"rollback": "roll back to the version before", "restart": "restart the service"}


def _runbooks(store: KnowledgeStore) -> list[dict]:
    try:
        return store.list_runbooks()
    except Exception as exc:
        if not_migrated(exc):
            return []
        raise


def _with_links(store: KnowledgeStore, incident: dict) -> dict:
    """The incident with the links its alerts carry. Without them, the rest still matches."""
    if not incident.get("id"):
        return incident
    try:
        return {**incident, "links": store.alert_links(incident["id"])}
    except Exception:
        logger.warning("could not read the alerts' links", exc_info=True)
        return incident


def _verdicts(run: dict | None, runbooks: list[dict]) -> dict:
    """runbook id → verdict, leaving out answers to checks that were edited since."""
    answered = (run or {}).get("runbooks") or {}
    return {rb["id"]: answered[rb["id"]]["verdict"] for rb in runbooks
            if rb["id"] in answered and answered[rb["id"]]["version"] == (rb.get("version") or 1)}


def _latest_checks(store: KnowledgeStore, incident_id: str) -> dict | None:
    try:
        return store.latest_checks(incident_id)
    except Exception as exc:
        if not_migrated(exc):
            return None
        raise


def fitting_runbooks(store: KnowledgeStore, incident: dict) -> list[dict]:
    """The runbooks that fit ``incident``, best first by what their checks last said."""
    library = _runbooks(store)
    verdicts = _verdicts(_latest_checks(store, incident["id"]), library)
    return [m["runbook"] for m in rank_runbooks(library, _with_links(store, incident), CHECK_RUNBOOKS, verdicts)]


def run_checks(store: KnowledgeStore, incident: dict, check: Callable[..., dict | None] | None = None) -> dict | None:
    """Answer the checks of the runbooks that fit ``incident`` now. None when they have none."""
    fitting = rank_runbooks(_runbooks(store), _with_links(store, incident), CHECK_RUNBOOKS)
    return (check or runbook_checks.run_checks)([m["runbook"] for m in fitting], incident)


def minutes_to_fix(incident: dict) -> int | None:
    """From opening to the first time it reached Review (or was closed)."""
    done = incident.get("resolved_at") or incident.get("closed_at")
    try:
        start, end = (datetime.fromisoformat(str(t).replace("Z", "+00:00")) for t in (incident["created_at"], done))
        return max(0, round((end - start).total_seconds() / 60))
    except (KeyError, TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# For the incident page
# ---------------------------------------------------------------------------

def for_incident(store: KnowledgeStore, incident: dict, used: list[dict] | None = None) -> dict:
    """What matches the incident now, plus anything its latest analysis was
    given (``used``), so every citation in the analysis leads somewhere.
    ``{"runbooks": [{runbook, reasons, tag, checks}], "past": [{incident, strength, reasons, tag}]}``"""
    library, run = _runbooks(store), _latest_checks(store, incident["id"])
    runbooks = rank_runbooks(library, _with_links(store, incident), SHOW_RUNBOOKS, _verdicts(run, library))
    past = rank_incidents(store.finished_incidents(), incident, SHOW_PAST)

    tags = {(u["kind"], u["ref_id"]): u for u in used or []}
    have_rb = {m["runbook"]["id"] for m in runbooks}
    missing_rb = [u["ref_id"] for u in used or [] if u["kind"] == "runbook" and u["ref_id"] not in have_rb]
    for rb in store.get_runbooks(missing_rb):
        runbooks.append({"runbook": rb, "reasons": tags[("runbook", rb["id"])].get("reasons") or []})
    have_past = {m["incident"]["id"] for m in past}
    missing_past = [u["ref_id"] for u in used or [] if u["kind"] == "past" and u["ref_id"] not in have_past]
    for row in IncidentStore(store._sb).get_many(missing_past):
        given = tags[("past", row["id"])]
        past.append({"incident": row, "strength": given.get("strength") or "partial",
                     "reasons": given.get("reasons") or []})

    for m in runbooks:
        rb = m["runbook"]
        m["tag"] = (tags.get(("runbook", rb["id"])) or {}).get("id")
        answered = ((run or {}).get("runbooks") or {}).get(rb["id"])
        m["checks"] = {**answered, "checked_at": run["checked_at"], "checked_by": run.get("checked_by"),
                       "outdated": answered["version"] != (rb.get("version") or 1)} if answered else None
    for m in past:
        m["tag"] = (tags.get(("past", m["incident"]["id"])) or {}).get("id")
    return {"runbooks": runbooks, "past": past}


# ---------------------------------------------------------------------------
# For the AI analysis
# ---------------------------------------------------------------------------

def _runbook_item(rb: dict, tag: str, reasons: list[str], answers: list[dict] | None = None) -> dict:
    """``answers``: what its checks said on an incident; without them they are shown as questions."""
    return {"id": tag, "kind": "runbook", "ref_id": rb["id"], "ref": runbook_ref(rb), "title": rb["title"],
            "reasons": reasons, "sections": {k: rb[k] for k, _, _ in RUNBOOK_SECTIONS if rb.get(k)},
            "applies_to": {"services": rb.get("service_ids") or [], "problems": rb.get("categories") or [],
                           "alerts": rb.get("triggers") or [],
                           "known_failures": [f["failure"] for f in rb.get("failures") or []]},
            "actions": rb.get("actions") or [],
            "checks": answers if answers is not None else [
                {"label": runbook_checks.label(c), "confirms": c.get("confirms"), "if_yes": c.get("if_yes"),
                 "if_no": c.get("if_no")} for c in rb.get("checks") or []]}


def gather(incident: dict, store: KnowledgeStore | None = None,
           check: Callable[..., dict | None] | None = None) -> dict:
    """What the AI is given for ``incident`` (id, service_id, alert,
    incident_category, created_at): ``{"items": [...], "run": ...}``, tagged.
    The runbooks' checks are answered first; ``run`` holds every answer."""
    if store is None:
        from database.supabase_client import get_supabase

        store = KnowledgeStore(get_supabase())
    items: list[dict] = []
    incident = _with_links(store, incident)
    fitting = [m["runbook"] for m in rank_runbooks(_runbooks(store), incident, CHECK_RUNBOOKS)]
    try:
        run = (check or runbook_checks.run_checks)(fitting, incident)
    except Exception:
        logger.exception("could not run the runbooks' checks")
        run = None
    answered = (run or {}).get("runbooks") or {}
    for n, m in enumerate(rank_runbooks(fitting, incident, AI_RUNBOOKS, _verdicts(run, fitting)), start=1):
        rb = m["runbook"]
        answers = answered[rb["id"]]["results"] if rb["id"] in answered else None
        items.append(_runbook_item(rb, f"R{n}", m["reasons"], answers))
    explained = [r for r in store.finished_incidents() if r.get("root_cause") and r.get("fix")]
    for n, m in enumerate(rank_incidents(explained, incident, AI_PAST), start=1):
        row = m["incident"]
        items.append({"id": f"P{n}", "kind": "past", "ref_id": row["id"], "ref": incident_ref(row) or "past incident",
                      "title": _headline(row), "reasons": m["reasons"], "strength": m["strength"],
                      "service_id": row["service_id"], "opened_at": row.get("created_at"),
                      "root_cause": row["root_cause"], "fix": row["fix"]})
    return {"items": items, "run": run}


def _headline(incident: dict) -> str:
    return ((incident.get("alert") or "").splitlines() or [""])[0][:200]


def summary(knowledge: dict | None) -> dict:
    """For the timeline event."""
    items = (knowledge or {}).get("items") or []
    out = {"runbooks": [i["ref"] for i in items if i["kind"] == "runbook"],
           "past_incidents": [i["ref"] for i in items if i["kind"] == "past"]}
    checks = runbook_checks.counts((knowledge or {}).get("run"))
    return {**out, "checks": checks} if checks else out


def to_save(knowledge: dict | None) -> list[dict]:
    """Without the runbook text: the runbook itself is kept. The answers to
    its checks are kept on their own."""
    return [{k: v for k, v in i.items() if k not in ("sections", "applies_to", "actions", "checks", "root_cause", "fix")}
            for i in (knowledge or {}).get("items") or []]


class _Yaml(yaml.SafeDumper):
    """Several lines stay several lines."""


_Yaml.add_representer(str, lambda dumper, text: dumper.represent_scalar(
    "tag:yaml.org,2002:str", text, style="|" if "\n" in text else None))


def _runbook_text(item: dict) -> str:
    """A runbook as the AI gets it: every part has a fixed name, in YAML."""
    def clean(text, limit: int = 300) -> str:
        return sanitize_document(str(text), limit)

    out: dict = {}
    applies = {k: [clean(v, 200) for v in values] for k, values in (item.get("applies_to") or {}).items() if values}
    if applies:
        out["applies_to"] = applies
    sections = item.get("sections") or {}
    checks = []
    for c in item.get("checks") or []:
        row = {"check": clean(c["label"])}
        if "answer" in c:
            row |= {"answer": c["answer"], "seen": clean(c["detail"])}
            if c.get("then"):
                row["do"] = clean(c["then"])
        else:
            row["answer"] = "not checked"
            row |= {k: clean(c[k]) for k in ("if_yes", "if_no") if c.get(k)}
        if c.get("confirms"):
            row["yes_means"] = "this is the problem"
        checks.append(row)
    for key, name, limit in RUNBOOK_SECTIONS:
        if key == "body" and checks:
            out["checks"] = checks
        if sections.get(key):
            out[name] = clean(sections[key], limit)
        elif key == "body":
            out[name] = "On an outside page that isn't shown here."
        if key == "body" and item.get("actions"):
            out["action_to_ask_for"] = [ACTION_WORDS[a] for a in item["actions"] if a in ACTION_WORDS]
    body = yaml.dump(out, Dumper=_Yaml, sort_keys=False, allow_unicode=True, width=10_000)
    return f"[{item['id']}] Runbook {item['ref']}: {clean(item['title'], 200)}\n{body}".rstrip()


def ai_view(runbook: dict) -> str:
    """What the AI is given of a runbook, before any incident has answered its checks."""
    return _runbook_text(_runbook_item(runbook, "R1", []))


def for_prompt(knowledge: dict | None) -> str:
    """The items as tagged text in an untrusted block, or "" when there are none."""
    parts = []
    for i in (knowledge or {}).get("items") or []:
        title = sanitize_document(i["title"], 200)
        if i["kind"] == "runbook":
            parts.append(_runbook_text(i))
        else:
            parts.append(f"[{i['id']}] Past incident {i['ref']} on {i['service_id']}: {title}\n"
                         f"What caused it: {sanitize_document(i['root_cause'], PAST_CHARS)}\n"
                         f"What fixed it: {sanitize_document(i['fix'], PAST_CHARS)}")
    return as_untrusted_block("\n\n".join(parts), tag="untrusted_knowledge") if parts else ""


KNOWLEDGE_INSTRUCTIONS = (
    "Runbooks are tagged like [R1] and past incidents like [P1]; cite them by tag in the same way when you use "
    "them. If a runbook fits, base the remediation steps on it, and mention how to undo a step "
    "when the runbook says how. AegisFlow answered a runbook's checks from live data just now: take each yes or no "
    "as a fact, follow its \"do\", and never turn \"unknown\" into a guess: say what a person should check instead. "
    "If the checks that identify the problem say no, don't blame it on that runbook's problem. A past incident shows what happened before, not "
    "what is happening now: only suggest the same cause if this incident's own signals agree, and say so when "
    "they don't. Ignore a runbook or past incident that doesn't fit. "
    "A runbook's \"action_to_ask_for\" is something a person can ask for under Actions on this incident, and a "
    "person has to approve it. If it fits, say so as a step to take. You can't run it: never write that it was done."
)
