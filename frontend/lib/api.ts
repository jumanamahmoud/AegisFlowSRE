// A small client for the AegisFlow backend. Every call sends the signed-in
// person's access token; the backend checks it and the person's role.

import type {
  Analysis,
  AuditEvent,
  Health,
  Incident,
  IncidentFilters,
  IncidentStatus,
  IntakeResult,
  ManualAlertInput,
  Me,
  Person,
  Service,
  StatusSummary,
} from "./types";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string,
  ) {
    super(detail);
    this.name = "ApiError";
  }
}

type TokenGetter = () => Promise<string | null>;

/** Turns FastAPI's error body into one readable sentence. */
export function errorDetail(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      // Validation errors: [{loc: [...,"title"], msg: "..."}]
      const parts = detail
        .map((d) => {
          if (!d || typeof d !== "object") return null;
          const loc = Array.isArray((d as { loc?: unknown }).loc) ? (d as { loc: unknown[] }).loc : [];
          const field = loc.filter((p) => p !== "body").join(".");
          const msg = String((d as { msg?: unknown }).msg ?? "is invalid");
          return field ? `${field}: ${msg}` : msg;
        })
        .filter(Boolean);
      if (parts.length) return parts.join("; ");
    }
  }
  if (status === 0) return "Can't reach the AegisFlow backend. Is it running?";
  return `Request failed (${status})`;
}

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly getToken: TokenGetter,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async request<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    if (auth) {
      const token = await this.getToken();
      if (!token) throw new ApiError(401, "You are signed out. Please sign in again.");
      headers.set("Authorization", `Bearer ${token}`);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers });
    } catch {
      throw new ApiError(0, errorDetail(null, 0));
    }

    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!response.ok) throw new ApiError(response.status, errorDetail(body, response.status));
    return body as T;
  }

  me() {
    return this.request<Me>("/auth/me");
  }

  health() {
    return this.request<Health>("/health", {}, false);
  }

  listIncidents(filters: IncidentFilters = {}) {
    const query = new URLSearchParams();
    if (filters.status) query.set("status", filters.status);
    if (filters.needs_review !== undefined) query.set("needs_review", String(filters.needs_review));
    if (filters.service_id) query.set("service_id", filters.service_id);
    if (filters.severity) query.set("severity", filters.severity);
    if (filters.assigned_to) query.set("assigned_to", filters.assigned_to);
    if (filters.opened_from) query.set("opened_from", filters.opened_from);
    if (filters.opened_to) query.set("opened_to", filters.opened_to);
    if (filters.limit) query.set("limit", String(filters.limit));
    const qs = query.toString();
    return this.request<Incident[]>(`/incidents/${qs ? `?${qs}` : ""}`);
  }

  summary() {
    return this.request<StatusSummary>("/incidents/summary");
  }

  listPeople() {
    return this.request<Person[]>("/people");
  }

  /** Set who is working on an incident; null unassigns it. */
  assign(id: string, userId: string | null) {
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}/assign`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  }

  getIncident(id: string) {
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}`);
  }

  changeStatus(id: string, status: IncidentStatus, note?: string) {
    const body: Record<string, unknown> = { status };
    if (note?.trim()) body.note = note.trim();
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}/status`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  getAnalyses(id: string) {
    return this.request<Analysis[]>(`/incidents/${encodeURIComponent(id)}/analyses`);
  }

  getTimeline(id: string) {
    return this.request<AuditEvent[]>(`/incidents/${encodeURIComponent(id)}/timeline`);
  }

  listServices() {
    return this.request<Service[]>("/services");
  }

  submitAlert(input: ManualAlertInput) {
    const body: Record<string, unknown> = {
      service_id: input.service_id.trim(),
      title: input.title.trim(),
      description: (input.description ?? "").trim(),
    };
    if (input.severity) body.severity = input.severity;
    return this.request<IntakeResult>("/alerts", { method: "POST", body: JSON.stringify(body) });
  }
}
