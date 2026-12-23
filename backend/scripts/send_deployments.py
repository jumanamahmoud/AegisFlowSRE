"""
backend/scripts/send_deployments.py
====================================
Send example deploys to AegisFlow (module 9), the way a deploy script or CI
job would, so the next incidents have deploys to cite.

    python -m scripts.create_api_key ci-deploys   # a key for any source; prints the $env:AEGIS_API_KEY line
    python -m scripts.send_deployments [--base-url http://localhost:8000] [--minutes-ago 20]
    python -m scripts.send_deployments --service payment-service --version v2.4.1 --description "Bump pool size"

Without --service it sends one deploy to each of payment-service,
checkout-service and order-service, a few minutes apart, ending
--minutes-ago minutes ago. Each deploy has its own id, so running the
script again doesn't store the same deploy twice.
"""

from __future__ import annotations

import argparse
import os
import secrets
import sys
from datetime import datetime, timedelta, timezone

import httpx

EXAMPLES = (
    ("payment-service", "v2.4.1", "Raise the payment-db connection pool from 50 to 80"),
    ("checkout-service", "v1.18.0", "New basket summary"),
    ("order-service", "v3.2.7", "Retry confirmations on queue timeouts"),
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base-url", default=os.environ.get("AEGIS_BASE_URL", "http://localhost:8000"))
    parser.add_argument("--service", help="send one deploy to this service")
    parser.add_argument("--version", default=None)
    parser.add_argument("--description", default=None)
    parser.add_argument("--minutes-ago", type=float, default=20.0, help="when the (last) deploy went live")
    args = parser.parse_args()

    key = os.environ.get("AEGIS_API_KEY", "").strip()
    if not key.startswith("afk_"):
        print("AEGIS_API_KEY is not set to a real key. Create one for any source with:\n"
              "    python -m scripts.create_api_key ci-deploys", file=sys.stderr)
        return 2

    now = datetime.now(timezone.utc)
    if args.service:
        plan = [(args.service, args.version or f"v{now:%Y.%m%d.%H%M}", args.description)]
    else:
        plan = list(EXAMPLES)
    failures = 0
    with httpx.Client(base_url=args.base_url, timeout=10, headers={"Authorization": f"Bearer {key}"}) as client:
        for i, (service, version, description) in enumerate(reversed(plan)):
            deployed_at = now - timedelta(minutes=args.minutes_ago + 7 * i)
            body = {
                "service_id": service, "version": version, "description": description,
                "commit": secrets.token_hex(20), "environment": "production", "deployed_by": "send_deployments",
                "deployed_at": deployed_at.isoformat(), "id": f"demo-{service}-{version}",
            }
            resp = client.post("/deployments", json=body)
            ok = resp.status_code in (200, 201)
            failures += not ok
            note = "already stored" if resp.status_code == 200 else ("stored" if ok else resp.text[:200])
            print(f"{service} {version} at {deployed_at:%H:%M} UTC: HTTP {resp.status_code}, {note}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
