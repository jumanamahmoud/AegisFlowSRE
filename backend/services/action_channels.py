"""
backend/services/action_channels.py
====================================
How an approved action reaches the tool that carries it out (module 11,
FR-24). AegisFlow never restarts or rolls back anything itself and holds no
commands: it asks, and the company's own tool does it. docs/actions.md has the
exact messages.

* webhook: a signed POST to an address set up for the service. The tool answers
  "done", or "accepted" and reports the result later.
* github:  starts a workflow in the service's repository and follows the run.

Rules
-----
* Nothing is ever sent twice. If a request may have arrived but the answer was
  lost, the outcome is "unknown" and a person has to look.
* A test run changes nothing. The webhook's tool is told ``dry_run``; for GitHub
  the workflow is only looked up.
* Secrets come from backend/.env: ACTION_SIGNING_SECRET, GITHUB_ACTIONS_TOKEN.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import quote, urlsplit

import httpx

from engine.prompt_safety import sanitize_document

logger = logging.getLogger(__name__)

GITHUB_API = "https://api.github.com"
GITHUB_VERSION = "2026-03-10"
MIN_SECRET = 16
REPO = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
WORKFLOW = re.compile(r"^[A-Za-z0-9_.-]{1,100}\.ya?ml$")
REF = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$")


@dataclass
class TestResult:
    __test__ = False  # not a pytest class

    ok: bool
    message: str
    from_version: str | None = None
    to_version: str | None = None


@dataclass
class RunResult:
    #: succeeded, failed, unknown, or running (the result comes later).
    status: str
    message: str
    run_id: str | None = None
    run_url: str | None = None


def _clean(text, limit: int = 300) -> str:
    """What a tool answered: shown to people, so cleaned like a log line."""
    return " ".join(sanitize_document(str(text or ""), limit).split())


def _is_local(host: str) -> bool:
    if host == "localhost" or host.endswith((".localhost", ".internal", ".local")) or "." not in host and ":" not in host:
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or address.is_private


def target_problem(channel: str, target: dict) -> str | None:
    """What is wrong with where an action is sent, or None."""
    if channel == "github":
        if not REPO.match(target.get("repo") or ""):
            return "Give the repository as owner/name"
        if not WORKFLOW.match(target.get("workflow") or ""):
            return "Give the workflow's file name, such as rollback.yml"
        if not REF.match(target.get("ref") or ""):
            return "Give the branch the workflow runs from, such as main"
        return None
    try:
        url = urlsplit(target.get("url") or "")
        host = url.hostname or ""
        url.port  # noqa: B018  raises for a port that isn't a number
    except ValueError:
        return "That isn't a web address"
    if url.scheme not in ("http", "https") or not host:
        return "The address must start with http:// or https://"
    if url.username or url.password:
        return "Don't put a name or password in the address: requests are signed instead"
    if url.scheme == "http" and not _is_local(host):
        return "Use https:// for an address outside your own network"
    return None


def sign(secret: str, timestamp: str, body: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()


class Channels:
    """Every outside call goes through ``http_client``, so tests never touch the network."""

    def __init__(self, http_client: Callable[[], httpx.Client] | None = None, signing_secret: str | None = None,
                 github_token: str | None = None, clock: Callable[[], float] = time.time) -> None:
        # No redirects: an approved action goes to the address that was set up, nowhere else.
        self._http = http_client or (lambda: httpx.Client(timeout=httpx.Timeout(30, connect=5), follow_redirects=False))
        self._secret = (os.environ.get("ACTION_SIGNING_SECRET", "") if signing_secret is None else signing_secret).strip()
        self._token = (os.environ.get("GITHUB_ACTIONS_TOKEN", "") if github_token is None else github_token).strip()
        self._clock = clock

    def not_ready(self, channel: str) -> str | None:
        """Why this way of sending can't be used yet, or None."""
        if channel == "github":
            return None if self._token else "GITHUB_ACTIONS_TOKEN isn't set in backend/.env"
        if not self._secret:
            return "ACTION_SIGNING_SECRET isn't set in backend/.env"
        if len(self._secret) < MIN_SECRET:
            return f"ACTION_SIGNING_SECRET in backend/.env needs at least {MIN_SECRET} characters"
        return None

    # --- test run: nothing changes -----------------------------------------------------
    def test(self, action: dict, payload: dict) -> TestResult:
        problem = self.not_ready(action["channel"]) or target_problem(action["channel"], action["target"])
        if problem:
            return TestResult(False, problem)
        try:
            return self._github_test(action) if action["channel"] == "github" else self._webhook_test(action, payload)
        except httpx.TimeoutException:
            return TestResult(False, f"{self._name(action)} didn't answer in time")
        except httpx.HTTPError as exc:
            logger.info("action test: no answer", extra={"error_type": type(exc).__name__})
            return TestResult(False, f"{self._name(action)} can't be reached")

    # --- the real thing ------------------------------------------------------------------
    def run(self, action: dict, payload: dict) -> RunResult:
        problem = self.not_ready(action["channel"]) or target_problem(action["channel"], action["target"])
        if problem:
            return RunResult("failed", f"Nothing was sent. {problem}")
        name = self._name(action)
        try:
            return self._github_run(action, payload) if action["channel"] == "github" else self._webhook_run(action, payload)
        except (httpx.ConnectError, httpx.ConnectTimeout):
            return RunResult("failed", f"Nothing was sent: {name} can't be reached")
        except httpx.HTTPError as exc:
            logger.warning("action: the answer was lost", extra={"error_type": type(exc).__name__})
            return RunResult("unknown", f"The request was sent, but no answer came back from {name}. "
                                        "It may or may not have happened: check the service")

    @staticmethod
    def _name(action: dict) -> str:
        return "GitHub" if action["channel"] == "github" else (urlsplit(action["target"]["url"]).netloc or "the tool")

    # --- webhook ---------------------------------------------------------------------------
    def _post(self, action: dict, payload: dict, dry_run: bool) -> tuple[httpx.Response, dict]:
        body = json.dumps({**payload, "dry_run": dry_run}, ensure_ascii=False).encode()
        stamp = str(int(self._clock()))
        with self._http() as client:
            answer = client.post(action["target"]["url"], content=body, headers={
                "Content-Type": "application/json", "User-Agent": "AegisFlow",
                "X-AegisFlow-Request": payload["request_id"], "X-AegisFlow-Timestamp": stamp,
                "X-AegisFlow-Signature": sign(self._secret, stamp, body)})
        try:
            data = answer.json()
        except ValueError:
            data = None
        return answer, data if isinstance(data, dict) else {}

    @staticmethod
    def _refused(answer: httpx.Response, data: dict) -> str:
        if answer.status_code in (401, 403) and not data.get("message"):
            return "The tool refused the signature: both sides need the same ACTION_SIGNING_SECRET"
        return _clean(data.get("message")) or f"The tool answered HTTP {answer.status_code}"

    def _webhook_test(self, action: dict, payload: dict) -> TestResult:
        answer, data = self._post(action, payload, dry_run=True)
        if not answer.is_success or data.get("ok") is False:
            return TestResult(False, self._refused(answer, data))
        if data.get("ok") is not True:
            return TestResult(False, 'The tool answered, but not with "ok", so it may not understand test runs')
        return TestResult(True, _clean(data.get("message")) or "The tool says it can do this",
                          _clean(data.get("from_version"), 100) or None, _clean(data.get("to_version"), 100) or None)

    def _webhook_run(self, action: dict, payload: dict) -> RunResult:
        answer, data = self._post(action, payload, dry_run=False)
        if answer.status_code >= 500 and not data:  # e.g. a gateway gave up waiting: the tool may still be working
            return RunResult("unknown", f"The tool answered HTTP {answer.status_code}. "
                                        "It may or may not have happened: check the service")
        if not answer.is_success:
            return RunResult("failed", self._refused(answer, data))
        said = _clean(data.get("message"))
        if data.get("status") == "done":
            return RunResult("succeeded", said or "The tool says it is done")
        if data.get("status") == "failed":
            return RunResult("failed", said or "The tool says it failed")
        if data.get("status") == "accepted":
            url = data.get("url") if str(data.get("url") or "").startswith(("http://", "https://")) else None
            return RunResult("running", said or "The tool has started", run_url=url)
        return RunResult("unknown", "The tool answered, but didn't say whether it was done. Check the service")

    # --- GitHub Actions ----------------------------------------------------------------------
    def _github(self, method: str, path: str, **kwargs) -> httpx.Response:
        with self._http() as client:
            return client.request(method, f"{GITHUB_API}{path}", headers={
                "Accept": "application/vnd.github+json", "Authorization": f"Bearer {self._token}",
                "X-GitHub-Api-Version": GITHUB_VERSION, "User-Agent": "AegisFlow"}, **kwargs)

    @staticmethod
    def _github_problem(answer: httpx.Response, target: dict) -> str:
        if answer.status_code == 401:
            return "GitHub refused GITHUB_ACTIONS_TOKEN: it may have expired"
        if answer.status_code == 403:
            return f"GITHUB_ACTIONS_TOKEN isn't allowed to run workflows in {target['repo']}"
        if answer.status_code == 404:
            return f"GitHub can't find {target['workflow']} in {target['repo']}, or the token can't see it"
        try:
            said = _clean(answer.json().get("message"))
        except (ValueError, AttributeError):
            said = ""
        return f"GitHub answered HTTP {answer.status_code}" + (f": {said}" if said else "")

    @staticmethod
    def _workflow_path(target: dict) -> str:
        return f"/repos/{target['repo']}/actions/workflows/{quote(target['workflow'])}"

    def _github_test(self, action: dict) -> TestResult:
        target = action["target"]
        answer = self._github("GET", self._workflow_path(target))
        if answer.status_code != 200:
            return TestResult(False, self._github_problem(answer, target))
        if answer.json().get("state") != "active":
            return TestResult(False, f"{target['workflow']} is switched off in {target['repo']}")
        return TestResult(True, f"GitHub has {target['workflow']} in {target['repo']}, ready to start from {target['ref']}")

    def _github_run(self, action: dict, payload: dict) -> RunResult:
        target = action["target"]
        answer = self._github("POST", f"{self._workflow_path(target)}/dispatches", json={
            "ref": target["ref"], "return_run_details": True,
            "inputs": {"action": payload["action"], "service": payload["service_id"],
                       "version": payload.get("to_version") or "", "request_id": payload["request_id"]}})
        if answer.status_code >= 500:
            return RunResult("unknown", f"GitHub answered HTTP {answer.status_code}. The workflow may or may not have "
                                        "started: check the repository's Actions page")
        if not answer.is_success:
            return RunResult("failed", self._github_problem(answer, target))
        try:
            run = answer.json() if answer.content else {}
        except ValueError:
            run = {}
        url = run.get("html_url") or f"https://github.com/{target['repo']}/actions/workflows/{target['workflow']}"
        return RunResult("running", f"GitHub started {target['workflow']}",
                         str(run["workflow_run_id"]) if run.get("workflow_run_id") else None, url)

    def follow(self, request: dict) -> RunResult | None:
        """How a started GitHub run went, or None while it's still going or can't be read."""
        if request["channel"] != "github" or not request.get("run_id"):
            return None
        try:
            answer = self._github("GET", f"/repos/{request['target']['repo']}/actions/runs/{request['run_id']}")
            run = answer.json() if answer.status_code == 200 else {}
        except (httpx.HTTPError, ValueError):
            return None  # asked again on the next pass, until the deadline
        if run.get("status") != "completed":
            return None
        if run.get("conclusion") == "success":
            return RunResult("succeeded", "The GitHub workflow finished")
        return RunResult("failed", f"The GitHub workflow ended with: {_clean(run.get('conclusion'), 50) or 'no result'}. "
                                   "It may have done part of its work")
