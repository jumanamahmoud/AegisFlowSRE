// Shapes of the AegisFlow backend's JSON responses (see backend/routers/*.py).

export type Role = "viewer" | "responder" | "admin";

export interface Me {
  user_id: string;
  email: string | null;
  role: Role;
  /** The person's own name; null until they (or an admin) set one. */
  display_name?: string | null;
  /** IANA time zone the browser last reported (e.g. "Europe/London"). */
  time_zone?: string | null;
  /** AegisFlow found this person's Slack account (by email). */
  slack_linked?: boolean;
  /** Status updates about incidents come by email too. */
  status_emails?: boolean;
}

/** Which ways of paging are set up (GET /oncall/channels). */
export interface Channels {
  email: boolean;
  slack: { configured: boolean; buttons: boolean; channel: boolean };
}

/** Someone gaining or losing administrator rights (GET /admin/admin-changes). */
export type HistoryArea = "people" | "keys" | "oncall" | "maintenance" | "services" | "triage" | "runbooks" | "actions";

/** One setup or account change, for Settings › History. */
export interface HistoryEntry {
  occurred_at: string;
  event_type: string;
  area: HistoryArea;
  actor: string | null;
  summary: string;
  /** Gave or took away administrator rights. */
  admin_access: boolean;
}

export interface AdminChange {
  occurred_at: string;
  event_type:
    | "user.role_changed"
    | "user.invited"
    | "user.disabled"
    | "user.enabled"
    | "user.removed";
  actor: string;
  user_id: string | null;
  email: string | null;
  from: Role | null;
  to: Role | null;
}

export interface Health {
  neo4j: { healthy: boolean };
  supabase: { healthy: boolean };
}

export type IncidentStatus = "open" | "acknowledged" | "mitigating" | "resolved" | "closed";
export type AnalysisStatus = "none" | "queued" | "running" | "completed" | "failed";

export interface ProbableCause {
  id: string;
  name?: string;
  kind?: string;
  type?: string;
  hops_a?: number;
  hops_b?: number;
}

export interface Incident {
  id: string;
  /** Short running number, shown as INC-<n>; missing until the migration is applied. */
  number?: number | null;
  service_id: string;
  alert: string;
  metadata: Record<string, unknown>;
  created_at: string;
  status: IncidentStatus;
  incident_category: string | null;
  severity: string | null;
  updated_at: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  closed_at: string | null;
  analysis_status: AnalysisStatus;
  analysis_error: string | null;
  analysis_updated_at: string | null;
  source: string | null;
  probable_cause: ProbableCause | null;
  grouped_services: string[];
  needs_review: boolean;
  review_reasons: string[];
  reviewed_at: string | null;
  reviewed_by: string | null;
  assigned_to: string | null;
  assigned_to_email: string | null;
  assigned_at: string | null;
  /** Set when a person corrected the category or severity (FR-44). */
  triage_corrected_at?: string | null;
  triage_corrected_by?: string | null;
  /** What really caused it and what fixed it (FR-12); needed before it can be closed. */
  root_cause?: string | null;
  fix?: string | null;
  resolution_recorded_at?: string | null;
  resolution_recorded_by?: string | null;
  /** A responder left it out of the reports (FR-27). */
  left_out_of_reports?: boolean;
  /** How many alerts and tickets fed it (only when listed with with_intake). */
  intake?: { alerts: number; tickets: number } | null;
  /** On the list: names of the people being paged for it right now. */
  paging?: string[];
}

export const CATEGORIES = ["application", "database", "infrastructure", "dependency", "security", "unknown"] as const;
export type Category = (typeof CATEGORIES)[number];
export const SEVERITIES = ["Low", "Moderate", "High", "Critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Someone an incident can be assigned to (a responder or admin). */
/** An active responder (GET /people): who works on incidents. */
export interface Person {
  user_id: string;
  email: string | null;
  role: "responder";
  /** Optional name set when the person was invited (FR-55). */
  display_name?: string | null;
}

export interface StatusSummary {
  open: number;
  mitigating: number;
  resolved: number;
  closed: number;
  active: number;
  /** Waiting for a person to check the triage (the review queue). */
  needs_review?: number;
  /** Being paged right now, and how many of those are Critical. */
  paging?: number;
  paging_critical?: number;
}

export interface ServiceRef {
  id?: string;
  name?: string;
  type?: string;
  protocol?: string;
  hops?: number;
}

export interface Analysis {
  id: string;
  incident_id: string;
  incident_category: string;
  severity_score: number;
  severity: string;
  escalation_noul: number;
  needs_escalation: boolean;
  analysis_source: string;
  llm_reasoning: string | null;
  model_name: string | null;
  total_tokens: number | null;
  llm_latency_ms: number | null;
  category_confidence: number | null;
  severity_confidence: number | null;
  /** Which triage wording was used (0 = built-in; null = not recorded). */
  question_set_version?: number | null;
  needs_review: boolean;
  review_reasons: string[];
  service_context: ServiceRef[];
  blast_radius: ServiceRef[];
  started_at: string;
  completed_at: string;
  created_at: string;
}

export interface AuditEvent {
  id: number;
  incident_id: string | null;
  event_type: string;
  actor: string;
  payload: Record<string, unknown>;
  occurred_at: string;
  recorded_at: string;
}

export interface Service {
  id: string;
  name: string;
  type: string;
  tier: string | null;
  purpose?: string | null;
  known_failure_modes?: string[];
  retired_at: string | null;
  /** Active links out (what it needs); on the service list only. */
  depends_on?: number;
  /** Services with an active link to it; on the service list only. */
  used_by?: number;
}

export interface ServiceLink {
  id: string;
  name: string;
  type: string;
  kind: string;
  protocol: string | null;
  valid_from?: string | null;
  valid_to?: string | null;
}

export interface ServiceDetail extends Service {
  dependencies: ServiceLink[];
  dependents: ServiceLink[];
  blast_radius: { id: string; name: string | null; hops: number }[];
}

export interface ServiceFactsInput {
  tier: string | null;
  purpose: string | null;
  known_failure_modes: string[];
}

// --- triage setup (backend/routers/triage_setup.py) ---------------------------

export interface ProfileContent {
  system: {
    name: string;
    description?: string;
    business_hours?: string;
    worst_outcomes?: string[];
  };
  services: {
    id: string;
    name?: string;
    tier?: string;
    purpose?: string;
    depends_on?: {
      target: string;
      kind?: string;
      protocol?: string;
      type?: string;
    }[];
    known_failure_modes?: string[];
  }[];
  escalation_hints?: string[];
  sample_alerts?: {
    service_id: string;
    alert: string;
    expected_category: string;
    expected_severity: number;
  }[];
  notes?: string;
}

export interface ProfileSummary {
  system: string;
  services: number;
  dependencies: number;
  sample_alerts: number;
  notes_chars: number;
}

export interface ProfileInput {
  content: string;
  filename: string;
  notes?: string;
  notes_filename?: string;
  import_services?: boolean;
  /** Optional short label to tell uploads apart. */
  label?: string;
}

/** What loading a profile into the service map would change (service ids). */
export interface MapChanges {
  added: string[];
  restored: string[];
  updated: string[];
  unchanged: string[];
  retired: string[];
  links_added: number;
  links_removed: number;
}

export interface ProfileCheck {
  sha256: string;
  summary: ProfileSummary;
  warnings: string[];
  content: ProfileContent;
  /** Null when the service map couldn't be read. */
  map_changes?: MapChanges | null;
}

export interface ProfileRow {
  id: string;
  sha256: string;
  filename: string | null;
  uploaded_by: string;
  uploaded_at: string;
  summary: ProfileSummary | null;
  /** Archived profiles stay listed but can't be used for new questions. */
  archived_at?: string | null;
  archived_by?: string | null;
  /** Short label to tell uploads of the same system apart. */
  label?: string | null;
  /** The upload it was copied from, when it was uploaded again. */
  copied_from?: string | null;
  /** Question versions made from it (it can't be deleted while there are any). Only in the list. */
  used_by_versions?: number[];
  /** The service map was last loaded from it (it can't be deleted or archived). Only in the list. */
  in_service_map?: boolean;
  /** The profile triage setup works with; older ones are for review. Only in the list. */
  current?: boolean;
}

export interface ProfileDetail extends ProfileRow {
  content: ProfileContent;
  /** The profile as an editable YAML file (without the notes); null if it no longer fits the rules. */
  yaml: string | null;
}

export interface ImportReport {
  services_created: string[];
  services_restored: string[];
  services_updated: string[];
  services_unchanged: string[];
  services_retired: string[];
  dependencies: Record<string, number>;
  errors: string[];
}

export interface ProfileUploadResult extends ProfileRow {
  warnings: string[];
  import: ImportReport | null;
}

export interface QuestionSpec {
  incident_category: { instructions: string; criteria: Record<string, string> };
  severity: { instructions: string; levels: string[] };
  needs_escalation: { instructions: string };
}

export interface WordingChange {
  field: string;
  before: string | null;
  after: string | null;
}

export interface Gate {
  passed: boolean;
  failures: string[];
}

export interface CalibrationState {
  status?: "running" | "completed" | "failed";
  /** The earlier version of the same profile it was compared with; null when there was none. */
  baseline_version?: number | null;
  gate?: Gate;
  error?: string;
  started_at?: string;
  finished_at?: string;
}

export interface CalibrationMetrics {
  total: number;
  category_correct: number;
  severity_exact: number;
  ai_runs: number;
  reviews: number;
  missed_serious: string[];
  unknown_not_reviewed: string[];
}

export interface TriagePolicy {
  severity_threshold: number;
  escalation_threshold: number;
  min_category_confidence: number;
  min_severity_confidence: number;
}

export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";
export type StepName = "profile" | "alerts" | "evaluation" | "gate";

export interface CalibrationStep {
  status: StepStatus;
  at?: string;
  detail?: string;
  error?: string;
}

export type AlertSource = "standard" | "derived" | "rubric" | "profile" | "override";

/** A labelled alert the calibration tests on (backend/engine/profile_alerts.py). */
export interface TestAlert {
  id: string;
  service_id: string;
  alert: string;
  expected_category: string;
  expected_severity: number;
  source: AlertSource;
  label_basis?: string;
  warnings?: string[];
  overrides?: AlertSource;
}

export interface ExcludedAlert extends Partial<TestAlert> {
  id: string;
  reasons: string[];
}

export interface ServiceFacts {
  tier?: string;
  purpose?: string;
  known_failure_modes?: string[];
  depends_on?: string[];
}

export interface AlertSet {
  source: "profile" | "standard";
  profile_id?: string;
  alerts: TestAlert[];
  excluded: ExcludedAlert[];
  counts: Partial<Record<AlertSource, number>>;
  overrides: string[];
  services: string[];
  facts?: Record<string, ServiceFacts | null>;
}

/** GET /triage/profiles/{id}/test-alerts. */
export interface ProfileTestAlerts extends AlertSet {
  summary: string;
}

/** A person's correction to the test alerts, sent with a calibration run. */
export interface AlertOverride {
  id: string;
  exclude?: boolean;
  service_id?: string;
  alert?: string;
  expected_category?: string;
  expected_severity?: number;
}

/** What Jev answered for one alert. */
export interface JevResult {
  id: string;
  service_id: string;
  expected_category: string;
  expected_severity: number;
  incident_category: string;
  severity_score: number;
  escalation_noul: number;
  category_confidence?: number | null;
  severity_confidence?: number | null;
}

export interface AlertAnswer {
  category: string;
  severity: number;
  escalation: number;
  category_confidence: number | null;
  severity_confidence: number | null;
  run_ai: boolean;
  needs_review: boolean;
  decision: string;
}

export type FailureKind =
  | "missed_serious"
  | "unknown_not_reviewed"
  | "category_wrong"
  /** From runs before the gate judged a version on its own. */
  | "category_regressed"
  | "no_answer";

export interface ExplainedAlert {
  id: string;
  service_id: string | null;
  alert: string | null;
  source: AlertSource | null;
  label_basis: string | null;
  kinds: FailureKind[];
  expected: { category: string; severity: number };
  candidate: AlertAnswer | null;
  baseline: AlertAnswer | null;
  facts: ServiceFacts | null;
  reasons: string[];
  actions: string[];
}

export interface GateDiagnostics {
  passed: boolean;
  failures: string[];
  alerts: ExplainedAlert[];
  actions: string[];
}

/** The category comparison behind the gate, alert by alert. */
export interface CategoryChanges {
  /** Categories right, out of ``total``. */
  candidate: number;
  baseline: number;
  total: number;
  /** Alerts the candidate got right and the reference wrong. */
  gained: string[];
  /** Alerts the reference got right and the candidate wrong. */
  lost: string[];
  /** How far apart the same wording can score between runs. */
  margin: number;
  /** The gap is no bigger than ``margin``: a rerun can change the verdict with no change to the wording. */
  within_noise: boolean;
}

/** An earlier calibration run of a version, kept when a rerun or an edit replaced it. */
export interface CalibrationRun {
  status: "completed" | "failed";
  started_at?: string;
  finished_at?: string;
  started_by?: string;
  /** The earlier version of the same profile it was compared with; null when there was none. */
  baseline_version?: number | null;
  samples?: number;
  error?: string;
  gate?: { passed: boolean; failures: string[] };
  gate_notes?: string[];
  category_changes?: CategoryChanges;
  candidate?: { version: number; metrics: CalibrationMetrics };
  baseline?: { version: number; metrics: CalibrationMetrics };
  diagnostics?: Pick<GateDiagnostics, "failures" | "actions" | "alerts">;
  /** "rerun": the same wording was calibrated again; "edit": the wording was changed after it. */
  ended_by: "rerun" | "edit";
}

export interface CalibrationDetails extends CalibrationState {
  samples?: number;
  failed_samples?: Record<string, string>;
  policy?: TriagePolicy;
  candidate?: { version: number; metrics: CalibrationMetrics };
  /** The earlier version of the same profile, rated on the same alerts (information only); null when none. */
  baseline?: { version: number; metrics: CalibrationMetrics } | null;
  /** The share of test alerts that must get the right category to pass. */
  accuracy_floor?: number;
  steps?: Partial<Record<StepName, CalibrationStep>>;
  progress?: { done: number; total: number };
  alert_set?: AlertSet;
  alert_overrides?: AlertOverride[];
  diagnostics?: GateDiagnostics;
  /** What to know before trusting the verdict (never changes it). */
  gate_notes?: string[];
  category_changes?: CategoryChanges | null;
  results?: { candidate: JevResult[]; baseline: JevResult[] };
}

export type QuestionSetStatus = "built-in" | "draft" | "approved" | "active" | "retired" | "rejected";

export interface QuestionSetSummary {
  version: number;
  status: QuestionSetStatus;
  active: boolean;
  rationale: string | null;
  profile_id: string | null;
  /** The profile's system name, when the version is tied to one. */
  profile_name?: string | null;
  /** The profile's label, when it has one. */
  profile_label?: string | null;
  based_on_version: number | null;
  drafted_by_model: string | null;
  created_by: string | null;
  created_at: string | null;
  approved_by: string | null;
  activated_at: string | null;
  /** The last hand edit of the wording, if any. */
  edited_by?: string | null;
  edited_at?: string | null;
  /** A person can change the wording in place (a draft or approved version, not while calibrating). */
  editable?: boolean;
  calibration: CalibrationState | null;
}

export interface QuestionSetList {
  active_version: number;
  versions: QuestionSetSummary[];
  policy: TriagePolicy;
  /** The current system profile (the one in the service map), if any. */
  current_profile_id?: string | null;
}

/** Where one question's wording came from, compared with the version it was based on. */
/** "ai_edited": the AI reworded it, then a person changed the AI's wording. */
export type WordingSource = "unchanged" | "ai" | "ai_edited" | "hand" | "rubric";
export type QuestionName = "incident_category" | "severity" | "needs_escalation";

export interface WordingOrigin {
  by: "ai" | "hand";
  questions: Record<QuestionName, WordingSource>;
}

/** POST /triage/question-sets/draft: the new draft. */
export interface DraftResult extends QuestionSetSummary {
  questions: QuestionSpec;
  changes_from_active: WordingChange[];
  warnings: string[];
}

export interface QuestionSetDetail extends QuestionSetSummary {
  origin?: WordingOrigin;
  questions: QuestionSpec;
  warnings: string[];
  review_note?: string | null;
  changes_from_active: WordingChange[];
  changes_from_builtin: WordingChange[];
  calibration_details?: CalibrationDetails | null;
  /** Earlier calibration runs, newest first. */
  calibration_history?: CalibrationRun[];
  /** False when it was made from a profile older than the current one; null when not tied to a profile. */
  profile_is_current?: boolean | null;
}

export interface QuestionSetInput {
  questions: QuestionSpec;
  rationale?: string;
  profile_id?: string;
}

export type Disposition = "received" | "created" | "deduplicated" | "grouped" | "suppressed" | "resolved" | "ignored";

export interface ManualAlertInput {
  service_id: string;
  title: string;
  description?: string;
  severity?: string | null;
  /** Optional dashboard or runbook link (http or https). */
  url?: string;
}

/** The incident a ticket fed (GET /alerts?with_incident=true). */
export interface IncidentBrief {
  id: string;
  status: IncidentStatus;
  severity: string | null;
  incident_category: string | null;
  needs_review: boolean;
  service_id: string;
}

/** A stored alert. A ticket is an alert a person filed (source "manual"). */
export interface AlertRecord {
  id: string;
  source: string;
  status: string;
  service_id: string;
  title: string;
  description: string | null;
  source_severity: string | null;
  labels: Record<string, unknown>;
  url: string | null;
  disposition: Disposition;
  incident_id: string | null;
  maintenance_window_id: string | null;
  received_by: string;
  received_at: string;
  incident?: IncidentBrief | null;
}

export interface IntakeCounts {
  alert: number;
  ticket: number;
}

/** Where an incident came from: a ticket a person filed, or a monitoring alert / the API. */
export type IncidentOrigin = "ticket" | "alert";

export interface IntakeResult {
  alert_id: string;
  disposition: Disposition;
  service_id: string;
  fingerprint: string;
  incident_id: string | null;
  maintenance_window_id: string | null;
  analysis_queued: boolean;
  grouped_via: Record<string, unknown> | null;
}

export interface IncidentFilters {
  status?: IncidentStatus;
  needs_review?: boolean;
  service_id?: string;
  /** "Critical", "High", ...; "pending" = not triaged yet */
  severity?: string;
  /** a user id, or "none" */
  assigned_to?: string;
  /** ISO timestamps with timezone */
  opened_from?: string;
  opened_to?: string;
  origin?: IncidentOrigin;
  /** Also count the alerts and tickets behind each incident. */
  with_intake?: boolean;
  limit?: number;
}

// --- Phase 6: maintenance windows (FR-4, FR-46) and administration (FR-47) ---

export interface MaintenanceWindow {
  id: string;
  service_id: string;
  starts_at: string;
  ends_at: string;
  reason: string | null;
  created_by: string;
  created_at: string;
  cancelled_at: string | null;
  cancelled_by: string | null;
  /** Alerts it held back. */
  suppressed?: number;
}

export interface MaintenanceWindowInput {
  service_id: string;
  /** Omit to start now. */
  starts_at?: string;
  ends_at: string;
  reason?: string;
}

/** "invited": hasn't accepted yet; "switched_off": can't sign in (FR-55). */
export type AccountStatus = "invited" | "active" | "switched_off";

export interface UserAccount {
  user_id: string;
  email: string | null;
  role: Role;
  updated_at: string | null;
  updated_by: string | null;
  display_name?: string | null;
  status?: AccountStatus;
  invited_at?: string | null;
  invited_by?: string | null;
  /** When the person chose a password from the invitation. */
  accepted_at?: string | null;
  /** Invited, and the link was opened, but no password chosen yet. */
  link_opened?: boolean;
  last_sign_in_at?: string | null;
  disabled_at?: string | null;
  disabled_by?: string | null;
  /** How a page would reach them right now. */
  channels?: ("slack" | "email")[];
}

export type InviteDelivery = "email" | "link";

export interface InviteInput {
  email: string;
  role: Role;
  display_name?: string;
  delivery: InviteDelivery;
  /** Your own password: needed to invite an administrator. */
  password?: string;
}

export interface InviteResult {
  user: UserAccount;
  delivered_by: InviteDelivery;
  /** One-time set-password link, only when delivered_by is "link". Shown once. */
  link: string | null;
  /** Why the email wasn't sent, when it was asked for and failed. */
  email_error: string | null;
}

export const ALERT_SOURCES = ["alertmanager", "grafana", "datadog", "cloudwatch"] as const;
export type AlertSourceName = (typeof ALERT_SOURCES)[number];

export interface ApiKey {
  id: string;
  name: string;
  key_prefix: string;
  /** null = may send to any monitoring-tool address */
  source: AlertSourceName | null;
  created_by: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

/** Returned once, when the key is created: ``key`` is never shown again. */
export interface ApiKeyCreated extends ApiKey {
  key: string;
}

// --- on-call and paging (Phase 7, FR-20 / FR-21) ---------------------------

/** Someone who can be on call: an active responder or administrator. */
export interface OncallPerson {
  user_id: string;
  email: string | null;
  role: Role;
  display_name: string | null;
  time_zone: string | null;
}

/** A person as on-call views show them. */
export interface PersonBrief {
  user_id: string;
  name: string;
  email: string | null;
  active: boolean;
  /** An active responder: only they are paged (an administrator left on a rota is skipped). */
  pageable?: boolean;
}

/** Someone on a schedule, with how a page would reach them. */
export interface OnCallPerson extends PersonBrief {
  channels?: ("slack" | "email")[];
}

export interface Shift {
  user_id: string | null;
  person: PersonBrief | null;
  starts_at: string;
  ends_at: string;
  /** Someone covering instead of the rotation. */
  cover: boolean;
}

export interface Cover {
  id: string;
  schedule_id: string;
  user_id: string;
  person: PersonBrief | null;
  starts_at: string;
  ends_at: string;
  note: string | null;
  created_by: string | null;
}

export interface Schedule {
  id: string;
  name: string;
  time_zone: string;
  /** The first handover's date; it repeats every 7 days at handover_time. */
  starts_on: string;
  handover_time: string;
  members: PersonBrief[];
  on_call_now: {
    person: OnCallPerson | null;
    until: string | null;
    cover: boolean;
    /** Whose shift the cover stands in for. */
    covering_for?: PersonBrief | null;
  };
  next: { person: OnCallPerson | null; starts_at: string } | null;
  shifts: Shift[];
  overrides: Cover[];
  updated_at?: string;
  updated_by?: string | null;
}

export interface ScheduleInput {
  name: string;
  time_zone: string;
  starts_on: string;
  handover_time: string;
  members: string[];
}

export type StepTarget =
  | { kind: "schedule"; schedule_id: string }
  | { kind: "responders" }
  /** Saved before administrators stopped being paged: pages all responders. */
  | { kind: "admins" }
  | { kind: "user"; user_id: string };

export interface PolicyStep {
  target: StepTarget;
  wait_minutes: number;
  /** What it pages, in words (read only). */
  label?: string;
  /** Minutes after the first page that this step is paged (read only). */
  pages_after_minutes?: number;
}

export interface EscalationPolicy {
  id: string;
  name: string;
  is_default: boolean;
  enabled: boolean;
  enabled_at: string | null;
  steps: PolicyStep[];
  repeat_last: number;
  service_ids: string[];
  updated_at?: string;
  updated_by?: string | null;
}

export interface PolicyInput {
  name: string;
  enabled: boolean;
  steps: { target: StepTarget; wait_minutes: number }[];
  repeat_last: number;
  service_ids: string[];
}

export interface IncidentPaging {
  paging: {
    status: "active" | "acknowledged" | "stopped" | "exhausted";
    policy: string | null;
    step: number;
    steps: number;
    round: number;
    target: string | null;
    paged: PersonBrief[];
    started_at: string;
    last_paged_at: string | null;
    next_at: string | null;
    next_target: string | null;
    stopped_at: string | null;
    stopped_reason: string | null;
    /** What the pages sent, all steps together. */
    emailed?: number;
    slacked?: number;
  } | null;
  /** High or Critical and still open: it pages someone when paging is on. */
  pageable: boolean;
}

export interface MyOncall {
  /** Schedules you're on call for right now. */
  on_call_now: string[];
  shifts: { schedule_id: string; schedule: string; starts_at: string; ends_at: string; cover: boolean }[];
  paged: {
    incident_id: string;
    number?: number | null;
    severity: string | null;
    service_id: string | null;
    alert: string | null;
    paged_at: string | null;
    next_at: string | null;
    /** Who it was paged as ("Primary on-call"), the step, and the next step. */
    target?: string | null;
    step?: number | null;
    steps?: number | null;
    next_target?: string | null;
    emailed?: number;
    slacked?: number;
  }[];
}

export interface AppNotification {
  id: string;
  incident_id: string | null;
  kind: string;
  title: string;
  body: string | null;
  created_at: string;
  read_at: string | null;
  /** The incident as it is now. */
  incident?: Pick<Incident, "number" | "service_id" | "alert" | "severity" | "status" | "assigned_to" | "assigned_to_email"> | null;
  /** On the newest page of an incident that is still paging you. */
  paging?: { target: string | null; next_at: string | null; next_target: string | null } | null;
}

export interface NotificationList {
  unread: number;
  items: AppNotification[];
}


// --- Evidence for the AI analysis (module 9, FR-10) ---

export type EvidenceKind = "deploy" | "metric" | "log";
export type EvidenceSourceName = "deploys" | "metrics" | "logs";
export type EvidenceStatus = "ok" | "none" | "not_set_up" | "failed" | "timed_out" | "skipped";

export interface EvidenceItem {
  /** E1, E2…: what the AI analysis cites. */
  id: string;
  kind: EvidenceKind;
  service_id: string;
  title: string;
  detail: string | null;
  at: string | null;
  url: string | null;
  source: "deployments" | "github" | "prometheus" | "loki";
  data: {
    minutes_before?: number;
    name?: string;
    unit?: string | null;
    before?: number | null;
    at_open?: number | null;
    now?: number | null;
    change?: number | null;
    /** A metric's line: [unix seconds, value]. Missing on evidence gathered before 24 Dec 2026. */
    series?: [number, number][];
    /** How many log lines say the same as this one, and the time of the oldest. */
    count?: number;
    first_at?: string;
  };
}

export interface EvidenceSource {
  source: EvidenceSourceName;
  label: string;
  status: EvidenceStatus;
  detail: string;
  count: number;
  /** Logs: lines read, how many kinds, and whether there may be older ones. */
  lines?: number;
  kinds?: number;
  more?: boolean;
}

export interface IncidentEvidence {
  id: string;
  incident_id: string;
  /** Set when gathered for an analysis; null when a person gathered again. */
  analysis_id: string | null;
  gathered_at: string;
  gathered_by: string | null;
  scope: "full" | "deploys";
  window_start: string | null;
  window_end: string | null;
  items: EvidenceItem[];
  sources: EvidenceSource[];
}

export interface Deployment {
  id: string;
  service_id: string;
  version: string | null;
  commit_sha: string | null;
  description: string | null;
  deployed_by: string | null;
  environment: string | null;
  url: string | null;
  deployed_at: string;
  source: "api" | "github";
  received_at: string | null;
}

export type EvidenceMode = "real" | "off";

export interface EvidenceSourcesSetup {
  timeout_s: number;
  deploy_hours: number;
  deploys: { received_7d: number | null; github_webhook: boolean };
  metrics: { mode: EvidenceMode; token: boolean };
  logs: { mode: EvidenceMode; token: boolean };
  services: { service_id: string; repo: string | null; metrics: string[]; logs: boolean }[];
}

// --- knowledge (module 10: FR-11, FR-12, FR-28) ---

export type CheckAnswer = "yes" | "no" | "unknown";

/** A question AegisFlow answers itself, from a metric, the logs or the deploys of a service. */
export interface RunbookCheck {
  kind: "metric" | "logs" | "deploy";
  /** Null, on a deploy check only: the service the incident is on. */
  service_id: string | null;
  metric: string | null;
  unit: "percent" | "ratio" | "ms" | "s" | "per_second" | "count" | null;
  op: "above" | "below" | null;
  /** A ratio is compared as a percentage. */
  value: number | null;
  contains: string | null;
  hours: number | null;
  /** Yes means this is the problem the runbook solves. */
  confirms: boolean;
  if_yes: string;
  if_no: string;
}

/** A known failure of one of the runbook's services. */
export interface CoveredFailure {
  service_id: string;
  failure: string;
}

/** The metrics and logs set up for each service: all a check can use. */
export interface CheckOptions {
  metrics_connected: boolean;
  logs_connected: boolean;
  services: { service_id: string; logs: boolean; metrics: { name: string; unit: RunbookCheck["unit"] }[] }[];
}

/** What a runbook's checks last said on an incident. */
export interface CheckedRunbook {
  verdict: "confirmed" | "against" | null;
  results: { label: string; answer: CheckAnswer; detail: string; confirms: boolean; then: string | null }[];
  checked_at: string;
  /** Null: AegisFlow, before the AI analysis. */
  checked_by: string | null;
  /** The runbook was edited after this. */
  outdated: boolean;
}

/** What a runbook said before an edit. */
export interface RunbookVersion {
  version: number;
  content: Partial<RunbookInput>;
  saved_at: string;
  saved_by: string;
}

/** A step-by-step guide for a known problem, written by responders and administrators. */
/** Something a responder can do to a service (docs/actions.md). */
export type ActionKind = "rollback" | "restart";

export interface ActionSettings {
  channel: "webhook" | "github";
  url?: string;
  repo?: string;
  workflow?: string;
  ref?: string;
  /** confirm: the responder on the incident. second: another responder. */
  approval: "confirm" | "second";
  enabled: boolean;
}

export interface ServiceAction {
  id: string;
  service_id: string;
  kind: ActionKind;
  channel: "webhook" | "github";
  target: { url?: string; repo?: string; workflow?: string; ref?: string };
  approval: "confirm" | "second";
  enabled: boolean;
  updated_at: string;
  updated_by: string;
}

export interface ServiceActionSetup {
  actions: ServiceAction[];
  /** Why a way of sending can't be used yet. */
  webhook_problem: string | null;
  github_problem: string | null;
}

/** What would happen. Nothing was changed. */
export interface ActionTestRun {
  ok: boolean;
  /** The service already runs the version it would go to. */
  nothing_to_do?: boolean;
  message: string;
  from_version: string | null;
  to_version: string | null;
  tested_at: string;
}

export interface OfferedAction {
  id: string;
  service_id: string;
  kind: ActionKind;
  channel: "webhook" | "github";
  approval: "confirm" | "second";
  recommended_by: { id: string; ref: string; title: string }[];
  /** Versions a rollback could go to, newest first. */
  versions: { version: string; deployed_at: string; rolled_back: boolean }[];
}

export interface ActionRequest {
  id: string;
  incident_id: string;
  service_id: string;
  kind: ActionKind;
  channel: "webhook" | "github";
  approval: "confirm" | "second";
  from_version: string | null;
  to_version: string | null;
  test_run: ActionTestRun;
  reason: string;
  status: "pending" | "running" | "succeeded" | "failed" | "unknown" | "rejected" | "cancelled" | "expired";
  requested_by: string;
  requested_by_email: string | null;
  requested_at: string;
  expires_at: string;
  decided_by_email: string | null;
  decided_at: string | null;
  decision_note: string | null;
  started_at: string | null;
  finished_at: string | null;
  result: string | null;
  run_url: string | null;
  /** When the runbook's checks run (again). */
  check_at: string | null;
  follow_up: {
    outcome: "cleared" | "still_there" | "unknown";
    results: { label: string; answer: "yes" | "no" | "unknown"; detail: string }[];
    checked_at: string;
  } | null;
}

export interface IncidentActions {
  actions: OfferedAction[];
  requests: ActionRequest[];
}

export interface Runbook {
  id: string;
  number?: number | null;
  /** "RB-04" */
  ref: string;
  title: string;
  /** Empty: any service. */
  service_ids: string[];
  /** Empty: any type of problem. */
  categories: string[];
  /** Exact alert names it is for. */
  triggers: string[];
  /** When to use it, in words. */
  trigger_note: string;
  /** Access and tools needed first, in Markdown. */
  prerequisites: string;
  /** The steps, in Markdown; empty when only a link is given. */
  body: string;
  /** How to undo the steps, in Markdown. */
  rollback: string;
  /** Who to call if it doesn't work, besides who is on call. */
  escalation: string;
  url: string | null;
  failures: CoveredFailure[];
  checks: RunbookCheck[];
  /** What it recommends doing to the service. Missing in versions saved before phase 11. */
  actions?: ActionKind[];
  /** Goes up by one with every edit. */
  version: number;
  /** When someone last followed it and it worked. */
  last_tested_at: string | null;
  last_tested_by: string | null;
  created_at: string;
  /** Who wrote it: its owner. */
  created_by: string;
  updated_at: string;
  updated_by: string;
  archived_at: string | null;
  archived_by: string | null;
}

export type RunbookInput = Pick<
  Runbook,
  | "actions"
  | "title"
  | "service_ids"
  | "categories"
  | "triggers"
  | "trigger_note"
  | "prerequisites"
  | "body"
  | "rollback"
  | "escalation"
  | "url"
  | "failures"
  | "checks"
>;

export interface RunbookMatch {
  runbook: Runbook;
  /** Why it was suggested, in plain words. */
  reasons: string[];
  /** The tag the latest AI analysis cites it by (R1…), if it was given it. */
  tag: string | null;
  checks: CheckedRunbook | null;
}

export interface PastIncident {
  id: string;
  number?: number | null;
  service_id: string;
  alert: string;
  incident_category: string | null;
  severity: string | null;
  status: IncidentStatus;
  created_at: string;
  minutes_to_fix: number | null;
  worked_on_by: string | null;
  root_cause: string | null;
  fix: string | null;
  strength: "strong" | "partial";
  reasons: string[];
  tag: string | null;
}

export interface IncidentKnowledge {
  runbooks: RunbookMatch[];
  past: PastIncident[];
}

export type Verdict = "right" | "partly" | "wrong";

export interface AnalysisFeedback {
  analysis_id: string;
  incident_id: string;
  user_id: string;
  user_email: string | null;
  verdict: Verdict;
  comment: string | null;
  updated_at: string;
}

export interface FeedbackSummary {
  days: number;
  ai_analyses: number;
  rated: number;
  verdicts: Record<Verdict, number>;
  by_service: ({ service_id: string; total: number } & Record<Verdict, number>)[];
  recent: {
    incident_id: string;
    ref: string;
    service_id: string | null;
    user_email: string | null;
    verdict: Verdict;
    comment: string | null;
    updated_at: string;
  }[];
  triage: { incidents: number; skipped: number; missed: number; category_changed: number; severity_changed: number };
  suggestions: { setting: string; name: string; current: number; suggested: number; why: string }[];
}

// --- Status updates, postmortems and action items (module 12, FR-25, FR-26) ---

export type UpdateState = "investigating" | "fixing" | "watching" | "resolved";

export interface IncidentUpdate {
  id: string;
  incident_id: string;
  state: UpdateState;
  body: string;
  service_ids: string[];
  ai_drafted: boolean;
  published_at: string;
  published_by_email: string | null;
}

/** The parts people write. The cause and fix are plain text, the others Markdown. */
export interface PostmortemSections {
  summary: string;
  impact: string;
  timeline: string;
  root_cause: string;
  fix: string;
  went_well: string;
  improve: string;
}

export interface Postmortem extends PostmortemSections {
  incident_id: string;
  status: "draft" | "published";
  version: number;
  suggested_actions: string[];
  drafted_by_model: string | null;
  updated_at: string;
  updated_by: string;
  published_at: string | null;
  published_by: string | null;
  /** What still has to be written before it can be published. */
  missing: string[];
}

export type ActionItemStatus = "open" | "in_progress" | "done";

export interface ActionItem {
  id: string;
  incident_id: string;
  title: string;
  owner_id: string;
  owner_email: string | null;
  /** YYYY-MM-DD */
  due_on: string;
  status: ActionItemStatus;
  created_at: string;
  done_at: string | null;
}

export interface ListedActionItem extends ActionItem {
  incident_ref: string;
  service_id: string;
}

export interface Communication {
  postmortem: Postmortem | null;
  /** Newest first. */
  updates: IncidentUpdate[];
  items: ActionItem[];
  services: string[];
  email_readers: number;
}

export interface StatusPageIncident {
  incident_id: string;
  ref: string;
  service_ids: string[];
  state: UpdateState;
  started_at: string;
  updates: Pick<IncidentUpdate, "id" | "state" | "body" | "published_at">[];
}

export interface StatusPageData {
  services: { id: string; name: string; status: "working" | "problem" | "maintenance"; incident_id: string | null; until: string | null }[];
  /** False when the service map couldn't be read, so services may be missing. */
  services_known: boolean;
  current: StatusPageIncident[];
  /** Over within the last 14 days. */
  recent: StatusPageIncident[];
}

/** Times in a report: medians, with the slowest beside them. */
export interface ReportTimes {
  /** How many incidents have this time. */
  count: number;
  median_seconds: number | null;
  slowest_seconds: number | null;
  slowest_id: string | null;
  slowest_ref: string | null;
}

export interface ReportSummary {
  opened: number;
  pick_up: ReportTimes;
  fix: ReportTimes;
  not_picked_up: number;
  /** Picked up, but not in Review yet. */
  not_fixed: number;
  paged: number;
  /** Paged past the first step. */
  escalated: number;
  triaged: number;
  ai_ran: number;
  corrected: number;
  /** A person raised it to High or Critical. */
  rated_low: number;
  rated_low_without_ai: number;
}

/** One day or week of a report; both days included. */
export interface ReportBucket {
  from: string;
  to: string;
  opened: number;
  pick_up: ReportTimes;
  fix: ReportTimes;
}

export interface ReportIncident {
  id: string;
  ref: string;
  alert: string;
  service_id: string;
  severity: string;
  category: string | null;
  status: IncidentStatus;
  opened_at: string;
  picked_up_at: string | null;
  pick_up_seconds: number | null;
  fixed_at: string | null;
  fix_seconds: number | null;
  paged: boolean;
  escalated: boolean;
  left_out: boolean;
}

/** GET /reports: the incidents opened in a period, and the same number of days before it. */
export interface Report {
  from: string;
  to: string;
  days: number;
  time_zone: string;
  /** Listed in `incidents`, but counted nowhere. */
  left_out: number;
  totals: ReportSummary;
  before: ReportSummary;
  by: "day" | "week";
  buckets: ReportBucket[];
  services: ({ name: string } & ReportSummary)[];
  severities: ({ name: string } & ReportSummary)[];
  incidents: ReportIncident[];
}

/** The last days up to today, or chosen days (both included). */
export type ReportPeriod = { days: number } | { from: string; to: string };
