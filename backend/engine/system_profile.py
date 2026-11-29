"""
backend/engine/system_profile.py
=================================
The system profile an administrator uploads to tailor triage
(docs/tailored-triage-design.md, section 6).

A short, curated YAML or JSON file: the services, what they do, how they
depend on each other, how they fail and what matters to the business. It is
parsed **deterministically** against a strict schema:

* at most ``MAX_PROFILE_BYTES``
* unknown keys are rejected everywhere, so a typo can't be silently ignored
* every text field and list has a maximum size

The free text inside is untrusted data. It never reaches thresholds, roles,
approvals or actions (the schema has no fields for them), and it is redacted
like alert text before any AI sees it (``profile_for_prompt``).
"""

from __future__ import annotations

import hashlib
import json
from typing import Annotated, Literal, Optional

import yaml
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from engine.prompt_safety import detect_injection, sanitize_alert
from engine.question_sets import CATEGORY_IDS

MAX_PROFILE_BYTES = 64 * 1024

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


class ProfileService(_Strict):
    id: ServiceId
    name: Optional[ShortText] = None
    tier: Optional[Literal["critical", "standard", "low"]] = None
    purpose: Optional[LongText] = None
    depends_on: list[ProfileDependency] = Field(default_factory=list, max_length=50)
    known_failure_modes: list[ShortText] = Field(default_factory=list, max_length=20)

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

    @model_validator(mode="after")
    def _unique_services(self) -> "SystemProfile":
        seen: set[str] = set()
        for s in self.services:
            if s.id in seen:
                raise ValueError(f"service {s.id} is listed twice")
            seen.add(s.id)
        return self

    def known_ids(self) -> set[str]:
        """Every service and external-system id the profile mentions."""
        ids = {s.id for s in self.services}
        for s in self.services:
            ids.update(d.target for d in s.depends_on)
        return ids

    def summary(self) -> dict:
        return {
            "system": self.system.name,
            "services": len(self.services),
            "dependencies": sum(len(s.depends_on) for s in self.services),
            "sample_alerts": len(self.sample_alerts),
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
    JSON is tried first, then YAML (JSON is valid YAML anyway).
    """
    raw = content.encode("utf-8") if isinstance(content, str) else content
    if len(raw) > MAX_PROFILE_BYTES:
        raise ProfileError([f"file is {len(raw)} bytes; the limit is {MAX_PROFILE_BYTES} (keep the profile short)"])
    if not raw.strip():
        raise ProfileError(["file is empty"])
    sha256 = hashlib.sha256(raw).hexdigest()
    text = raw.decode("utf-8", errors="strict") if raw else ""

    name = (filename or "").lower()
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
    try:
        return SystemProfile.model_validate(data), sha256
    except ValidationError as exc:
        raise ProfileError(_format_errors(exc)) from None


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
    """The profile as compact JSON for an LLM prompt, with sensitive values
    removed. Sample alerts are left out: they are for calibration, and the
    draft must not be tuned to them."""
    data = profile.model_dump(exclude={"sample_alerts"}, exclude_none=True)
    return json.dumps(_clean_strings(data), ensure_ascii=False, separators=(",", ":"))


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
