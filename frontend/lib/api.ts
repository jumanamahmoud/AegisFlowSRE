// A small client for the AegisFlow backend. Every call sends the signed-in
// person's access token; the backend checks it and the person's role.

import type {
  AnalysisFeedback,
  FeedbackSummary,
  CheckOptions,
  IncidentKnowledge,
  Report,
  ReportPeriod,
  Runbook,
  ActionRequest,
  ActionSettings,
  ActionTestRun,
  IncidentActions,
  RunbookInput,
  RunbookVersion,
  ServiceAction,
  ServiceActionSetup,
  Verdict,
  Deployment,
  EvidenceSourcesSetup,
  IncidentEvidence,
  AdminChange,
  HistoryArea,
  HistoryEntry,
  AlertRecord,
  IntakeCounts,
  AlertOverride,
  AlertSourceName,
  ApiKey,
  ApiKeyCreated,
  Analysis,
  AuditEvent,
  Category,
  DraftResult,
  Health,
  Incident,
  IncidentFilters,
  IncidentStatus,
  IntakeResult,
  InviteDelivery,
  InviteInput,
  InviteResult,
  MaintenanceWindow,
  MaintenanceWindowInput,
  ManualAlertInput,
  Cover,
  EscalationPolicy,
  IncidentPaging,
  MapChanges,
  Me,
  Channels,
  MyOncall,
  NotificationList,
  OncallPerson,
  PolicyInput,
  Schedule,
  ScheduleInput,
  Person,
  ProfileCheck,
  ProfileDetail,
  ProfileInput,
  ProfileRow,
  ProfileTestAlerts,
  ProfileUploadResult,
  QuestionSetDetail,
  QuestionSetInput,
  QuestionSetList,
  QuestionSetSummary,
  Role,
  Service,
  ServiceDetail,
  ServiceFactsInput,
  ServiceLink,
  Severity,
  StatusSummary,
  UserAccount,
  ActionItem,
  Communication,
  IncidentUpdate,
  ListedActionItem,
  Postmortem,
  PostmortemSections,
  StatusPageData,
  UpdateState,
} from "./types";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string,
    /** Every separate problem, when the backend lists them (e.g. an invalid profile). */
    public readonly errors: string[] = [],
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
    // Triage setup: {message, errors: [...]}
    if (detail && typeof detail === "object" && typeof (detail as { message?: unknown }).message === "string") {
      return (detail as { message: string }).message;
    }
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

/** The separate problems in {detail: {message, errors}}, if any. */
export function errorList(body: unknown): string[] {
  const detail = body && typeof body === "object" ? (body as { detail?: unknown }).detail : null;
  const errors = detail && typeof detail === "object" ? (detail as { errors?: unknown }).errors : null;
  return Array.isArray(errors) ? errors.map(String) : [];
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
    if (!response.ok) throw new ApiError(response.status, errorDetail(body, response.status), errorList(body));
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
    if (filters.origin) query.set("origin", filters.origin);
    if (filters.with_intake) query.set("with_intake", "true");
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

  /** The responder working on an incident gives it to another responder. */
  handOver(id: string, userId: string) {
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}/hand-over`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  }

  getIncident(id: string) {
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}`);
  }

  /** Closing needs a published postmortem (FR-26). */
  changeStatus(
    id: string,
    status: IncidentStatus,
    note?: string,
  ) {
    const body: Record<string, unknown> = { status };
    if (note?.trim()) body.note = note.trim();
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}/status`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  /** Write or correct what caused the incident and what fixed it, without changing its status. */
  recordResolution(id: string, resolution: { root_cause: string; fix: string }) {
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}/resolution`, {
      method: "PUT",
      body: JSON.stringify(resolution),
    });
  }

  // --- knowledge (FR-11, FR-12, FR-28) ---

  /** Runbooks that fit the incident and past incidents like it, best first. */
  incidentKnowledge(id: string) {
    return this.request<IncidentKnowledge>(`/incidents/${encodeURIComponent(id)}/knowledge`);
  }

  listRunbooks(archived = false) {
    return this.request<Runbook[]>(`/runbooks${archived ? "?archived=true" : ""}`);
  }

  getRunbook(id: string) {
    return this.request<Runbook>(`/runbooks/${encodeURIComponent(id)}`);
  }

  /** Write a runbook, or change one when `id` is given. `version` is the one that was
   * edited: the save is refused if someone else has changed it since. */
  saveRunbook(input: RunbookInput, id?: string, version?: number) {
    return this.request<Runbook>(id ? `/runbooks/${encodeURIComponent(id)}` : "/runbooks", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(id ? { ...input, version } : input),
    });
  }

  runbookCheckOptions() {
    return this.request<CheckOptions>("/runbooks/check-options");
  }

  /** What it said before each edit, newest first. */
  runbookVersions(id: string) {
    return this.request<RunbookVersion[]>(`/runbooks/${encodeURIComponent(id)}/versions`);
  }

  /** The exact text the AI is given of it. */
  runbookAiView(id: string) {
    return this.request<{ text: string }>(`/runbooks/${encodeURIComponent(id)}/ai-view`);
  }

  /** Answer the checks of the runbooks that fit the incident, from live data now. */
  checkRunbooks(incidentId: string) {
    return this.request<Record<"yes" | "no" | "unknown", number>>(
      `/incidents/${encodeURIComponent(incidentId)}/runbook-checks`,
      { method: "POST" },
    );
  }

  /** Someone followed the steps and they worked. */
  markRunbookTested(id: string) {
    return this.request<Runbook>(`/runbooks/${encodeURIComponent(id)}/tested`, { method: "POST" });
  }

  archiveRunbook(id: string, archive: boolean) {
    return this.request<Runbook>(`/runbooks/${encodeURIComponent(id)}/${archive ? "archive" : "restore"}`, {
      method: "POST",
    });
  }

  incidentFeedback(id: string) {
    return this.request<AnalysisFeedback[]>(`/incidents/${encodeURIComponent(id)}/feedback`);
  }

  giveFeedback(incidentId: string, analysisId: string, verdict: Verdict, comment?: string) {
    return this.request<AnalysisFeedback>(
      `/incidents/${encodeURIComponent(incidentId)}/analyses/${encodeURIComponent(analysisId)}/feedback`,
      { method: "PUT", body: JSON.stringify({ verdict, comment: comment?.trim() || null }) },
    );
  }

  feedbackSummary(days = 90) {
    return this.request<FeedbackSummary>(`/admin/ai-feedback?days=${days}`);
  }

  /** Mark an unsure triage as checked, without changing it (FR-14). */
  completeReview(id: string, note?: string) {
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}/review`, {
      method: "POST",
      body: JSON.stringify(note?.trim() ? { note: note.trim() } : {}),
    });
  }

  /** Set the category and/or severity by hand (FR-44); also completes a pending review. */
  correctTriage(
    id: string,
    change: {
      incident_category?: Category;
      severity?: Severity;
      note?: string;
    },
  ) {
    const body: Record<string, unknown> = {};
    if (change.incident_category) body.incident_category = change.incident_category;
    if (change.severity) body.severity = change.severity;
    if (change.note?.trim()) body.note = change.note.trim();
    return this.request<Incident>(`/incidents/${encodeURIComponent(id)}/triage`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  /** Run the analysis again with the AI, even for a low-risk alert (FR-45). */
  requestAiAnalysis(id: string) {
    return this.request<{ incident_id: string; analysis_status: string }>(
      `/incidents/${encodeURIComponent(id)}/ai-analysis`,
      { method: "POST" },
    );
  }

  /** Evidence gathered for the incident, newest first (FR-10). */
  getEvidence(id: string) {
    return this.request<IncidentEvidence[]>(`/incidents/${encodeURIComponent(id)}/evidence`);
  }

  /** Gather deploys, metrics and logs again now (responders). */
  gatherEvidence(id: string) {
    return this.request<IncidentEvidence>(`/incidents/${encodeURIComponent(id)}/evidence`, { method: "POST" });
  }

  listDeployments(serviceId?: string, limit = 50) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (serviceId) qs.set("service_id", serviceId);
    return this.request<Deployment[]>(`/deployments?${qs.toString()}`);
  }

  // --- reports (docs/reports.md) ---

  report(period: ReportPeriod, timeZone: string | null) {
    const params = new URLSearchParams(Object.entries(period).map(([k, v]) => [k, String(v)]));
    if (timeZone) params.set("time_zone", timeZone);
    return this.request<Report>(`/reports?${params}`);
  }

  leaveOutOfReports(id: string, leftOut: boolean) {
    return this.request<{ left_out: boolean }>(`/incidents/${encodeURIComponent(id)}/left-out-of-reports`, {
      method: "PUT",
      body: JSON.stringify({ left_out: leftOut }),
    });
  }

  // --- status updates, postmortems and action items (docs/communication.md) ---

  statusPage() {
    return this.request<StatusPageData>("/status-page");
  }

  incidentCommunication(id: string) {
    return this.request<Communication>(`/incidents/${encodeURIComponent(id)}/communication`);
  }

  /** An AI draft. Publishes nothing. `ai` is false when it is a standard sentence. */
  draftUpdate(id: string, input: { state: UpdateState; service_ids: string[] }) {
    return this.request<{ text: string; ai: boolean }>(`/incidents/${encodeURIComponent(id)}/updates/draft`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  publishUpdate(id: string, input: { state: UpdateState; service_ids: string[]; body: string; ai_drafted: boolean }) {
    return this.request<IncidentUpdate>(`/incidents/${encodeURIComponent(id)}/updates`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /** `version`: the one it replaces, 0 when there is none yet. */
  draftPostmortem(id: string, version: number) {
    return this.request<Postmortem>(`/incidents/${encodeURIComponent(id)}/postmortem/draft`, {
      method: "POST",
      body: JSON.stringify({ version }),
    });
  }

  savePostmortem(id: string, sections: PostmortemSections, version: number) {
    return this.request<Postmortem>(`/incidents/${encodeURIComponent(id)}/postmortem`, {
      method: "PUT",
      body: JSON.stringify({ ...sections, version }),
    });
  }

  publishPostmortem(id: string, version: number) {
    return this.request<Postmortem>(`/incidents/${encodeURIComponent(id)}/postmortem/publish`, {
      method: "POST",
      body: JSON.stringify({ version }),
    });
  }

  listActionItems() {
    return this.request<ListedActionItem[]>("/action-items");
  }

  addActionItem(incidentId: string, input: { title: string; owner_id: string; due_on: string }) {
    return this.request<ActionItem>(`/incidents/${encodeURIComponent(incidentId)}/action-items`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  changeActionItem(id: string, changes: Partial<Pick<ActionItem, "title" | "owner_id" | "due_on" | "status">>) {
    return this.request<ActionItem>(`/action-items/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(changes),
    });
  }

  removeActionItem(id: string) {
    return this.request<void>(`/action-items/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // --- actions with approval (docs/actions.md) ---

  incidentActions(id: string) {
    return this.request<IncidentActions>(`/incidents/${encodeURIComponent(id)}/actions`);
  }

  /** Says what would happen; changes nothing. */
  testAction(incidentId: string, actionId: string, toVersion: string | null) {
    return this.request<ActionTestRun>(
      `/incidents/${encodeURIComponent(incidentId)}/actions/${encodeURIComponent(actionId)}/test`,
      { method: "POST", body: JSON.stringify({ to_version: toVersion }) },
    );
  }

  requestAction(
    incidentId: string,
    input: { action_id: string; reason: string; from_version: string | null; to_version: string | null },
  ) {
    return this.request<ActionRequest>(`/incidents/${encodeURIComponent(incidentId)}/action-requests`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  decideAction(requestId: string, decision: "approve" | "reject" | "cancel", note?: string) {
    return this.request<ActionRequest>(`/action-requests/${encodeURIComponent(requestId)}/${decision}`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {}),
    });
  }

  serviceActions() {
    return this.request<ServiceActionSetup>("/service-actions");
  }

  createServiceAction(input: ActionSettings & Pick<ServiceAction, "service_id" | "kind">) {
    return this.request<ServiceAction>("/service-actions", { method: "POST", body: JSON.stringify(input) });
  }

  updateServiceAction(id: string, input: ActionSettings) {
    return this.request<ServiceAction>(`/service-actions/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  testServiceAction(id: string) {
    return this.request<ActionTestRun>(`/service-actions/${encodeURIComponent(id)}/test`, { method: "POST" });
  }

  evidenceSources() {
    return this.request<EvidenceSourcesSetup>("/admin/evidence-sources");
  }

  testEvidenceSource(source: "metrics" | "logs") {
    return this.request<{ ok: boolean; detail: string }>(`/admin/evidence-sources/${source}/test`, { method: "POST" });
  }

  getAnalyses(id: string) {
    return this.request<Analysis[]>(`/incidents/${encodeURIComponent(id)}/analyses`);
  }

  getTimeline(id: string) {
    return this.request<AuditEvent[]>(`/incidents/${encodeURIComponent(id)}/timeline`);
  }

  // --- maintenance windows (FR-4, FR-46) ---

  /** Current and upcoming windows that haven't been cancelled, plus (with `pastDays`) recently ended ones. */
  listMaintenanceWindows(pastDays = 0) {
    return this.request<MaintenanceWindow[]>(`/maintenance-windows${pastDays ? `?past_days=${pastDays}` : ""}`);
  }

  createMaintenanceWindow(input: MaintenanceWindowInput) {
    const body: Record<string, unknown> = { service_id: input.service_id, ends_at: input.ends_at };
    if (input.starts_at) body.starts_at = input.starts_at;
    if (input.reason?.trim()) body.reason = input.reason.trim();
    return this.request<MaintenanceWindow>("/maintenance-windows", { method: "POST", body: JSON.stringify(body) });
  }

  /** Cancel an upcoming window, or end an active one now. */
  cancelMaintenanceWindow(id: string) {
    return this.request<MaintenanceWindow>(`/maintenance-windows/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    });
  }

  // --- administration (FR-47) ---

  listUsers() {
    return this.request<UserAccount[]>("/admin/users");
  }

  /** Change your own name. */
  updateMe(
    changes: string | { display_name?: string; time_zone?: string; status_emails?: boolean },
  ) {
    const body = typeof changes === "string" ? { display_name: changes } : changes;
    return this.request<Me>("/auth/me", { method: "PUT", body: JSON.stringify(body) });
  }

  /** Look for a Slack member with my email (409 when Slack isn't set up or none has it). */
  findMeInSlack() {
    return this.request<Me & { messaged: boolean }>("/auth/me/slack", { method: "POST" });
  }

  channels() {
    return this.request<Channels>("/oncall/channels");
  }

  slackTest() {
    return this.request<{ detail: string }>("/oncall/channels/slack-test", { method: "POST" });
  }

  // --- on-call (FR-20, FR-21) ---

  oncallPeople() {
    return this.request<OncallPerson[]>("/oncall/people");
  }

  schedules(days = 28) {
    return this.request<Schedule[]>(`/oncall/schedules?days=${days}`);
  }

  createSchedule(input: ScheduleInput) {
    return this.request<Schedule>("/oncall/schedules", { method: "POST", body: JSON.stringify(input) });
  }

  updateSchedule(id: string, input: ScheduleInput) {
    return this.request<Schedule>(`/oncall/schedules/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  deleteSchedule(id: string) {
    return this.request<void>(`/oncall/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  addCover(scheduleId: string, input: { user_id: string; starts_at: string; ends_at: string; note?: string }) {
    return this.request<Cover>(`/oncall/schedules/${encodeURIComponent(scheduleId)}/overrides`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  removeCover(id: string) {
    return this.request<void>(`/oncall/overrides/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  policies() {
    return this.request<EscalationPolicy[]>("/oncall/policies");
  }

  createPolicy(input: PolicyInput) {
    return this.request<EscalationPolicy>("/oncall/policies", { method: "POST", body: JSON.stringify(input) });
  }

  updatePolicy(id: string, input: PolicyInput) {
    return this.request<EscalationPolicy>(`/oncall/policies/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  deletePolicy(id: string) {
    return this.request<void>(`/oncall/policies/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  incidentPaging(incidentId: string) {
    return this.request<IncidentPaging>(`/oncall/incidents/${encodeURIComponent(incidentId)}`);
  }

  myOncall() {
    return this.request<MyOncall>("/oncall/me");
  }

  notifications() {
    return this.request<NotificationList>("/notifications");
  }

  /** Mark some notifications (or all, without ids) as read. */
  markNotificationsRead(ids?: string[]) {
    return this.request<{ marked: number }>("/notifications/read", {
      method: "POST",
      body: JSON.stringify(ids ? { ids } : {}),
    });
  }

  /** Email a "choose a new password" link. The reply never says whether the address has an account. */
  forgotPassword(email: string, redirectTo: string) {
    return this.request<{ detail: string }>(
      "/auth/forgot-password",
      {
        method: "POST",
        body: JSON.stringify({ email: email.trim(), redirect_to: redirectTo }),
      },
      false,
    );
  }

  /** Who gained or lost administrator rights in the last 30 days. */
  adminChanges() {
    return this.request<AdminChange[]>("/admin/admin-changes");
  }

  history(days = 30, area?: HistoryArea) {
    return this.request<HistoryEntry[]>(`/admin/history?days=${days}${area ? `&area=${area}` : ""}`);
  }

  /** The signed-in person has chosen their password from an invitation (FR-55). */
  acceptInvitation() {
    return this.request<void>("/auth/welcome", { method: "POST" });
  }

  /** Add a person (FR-55). The invitation's link opens the dashboard's /welcome page. */
  inviteUser(input: InviteInput, redirectTo: string) {
    return this.request<InviteResult>("/admin/users", {
      method: "POST",
      body: JSON.stringify({ ...input, redirect_to: redirectTo }),
    });
  }

  resendInvite(userId: string, delivery: InviteDelivery, redirectTo: string) {
    return this.request<InviteResult>(`/admin/users/${encodeURIComponent(userId)}/invite`, {
      method: "POST",
      body: JSON.stringify({ delivery, redirect_to: redirectTo }),
    });
  }

  switchOffUser(userId: string) {
    return this.request<UserAccount>(`/admin/users/${encodeURIComponent(userId)}/disable`, { method: "POST" });
  }

  switchOnUser(userId: string) {
    return this.request<UserAccount>(`/admin/users/${encodeURIComponent(userId)}/enable`, { method: "POST" });
  }

  removeInvitation(userId: string) {
    return this.request<void>(`/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE" });
  }

  /** ``password`` (your own) is needed when the change gives or takes away administrator rights. */
  changeRole(userId: string, role: Role, password?: string) {
    return this.request<UserAccount>(
      `/admin/users/${encodeURIComponent(userId)}/role`,
      {
        method: "PUT",
        body: JSON.stringify(password ? { role, password } : { role }),
      },
    );
  }

  listApiKeys() {
    return this.request<ApiKey[]>("/admin/api-keys");
  }

  createApiKey(name: string, source: AlertSourceName | null) {
    return this.request<ApiKeyCreated>("/admin/api-keys", {
      method: "POST",
      body: JSON.stringify({ name: name.trim(), source }),
    });
  }

  revokeApiKey(id: string) {
    return this.request<ApiKey>(`/admin/api-keys/${encodeURIComponent(id)}/revoke`, { method: "POST" });
  }

  listServices() {
    return this.request<Service[]>("/services");
  }

  getService(id: string) {
    return this.request<ServiceDetail>(`/services/${encodeURIComponent(id)}`);
  }

  /** A service's dependencies now, or as they were at `at` (ISO time with zone). */
  serviceDependencies(id: string, at?: string) {
    const query = at ? `?at=${encodeURIComponent(at)}` : "";
    return this.request<ServiceLink[]>(`/services/${encodeURIComponent(id)}/dependencies${query}`);
  }

  updateService(id: string, facts: ServiceFactsInput) {
    return this.request<Service>(`/services/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(facts),
    });
  }

  /** Checks a profile without saving anything. */
  validateProfile(input: ProfileInput) {
    return this.request<ProfileCheck>("/triage/profiles/validate", { method: "POST", body: JSON.stringify(input) });
  }

  uploadProfile(input: ProfileInput) {
    return this.request<ProfileUploadResult>("/triage/profiles", { method: "POST", body: JSON.stringify(input) });
  }

  listProfiles() {
    return this.request<ProfileRow[]>("/triage/profiles");
  }

  getProfile(id: string) {
    return this.request<ProfileDetail>(`/triage/profiles/${encodeURIComponent(id)}`);
  }

  /** What loading this profile into the service map would change. */
  profileMapChanges(id: string) {
    return this.request<MapChanges>(
      `/triage/profiles/${encodeURIComponent(id)}/map-changes`,
    );
  }

  /** Upload an older profile again: it becomes the newest and is loaded into the service map. */
  uploadProfileAgain(id: string) {
    return this.request<ProfileUploadResult>(
      `/triage/profiles/${encodeURIComponent(id)}/upload-again`,
      {
        method: "POST",
      },
    );
  }

  /** Set or clear a profile's short label. */
  setProfileLabel(id: string, label: string | null) {
    return this.request<ProfileRow>(`/triage/profiles/${encodeURIComponent(id)}/label`, {
      method: "PUT",
      body: JSON.stringify({ label }),
    });
  }

  archiveProfile(id: string) {
    return this.request<ProfileRow>(
      `/triage/profiles/${encodeURIComponent(id)}/archive`,
      { method: "POST" },
    );
  }

  restoreProfile(id: string) {
    return this.request<ProfileRow>(
      `/triage/profiles/${encodeURIComponent(id)}/restore`,
      { method: "POST" },
    );
  }

  deleteProfile(id: string) {
    return this.request<void>(`/triage/profiles/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  /** The alerts a calibration tied to this profile would test on. */
  getProfileTestAlerts(id: string) {
    return this.request<ProfileTestAlerts>(`/triage/profiles/${encodeURIComponent(id)}/test-alerts`);
  }

  /** An AI draft from a profile: the AI rewords the category question; the
   * severity levels are the standard rubric (scope "rubric", the default). */
  draftQuestionSet(profileId: string) {
    return this.request<DraftResult>("/triage/question-sets/draft", {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId }),
    });
  }

  listQuestionSets() {
    return this.request<QuestionSetList>("/triage/question-sets");
  }

  /** The active triage version and escalation policy: all incident pages need (anyone may read it). */
  activeQuestionSet() {
    return this.request<Pick<QuestionSetList, "active_version" | "policy">>("/triage/question-sets/active");
  }

  getQuestionSet(version: number) {
    return this.request<QuestionSetDetail>(`/triage/question-sets/${version}`);
  }

  createQuestionSet(input: QuestionSetInput) {
    return this.request<QuestionSetSummary>("/triage/question-sets", { method: "POST", body: JSON.stringify(input) });
  }

  /**
   * Change a draft's wording by hand. A calibration result or approval belonged to the
   * old wording, so the backend clears them (listed in ``cleared``): calibrate again.
   */
  editQuestionSet(version: number, input: { questions: QuestionSetInput["questions"]; rationale?: string }) {
    return this.request<QuestionSetSummary & { cleared: string[] }>(`/triage/question-sets/${version}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  /** ``body.alert_overrides``: leave out, relabel or add test alerts for this run. */
  calibrateQuestionSet(version: number, body?: { alert_overrides: AlertOverride[] }) {
    return this.request<{ samples: number; jev_calls: number }>(`/triage/question-sets/${version}/calibrate`, {
      method: "POST",
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  approveQuestionSet(version: number) {
    return this.request<QuestionSetSummary>(`/triage/question-sets/${version}/approve`, { method: "POST" });
  }

  rejectQuestionSet(version: number) {
    return this.request<QuestionSetSummary>(`/triage/question-sets/${version}/reject`, { method: "POST" });
  }

  /** Version 0 goes back to the built-in wording. */
  activateQuestionSet(version: number) {
    return this.request<{ active_version: number; previous_version: number }>(
      `/triage/question-sets/${version}/activate`,
      { method: "POST" },
    );
  }

  /** The alerts and tickets that fed one incident, newest first. */
  listIncidentIntake(incidentId: string) {
    return this.request<AlertRecord[]>(`/alerts?incident_id=${encodeURIComponent(incidentId)}&limit=100`);
  }

  /** How many incidents tickets opened, and how many alerts (or the API) did. */
  incidentOrigins() {
    return this.request<IntakeCounts>("/incidents/origins");
  }

  submitAlert(input: ManualAlertInput) {
    const body: Record<string, unknown> = {
      service_id: input.service_id.trim(),
      title: input.title.trim(),
      description: (input.description ?? "").trim(),
    };
    if (input.severity) body.severity = input.severity;
    if (input.url?.trim()) body.url = input.url.trim();
    return this.request<IntakeResult>("/alerts", { method: "POST", body: JSON.stringify(body) });
  }
}
