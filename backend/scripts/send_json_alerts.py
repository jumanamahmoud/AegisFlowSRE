"""
backend/scripts/send_json_alerts.py
====================================
Live check of single JSON alerts: the format most monitoring tools and scripts
send, one alert per body with no "alerts" list:

    {"alertname": "...", "status": "firing", "startsAt": "...",
     "labels": {"service": "...", "severity": "...", ...},
     "annotations": {"summary": "...", "runbook_url": "..."}}

It posts every file in samples/webhooks/single/ to a running backend, then
checks the behaviour around them:

  1. each alert is accepted and opens (or joins) an incident;
  2. sending the first one again is a repeat ("deduplicated"), same incident;
  3. sending it with "status": "resolved" resolves it on that incident;
  4. a body with neither an "alerts" list nor "labels" is rejected (422).

Each run adds a ``test_run`` label, so this run's alerts are never taken for
repeats of an earlier run's. The alerts open real incidents (and their triage
runs), so they show up on the Alerts & tickets page.

Usage (from backend/, with the server running):
    python -m scripts.create_api_key local-test   # prints the $env:AEGIS_API_KEY line to paste
    python -m scripts.send_json_alerts [--base-url http://localhost:8000] [--source alertmanager]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import uuid
from pathlib import Path

import httpx

SAMPLES = Path(__file__).resolve().parent.parent / "samples" / "webhooks" / "single"


def load_samples(run: str) -> list[tuple[str, dict]]:
    """Every sample, tagged with this run's id."""
    out = []
    for path in sorted(SAMPLES.glob("*.json")):
        body = json.loads(path.read_text(encoding="utf-8"))
        body["labels"] = {**body["labels"], "test_run": run}
        out.append((path.stem, body))
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base-url", default=os.environ.get("AEGIS_BASE_URL", "http://localhost:8000"))
    parser.add_argument("--source", default="alertmanager", choices=("alertmanager", "grafana"),
                        help="the webhook to post to (both accept single alerts)")
    args = parser.parse_args()
    key = os.environ.get("AEGIS_API_KEY", "").strip()
    if not key.startswith("afk_"):
        print("AEGIS_API_KEY is not set to a real key. Create one with:\n"
              "    python -m scripts.create_api_key local-test\n"
              "then paste the $env:AEGIS_API_KEY line it prints.", file=sys.stderr)
        return 2

    run = uuid.uuid4().hex[:8]
    url = f"/alerts/webhooks/{args.source}"
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    samples = load_samples(run)
    if not samples:
        print(f"No samples in {SAMPLES}", file=sys.stderr)
        return 2
    checks: list[tuple[str, bool]] = []

    with httpx.Client(base_url=args.base_url, timeout=30) as client:
        try:
            client.get("/health")
        except httpx.ConnectError:
            print(f"Cannot reach the backend at {args.base_url}. Start it first:\n"
                  "    cd backend\n    uvicorn main:app --port 8000", file=sys.stderr)
            return 2

        def post(body) -> httpx.Response:
            resp = client.post(url, content=json.dumps(body).encode(), headers=headers)
            if resp.status_code == 401:
                print("The backend rejected AEGIS_API_KEY (unknown or revoked key). "
                      "Create a new one with: python -m scripts.create_api_key local-test", file=sys.stderr)
                sys.exit(1)
            return resp

        print(f"run {run} -> {args.base_url}{url}\n")
        print(f"{'alert':28} {'service':20} {'tool severity':14} {'result':13} incident")
        first_incident = None
        for name, body in samples:
            resp = post(body)
            if resp.status_code != 202:
                print(f"{name:28} HTTP {resp.status_code}: {resp.text[:200]}")
                checks.append((f"{name} accepted", False))
                continue
            r = resp.json()["results"][0]
            ok = r["disposition"] in ("created", "grouped", "deduplicated") and bool(r["incident_id"])
            checks.append((f"{name} opened or joined an incident", ok))
            first_incident = first_incident or r["incident_id"]
            print(f"{name:28} {r['service_id']:20} {body['labels'].get('severity', '-'):14} "
                  f"{r['disposition']:13} {r['incident_id']}")

        name, body = samples[0]
        print(f"\nThe same alert again ({name}):")
        r = post(body).json()["results"][0]
        print(f"  {r['disposition']} -> {r['incident_id']}")
        checks.append(("a repeat joins the same incident",
                       r["disposition"] == "deduplicated" and r["incident_id"] == first_incident))

        print(f"Now resolved ({name}):")
        r = post({**body, "status": "resolved"}).json()["results"][0]
        print(f"  {r['disposition']} -> {r['incident_id']}")
        checks.append(("'resolved' is recorded on the same incident",
                       r["disposition"] == "resolved" and r["incident_id"] == first_incident))

        print("A body with no labels:")
        resp = post({"alertname": "NoLabels", "annotations": {"summary": "missing labels"}})
        print(f"  HTTP {resp.status_code}: {resp.json().get('detail')}")
        checks.append(("a body with no labels is rejected", resp.status_code == 422))

    print()
    for label, ok in checks:
        print(f"  {'ok  ' if ok else 'FAIL'}  {label}")
    passed = all(ok for _, ok in checks)
    print(f"\n{'PASS' if passed else 'FAIL'}: open http://localhost:3000/alerts?type=alert to see them "
          f"(their labels include test_run={run})")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
