"""
backend/engine/system_profile.py
=================================
The system profile an administrator uploads to tailor triage
(docs/tailored-triage-design.md, section 6).

A short, curated YAML or JSON file (required): the services, what they do,
how they depend on each other, how they fail and what matters to the
business. It is parsed **deterministically** against a strict schema:

* at most ``MAX_PROFILE_BYTES``
* unknown keys are rejected everywhere, so a typo can't be silently ignored
* every text field and list has a maximum size

Optionally, a **Markdown notes** file goes with it: free-form text the team
already has (architecture notes, runbooks, past incidents). It is checked by
``parse_notes`` and attached as ``SystemProfile.notes`` (``attach_notes``).

All free text is untrusted data. It never reaches thresholds, roles,
approvals or actions (the schema has no fields for them), and it is redacted
like alert text before any AI sees it (``profile_for_prompt``).
"""

from __future__ import annotations

import hashlib
import json
from typing import Annotated, Literal, Optional

import yaml
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from engine.prompt_safety import detect_injection, sanitize_alert, sanitize_document
from engine.question_sets import CATEGORY_IDS, service_like_ids

MAX_PROFILE_BYTES = 64 * 1024
MAX_NOTES_CHARS = 40_000

ServiceId = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[a-z0-9][a-z0-9._-]{0,99}$")]
ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
LongText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Category = Literal[CATEGORY_IDS]  # type: ignore[valid-type]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ProfileDependency(_Strict):
    target: ServiceId
    kind: Literal["service", "external"] = "service"
    protocol: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=30)] = "HTTPS"
    type: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=50)]] = Field(
        default=None, description="For an external system, e.g. database or payment-provider")


Query = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]


class ProfileMetric(_Strict):
    """A number to check for the AI analysis (FR-10): a PromQL query whose
    value is compared before and during the incident."""
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]
    query: Query
    unit: Optional[Literal["percent", "ratio", "ms", "s", "per_second", "count"]] = None


class ServiceEvidence(_Strict):
    """Where AegisFlow looks for a service's evidence (docs/evidence.md).
    The addresses and tokens of Prometheus, Loki and GitHub stay in
    backend/.env; the profile only says what to ask them."""
    repo: Optional[Annotated[str, StringConstraints(
        strip_whitespace=True, pattern=r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")]] = Field(
        default=None, description="GitHub repository, owner/name: its deploys count for this service")
    metrics: list[ProfileMetric] = Field(default_factory=list, max_length=5)
    logs: Optional[Query] = Field(default=None, description="Loki LogQL query for this service's error lines")


class ProfileService(_Strict):
    id: ServiceId
    name: Optional[ShortText] = None
    tier: Optional[Literal["critical", "standard", "low"]] = None
    purpose: Optional[LongText] = None
    depends_on: list[ProfileDependency] = Field(default_factory=list, max_length=50)
    known_failure_modes: list[ShortText] = Field(default_factory=list, max_length=20)
    evidence: Optional[ServiceEvidence] = None

    @model_validator(mode="after")
    def _no_self_dependency(self) -> "ProfileService":
        for d in self.depends_on:
            if d.kind == "service" and d.target == self.id:
                raise ValueError(f"{self.id} can't depend on itself")
        return self


class ProfileSystem(_Strict):
    name: ShortText
    description: Optional[LongText] = None
    business_hours: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]] = None
    worst_outcomes: list[ShortText] = Field(default_factory=list, max_length=10)


class ProfileSampleAlert(_Strict):
    service_id: ServiceId
    alert: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    expected_category: Category
    expected_severity: int = Field(ge=0, le=3, description="0 Low, 1 Moderate, 2 High, 3 Critical")


class SystemProfile(_Strict):
    version: Literal[1] = 1
    system: ProfileSystem
    services: list[ProfileService] = Field(min_length=1, max_length=200)
    escalation_hints: list[ShortText] = Field(default_factory=list, max_length=20)
    sample_alerts: list[ProfileSampleAlert] = Field(default_factory=list, max_length=100)
    #: The optional Markdown notes file, attached with ``attach_notes`` (never
    #: part of the YAML/JSON file itself).
    notes: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                                     max_length=MAX_NOTES_CHARS)]] = None

    @model_validator(mode="after")
    def _unique_services(self) -> "SystemProfile":
        seen: set[str] = set()
        for s in self.services:
            if s.id in seen:
                raise ValueError(f"service {s.id} is listed twice")
            seen.add(s.id)
        return self

    def known_ids(self) -> set[str]:
        """Every service and external-system id the profile mentions,
        including service-like ids written in the notes ("orders-db")."""
        ids = {s.id for s in self.services}
        for s in self.services:
            ids.update(d.target for d in s.depends_on)
        if self.notes:
            ids |= service_like_ids(self.notes)
        return ids

    def summary(self) -> dict:
        return {
            "system": self.system.name,
            "services": len(self.services),
            "dependencies": sum(len(s.depends_on) for s in self.services),
            "sample_alerts": len(self.sample_alerts),
            "notes_chars": len(self.notes or ""),
        }


class ProfileError(ValueError):
    """The file isn't a valid profile. ``errors`` lists every problem in plain words."""

    def __init__(self, errors: list[str]) -> None:
        super().__init__("; ".join(errors))
        self.errors = errors


def _format_errors(exc: ValidationError) -> list[str]:
    out = []
    for e in exc.errors():
        where = ".".join(str(p) for p in e["loc"]) or "profile"
        msg = e["msg"].removeprefix("Value error, ")
        out.append(f"{where}: {msg}")
    return out


def parse_profile(content: str | bytes, filename: str | None = None) -> tuple[SystemProfile, str]:
    """Parse and validate a profile. Returns ``(profile, sha256 of the file)``.

    JSON when the file name ends in .json, YAML for .yaml/.yml, otherwise
    JSON is tried first, then YAML (JSON is valid YAML anyway). Markdown is
    not a profile: it goes in the separate notes file (``parse_notes``).
    """
    raw = content.encode("utf-8") if isinstance(content, str) else content
    if len(raw) > MAX_PROFILE_BYTES:
        raise ProfileError([f"file is {len(raw)} bytes; the limit is {MAX_PROFILE_BYTES} (keep the profile short)"])
    if not raw.strip():
        raise ProfileError(["file is empty"])
    sha256 = hashlib.sha256(raw).hexdigest()
    text = raw.decode("utf-8", errors="strict") if raw else ""

    name = (filename or "").lower()
    if name.endswith(_NOTES_SUFFIXES):
        raise ProfileError(["the profile must be YAML or JSON; upload Markdown as the optional notes file"])
    try:
        if name.endswith(".json"):
            data = json.loads(text)
        elif name.endswith((".yaml", ".yml")):
            data = yaml.safe_load(text)
        else:
            try:
                data = json.loads(text)
            except json.JSONDecodeError:
                data = yaml.safe_load(text)
    except (json.JSONDecodeError, yaml.YAMLError) as exc:
        raise ProfileError([f"not valid {'JSON' if name.endswith('.json') else 'YAML or JSON'}: {exc}"]) from None

    if not isinstance(data, dict):
        raise ProfileError(["the file must contain one object (a mapping) at the top level"])
    if data.get("notes") is not None:
        raise ProfileError(["notes: put free-form notes in a separate Markdown file, not in the profile"])
    try:
        return SystemProfile.model_validate(data), sha256
    except ValidationError as exc:
        raise ProfileError(_format_errors(exc)) from None


_NOTES_SUFFIXES = (".md", ".markdown")
MAX_NOTES_BYTES = 64 * 1024


def parse_notes(content: str | bytes, filename: str | None = None) -> tuple[str, str]:
    """Check an optional Markdown notes file. Returns ``(text, sha256 of the file)``."""
    if filename and not filename.lower().endswith(_NOTES_SUFFIXES + (".txt",)):
        raise ProfileError(["notes must be a Markdown file (.md)"])
    raw = content.encode("utf-8") if isinstance(content, str) else content
    if len(raw) > MAX_NOTES_BYTES:
        raise ProfileError([f"notes file is {len(raw)} bytes; the limit is {MAX_NOTES_BYTES}"])
    try:
        text = raw.decode("utf-8").lstrip("\ufeff").strip()
    except UnicodeDecodeError:
        raise ProfileError(["notes must be UTF-8 text"]) from None
    if not text:
        raise ProfileError(["notes file is empty"])
    if len(text) > MAX_NOTES_CHARS:
        raise ProfileError([f"notes are {len(text)} characters; the limit is {MAX_NOTES_CHARS}"])
    return text, hashlib.sha256(raw).hexdigest()


def attach_notes(profile: SystemProfile, notes: str | None) -> SystemProfile:
    """The profile with ``notes`` (from ``parse_notes``) attached, or removed if None."""
    return profile.model_copy(update={"notes": notes})


def profile_yaml(profile: SystemProfile) -> str:
    """The profile as a YAML file a person can edit and upload again
    (without the notes, which are a separate file)."""
    data = profile.model_dump(mode="json", exclude={"notes"}, exclude_none=True, exclude_defaults=True)
    return yaml.safe_dump({"version": 1, **data}, sort_keys=False, allow_unicode=True, width=100)


def _clean_strings(value):
    """Redact every string the same way alert text is redacted."""
    if isinstance(value, str):
        return sanitize_alert(value).text
    if isinstance(value, list):
        return [_clean_strings(v) for v in value]
    if isinstance(value, dict):
        return {k: _clean_strings(v) for k, v in value.items()}
    return value


def profile_for_prompt(profile: SystemProfile) -> str:
    """The profile for an LLM prompt, with sensitive values removed: compact
    JSON, then the Markdown notes (if any) as written. Sample alerts are left
    out: they are for calibration, and the draft must not be tuned to them."""
    data = profile.model_dump(exclude={"sample_alerts", "notes"}, exclude_none=True)
    for svc in data.get("services", []):
        svc.pop("evidence", None)  # queries and repo names: no help in drafting questions
    out = json.dumps(_clean_strings(data), ensure_ascii=False, separators=(",", ":"))
    if profile.notes:
        out += "\n\nNotes from the team (Markdown):\n" + sanitize_document(profile.notes, MAX_NOTES_CHARS)
    return out


def injection_warnings(profile: SystemProfile) -> list[str]:
    """Places where the profile's text reads like instructions to an AI."""
    warnings: list[str] = []

    def walk(value, path: str) -> None:
        if isinstance(value, str):
            for signal in detect_injection(value):
                warnings.append(f"{path}: {signal!r}")
        elif isinstance(value, list):
            for i, v in enumerate(value):
                walk(v, f"{path}[{i}]")
        elif isinstance(value, dict):
            for k, v in value.items():
                walk(v, f"{path}.{k}" if path else k)

    walk(profile.model_dump(exclude_none=True), "")
    return warnings
