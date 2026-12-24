"""A small running payment-service to try AegisFlow's evidence on (local demo).

    python monitoring/fake_payment_service.py

Requests really wait for one of 20 database connections. Press Enter to release
a version that holds each connection too long: the pool fills up, requests time
out, and the metrics, logs and deploy all come from what the service did. Press
Enter again to roll back.

Metrics  http://127.0.0.1:9100/metrics, read by Prometheus (monitoring/prometheus.yml)
Logs     sent to Loki at LOKI_URL (default http://127.0.0.1:3100)
Deploys  reported to AegisFlow at AEGIS_BASE_URL (default http://127.0.0.1:8000)
         when AEGIS_API_KEY is set to a key made for any source
Actions  http://127.0.0.1:9101/actions takes AegisFlow's requests to roll back or
         restart (docs/actions.md) when ACTION_SIGNING_SECRET is set to the same
         value as in backend/.env

Needs: python -m pip install prometheus-client
"""
import hashlib
import hmac
import json
import os
import queue
import random
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from prometheus_client import Counter, Gauge, Histogram, start_http_server

SERVICE = "payment-service"
PORT = int(os.environ.get("FAKE_SERVICE_PORT", "9100"))
LOKI_URL = os.environ.get("LOKI_URL", "http://127.0.0.1:3100").rstrip("/")
AEGIS_URL = os.environ.get("AEGIS_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
API_KEY = os.environ.get("AEGIS_API_KEY", "").strip()
ACTIONS_PORT = int(os.environ.get("FAKE_SERVICE_ACTIONS_PORT", "9101"))
SECRET = os.environ.get("ACTION_SIGNING_SECRET", "").strip()

POOL_SIZE = 20
POOL_WAIT_S = 2.0
REQUESTS_PER_S = 10

#: version -> (what changed, seconds a request holds its connection)
GOOD = ("v2.4.1", "Card check happens before taking a database connection", (0.05, 0.2))
BAD = ("v2.5.0", "Card check now happens while holding the database connection", (2.0, 4.0))

requests = Counter("http_requests_total", "Requests", ["service", "code"])
duration = Histogram("http_request_duration_seconds", "Response time", ["service"],
                     buckets=(.05, .1, .15, .2, .3, .5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10))
in_use = Gauge("db_pool_connections_in_use", "Database connections in use", ["service"])
pool_max = Gauge("db_pool_connections_max", "Database connection limit", ["service"])

pool = threading.BoundedSemaphore(POOL_SIZE)
log_queue: "queue.Queue[tuple[str, str]]" = queue.Queue(maxsize=10_000)
live = GOOD
switching = threading.Lock()  # one change at a time
answered: dict[str, tuple[int, dict]] = {}  # request id -> what was answered, so nothing runs twice


def post_json(url: str, body: dict, headers: dict | None = None) -> None:
    req = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json", **(headers or {})})
    with urllib.request.urlopen(req, timeout=5):
        pass


def log(level: str, message: str) -> None:
    try:
        log_queue.put_nowait((str(time.time_ns()), f"{level} {SERVICE} {live[0]}: {message}"))
    except queue.Full:
        pass


def send_logs() -> None:
    """Send waiting lines to Loki every second. Keeps going when it's away."""
    connected = None
    while True:
        time.sleep(1)
        lines = []
        while not log_queue.empty() and len(lines) < 500:
            lines.append(list(log_queue.get_nowait()))
        if not lines:
            continue
        try:
            post_json(f"{LOKI_URL}/loki/api/v1/push",
                      {"streams": [{"stream": {"service": SERVICE}, "values": lines}]})
            ok = True
        except (urllib.error.URLError, OSError):
            ok = False
        if ok != connected:
            print(f"\n[logs: {'sent to' if ok else 'cannot reach'} Loki at {LOKI_URL}]")
            connected = ok


def handle_request() -> None:
    started = time.monotonic()
    code = "200"
    connections = pool  # a restart replaces it; give the connection back to the one it came from
    if connections.acquire(timeout=POOL_WAIT_S):
        in_use.labels(SERVICE).inc()
        try:
            time.sleep(random.uniform(*live[2]))
        finally:
            in_use.labels(SERVICE).dec()
            connections.release()
        if random.random() < 0.003:
            code = "502"
            log("WARN", "payment failed: card provider answered 502")
    else:
        code = "500"
        log("ERROR", f"payment failed: no payment-db connection free after {POOL_WAIT_S * 1000:.0f} ms "
                     f"(limit {POOL_SIZE})")
    took = time.monotonic() - started
    requests.labels(SERVICE, code).inc()
    duration.labels(SERVICE).observe(took)
    if code == "200" and took > 1:
        log("WARN", f"slow payment: {took * 1000:.0f} ms")


def traffic() -> None:
    due = time.monotonic()
    while True:
        threading.Thread(target=handle_request, daemon=True).start()
        due += 1 / REQUESTS_PER_S
        time.sleep(max(0, due - time.monotonic()))


def report_deploy(version: str, description: str) -> None:
    if not API_KEY:
        print("[deploy: not reported to AegisFlow, AEGIS_API_KEY isn't set]")
        return
    now = datetime.now(timezone.utc)
    try:
        post_json(f"{AEGIS_URL}/deployments", {
            "service_id": SERVICE, "version": version, "description": description, "environment": "production",
            "deployed_by": "fake_payment_service", "deployed_at": now.isoformat(),
            "id": f"{version}-{now:%Y%m%d%H%M%S}",
        }, {"Authorization": f"Bearer {API_KEY}"})
        print(f"[deploy: {version} reported to AegisFlow]")
    except urllib.error.HTTPError as exc:
        print(f"[deploy: AegisFlow answered HTTP {exc.code}: {exc.read(200).decode(errors='replace')}]")
    except (urllib.error.URLError, OSError) as exc:
        print(f"[deploy: AegisFlow can't be reached at {AEGIS_URL}: {exc}]")


def switch_to(version: tuple) -> None:
    global live
    live = version
    log("INFO", f"started version {live[0]}")
    report_deploy(live[0], live[1])


def restart() -> None:
    """Start again with every database connection free. The version stays, so if
    it is the bad one the trouble comes back."""
    global pool
    log("INFO", "restarting")
    pool = threading.BoundedSemaphore(POOL_SIZE)
    log("INFO", f"started version {live[0]}")


def signed_by_aegisflow(headers, body: bytes) -> bool:
    """The signature is right, and made in the last 5 minutes."""
    stamp = headers.get("X-AegisFlow-Timestamp", "")
    if not SECRET or not stamp.isdigit() or abs(time.time() - int(stamp)) > 300:
        return False
    expected = "sha256=" + hmac.new(SECRET.encode(), stamp.encode() + b"." + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers.get("X-AegisFlow-Signature", ""))


def act(asked: dict) -> tuple[int, dict]:
    """Do what AegisFlow asks, or only say what would happen for a dry run."""
    kind, dry = asked.get("action"), asked.get("dry_run") is not False
    if asked.get("service_id") != SERVICE:
        return 400, {"ok": False, "message": f"This only runs {SERVICE}"}
    if kind == "restart":
        if dry:
            return 200, {"ok": True, "from_version": live[0], "message": "Ready to restart"}
        restart()
        return 200, {"status": "done", "message": f"{SERVICE} restarted on {live[0]}"}
    if kind != "rollback":
        return 400, {"ok": False, "message": "This can only roll back or restart"}
    target = {v[0]: v for v in (GOOD, BAD)}.get(asked.get("to_version") or GOOD[0])
    if target is None:
        return 400, {"ok": False, "message": f"{asked['to_version']} isn't available any more"}
    if dry:
        return 200, {"ok": True, "from_version": live[0], "to_version": target[0],
                     "message": f"{target[0]} is available"}
    if asked.get("from_version") and asked["from_version"] != live[0]:
        return 409, {"status": "failed", "message": f"{live[0]} is running, not {asked['from_version']}"}
    switch_to(target)
    return 200, {"status": "done", "message": f"{SERVICE} now runs {target[0]}"}


class Actions(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(min(length, 10_000))
        if not signed_by_aegisflow(self.headers, body):
            return self.answer(401, {"message": "The signature is wrong: both sides need the same ACTION_SIGNING_SECRET"})
        try:
            asked = json.loads(body)
        except ValueError:
            return self.answer(400, {"message": "That isn't JSON"})
        if asked.get("dry_run") is not False:
            return self.answer(*act(asked))
        with switching:
            request_id = str(asked.get("request_id"))
            if request_id not in answered:
                answered[request_id] = act(asked)
                print(f"\n[action: {answered[request_id][1].get('message')}]")
            reply = answered[request_id]
        return self.answer(*reply)

    def answer(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args) -> None:
        pass


def main() -> None:
    pool_max.labels(SERVICE).set(POOL_SIZE)
    for code in ("500", "502"):
        requests.labels(SERVICE, code)  # so the error rate is 0, not missing, before the first failure
    start_http_server(PORT, addr="127.0.0.1")
    for target in (send_logs, traffic):
        threading.Thread(target=target, daemon=True).start()
    print(f"Metrics: http://127.0.0.1:{PORT}/metrics (Ctrl+C to stop)")
    if SECRET:
        server = ThreadingHTTPServer(("127.0.0.1", ACTIONS_PORT), Actions)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        print(f"Actions: http://127.0.0.1:{ACTIONS_PORT}/actions")
    else:
        print("Actions: off, ACTION_SIGNING_SECRET isn't set")
    try:
        while True:
            state = "BROKEN" if live is BAD else "Healthy"
            action = "roll back" if live is BAD else "release the bad version"
            before = live
            input(f"{state}, running {live[0]}. Press Enter to {action}: ")
            with switching:
                if live is before:  # AegisFlow may have changed it while this waited
                    switch_to(GOOD if live is BAD else BAD)
    except (KeyboardInterrupt, EOFError):
        print("\nStopped")


if __name__ == "__main__":
    main()
