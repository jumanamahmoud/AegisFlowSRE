import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, errorDetail, errorList } from "@/lib/api";
import {
  ALL_FIELDS,
  calibrationRunning,
  gatePassed,
  splitErrors,
  toSpec,
  toWording,
  validateWording,
  wordingChanges,
} from "@/lib/questions";
import type { Me, QuestionSetDetail, QuestionSetList, QuestionSpec, ServiceDetail } from "@/lib/types";

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  params: {} as Record<string, string>,
  search: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn() }),
  useParams: () => nav.params,
  useSearchParams: () => nav.search,
  usePathname: () => "/triage/questions",
}));

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import ServicePage from "@/app/(app)/services/[id]/page";
import ServicesPage from "@/app/(app)/services/page";
import EditProfilePage from "@/app/(app)/triage/profiles/[id]/page";
import ProfilesPage from "@/app/(app)/triage/profiles/page";
import QuestionSetPage from "@/app/(app)/triage/questions/[version]/page";
import NewQuestionSetPage from "@/app/(app)/triage/questions/new/page";
import QuestionSetsPage from "@/app/(app)/triage/questions/page";
import { AppShell } from "@/components/app-shell";
import { calibrationSteps } from "@/components/calibration-views";

const admin: Me = { user_id: "u1", email: "ana@example.com", role: "admin" };
const viewer: Me = { user_id: "u2", email: "vic@example.com", role: "viewer" };
const responder: Me = { user_id: "u3", email: "sam@example.com", role: "responder" };

const SPEC: QuestionSpec = {
  incident_category: {
    instructions: "What is the category?",
    criteria: {
      infrastructure: "Hardware failure.",
      application: "Bug in code.",
      database: "Database issue.",
      dependency: "Downstream failing.",
      security: "Breach.",
      unknown: "Cannot be determined.",
    },
  },
  severity: { instructions: "How severe?", levels: ["Low – minor.", "Moderate – some.", "High – many.", "Critical – all."] },
  needs_escalation: { instructions: "Escalate now?" },
};
const EDITED: QuestionSpec = {
  ...SPEC,
  incident_category: { ...SPEC.incident_category, criteria: { ...SPEC.incident_category.criteria, database: "orders-db lag." } },
};

const BASE = {
  rationale: null,
  profile_id: null,
  based_on_version: null,
  drafted_by_model: null,
  created_by: null,
  created_at: null,
  approved_by: null,
  activated_at: null,
  calibration: null,
};

function builtin(active = true): QuestionSetDetail {
  return {
    ...BASE, version: 0, status: "built-in", active, questions: SPEC, warnings: [],
    changes_from_active: [], changes_from_builtin: [],
  };
}

const CHANGE = { field: "incident_category.criteria.database", before: "Database issue.", after: "orders-db lag." };

function draft(overrides: Partial<QuestionSetDetail> = {}): QuestionSetDetail {
  return {
    ...BASE, version: 1, status: "draft", active: false, questions: EDITED, warnings: [], created_by: "ana@example.com",
    created_at: "2026-12-02T10:00:00Z", changes_from_active: [CHANGE], changes_from_builtin: [CHANGE],
    calibration_details: null, ...overrides,
  };
}

function metrics(category_correct: number, missed: string[] = []) {
  return {
    total: 22, category_correct, severity_exact: 13, ai_runs: 19, reviews: 13,
    missed_serious: missed, unknown_not_reviewed: [],
  };
}

function calibrated(passed: boolean, baseline = 0): Partial<QuestionSetDetail> {
  const gate = { passed, failures: passed ? [] : ["serious alerts would skip the AI analysis: cal-09"] };
  const cal = { status: "completed" as const, baseline_version: baseline, gate, finished_at: "2026-12-02T10:05:00Z" };
  return {
    calibration: cal,
    calibration_details: {
      ...cal,
      policy: { severity_threshold: 2, escalation_threshold: 0.24, min_category_confidence: 0.6, min_severity_confidence: 0.6 },
      candidate: { version: 1, metrics: metrics(16, passed ? [] : ["cal-09"]) },
      baseline: { version: baseline, metrics: metrics(15) },
    },
  };
}

function setList(active_version: number, versions: QuestionSetList["versions"]): QuestionSetList {
  return {
    active_version, versions,
    policy: { severity_threshold: 2, escalation_threshold: 0.24, min_category_confidence: 0.6, min_severity_confidence: 0.6 },
  };
}

const SERVICE: ServiceDetail = {
  id: "payment-service", name: "Payment Service", type: "service", tier: "critical", purpose: "Takes card payments.",
  known_failure_modes: ["pool exhausted"], retired_at: null,
  dependencies: [{ id: "payment-db", name: "payment-db", type: "database", kind: "external", protocol: "TCP" }],
  dependents: [{ id: "checkout-service", name: "Checkout", type: "service", kind: "service", protocol: "HTTPS" }],
  blast_radius: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  nav.params = {};
  nav.search = new URLSearchParams();
  auth.state = { status: "signed_in", me: admin };
  auth.api = {
    listQuestionSets: vi.fn(async () => setList(0, [draft(), builtin()])),
    getQuestionSet: vi.fn(async (v: number) => (v === 0 ? builtin() : draft())),
    createQuestionSet: vi.fn(async () => ({ ...draft() })),
    calibrateQuestionSet: vi.fn(async () => ({ samples: 22, jev_calls: 44 })),
    approveQuestionSet: vi.fn(),
    rejectQuestionSet: vi.fn(),
    activateQuestionSet: vi.fn(),
    listProfiles: vi.fn(async () => []),
    getProfile: vi.fn(),
    validateProfile: vi.fn(),
    uploadProfile: vi.fn(),
    listServices: vi.fn(async () => [SERVICE]),
    getService: vi.fn(async () => SERVICE),
    updateService: vi.fn(async () => SERVICE),
    health: vi.fn(async () => ({ neo4j: { healthy: true }, supabase: { healthy: true } })),
    summary: vi.fn(async () => ({ open: 0, mitigating: 0, resolved: 0, closed: 0, active: 0 })),
  };
});

// --- pure helpers --------------------------------------------------------------

describe("question wording", () => {
  it("survives the round trip and covers every field", () => {
    expect(ALL_FIELDS).toHaveLength(13);
    expect(toSpec(toWording(SPEC))).toEqual(SPEC);
  });

  it("lists what changed and ignores outer spaces", () => {
    const after = { ...toWording(EDITED), "severity.instructions": " How severe? " };
    expect(wordingChanges(toWording(SPEC), after)).toEqual([CHANGE]);
  });

  it("finds empty, long and misnamed fields", () => {
    const errors = validateWording({
      ...toWording(SPEC),
      "severity.instructions": " ",
      "severity.levels[3]": "Worst – all.",
      "incident_category.criteria.security": "x".repeat(301),
    });
    expect(Object.keys(errors).sort()).toEqual([
      "incident_category.criteria.security", "severity.instructions", "severity.levels[3]",
    ]);
  });

  it("puts backend errors next to their field", () => {
    const { fields, other } = splitErrors(["severity.levels[2]: too long", "severity.levels[2]: bad", "questions: missing x"]);
    expect(fields).toEqual({ "severity.levels[2]": "too long; bad" });
    expect(other).toEqual(["questions: missing x"]);
  });

  it("treats an old unfinished run as stopped, and a pass against another version as not passed", () => {
    const cal = { status: "running" as const, started_at: "2026-12-02T10:00:00Z" };
    expect(calibrationRunning({ calibration: cal }, new Date("2026-12-02T10:05:00Z"))).toBe(true);
    expect(calibrationRunning({ calibration: cal }, new Date("2026-12-02T10:20:00Z"))).toBe(false);
    expect(gatePassed(draft(calibrated(true, 0)), 0)).toBe(true);
    expect(gatePassed(draft(calibrated(true, 0)), 2)).toBe(false);
  });

  it("reads the backend's message and list of problems", () => {
    const body = { detail: { message: "The profile isn't valid", errors: ["a", "b"] } };
    expect(errorDetail(body, 422)).toBe("The profile isn't valid");
    expect(errorList(body)).toEqual(["a", "b"]);
    expect(errorList({ detail: "x" })).toEqual([]);
  });
});

// --- navigation ------------------------------------------------------------------

describe("navigation", () => {
  it.each([
    [admin, ["Services", "Maintenance", "Triage questions", "System profile", "Admin"], []],
    [viewer, ["Services", "Maintenance", "Triage questions"], ["System profile", "Report an alert", "Admin"]],
  ])("shows what the role may open", async (me, shown, hidden) => {
    auth.state.me = me;
    render(<AppShell>content</AppShell>);
    const menu = screen.getByRole("navigation", { name: "Main" });
    for (const name of shown) expect(within(menu).getByRole("link", { name })).toBeInTheDocument();
    for (const name of hidden) expect(within(menu).queryByRole("link", { name })).toBeNull();
    await waitFor(() => expect(auth.api.summary).toHaveBeenCalled());
  });
});

// --- versions ------------------------------------------------------------------------

describe("Versions list", () => {
  it("shows the active version and threshold, and nothing to change for viewers", async () => {
    auth.state.me = viewer;
    render(<QuestionSetsPage />);
    expect(await screen.findByRole("link", { name: "Built-in (version 0)" })).toBeInTheDocument();
    expect(screen.getByText("0.24")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New version" })).toBeNull();
    expect(screen.queryByRole("button", { name: /roll back/i })).toBeNull();
  });

  it("offers no rollback when the built-in is active", async () => {
    render(<QuestionSetsPage />);
    expect(await screen.findByRole("link", { name: "New version" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /roll back/i })).toBeNull();
  });

  it("rolls back to version 0 after one confirmation", async () => {
    auth.api.listQuestionSets.mockResolvedValue(setList(1, [draft({ status: "active", active: true }), builtin(false)]));
    render(<QuestionSetsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Roll back to built-in" }));
    expect(auth.api.activateQuestionSet).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Roll back" }));
    expect(auth.api.activateQuestionSet).toHaveBeenCalledWith(0);
    await waitFor(() => expect(auth.api.listQuestionSets).toHaveBeenCalledTimes(2));
  });
});

describe("Version page", () => {
  beforeEach(() => {
    nav.params = { version: "1" };
  });

  it("shows the built-in wording without actions on it", async () => {
    nav.params = { version: "0" };
    render(<QuestionSetPage />);
    expect(await screen.findByText("Cannot be determined.")).toBeInTheDocument();
    expect(screen.queryByText("Calibration")).toBeNull();
    expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
  });

  it("calibrates a draft after confirming; it can't be approved or activated before", async () => {
    render(<QuestionSetPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Run calibration" }));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
    const dialog = screen.getByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Run calibration" }));
    expect(auth.api.calibrateQuestionSet).toHaveBeenCalledWith(1);
  });

  it("explains a failed gate and doesn't offer approval", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft(calibrated(false)));
    render(<QuestionSetPage />);
    expect(await screen.findByText("Why it failed")).toBeInTheDocument();
    expect(screen.getAllByText(/serious alerts would skip the AI analysis: cal-09/)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByText("Final review")).toBeNull();
    expect(screen.getByText("16 of 22")).toBeInTheDocument();
  });

  it("approves a passing draft", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft(calibrated(true)));
    render(<QuestionSetPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Approve" }));
    expect(auth.api.approveQuestionSet).toHaveBeenCalledWith(1);
  });

  it("asks for a new calibration when another version is active", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft(calibrated(true, 0)));
    auth.api.listQuestionSets.mockResolvedValue(setList(2, []));
    render(<QuestionSetPage />);
    expect(await screen.findByText(/version 2 is active now/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("activates an approved version and shows a refusal", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft({ status: "approved", ...calibrated(true) }));
    auth.api.activateQuestionSet.mockRejectedValue(new ApiError(409, "Someone else activated another version"));
    render(<QuestionSetPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Activate" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Activate" }));
    expect(auth.api.activateQuestionSet).toHaveBeenCalledWith(1);
    expect(await screen.findByText("Someone else activated another version")).toBeInTheDocument();
  });

  it.each([[viewer], [responder]])("is read-only for other roles", async (me) => {
    auth.state.me = me;
    auth.api.getQuestionSet.mockResolvedValue(draft(calibrated(true)));
    render(<QuestionSetPage />);
    expect(await screen.findByText("Passed the gate")).toBeInTheDocument();
    for (const name of ["Approve", "Reject", "Run again", "Activate"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByRole("link", { name: "New version from this" })).toBeNull();
  });

  // --- profile-matched calibration: process, gate, final review, failure explanation ---

  const ALERTS = [
    {
      id: "gen-payment-service-03", service_id: "payment-service", source: "derived" as const,
      alert: "payment-service: payment-db connection pool exhaustion for the last 10 minutes.",
      expected_category: "database", expected_severity: 2,
      label_basis: "known failure mode; names payment-db → database; tier critical → High", warnings: [],
    },
    {
      id: "profile-09", service_id: "checkout-api", source: "profile" as const,
      alert: "Unclassified synthetic probe event with missing error code",
      expected_category: "unknown", expected_severity: 1, warnings: [],
    },
  ];
  const ALERT_SET = {
    source: "profile" as const, profile_id: "p1", alerts: ALERTS, overrides: [],
    services: ["checkout-api", "payment-service"], counts: { derived: 1, profile: 1 },
    excluded: [{ id: "cal-09", service_id: "order-service", reasons: ["service 'order-service' is not in this profile"] }],
  };
  const STEPS = {
    profile: { status: "completed" as const, at: "2026-12-03T10:00:00Z", detail: "ShopFast Commerce Platform: 6 services" },
    alerts: { status: "completed" as const, at: "2026-12-03T10:00:01Z", detail: "2 alerts: 1 from the profile's samples, 1 derived from its services" },
  };
  const jevAnswer = (id: string, sid: string, cat: string, sev: number, gotCat: string, gotSev: number, esc: number) => ({
    id, service_id: sid, expected_category: cat, expected_severity: sev, incident_category: gotCat,
    severity_score: gotSev, escalation_noul: esc, category_confidence: 0.9, severity_confidence: 0.9,
  });

  function profileRun(passed: boolean): Partial<QuestionSetDetail> {
    const base = calibrated(passed);
    const details = base.calibration_details!;
    const cand = passed
      ? [jevAnswer("gen-payment-service-03", "payment-service", "database", 2, "database", 2, 0.6)]
      : [jevAnswer("gen-payment-service-03", "payment-service", "database", 2, "database", 1, 0.19)];
    return {
      profile_id: "p1",
      calibration: { ...base.calibration!, gate: passed ? { passed, failures: [] } : {
        passed, failures: ["serious alerts would skip the AI analysis: gen-payment-service-03"] } },
      calibration_details: {
        ...details,
        gate: passed ? { passed, failures: [] } : {
          passed, failures: ["serious alerts would skip the AI analysis: gen-payment-service-03"] },
        steps: {
          ...STEPS,
          evaluation: { status: "completed", at: "2026-12-03T10:04:00Z", detail: "4 Jev answers, 0 missing" },
          gate: { status: passed ? "completed" : "failed", at: "2026-12-03T10:04:00Z" },
        },
        progress: { done: 4, total: 4 },
        gate_notes: passed ? ["The wording is identical to the version in use, so any difference between them is "
          + "Jev's run-to-run variation, not the wording."] : [],
        alert_set: ALERT_SET,
        results: { candidate: cand, baseline: [jevAnswer("gen-payment-service-03", "payment-service", "database", 2, "database", 2, 0.7)] },
        diagnostics: passed ? { passed, failures: [], alerts: [], actions: [] } : {
          passed, failures: ["serious alerts would skip the AI analysis: gen-payment-service-03"],
          alerts: [{
            id: "gen-payment-service-03", service_id: "payment-service", source: "derived",
            alert: ALERTS[0].alert, label_basis: ALERTS[0].label_basis ?? null, kinds: ["missed_serious"],
            expected: { category: "database", severity: 2 },
            candidate: { category: "database", severity: 1, escalation: 0.19, category_confidence: 0.9,
              severity_confidence: 0.9, run_ai: false, needs_review: false, decision: "severity 1 < 2 and escalation 0.19 < 0.24" },
            baseline: { category: "database", severity: 2, escalation: 0.7, category_confidence: 0.9,
              severity_confidence: 0.9, run_ai: true, needs_review: false, decision: "severity 2 >= 2" },
            facts: { tier: "critical", depends_on: ["fraud-service", "payment-db"] },
            reasons: ["Threshold boundary: escalation 0.19 is just under 0.24, and severity 1 is under 2.",
              "The reference wording sent this alert to the AI, so the new wording caused the miss."],
            actions: ["Adjust the question wording in the editor (start a new version from this one) and calibrate again."],
          }],
          actions: ["Adjust the question wording in the editor (start a new version from this one) and calibrate again.",
            "Check the alert's expected label; relabel or leave it out if it is wrong, then re-run calibration."],
        },
      },
    };
  }

  it("shows each step while the calibration runs", async () => {
    const started = new Date().toISOString();
    auth.api.getQuestionSet.mockResolvedValue(draft({
      profile_id: "p1",
      calibration: { status: "running", started_at: started, baseline_version: 0 },
      calibration_details: {
        status: "running", started_at: started, baseline_version: 0, samples: 46, alert_set: ALERT_SET,
        progress: { done: 10, total: 92 },
        steps: { ...STEPS, evaluation: { status: "running", at: started, detail: "92 Jev calls" } },
      },
    }));
    render(<QuestionSetPage />);
    const steps = await screen.findByRole("list", { name: "Calibration steps" });
    const items = within(steps).getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("aria-label"))).toEqual([
      "Read the system profile: Done",
      "Prepare test alerts that match the profile: Done",
      "Ask Jev with both wordings: Running",
      "Check the gate: Waiting",
    ]);
    expect(within(steps).getByText("ShopFast Commerce Platform: 6 services")).toBeInTheDocument();
    expect(within(steps).getByRole("progressbar", { name: "Jev answers" })).toHaveAttribute("aria-valuenow", "10");
    expect(within(steps).getByText("10 of 92 Jev answers")).toBeInTheDocument();
    expect(screen.queryByText("Gate results")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
  });

  it("shows a step that failed, with its error", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft({
      profile_id: "p1",
      calibration: { status: "failed", baseline_version: 0, error: "Jev failed on 3 alerts in a row" },
      calibration_details: {
        status: "failed", baseline_version: 0, error: "Jev failed on 3 alerts in a row",
        steps: { ...STEPS, evaluation: { status: "failed", error: "Jev failed on 3 alerts in a row" },
          gate: { status: "skipped", detail: "The alerts couldn't be evaluated" } },
      },
    }));
    render(<QuestionSetPage />);
    const steps = await screen.findByRole("list", { name: "Calibration steps" });
    expect(within(steps).getByText("Jev failed on 3 alerts in a row")).toBeInTheDocument();
    expect(within(steps).getAllByRole("listitem").map((li) => li.getAttribute("aria-label")).slice(2)).toEqual([
      "Ask Jev with both wordings: Failed", "Check the gate: Skipped"]);
    expect(screen.getByRole("button", { name: "Run again" })).toBeInTheDocument();
    expect(screen.queryByText("Why it failed")).toBeNull();
  });

  it("fills in the steps of an older run", () => {
    const steps = calibrationSteps(draft(calibrated(true)));
    expect(Object.values(steps).map((s) => s.status)).toEqual(["skipped", "pending", "completed", "completed"]);
    expect(Object.values(calibrationSteps(draft())).map((s) => s.status)).toEqual([
      "pending", "pending", "pending", "pending"]);
  });

  it("a passed gate shows what was tested and opens the final review with the editor", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft(profileRun(true)));
    render(<QuestionSetPage />);
    expect(await screen.findByText("Final review")).toBeInTheDocument();
    expect(screen.getAllByText("Passed the gate")).toHaveLength(1);
    expect(screen.getByLabelText("Triage rule used")).toHaveTextContent("Escalation threshold 0.24");
    expect(screen.getByText(/Alerts tested \(2, matched to the profile\)/)).toBeInTheDocument();
    expect(screen.getByText("From the profile's services")).toBeInTheDocument();
    expect(screen.getByText(/Left out of the test \(1\)/)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Before you trust this result" })).toHaveTextContent(
      /identical to the version in use/);
    expect(screen.getByRole("link", { name: "Edit wording in the manual editor" })).toHaveAttribute(
      "href", "/triage/questions/new?from=1");
    expect(screen.getByRole("link", { name: "Start again from the built-in" })).toHaveAttribute(
      "href", "/triage/questions/new?from=0");
    expect(screen.queryByText("Why it failed")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Approve" }));
    expect(auth.api.approveQuestionSet).toHaveBeenCalledWith(1);
  });

  it("a failed gate explains each alert and re-runs with the person's alert changes", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft(profileRun(false)));
    render(<QuestionSetPage />);
    expect(await screen.findByText("Why it failed")).toBeInTheDocument();
    expect(screen.queryByText("Final review")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    const card = within(screen.getByRole("listitem", { name: "Alert gen-payment-service-03" }));
    expect(card.getByText("Serious alert skipped the AI")).toBeInTheDocument();
    expect(card.getByText("payment-service")).toBeInTheDocument();
    expect(card.getByText(ALERTS[0].alert)).toBeInTheDocument();
    expect(card.getByText(/Label: known failure mode/)).toBeInTheDocument();
    expect(card.getByText(/Skips the AI: severity 1 < 2 and escalation 0.19 < 0.24/)).toBeInTheDocument();
    expect(card.getByText(/Facts Jev had: tier critical; depends on fraud-service, payment-db/)).toBeInTheDocument();
    expect(card.getByText(/^Threshold boundary: escalation 0.19 is just under 0.24/)).toBeInTheDocument();
    const next = within(screen.getByRole("region", { name: "What to do next" }));
    expect(next.getByText(/Check the alert's expected label/)).toBeInTheDocument();
    expect(next.getByRole("link", { name: "Adjust the wording in the editor" })).toHaveAttribute(
      "href", "/triage/questions/new?from=1");
    expect(next.getByRole("link", { name: "Edit the profile's sample alerts" })).toHaveAttribute(
      "href", "/triage/profiles/p1");

    await userEvent.selectOptions(card.getByLabelText("Expected severity"), "1");
    await userEvent.click(next.getByRole("button", { name: "Re-run with 1 alert change" }));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText(/1 change\(s\) to the test alerts are included/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Run calibration" }));
    expect(auth.api.calibrateQuestionSet).toHaveBeenCalledWith(1, {
      alert_overrides: [{ id: "gen-payment-service-03", expected_severity: 1 }],
    });
  });

  it("leaving an alert out is sent as an exclusion, and earlier changes are kept", async () => {
    const run = profileRun(false);
    run.calibration_details!.alert_overrides = [{ id: "profile-09", exclude: true }];
    auth.api.getQuestionSet.mockResolvedValue(draft(run));
    render(<QuestionSetPage />);
    const card = within(await screen.findByRole("listitem", { name: "Alert gen-payment-service-03" }));
    expect(screen.getByText("1 earlier alert change is kept")).toBeInTheDocument();
    await userEvent.click(card.getByLabelText("Leave out of the next run"));
    expect(card.getByLabelText("Expected severity")).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Re-run with 1 alert change" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Run calibration" }));
    expect(auth.api.calibrateQuestionSet).toHaveBeenCalledWith(1, {
      alert_overrides: [{ id: "profile-09", exclude: true }, { id: "gen-payment-service-03", exclude: true }],
    });
  });

  it("viewers see the explanation but can't change or re-run anything", async () => {
    auth.state.me = viewer;
    auth.api.getQuestionSet.mockResolvedValue(draft(profileRun(false)));
    render(<QuestionSetPage />);
    expect(await screen.findByText("Why it failed")).toBeInTheDocument();
    expect(screen.queryByLabelText("Leave out of the next run")).toBeNull();
    expect(screen.queryByRole("button", { name: /Re-run/ })).toBeNull();
  });

  it("rejects a version that isn't a number", () => {
    nav.params = { version: "abc" };
    render(<QuestionSetPage />);
    expect(screen.getByText("There is no such version")).toBeInTheDocument();
    expect(auth.api.getQuestionSet).not.toHaveBeenCalled();
  });
});

// --- editor ------------------------------------------------------------------------

describe("Manual editor", () => {
  it("is for admins only", () => {
    auth.state.me = viewer;
    render(<NewQuestionSetPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.getQuestionSet).not.toHaveBeenCalled();
  });

  it("starts from the built-in, shows the difference and saves a draft", async () => {
    render(<NewQuestionSetPage />);
    const field = await screen.findByLabelText("Database");
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
    fireEvent.change(field, { target: { value: "orders-db lag." } });
    expect(screen.getByText("1 field differs")).toBeInTheDocument();
    expect(screen.getByText("Category: Database")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Why this change? (optional)"), "Clearer");
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(auth.api.createQuestionSet).toHaveBeenCalledWith({ questions: EDITED, rationale: "Clearer" });
    expect(nav.push).toHaveBeenCalledWith("/triage/questions/1");
  });

  it("starts from another version when asked", async () => {
    nav.search = new URLSearchParams("from=1");
    render(<NewQuestionSetPage />);
    expect(await screen.findByLabelText("Database")).toHaveValue("orders-db lag.");
    expect(screen.getByText("1 field differs")).toBeInTheDocument(); // from the built-in
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
  });

  it("saves unchanged wording tied to a profile", async () => {
    auth.api.listProfiles.mockResolvedValue([
      {
        id: "p1", sha256: "a".repeat(64), filename: "shop.yaml", uploaded_by: "ana@example.com",
        uploaded_at: "2026-12-02T10:00:00Z",
        summary: { system: "Shop", services: 1, dependencies: 0, sample_alerts: 2, notes_chars: 0 },
      },
    ]);
    render(<NewQuestionSetPage />);
    await screen.findByLabelText("Database");
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
    await userEvent.selectOptions(await screen.findByLabelText("System profile (optional)"), "p1");
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(auth.api.createQuestionSet).toHaveBeenCalledWith({ questions: SPEC, profile_id: "p1" });
  });

  it("stops on a local problem", async () => {
    render(<NewQuestionSetPage />);
    fireEvent.change(await screen.findByLabelText("Critical"), { target: { value: "Worst" } });
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(screen.getByText('Start this level with "Critical".')).toBeInTheDocument();
    expect(auth.api.createQuestionSet).not.toHaveBeenCalled();
  });

  it("shows the backend's problems next to the field", async () => {
    auth.api.createQuestionSet.mockRejectedValue(
      new ApiError(422, "The questions don't have the required shape", [
        "incident_category.criteria.database: mentions services not in this system: ghost-db",
      ]),
    );
    render(<NewQuestionSetPage />);
    fireEvent.change(await screen.findByLabelText("Database"), { target: { value: "ghost-db" } });
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("mentions services not in this system: ghost-db")).toBeInTheDocument();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("never offers AI drafting", async () => {
    render(<NewQuestionSetPage />);
    await screen.findByLabelText("Database");
    expect(screen.queryByText(/draft with ai|generate/i)).toBeNull();
  });
});

// --- profiles -------------------------------------------------------------------------

describe("System profile upload", () => {
  const check = {
    sha256: "a".repeat(64),
    summary: { system: "ShopFast", services: 1, dependencies: 1, sample_alerts: 0, notes_chars: 5 },
    warnings: [],
    content: {
      system: { name: "ShopFast" },
      services: [
        {
          id: "payment-service", tier: "critical", purpose: "Takes payments.",
          depends_on: [{ target: "payment-db", kind: "external" }], known_failure_modes: ["pool exhausted"],
        },
      ],
    },
  };
  const yaml = () => new File(["version: 1"], "shop.yaml");

  async function choose(label: RegExp, file: File) {
    await userEvent.upload(screen.getByLabelText(label), file, { applyAccept: false });
  }

  it("is for admins only", () => {
    auth.state.me = responder;
    render(<ProfilesPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.listProfiles).not.toHaveBeenCalled();
  });

  it("checks both files, shows what's in them and uploads without importing by default", async () => {
    auth.api.validateProfile.mockResolvedValue(check);
    auth.api.uploadProfile.mockResolvedValue({ id: "p1", import: null, warnings: [] });
    render(<ProfilesPage />);
    await choose(/Profile \(required\)/, yaml());
    await choose(/Notes \(optional\)/, new File(["# Hi!"], "notes.md"));
    await userEvent.click(screen.getByRole("button", { name: "Check files" }));
    expect(await screen.findByText("payment-db (external)")).toBeInTheDocument();
    expect(screen.getByText("pool exhausted")).toBeInTheDocument();
    expect(auth.api.uploadProfile).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Upload profile" }));
    expect(auth.api.uploadProfile).toHaveBeenCalledWith({
      content: "version: 1", filename: "shop.yaml", notes: "# Hi!", notes_filename: "notes.md", import_services: false,
    });
    expect(await screen.findByText("The service map was not changed.")).toBeInTheDocument();
  });

  describe("importing", () => {
    beforeEach(() => {
      auth.api.validateProfile.mockResolvedValue(check);
      auth.api.uploadProfile.mockResolvedValue({
        id: "p1", warnings: [],
        import: {
          services_created: ["a"], services_restored: [], services_updated: [], services_unchanged: [],
          services_retired: ["test-service"], dependencies: { created: 1, removed: 2 },
          errors: ["a -> b: service not found"],
        },
      });
    });

    async function startImport() {
      render(<ProfilesPage />);
      await choose(/Profile \(required\)/, yaml());
      await userEvent.click(screen.getByRole("button", { name: "Check files" }));
      await userEvent.click(await screen.findByRole("checkbox"));
      await userEvent.click(screen.getByRole("button", { name: "Upload and import" }));
    }

    it("says what the map already has and replaces it only after confirming", async () => {
      auth.api.listServices.mockResolvedValue([SERVICE, { ...SERVICE, id: "test-service" }]);
      await startImport();
      const dialog = within(await screen.findByRole("alertdialog"));
      expect(dialog.getByText(/already has 2 services/)).toBeInTheDocument();
      expect(dialog.getByText("1 service is not in this profile and will be removed:")).toBeInTheDocument();
      expect(dialog.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["test-service"]);
      expect(auth.api.uploadProfile).not.toHaveBeenCalled();
      await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      expect(auth.api.uploadProfile).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Upload and import" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Replace" }),
      );
      expect(auth.api.uploadProfile.mock.calls[0][0]).toMatchObject({ import_services: true });
      expect(await screen.findByText("a -> b: service not found")).toBeInTheDocument();
      expect(screen.getByText(/1 removed\. Dependencies: .*2 removed\./)).toBeInTheDocument();
    });

    it("doesn't ask when the map is empty", async () => {
      auth.api.listServices.mockResolvedValue([]);
      await startImport();
      expect(await screen.findByText("a -> b: service not found")).toBeInTheDocument();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("uploads nothing when the map can't be read", async () => {
      auth.api.listServices.mockRejectedValue(new ApiError(503, "The service map can't be reached"));
      await startImport();
      expect(await screen.findByText("The service map can't be reached")).toBeInTheDocument();
      expect(auth.api.uploadProfile).not.toHaveBeenCalled();
    });
  });

  it("shows and offers an example of each file, and describes the fields", async () => {
    render(<ProfilesPage />);
    expect(screen.getByLabelText("Example")).toHaveTextContent("depends_on:");
    expect(screen.getByText("critical, standard or low. Nothing else.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "JSON" }));
    expect(JSON.parse(screen.getByLabelText("Example").textContent ?? "").version).toBe(1);
    const link = screen.getByRole("link", { name: "Download profile-example.json" });
    expect(link).toHaveAttribute("download", "profile-example.json");
    await userEvent.click(screen.getByRole("button", { name: "Notes (Markdown)" }));
    expect(screen.getByLabelText("Example")).toHaveTextContent("# Notes from the platform team");
  });

  it("lists every problem the backend found", async () => {
    auth.api.validateProfile.mockRejectedValue(new ApiError(422, "The profile isn't valid", ["services: required", "x: extra"]));
    render(<ProfilesPage />);
    await choose(/Profile \(required\)/, yaml());
    await userEvent.click(screen.getByRole("button", { name: "Check files" }));
    expect(await screen.findByText("services: required")).toBeInTheDocument();
    expect(screen.getByText("x: extra")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Upload/ })).toBeNull();
  });

  it.each([
    ["a Markdown file as the profile", new File(["# x"], "x.md"), "Choose a .json, .yaml or .yml file."],
    ["an empty file", new File([], "x.yaml"), "The file is empty."],
    ["a file that is too big", new File(["x".repeat(65 * 1024)], "x.json"), "The file is 65 KB; the limit is 64 KB."],
  ])("refuses %s", async (_name, file, message) => {
    render(<ProfilesPage />);
    await choose(/Profile \(required\)/, file);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check files" })).toBeDisabled();
  });

  it("drops the old check when another file is chosen", async () => {
    auth.api.validateProfile.mockResolvedValue(check);
    render(<ProfilesPage />);
    await choose(/Profile \(required\)/, yaml());
    await userEvent.click(screen.getByRole("button", { name: "Check files" }));
    expect(await screen.findByRole("button", { name: "Upload profile" })).toBeInTheDocument();
    await choose(/Profile \(required\)/, new File(["{}"], "other.json"));
    expect(screen.queryByRole("button", { name: "Upload profile" })).toBeNull();
  });
});

describe("Profile editing", () => {
  const row = {
    id: "p1", sha256: "a".repeat(64), filename: "shop.json", uploaded_by: "ana@example.com",
    uploaded_at: "2026-12-02T10:00:00Z",
    summary: { system: "Shop", services: 1, dependencies: 0, sample_alerts: 0, notes_chars: 7 },
  };
  const content = { system: { name: "Shop" }, services: [{ id: "cart-service" }], notes: "# Notes" };
  const result = { sha256: "b".repeat(64), summary: row.summary, warnings: [], content };

  beforeEach(() => {
    nav.params = { id: "p1" };
    auth.api.getProfile.mockResolvedValue({ ...row, content, yaml: "version: 1\n" });
    auth.api.validateProfile.mockResolvedValue(result);
    auth.api.uploadProfile.mockResolvedValue({ ...row, id: "p2", import: null, warnings: [] });
  });

  it("is linked from the list", async () => {
    auth.api.listProfiles.mockResolvedValue([row]);
    render(<ProfilesPage />);
    expect(await screen.findByRole("link", { name: /^Edit Shop/ })).toHaveAttribute("href", "/triage/profiles/p1");
  });

  it("is for admins only", () => {
    auth.state.me = responder;
    render(<EditProfilePage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.getProfile).not.toHaveBeenCalled();
  });

  it("checks the edited text and saves it as a new YAML profile", async () => {
    render(<EditProfilePage />);
    const box = await screen.findByLabelText("Profile (YAML)");
    expect(screen.getByLabelText("Notes (Markdown, optional)")).toHaveValue("# Notes");
    expect(screen.getByRole("button", { name: "Check changes" })).toBeDisabled();
    fireEvent.change(box, { target: { value: "version: 1\n# edited" } });
    await userEvent.click(screen.getByRole("button", { name: "Check changes" }));
    await userEvent.click(await screen.findByRole("button", { name: "Upload profile" }));
    expect(auth.api.uploadProfile).toHaveBeenCalledWith({
      content: "version: 1\n# edited", filename: "shop.yaml", notes: "# Notes", notes_filename: "notes.md",
      import_services: false,
    });
    expect(await screen.findByText("The service map was not changed.")).toBeInTheDocument();
  });

  it("drops the check when the text changes again, and leaves out emptied notes", async () => {
    render(<EditProfilePage />);
    fireEvent.change(await screen.findByLabelText("Notes (Markdown, optional)"), { target: { value: " " } });
    await userEvent.click(screen.getByRole("button", { name: "Check changes" }));
    expect(auth.api.validateProfile).toHaveBeenCalledWith({ content: "version: 1\n", filename: "shop.yaml" });
    expect(await screen.findByRole("button", { name: "Upload profile" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Profile (YAML)"), { target: { value: "version: 2" } });
    expect(screen.queryByRole("button", { name: "Upload profile" })).toBeNull();
  });

  it("shows every problem", async () => {
    auth.api.validateProfile.mockRejectedValue(new ApiError(422, "The profile isn't valid", ["version: Input should be 1"]));
    render(<EditProfilePage />);
    fireEvent.change(await screen.findByLabelText("Profile (YAML)"), { target: { value: "version: 2" } });
    await userEvent.click(screen.getByRole("button", { name: "Check changes" }));
    expect(await screen.findByText("version: Input should be 1")).toBeInTheDocument();
  });

  it("says so when an old profile can't be edited", async () => {
    auth.api.getProfile.mockResolvedValue({ ...row, summary: null, content: {}, yaml: null });
    render(<EditProfilePage />);
    expect(await screen.findByText(/can't be edited/)).toBeInTheDocument();
  });
});

// --- services -----------------------------------------------------------------------------

describe("Services", () => {
  it("lists the facts", async () => {
    auth.state.me = viewer;
    render(<ServicesPage />);
    expect(await screen.findByRole("link", { name: "Payment Service" })).toHaveAttribute("href", "/services/payment-service");
    expect(screen.getByText("pool exhausted")).toBeInTheDocument();
  });

  it.each([[viewer], [responder]])("can't be edited by other roles", async (me) => {
    auth.state.me = me;
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    expect(await screen.findByText("Takes card payments.")).toBeInTheDocument();
    expect(screen.getByText("payment-db (TCP)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("lets an admin change the facts", async () => {
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.selectOptions(screen.getByLabelText("Tier"), "standard");
    fireEvent.change(screen.getByLabelText("Purpose"), { target: { value: "  " } });
    fireEvent.change(screen.getByLabelText("Known failure modes"), { target: { value: "a\n\n b \na" } });
    await userEvent.click(screen.getByRole("button", { name: "Save facts" }));
    expect(auth.api.updateService).toHaveBeenCalledWith("payment-service", {
      tier: "standard", purpose: null, known_failure_modes: ["a", "b"],
    });
    expect(await screen.findByText(/Saved/)).toBeInTheDocument();
  });

  it("keeps the form open when saving fails", async () => {
    auth.api.updateService.mockRejectedValue(new ApiError(403, "Admins only"));
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Save facts" }));
    expect(await screen.findByText("Admins only")).toBeInTheDocument();
    expect(screen.getByLabelText("Purpose")).toHaveValue("Takes card payments.");
  });

  it("doesn't edit a retired service", async () => {
    auth.api.getService.mockResolvedValue({ ...SERVICE, retired_at: "2026-11-01T00:00:00Z" });
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    expect(await screen.findByText(/This service is retired/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});
