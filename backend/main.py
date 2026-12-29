"""
backend/main.py
================
AegisFlow FastAPI application entry point.

Wires together:
- Structured JSON logging with a request id on every line (core/logging.py)
- Lifespan: startup validation, background analysis queue start/resume, shutdown
- Request-id + access-log middleware
- CORS restricted to the dashboard origin(s)
- Routers: incidents, topology, auth/admin (all require login — FR-32),
  alerts (webhooks use machine API keys) and maintenance windows
- GET /health endpoint (public: it reveals only up/down)

Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 6.6, 6.7
"""


from __future__ import annotations
from dotenv import load_dotenv
load_dotenv()
import json
import logging
import os
import re
import threading
import time
import uuid
from contextlib import asynccontextmanager
from typing import AsyncGenerator

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from core.logging import configure_logging, request_id_var
from database.neo4j_client import get_neo4j_client
from database.supabase_client import get_supabase, supabase_secret_key, supabase_url
from database.question_set_store import QuestionSetStore
from engine.question_sets import configure_active_source
from routers.admin import admin_router, auth_router, people_router
from routers.alerts import get_alert_intake as _alert_intake_dependency
from routers.alerts import get_service_map as _service_map_dependency
from routers.alerts import router as alerts_router
from routers.maintenance import router as maintenance_router
from routers.oncall import notifications_router, router as oncall_router
from routers.services import router as services_router
from routers.triage_setup import router as triage_setup_router
from routers.topology import router as topology_router
from routers.incidents import router as incidents_router
from routers.evidence import router as evidence_router
from routers.knowledge import router as knowledge_router
from routers.actions import router as actions_router
from routers.communication import router as communication_router
from routers.reports import router as reports_router
from services.actions import ActionService, run_forever as run_actions, wake as wake_actions
from services.analysis_queue import get_analysis_queue
from services.communication import CommunicationService, run_forever as run_communication, wake as wake_communication
from services.escalation import Escalator, run_forever as run_escalation, wake as wake_escalation
from services.slack import (
    SlackActions,
    SlackNotifier,
    activate as activate_slack,
    default_api as default_slack_api,
    interaction_handler as slack_interaction_handler,
    run_socket_mode,
    slack_channel,
    socket_configured,
)

configure_logging()
logger = logging.getLogger("aegisflow")

# ---------------------------------------------------------------------------
# Required environment variables
# ---------------------------------------------------------------------------

_REQUIRED_ENV_VARS = (
    "NEO4J_URI",
    "NEO4J_USER",
    "NEO4J_PASSWORD",
    "GROQ_API_KEY",
)


def _missing_env_vars() -> list[str]:
    """Names of required settings that are unset. Supabase accepts aliases
    (see database/supabase_client.py), so it is checked by resolved value."""
    missing = [v for v in _REQUIRED_ENV_VARS if not os.environ.get(v, "").strip()]
    if not supabase_url():
        missing.append("SUPABASE_URL")
    if not supabase_secret_key():
        missing.append("SUPABASE_SECRET_KEY")
    return missing


# ---------------------------------------------------------------------------
# Lifespan context manager
# ---------------------------------------------------------------------------


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    """Manage application startup and shutdown lifecycle.

    Startup:
    1. Load .env via dotenv.
    2. Validate required environment variables (Neo4j, Groq, Supabase URL + secret key).
    3. Verify Neo4j connectivity.
    4. Verify Supabase connectivity via a lightweight query.

    Shutdown:
    5. Close the Neo4j driver connection pool.

    Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6
    """
    # 1. .env is loaded at import time (top of this module).

    # 2. Validate all required env vars before touching any external service
    missing = _missing_env_vars()
    if missing:
        msg = f"Missing required env var: {', '.join(missing)}"
        logger.error(msg)
        raise RuntimeError(msg)

    # 3. Verify Neo4j connectivity — raises ConnectionError if unreachable
    try:
        get_neo4j_client().verify_connectivity()
        logger.info("Neo4j connectivity verified.")
    except ConnectionError as exc:
        logger.error("Neo4j connectivity check failed: %s", exc)
        raise

    # 4. Verify Supabase connectivity via a lightweight list query
    try:
        get_supabase().table("incidents").select("id").limit(1).execute()
        logger.info("Supabase connectivity verified.")
    except Exception as exc:
        logger.error("Supabase connectivity check failed: %s", exc)
        raise

    # 5. Resume analyses interrupted by a previous shutdown (no alert is lost)
    queue = get_analysis_queue()
    try:
        queue.recover()
    except Exception:
        logger.exception("could not resume pending analyses")

    # 6. Process alerts that were stored but never processed (no alert is lost)
    try:
        _alert_intake_dependency(get_supabase(), queue, _service_map_dependency()).recover()
    except Exception:
        logger.exception("could not recover unprocessed alerts")

    # 7. Triage uses the active question-set version (docs/tailored-triage-design.md);
    #    if it can't be read, the built-in wording is used.
    configure_active_source(lambda: QuestionSetStore(get_supabase()).active_question_set())

    # 8. Escalation (FR-21): page on-call people for serious incidents, in the
    #    background. ESCALATION_LOOP=off turns it off (e.g. a second backend).
    stop_escalation = threading.Event()

    # 9. Slack (FR-22, FR-23): pages also go to Slack. Its buttons arrive over
    #    Socket Mode; SLACK_LOOP=off stops this copy listening for them.
    #    docs/notifications.md
    slack_api = default_slack_api()
    slack_notifier = SlackNotifier(get_supabase(), slack_api, slack_channel()) if slack_api else None
    activate_slack(slack_notifier)
    if slack_notifier and socket_configured() and os.environ.get("SLACK_LOOP", "on").lower() != "off":
        actions = SlackActions(get_supabase(), slack_notifier, wake=wake_escalation)
        threading.Thread(target=run_socket_mode,
                         args=(os.environ["SLACK_APP_TOKEN"].strip(), slack_interaction_handler(actions),
                               stop_escalation),
                         name="slack", daemon=True).start()
    logger.info("Notification channels.", extra={"slack": bool(slack_notifier)})

    if os.environ.get("ESCALATION_LOOP", "on").lower() != "off":
        threading.Thread(target=run_escalation,
                         args=(lambda: Escalator(get_supabase(), slack=slack_notifier), stop_escalation),
                         name="escalation", daemon=True).start()
        logger.info("Escalation loop started.")

    # 10. Actions with approval (FR-19, FR-24): approvals that ran out, results,
    #     and the checks afterwards. ACTION_LOOP=off turns it off (a second backend).
    if os.environ.get("ACTION_LOOP", "on").lower() != "off":
        threading.Thread(target=run_actions, args=(lambda: ActionService(get_supabase()), stop_escalation),
                         name="actions", daemon=True).start()

    # 11. Reminders to tell people, and overdue action items (FR-25, FR-26).
    #     COMMUNICATION_LOOP=off turns it off (a second backend).
    if os.environ.get("COMMUNICATION_LOOP", "on").lower() != "off":
        threading.Thread(target=run_communication, args=(lambda: CommunicationService(get_supabase()), stop_escalation),
                         name="communication", daemon=True).start()

    # --- yield: application serves traffic ---
    yield
    stop_escalation.set()
    wake_escalation()
    wake_actions()
    wake_communication()
    activate_slack(None)

    # 7. Shutdown: stop the queue (unstarted jobs stay 'queued' in the DB),
    #    then close the Neo4j driver pool
    queue.shutdown()
    get_neo4j_client().close()
    logger.info("Neo4j driver closed.")


# ---------------------------------------------------------------------------
# FastAPI application
# ---------------------------------------------------------------------------

app = FastAPI(
    title="AegisFlow",
    description="Autonomous Enterprise Incident Response System",
    version="0.1.0",
    lifespan=lifespan,
)

# ---------------------------------------------------------------------------
# CORS — only the dashboard may call the API from a browser
# ---------------------------------------------------------------------------

_DEFAULT_ORIGINS = ["http://localhost:3000"]


def _cors_origins() -> list[str]:
    raw = os.environ.get("CORS_ALLOW_ORIGINS", "").strip()
    if not raw:
        return list(_DEFAULT_ORIGINS)
    try:
        origins = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        origins = [o.strip() for o in raw.split(",")]
    origins = [o.rstrip("/") for o in origins if isinstance(o, str) and o.strip()]
    if "*" in origins:
        # A wildcard would let any website call the API with a user's token.
        logger.warning("CORS_ALLOW_ORIGINS contains '*'; ignoring it")
        origins = [o for o in origins if o != "*"]
    return origins or list(_DEFAULT_ORIGINS)


app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Request-ID"],
    expose_headers=["X-Request-ID"],
    max_age=600,
)

# ---------------------------------------------------------------------------
# Request id + access log
# ---------------------------------------------------------------------------

_SAFE_REQUEST_ID = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


@app.middleware("http")
async def request_context(request: Request, call_next):
    """Give every request an id (reuse a sane incoming X-Request-ID), expose it
    in the response, and write one structured access-log line per request."""
    incoming = request.headers.get("x-request-id", "")
    request_id = incoming if _SAFE_REQUEST_ID.match(incoming) else uuid.uuid4().hex
    token = request_id_var.set(request_id)
    started = time.perf_counter()
    status_code = 500
    try:
        response = await call_next(request)
        status_code = response.status_code
        response.headers["X-Request-ID"] = request_id
        return response
    finally:
        logger.info(
            "request",
            extra={
                "method": request.method,
                "path": request.url.path,
                "status": status_code,
                "duration_ms": round((time.perf_counter() - started) * 1000, 1),
                "user_id": getattr(request.state, "user_id", None),
            },
        )
        request_id_var.reset(token)


# ---------------------------------------------------------------------------
# Routers
# ---------------------------------------------------------------------------

app.include_router(topology_router, prefix="/topology")
app.include_router(incidents_router, prefix="/incidents")
app.include_router(auth_router, prefix="/auth")
app.include_router(admin_router, prefix="/admin")
app.include_router(alerts_router, prefix="/alerts")
app.include_router(maintenance_router, prefix="/maintenance-windows")
app.include_router(services_router, prefix="/services")
app.include_router(people_router, prefix="/people")
app.include_router(triage_setup_router, prefix="/triage")
app.include_router(oncall_router)
app.include_router(evidence_router)
app.include_router(knowledge_router)
app.include_router(actions_router)
app.include_router(communication_router)
app.include_router(reports_router)
app.include_router(notifications_router, prefix="/notifications")

# ---------------------------------------------------------------------------
# Health endpoint
# ---------------------------------------------------------------------------


class HealthResponse(BaseModel):
    """Shape of the /health response."""

    neo4j: dict  # {"healthy": bool}
    supabase: dict  # {"healthy": bool}


@app.get("/health", response_model=HealthResponse)
def health_check() -> HealthResponse:
    """GET /health — Report Neo4j and Supabase connectivity status.

    Returns a JSON object with ``neo4j`` and ``supabase`` keys, each
    containing a boolean ``healthy`` field. Exceptions are caught so the
    endpoint always responds — it is a status check, not a startup gate.

    Requirements: 6.6
    """
    # Neo4j check
    neo4j_ok: bool
    try:
        get_neo4j_client().verify_connectivity()
        neo4j_ok = True
    except Exception:
        neo4j_ok = False

    # Supabase check
    supabase_ok: bool
    try:
        get_supabase().table("incidents").select("id").limit(1).execute()
        supabase_ok = True
    except Exception:
        supabase_ok = False

    return HealthResponse(
        neo4j={"healthy": neo4j_ok},
        supabase={"healthy": supabase_ok},
    )
