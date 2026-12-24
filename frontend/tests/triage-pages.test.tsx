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
import EditQuestionSetPage from "@/app/(app)/triage/questions/[version]/edit/page";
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

const TEST_ALERTS = {
  source: "profile",
  alerts: [
    {
      id: "gen-rubric-01", service_id: "cart-service", alert: "cart-service: 25% of requests fail", source: "rubric",
      expected_category: "application", expected_severity: 3,
      label_basis: "severity rubric 'core-large': roughly a fifth or more failing → Critical", warnings: [],
    },
    {
      id: "profile-01", service_id: "cart-service", alert: "Cart totals wrong", source: "profile",
      expected_category: "application", expected_severity: 2, warnings: [],
    },
  ],
  excluded: [{ id: "cal-01", service_id: "api-gateway", reasons: ["service 'api-gateway' is not in this profile"] }],
  counts: { rubric: 1, profile: 1 },
  overrides: [],
  services: ["cart-service"],
  summary: "2 alerts: 1 from the profile's samples, 1 on the severity level boundaries",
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
    editQuestionSet: vi.fn(async () => ({ ...draft(), cleared: [] })),
    calibrateQuestionSet: vi.fn(async () => ({ samples: 22, jev_calls: 44 })),
    approveQuestionSet: vi.fn(),
    rejectQuestionSet: vi.fn(),
    activateQuestionSet: vi.fn(),
    listProfiles: vi.fn(async () => []),
    myOncall: vi.fn(async () => ({ on_call_now: [], shifts: [], paged: [] })),
    incidentPaging: vi.fn(async () => ({ paging: null, pageable: false })),
    notifications: vi.fn(async () => ({ unread: 0, items: [] })),
    markNotificationsRead: vi.fn(async () => ({ marked: 0 })),
    updateMe: vi.fn(async () => ({})),
    getProfile: vi.fn(),
    validateProfile: vi.fn(),
    uploadProfile: vi.fn(),
    draftQuestionSet: vi.fn(),
    getProfileTestAlerts: vi.fn(async () => TEST_ALERTS),
    listServices: vi.fn(async () => [{ ...SERVICE, depends_on: 1, used_by: 1 }]),
    listRunbooks: vi.fn(async () => []),
    getService: vi.fn(async () => SERVICE),
    serviceDependencies: vi.fn(async () => []),
    listIncidents: vi.fn(async () => []),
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

  it("treats an old unfinished run as stopped; a pass stays a pass whichever version is active", () => {
    const cal = { status: "running" as const, started_at: "2026-12-02T10:00:00Z" };
    expect(calibrationRunning({ calibration: cal }, new Date("2026-12-02T10:05:00Z"))).toBe(true);
    expect(calibrationRunning({ calibration: cal }, new Date("2026-12-02T10:20:00Z"))).toBe(false);
    expect(gatePassed(draft(calibrated(true, 0)), 0)).toBe(true);
    expect(gatePassed(draft(calibrated(true, 0)), 2)).toBe(true);
    expect(gatePassed(draft(calibrated(false, 0)))).toBe(false);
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
    [admin, ["Alerts & tickets", "Services", "Maintenance", "Admin"], ["System profile", "Questions", "AI feedback"], []],
    [viewer, ["Alerts & tickets", "Services", "Maintenance"], [], ["Admin", "Incidents"]],
    [responder, ["Alerts & tickets", "Services", "Maintenance"], [], ["Admin", "Incidents"]],
  ])("shows what the role may open", async (me, shown, inMenu, hidden) => {
    auth.state.me = me;
    render(<AppShell>content</AppShell>);
    const nav = screen.getByRole("navigation", { name: "Main" });
    for (const name of shown) expect(within(nav).getByRole("link", { name })).toBeInTheDocument();
    // Triage setup is a menu, for administrators only: its pages appear once it is opened.
    expect(within(nav).queryByRole("link", { name: "Questions" })).toBeNull();
    if (inMenu.length) {
      await userEvent.click(within(nav).getByRole("button", { name: "Triage setup" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(inMenu);
    } else {
      expect(within(nav).queryByRole("button", { name: "Triage setup" })).toBeNull();
    }
    for (const name of hidden) expect(screen.queryByRole("menuitem", { name })).toBeNull();
    for (const name of hidden) expect(within(nav).queryByRole("link", { name })).toBeNull();
    // File a ticket lives on the Alerts & tickets page, not in the top bar.
    expect(screen.queryByRole("link", { name: "File a ticket" })).toBeNull();
    await waitFor(() => expect(auth.api.health).toHaveBeenCalled());
  });

  it("links the menu's pages", async () => {
    auth.state.me = admin;
    render(<AppShell>content</AppShell>);
    await userEvent.click(screen.getByRole("button", { name: "Triage setup" }));
    expect(await screen.findByRole("menuitem", { name: "System profile" })).toHaveAttribute("href", "/triage/profiles");
    expect(screen.getByRole("menuitem", { name: "Questions" })).toHaveAttribute("href", "/triage/questions");
    await waitFor(() => expect(auth.api.health).toHaveBeenCalled());
  });

  it("shows who is signed in, a link to Settings, and an account menu", async () => {
    auth.state.me = admin;
    render(<AppShell>content</AppShell>);
    const account = screen.getByRole("button", { name: "Account menu" });
    expect(account.querySelector("svg")).not.toBeNull();
    const settings = screen.getByRole("link", { name: "Settings" });
    expect(settings).toHaveAttribute("href", "/settings");
    // The bell, then settings, then the person.
    const bell = screen.getByRole("button", { name: /Notifications/ });
    expect(bell.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(settings.compareDocumentPosition(account) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(screen.queryByText(/active incident/)).toBeNull();

    await userEvent.click(account);
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["My Profile", "Sign out"]);
    expect(menu.getByRole("menuitem", { name: "My Profile" })).toHaveAttribute("href", "/account");
    const signOut = menu.getByRole("menuitem", { name: "Sign out" });
    expect(signOut).toHaveClass("text-destructive");
    await userEvent.click(signOut);
    expect(auth.signOut).toHaveBeenCalled();
    await waitFor(() => expect(auth.api.health).toHaveBeenCalled());
  });
});

// --- versions ------------------------------------------------------------------------

describe("Versions list", () => {
  it.each([[viewer], [responder]])("is for administrators only", (me) => {
    auth.state.me = me;
    render(<QuestionSetsPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.listQuestionSets).not.toHaveBeenCalled();
  });

  it("shows the active version and threshold", async () => {
    render(<QuestionSetsPage />);
    expect(await screen.findByRole("link", { name: "Built-in (version 0)" })).toBeInTheDocument();
    expect(screen.getByText("0.24")).toBeInTheDocument();
  });

  it("offers no rollback when the built-in is active", async () => {
    render(<QuestionSetsPage />);
    expect(await screen.findByRole("link", { name: "New question set" })).toBeInTheDocument();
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
    expect(screen.getAllByText(/serious alerts would skip the AI analysis: cal-09/i)).toHaveLength(2);
    // A one-line verdict in plain words, and how calibration works.
    expect(screen.getByText(/^Didn't pass: 1 serious alert would skip the AI analysis/)).toBeInTheDocument();
    expect(screen.getByText("How calibration works")).toBeInTheDocument();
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

  it("keeps a pass valid when another version becomes active", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft(calibrated(true, 0)));
    auth.api.listQuestionSets.mockResolvedValue(setList(2, []));
    render(<QuestionSetPage />);
    expect(await screen.findByRole("button", { name: "Approve" })).toBeInTheDocument();
    expect(screen.queryByText(/is active now/)).toBeNull();
  });

  it("activates an approved version and shows a refusal", async () => {
    auth.api.getQuestionSet.mockResolvedValue(draft({ status: "approved", ...calibrated(true) }));
    auth.api.activateQuestionSet.mockRejectedValue(new ApiError(409, "Someone else activated another version"));
    render(<QuestionSetPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Activate" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Activate" }));
    expect(auth.api.activateQuestionSet).toHaveBeenCalledWith(1);
    expect(
      await screen.findByText("Someone else activated another version"),
    ).toBeInTheDocument();
  });

  it("warns before activating a version made from an older profile, and still allows it", async () => {
    auth.api.getQuestionSet.mockResolvedValue(
      draft({
        status: "approved",
        ...calibrated(true),
        profile_id: "p0",
        profile_name: "Shop",
        profile_is_current: false,
      }),
    );
    render(<QuestionSetPage />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Activate" }),
    );
    const dialog = within(
      screen.getByRole("alertdialog", {
        name: "Activate a version made from an older profile?",
      }),
    );
    expect(
      dialog.getByText(/made from an older Shop profile/),
    ).toBeInTheDocument();
    await userEvent.click(
      dialog.getByRole("button", { name: "Activate anyway" }),
    );
    expect(auth.api.activateQuestionSet).toHaveBeenCalledWith(1);
  });

  it("warns on the versions page when the live version is from an older profile", async () => {
    auth.api.listQuestionSets.mockResolvedValue({
      ...setList(4, [
        draft({
          version: 4,
          status: "active",
          active: true,
          profile_id: "p0",
          profile_name: "Shop",
        }),
        builtin(false),
      ]),
      current_profile_id: "p1",
    });
    render(<QuestionSetsPage />);
    expect(
      await screen.findByText("The live questions come from an older profile"),
    ).toBeInTheDocument();
  });

  it.each([[viewer], [responder]])("is for administrators only", (me) => {
    auth.state.me = me;
    render(<QuestionSetPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.getQuestionSet).not.toHaveBeenCalled();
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
    expect(screen.getByText(/^Passed: every serious test alert still gets an AI analysis/)).toBeInTheDocument();
    expect(screen.getByLabelText("Triage rule used")).toHaveTextContent("Escalation threshold 0.24");
    expect(screen.getByText(/Alerts tested \(2, matched to the profile\)/)).toBeInTheDocument();
    expect(screen.getByText("From the profile's services")).toBeInTheDocument();
    expect(screen.getByText(/Left out of the test \(1\)/)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Compared with version 0" })).toHaveTextContent(
      /identical to the version in use/);
    // The final review only reviews: no editing or starting again from there.
    const review = screen.getByRole("region", { name: "Final review" });
    expect(within(review).queryByRole("link")).toBeNull();
    expect(review).toHaveTextContent("Approve itConfirms the set is ready.");
    expect(screen.queryByRole("link", { name: "Start again from the built-in" })).toBeNull();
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

  it("rejects a version that isn't a number", () => {
    nav.params = { version: "abc" };
    render(<QuestionSetPage />);
    expect(screen.getByText("There is no such version")).toBeInTheDocument();
    expect(auth.api.getQuestionSet).not.toHaveBeenCalled();
  });
});

// --- editor ------------------------------------------------------------------------

/** Type each box's suggested (grey) text into it. */
function fillSuggested() {
  document.querySelectorAll<HTMLTextAreaElement>("textarea[required]").forEach((box) => {
    if (box.id !== "rationale") fireEvent.change(box, { target: { value: box.placeholder } });
  });
}

describe("Manual editor", () => {
  it("is for admins only", () => {
    auth.state.me = viewer;
    render(<NewQuestionSetPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.getQuestionSet).not.toHaveBeenCalled();
  });

  it("starts empty, with the suggested text greyed out, and needs every box and a description", async () => {
    render(<NewQuestionSetPage />);
    expect(screen.getByRole("heading", { name: "New question set" })).toBeInTheDocument();
    const field = await screen.findByLabelText("Database");
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("placeholder", "Database issue.");
    expect(screen.queryByText("Your changes")).toBeNull();
    expect(screen.getByText(/boxes are still empty/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(auth.api.createQuestionSet).not.toHaveBeenCalled();
    expect(screen.getAllByText("Write this question (the grey text is only a suggestion).").length).toBeGreaterThan(1);
    expect(screen.getAllByText("Describe what this question set is for.").length).toBeGreaterThan(0);

    fillSuggested();
    fireEvent.change(field, { target: { value: "orders-db lag." } });
    await userEvent.type(screen.getByLabelText("Description"), "Clearer");
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(auth.api.createQuestionSet).toHaveBeenCalledWith({ questions: EDITED, rationale: "Clearer" });
    expect(nav.push).toHaveBeenCalledWith("/triage/questions/1");
  });

  it("starts from another version when copying one", async () => {
    nav.search = new URLSearchParams("from=1");
    render(<NewQuestionSetPage />);
    expect(await screen.findByLabelText("Database")).toHaveValue("orders-db lag.");
    expect(screen.getByRole("heading", { name: "Copy of version 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
  });

  it("saves a copy's unchanged wording tied to a profile", async () => {
    nav.search = new URLSearchParams("from=1");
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
    await userEvent.type(screen.getByLabelText("Description"), "For Shop");
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(auth.api.createQuestionSet).toHaveBeenCalledWith({ questions: EDITED, rationale: "For Shop", profile_id: "p1" });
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
    await screen.findByLabelText("Database");
    fillSuggested();
    fireEvent.change(screen.getByLabelText("Database"), { target: { value: "ghost-db" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Ghosts" } });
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

describe("Editing a draft", () => {
  it("changes an AI draft in place before calibration", async () => {
    nav.params = { version: "1" };
    auth.api.getQuestionSet.mockImplementation(async (v: number) =>
      v === 0 ? builtin() : draft({ drafted_by_model: "gpt-oss-120b", editable: true, rationale: "AI's reasons" }),
    );
    render(<EditQuestionSetPage />);
    const field = await screen.findByLabelText("Database");
    expect(screen.getByRole("heading", { name: "Edit Version 1" })).toBeInTheDocument();
    expect(screen.getByText(/AI draft\. Review the wording/)).toBeInTheDocument();
    expect(screen.queryByText("Saving means calibrating again")).toBeNull();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, "orders-db replication is behind.");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(auth.api.editQuestionSet).toHaveBeenCalled());
    const [version, body] = auth.api.editQuestionSet.mock.calls[0];
    expect(version).toBe(1);
    expect(body.questions.incident_category.criteria.database).toBe("orders-db replication is behind.");
    expect(body.rationale).toBe("AI's reasons");
    expect(auth.api.createQuestionSet).not.toHaveBeenCalled();
    expect(nav.push).toHaveBeenCalledWith("/triage/questions/1");
  });

  it("warns that editing after calibration or approval means calibrating again", async () => {
    nav.params = { version: "1" };
    auth.api.getQuestionSet.mockImplementation(async (v: number) =>
      v === 0 ? builtin() : draft({ ...calibrated(true), status: "approved", editable: true }),
    );
    render(<EditQuestionSetPage />);
    await userEvent.type(await screen.findByLabelText("Database"), " More.");
    expect(screen.getByText("Saving means calibrating again")).toBeInTheDocument();
    expect(screen.getByText(/clears its calibration result and its approval/)).toBeInTheDocument();
  });

  it("sends a live version to 'Edit a copy'", async () => {
    nav.params = { version: "1" };
    auth.api.getQuestionSet.mockImplementation(async (v: number) =>
      v === 0 ? builtin() : draft({ status: "active", active: true, editable: false }),
    );
    render(<EditQuestionSetPage />);
    expect(await screen.findByText("This version can't be changed in place")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit a copy instead" })).toHaveAttribute(
      "href",
      "/triage/questions/new?from=1",
    );
    expect(screen.queryByLabelText("Database")).toBeNull();
  });

  it("offers 'Edit questions' on an editable version, with its description, date and profile", async () => {
    nav.params = { version: "1" };
    auth.api.getQuestionSet.mockImplementation(async (v: number) =>
      v === 0
        ? builtin()
        : draft({
            drafted_by_model: "gpt-oss-120b",
            editable: true,
            edited_by: "ana@example.com",
            edited_at: "2026-12-09T09:00:00Z",
            rationale: "Questions for the Shop system",
            profile_id: "p1",
            profile_name: "Shop",
            approved_by: "ana@example.com",
            origin: {
              by: "ai",
              questions: { incident_category: "ai_edited", severity: "rubric", needs_escalation: "unchanged" },
            },
          }),
    );
    render(<QuestionSetPage />);
    expect(await screen.findByRole("link", { name: "Edit questions" })).toHaveAttribute("href", "/triage/questions/1/edit");
    expect(screen.getByText("Questions for the Shop system")).toBeInTheDocument();
    expect(screen.getByText("2 Dec 2026")).toBeInTheDocument(); // only the date
    expect(screen.getByRole("link", { name: "Shop" })).toHaveAttribute("href", "/triage/profiles/p1");
    expect(screen.queryByRole("link", { name: "Its system profile" })).toBeNull();
    expect(screen.getByText("Approved by ana@example.com")).toHaveClass("italic");
    // The questions themselves, not a comparison with the built-in.
    expect(screen.getByRole("heading", { name: "Questions" })).toBeInTheDocument();
    expect(screen.queryByText("What changes")).toBeNull();
    expect(screen.getByText("Written by the AI, edited by hand")).toBeInTheDocument();
  });

  it("offers 'Edit a copy' rather than editing a live version", async () => {
    nav.params = { version: "1" };
    auth.api.getQuestionSet.mockImplementation(async (v: number) =>
      v === 0 ? builtin(false) : draft({ status: "active", active: true, editable: false }),
    );
    render(<QuestionSetPage />);
    expect(await screen.findByRole("link", { name: "Edit a copy" })).toHaveAttribute(
      "href",
      "/triage/questions/new?from=1",
    );
    expect(screen.queryByRole("link", { name: "Edit wording" })).toBeNull();
  });
});

describe("Calibration runs", () => {
  const CHANGES_FAILED = {
    candidate: 47, baseline: 48, total: 53, gained: ["gen-fraud-service-01"],
    lost: ["gen-inventory-service-02", "cal-07"], margin: 2, within_noise: true,
  };
  const FAILED_RUN = {
    status: "completed" as const, started_at: "2026-12-09T19:44:00Z", finished_at: "2026-12-09T19:45:50Z",
    started_by: "ana@example.com", baseline_version: 0, samples: 53, ended_by: "rerun" as const,
    gate: { passed: false, failures: ["category accuracy drops from 48 to 47 of 53"] },
    category_changes: CHANGES_FAILED,
    candidate: { version: 1, metrics: metrics(47) }, baseline: { version: 0, metrics: metrics(48) },
  };

  it("explains a category failure with both directions and says when it's within normal variation", async () => {
    nav.params = { version: "1" };
    const failed = calibrated(false);
    failed.calibration!.gate = FAILED_RUN.gate;
    failed.calibration_details = { ...failed.calibration_details!, gate: FAILED_RUN.gate, category_changes: CHANGES_FAILED,
      gate_notes: ["Category accuracy is 47 vs 48 of 53: the same wording can score up to 2 alerts apart between runs."] };
    auth.api.getQuestionSet.mockImplementation(async (v: number) => (v === 0 ? builtin() : draft(failed)));
    render(<QuestionSetPage />);
    const why = await screen.findByRole("region", { name: "Gate criteria that failed" });
    expect(why).toHaveTextContent("category accuracy drops from 48 to 47 of 53");
    const comparisons = screen.getAllByRole("region", { name: "Category comparison" });
    expect(comparisons.length).toBeGreaterThan(0);
    const c = within(comparisons[comparisons.length - 1]);
    expect(comparisons[comparisons.length - 1]).toHaveTextContent(
      "Version 1 got 47 of 53 right; the reference (built-in (version 0)) got 48.",
    );
    expect(c.getByText("gen-fraud-service-01")).toBeInTheDocument();
    expect(c.getByText("cal-07")).toBeInTheDocument();
    expect(c.getByText("A gap of 1: within normal variation")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Before you act on this result" })).toHaveTextContent(/up to 2 alerts apart/);
  });

  it("keeps earlier runs and warns when the same wording failed before passing", async () => {
    nav.params = { version: "1" };
    auth.api.listQuestionSets.mockResolvedValue(setList(0, [{ ...draft(calibrated(true)), editable: true }]));
    auth.api.getQuestionSet.mockImplementation(async (v: number) =>
      v === 0 ? builtin() : draft({ ...calibrated(true), editable: true, calibration_history: [FAILED_RUN] }),
    );
    render(<QuestionSetPage />);
    expect(await screen.findByText("This wording failed an earlier run before passing")).toBeInTheDocument();
    const history = within(screen.getByRole("listitem", { name: "Earlier run 1" }));
    expect(history.getByText("Failed the gate")).toBeInTheDocument();
    expect(history.getByText("Same wording, calibrated again after this run")).toBeInTheDocument();
    expect(history.getByText("category accuracy drops from 48 to 47 of 53")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Earlier calibration runs (1)" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit questions" })).toHaveAttribute("href", "/triage/questions/1/edit");
  });

  it("doesn't hold a run of older wording against the current one", async () => {
    nav.params = { version: "1" };
    auth.api.getQuestionSet.mockImplementation(async (v: number) =>
      v === 0 ? builtin() : draft({ ...calibrated(true), calibration_history: [{ ...FAILED_RUN, ended_by: "edit" }] }),
    );
    render(<QuestionSetPage />);
    expect(await screen.findByText("The wording was edited after this run")).toBeInTheDocument();
    expect(screen.queryByText(/failed an earlier run before passing/)).toBeNull();
  });
});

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

  const UPLOAD = "Upload and load into the map";
  const changes = {
    added: ["cart-service"],
    restored: [],
    updated: ["payment-service"],
    unchanged: [],
    retired: ["test-service"],
    links_added: 1,
    links_removed: 2,
  };

  it("checks both files, shows what's in them and what the map would change, and uploads after confirming", async () => {
    auth.api.validateProfile.mockResolvedValue({
      ...check,
      map_changes: changes,
    });
    auth.api.uploadProfile.mockResolvedValue({
      id: "p1",
      import: null,
      warnings: [],
    });
    render(<ProfilesPage />);
    await choose(/Profile \(required\)/, yaml());
    await choose(/Notes \(optional\)/, new File(["# Hi!"], "notes.md"));
    await userEvent.click(screen.getByRole("button", { name: "Check files" }));
    expect(await screen.findByText("payment-db (external)")).toBeInTheDocument();
    expect(screen.getByText("pool exhausted")).toBeInTheDocument();
    const preview = screen.getByRole("list", { name: "Service map changes" });
    expect(within(preview).getByText(/1 service retired/)).toBeInTheDocument();
    expect(within(preview).getByText("test-service")).toBeInTheDocument();
    expect(
      within(preview).getByText("2 dependency links closed"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull(); // every upload loads the map
    await userEvent.click(screen.getByRole("button", { name: UPLOAD }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(auth.api.uploadProfile).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(auth.api.uploadProfile).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: UPLOAD }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Upload",
      }),
    );
    expect(auth.api.uploadProfile).toHaveBeenCalledWith({
      content: "version: 1",
      filename: "shop.yaml",
      notes: "# Hi!",
      notes_filename: "notes.md",
      import_services: true,
    });
  });

  it("sends the optional label with the upload", async () => {
    auth.api.validateProfile.mockResolvedValue({ ...check, map_changes: changes });
    auth.api.uploadProfile.mockResolvedValue({ id: "p1", import: null, warnings: [] });
    render(<ProfilesPage />);
    await choose(/Profile \(required\)/, yaml());
    await userEvent.click(screen.getByRole("button", { name: "Check files" }));
    await userEvent.type(await screen.findByLabelText("Label (optional)"), "  Added fraud checks ");
    await userEvent.click(screen.getByRole("button", { name: UPLOAD }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Upload" }));
    expect(auth.api.uploadProfile.mock.calls[0][0]).toMatchObject({ label: "Added fraud checks" });
  });

  it("says when the map can't be previewed, and still uploads after confirming", async () => {
    auth.api.validateProfile.mockResolvedValue({ ...check, map_changes: null });
    auth.api.uploadProfile.mockResolvedValue({
      id: "p1",
      import: null,
      warnings: [],
    });
    render(<ProfilesPage />);
    await choose(/Profile \(required\)/, yaml());
    await userEvent.click(screen.getByRole("button", { name: "Check files" }));
    expect(
      await screen.findByText(/can't be read right now/),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: UPLOAD }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Upload",
      }),
    );
    expect(auth.api.uploadProfile).toHaveBeenCalled();
  });

  describe("importing", () => {
    beforeEach(() => {
      auth.api.validateProfile.mockResolvedValue({
        ...check,
        map_changes: changes,
      });
      auth.api.uploadProfile.mockResolvedValue({
        id: "p1", warnings: [],
        import: {
          services_created: ["a"], services_restored: [], services_updated: [], services_unchanged: [],
          services_retired: ["test-service"], dependencies: { created: 1, removed: 2 },
          errors: ["a -> b: service not found"],
        },
      });
    });

    it("shows what the import did", async () => {
      render(<ProfilesPage />);
      await choose(/Profile \(required\)/, yaml());
      await userEvent.click(
        screen.getByRole("button", { name: "Check files" }),
      );
      await userEvent.click(
        await screen.findByRole("button", { name: UPLOAD }),
      );
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "Upload",
        }),
      );
      expect(
        await screen.findByText("a -> b: service not found"),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/1 removed\. Dependencies: .*2 removed\./),
      ).toBeInTheDocument();
    });

    it("shows a failed upload", async () => {
      auth.api.uploadProfile.mockRejectedValue(
        new ApiError(503, "The service map can't be reached"),
      );
      render(<ProfilesPage />);
      await choose(/Profile \(required\)/, yaml());
      await userEvent.click(
        screen.getByRole("button", { name: "Check files" }),
      );
      await userEvent.click(
        await screen.findByRole("button", { name: UPLOAD }),
      );
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "Upload",
        }),
      );
      expect(
        await screen.findByText("The service map can't be reached"),
      ).toBeInTheDocument();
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
    expect(
      await screen.findByRole("button", { name: UPLOAD }),
    ).toBeInTheDocument();
    await choose(/Profile \(required\)/, new File(["{}"], "other.json"));
    expect(screen.queryByRole("button", { name: UPLOAD })).toBeNull();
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
    expect(await screen.findByRole("link", { name: "Open profile and its test alerts" })).toHaveAttribute(
      "href",
      "/triage/profiles/p1",
    );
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
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.change(box, { target: { value: "version: 1\n# edited" } });
    await userEvent.click(
      screen.getByRole("button", { name: "Save changes" }),
    );
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Confirm and save",
      }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Save",
      }),
    );
    expect(auth.api.uploadProfile).toHaveBeenCalledWith({
      content: "version: 1\n# edited",
      filename: "shop.yaml",
      notes: "# Notes",
      notes_filename: "notes.md",
      import_services: true,
    });
    expect(await screen.findByText("The service map was not changed.")).toBeInTheDocument();
    expect(screen.getByText("Changes saved")).toBeInTheDocument();
  });

  it("asks for a review after Save changes, before anything is saved", async () => {
    render(<EditProfilePage />);
    fireEvent.change(await screen.findByLabelText("Profile (YAML)"), { target: { value: "version: 1\n# edited" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Review your changes")).toBeInTheDocument();
    expect(auth.api.uploadProfile).not.toHaveBeenCalled();
  });

  it("jumps to the editor from the Edit button at the top", async () => {
    const original = Element.prototype.scrollIntoView;
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      render(<EditProfilePage />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
      expect(scrolled.mock.contexts[0]).toContainElement(screen.getByRole("heading", { name: "Edit this profile" }));
      expect(screen.getByLabelText("Profile (YAML)")).toHaveFocus();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("drops the check when the text changes again, and leaves out emptied notes", async () => {
    render(<EditProfilePage />);
    fireEvent.change(
      await screen.findByLabelText("Notes (Markdown, optional)"),
      { target: { value: " " } },
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Save changes" }),
    );
    expect(auth.api.validateProfile).toHaveBeenCalledWith({
      content: "version: 1\n",
      filename: "shop.yaml",
    });
    expect(
      await screen.findByRole("button", {
        name: "Confirm and save",
      }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Profile (YAML)"), {
      target: { value: "version: 2" },
    });
    expect(
      screen.queryByRole("button", { name: "Confirm and save" }),
    ).toBeNull();
  });

  it("adds, changes and clears a label", async () => {
    auth.api.setProfileLabel = vi.fn(async () => row);
    render(<EditProfilePage />);
    expect(await screen.findByText("No label")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add a label" }));
    await userEvent.type(screen.getByLabelText("Label"), "Q4 map");
    await userEvent.click(screen.getByRole("button", { name: "Save label" }));
    expect(auth.api.setProfileLabel).toHaveBeenCalledWith("p1", "Q4 map");
    await waitFor(() => expect(auth.api.getProfile).toHaveBeenCalledTimes(2));
  });

  it("shows the label it has, and clears it when emptied", async () => {
    auth.api.getProfile.mockResolvedValue({ ...row, label: "Q4 map", content, yaml: "version: 1\n" });
    auth.api.setProfileLabel = vi.fn(async () => row);
    render(<EditProfilePage />);
    expect(await screen.findByText("Label: “Q4 map”")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Change label" }));
    await userEvent.clear(screen.getByLabelText("Label"));
    await userEvent.click(screen.getByRole("button", { name: "Save label" }));
    expect(auth.api.setProfileLabel).toHaveBeenCalledWith("p1", null);
  });

  it("shows every problem", async () => {
    auth.api.validateProfile.mockRejectedValue(new ApiError(422, "The profile isn't valid", ["version: Input should be 1"]));
    render(<EditProfilePage />);
    fireEvent.change(await screen.findByLabelText("Profile (YAML)"), { target: { value: "version: 2" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("version: Input should be 1")).toBeInTheDocument();
  });

  it("says so when an old profile can't be edited", async () => {
    auth.api.getProfile.mockResolvedValue({ ...row, summary: null, content: {}, yaml: null });
    render(<EditProfilePage />);
    expect(await screen.findByText(/can't be edited/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});

// --- services -----------------------------------------------------------------------------

describe("Services", () => {
  const OTHER = {
    id: "search-service", name: "Search", type: "service", tier: "low", purpose: "Finds products.",
    known_failure_modes: [], retired_at: null, depends_on: 0, used_by: 2,
  };

  it("lists services with links and live status, and shows the first one's facts", async () => {
    auth.state.me = viewer;
    auth.api.listServices.mockResolvedValue([{ ...SERVICE, depends_on: 1, used_by: 1 }, OTHER]);
    auth.api.listIncidents.mockImplementation(async ({ status }: { status: string }) =>
      status === "open"
        ? [
            { id: "i1", service_id: "payment-service", severity: "High" },
            { id: "i2", service_id: "payment-service", severity: "Critical" },
          ]
        : [{ id: "i3", service_id: "search-service", severity: "Low" }],
    );
    render(<ServicesPage />);
    expect(await screen.findByRole("heading", { name: "Services & service map" })).toBeInTheDocument();
    const rows = await screen.findAllByRole("row");
    await waitFor(() => expect(rows[1]).toHaveTextContent("1 Critical"));
    expect(rows[1]).toHaveTextContent("payment-serviceTakes card payments.Critical1 up · 1 down");
    expect(rows[2]).toHaveTextContent("search-serviceFinds products.Low0 up · 2 downBeing fixed");
    expect(rows[0]).toHaveTextContent("Open incidents");
    const panel = await screen.findByRole("article", { name: "Payment Service facts" });
    expect(within(panel).getByText("pool exhausted")).toBeInTheDocument();
    expect(within(panel).getByText("payment-db (TCP)")).toBeInTheDocument();
    expect(within(panel).getByRole("link", { name: /Open full page/ })).toHaveAttribute("href", "/services/payment-service");
    expect(screen.queryByRole("link", { name: /Import from profile/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Edit service facts" })).toBeNull();
  });

  it("filters by name and tier, and opens the service picked", async () => {
    auth.api.listServices.mockResolvedValue([{ ...SERVICE, depends_on: 1, used_by: 1 }, OTHER]);
    auth.api.getService.mockImplementation(async (id: string) =>
      id === "search-service" ? { ...OTHER, dependencies: [], dependents: [], blast_radius: [] } : SERVICE,
    );
    render(<ServicesPage />);
    expect(await screen.findByRole("link", { name: /Import from profile/ })).toHaveAttribute("href", "/triage/profiles");
    await userEvent.click(await screen.findByRole("button", { name: /search-service/ }));
    expect(await screen.findByRole("article", { name: "Search facts" })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Filter by tier"), "critical");
    expect(screen.queryByRole("button", { name: /search-service/ })).toBeNull();
    expect(await screen.findByRole("article", { name: "Payment Service facts" })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Filter by tier"), "all");
    await userEvent.type(screen.getByLabelText("Filter services"), "nothing like it");
    expect(screen.getByText("No services match.")).toBeInTheDocument();
  });

  it("shows a service's dependencies as of an earlier day", async () => {
    auth.api.serviceDependencies.mockResolvedValue([
      { id: "old-db", name: "old-db", type: "database", kind: "external", protocol: "TCP",
        valid_from: "2026-11-01T10:00:00Z", valid_to: "2026-12-05T10:00:00Z" },
    ]);
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    fireEvent.change(await screen.findByLabelText("Dependencies as of"), { target: { value: "2026-12-01" } });
    const list = await screen.findByRole("list", { name: "Dependencies on that day" });
    expect(list).toHaveTextContent("old-db (TCP)");
    expect(list).toHaveTextContent(/ended/);
    const [id, at] = auth.api.serviceDependencies.mock.calls[0];
    expect(id).toBe("payment-service");
    expect(new Date(at).getTime()).toBe(new Date("2026-12-01T23:59:59").getTime());
    await userEvent.click(screen.getByRole("button", { name: "Back to now" }));
    expect(screen.queryByRole("list", { name: "Dependencies on that day" })).toBeNull();
  });

  it.each([[viewer], [responder]])("can't be edited by other roles", async (me) => {
    auth.state.me = me;
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    expect(await screen.findByText("Takes card payments.")).toBeInTheDocument();
    expect(screen.getByText("payment-db (TCP)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit service facts" })).toBeNull();
  });

  it("lets an admin change the facts", async () => {
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    expect(await screen.findByRole("heading", { level: 1, name: "Payment Service" })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Edit service facts" }));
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
    await userEvent.click(await screen.findByRole("button", { name: "Edit service facts" }));
    await userEvent.click(screen.getByRole("button", { name: "Save facts" }));
    expect(await screen.findByText("Admins only")).toBeInTheDocument();
    expect(screen.getByLabelText("Purpose")).toHaveValue("Takes card payments.");
  });

  it("doesn't edit a retired service", async () => {
    auth.api.getService.mockResolvedValue({ ...SERVICE, retired_at: "2026-11-01T00:00:00Z" });
    nav.params = { id: "payment-service" };
    render(<ServicePage />);
    expect(await screen.findByText(/This service is retired/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit service facts" })).toBeNull();
  });
});

describe("Triage setup steps", () => {
  const row = {
    id: "p1", sha256: "a".repeat(64), filename: "shop.yaml", uploaded_by: "ana@example.com",
    uploaded_at: "2026-12-02T10:00:00Z",
    summary: { system: "Shop", services: 1, dependencies: 0, sample_alerts: 1, notes_chars: 0 },
  };
  const step = (n: number) => screen.getByRole("heading", { name: new RegExp(`^Step ${n}:`) });

  it("sums the steps up in a strip, with the version in use and a way back to the built-in", async () => {
    auth.api.listProfiles.mockResolvedValue([{ ...row, current: true, summary: { ...row.summary, services: 12, notes_chars: 40 } }]);
    auth.api.listQuestionSets.mockResolvedValue(
      setList(3, [builtin(false), { ...draft({ version: 3, status: "active", active: true, profile_id: "p1" }) },
        draft({ version: 5, profile_id: "p1", edited_by: "maya@example.com", drafted_by_model: "claude", ...calibrated(true, 3) })]),
    );
    auth.api.getQuestionSet.mockResolvedValue(
      draft({ version: 5, profile_id: "p1", ...calibrated(true, 3), calibration_history: [
        { status: "completed", ended_by: "rerun", gate: { passed: false, failures: ["x"] },
          category_changes: { candidate: 14, baseline: 15, total: 22, gained: [], lost: ["a"], margin: 2, within_noise: true } },
      ] }),
    );
    render(<ProfilesPage />);
    expect(await screen.findByRole("heading", { level: 1, name: "Triage setup & calibration" })).toBeInTheDocument();
    expect(await screen.findByText("Active: v3 · escalates at 24%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Roll back to built-in" })).toBeInTheDocument();
    const strip = within(screen.getByRole("region", { name: "Three-step triage setup" }));
    const cards = strip.getAllByRole("link");
    expect(cards.map((c) => c.getAttribute("href"))).toEqual(["#step-1", "#step-2", "#step-3"]);
    expect(cards[0]).toHaveTextContent("Step 1 · System profileLoadedshop.yaml12 services, notes file attached.");
    expect(cards[1]).toHaveTextContent("Draft v5");
    expect(cards[1]).toHaveTextContent("Edited by maya@example.com.");
    expect(cards[2]).toHaveTextContent("PassedVersion 5Ready to approve and switch on for live triage.");
    expect(cards[2]).toHaveAttribute("aria-current", "step");

    const gate = await screen.findByRole("article", { name: "Version 5 calibration gate" });
    expect(gate).toHaveTextContent("Gate passed");
    expect(gate).toHaveTextContent("Run #2 · compared with v3");
    expect(gate).toHaveTextContent("Serious alerts that skip the AI0 of them");
    expect(gate).toHaveTextContent(/Right category16 of \d+Rule 3: at least \d+ \(80%\) needed/);
    expect(gate).toHaveTextContent(/Version 3, same profile15 of \d+Right categories with the previous version, for comparison only/);
    expect(gate).toHaveTextContent("How calibration works");
    const rows = screen.getAllByRole("row").slice(1).map((r) => r.textContent);
    expect(rows).toEqual(["#216 vs 15Passed", "#114 vs 15 (noise)Failed"]);

    await userEvent.click(within(gate).getByRole("button", { name: "Approve v5" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Approve" }));
    expect(auth.api.approveQuestionSet).toHaveBeenCalledWith(5);
    expect(auth.api.activateQuestionSet).not.toHaveBeenCalled();
  });

  it("shows why the gate failed and offers no approval", async () => {
    auth.api.listProfiles.mockResolvedValue([{ ...row, current: true }]);
    auth.api.listQuestionSets.mockResolvedValue(setList(0, [builtin(), draft({ profile_id: "p1", ...calibrated(false) })]));
    auth.api.getQuestionSet.mockResolvedValue(draft({ profile_id: "p1", editable: true, ...calibrated(false) }));
    render(<ProfilesPage />);
    const gate = await screen.findByRole("article", { name: "Version 1 calibration gate" });
    expect(gate).toHaveTextContent("Gate failed");
    expect(gate).toHaveTextContent("Serious alerts that skip the AI1 of them");
    expect(gate).toHaveTextContent(/Didn't pass: 1 serious alert would skip the AI analysis/);
    expect(gate).toHaveTextContent("serious alerts would skip the AI analysis: cal-09");
    expect(within(gate).queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(within(gate).getByRole("link", { name: "Edit wording (clears gate)" })).toHaveAttribute(
      "href", "/triage/questions/1/edit",
    );
    expect(screen.queryByRole("button", { name: "Roll back to built-in" })).toBeNull();
  });

  it("locks drafting and going live until there is a profile", async () => {
    render(<ProfilesPage />);
    expect(await screen.findByText("Upload a system profile in step 1 first.")).toBeInTheDocument();
    expect(screen.getByText("Make a draft in step 2 first.")).toBeInTheDocument();
    expect(step(2)).toHaveTextContent("not available yet");
    expect(screen.queryByRole("button", { name: "Draft with AI" })).toBeNull();
    // Every step says what it does, even while locked.
    expect(screen.getByText(/A short YAML or JSON file/)).toBeInTheDocument();
    expect(screen.getByText(/rates every alert by answering three questions/)).toBeInTheDocument();
  });

  it("offers both ways to draft once a profile is uploaded, each with its own explanation", async () => {
    auth.api.listProfiles.mockResolvedValue([row]);
    auth.api.listQuestionSets.mockResolvedValue(setList(0, [builtin()]));
    render(<ProfilesPage />);
    expect(await screen.findByRole("button", { name: "Draft with AI" })).toBeInTheDocument();
    expect(screen.getByText(/You review it: open the draft and edit any wording by hand/)).toBeInTheDocument();
    expect(screen.getByText(/The severity levels are the standard rubric/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Write it yourself" })).toHaveAttribute(
      "href",
      "/triage/questions/new?from=0&profile=p1",
    );
    expect(step(1)).toHaveTextContent("(done)");
    expect(step(2)).toHaveTextContent("(current step)");
    expect(screen.getByText("Make a draft in step 2 first.")).toBeInTheDocument();
  });

  it("drafts with the AI and unlocks step 3", async () => {
    auth.api.listProfiles.mockResolvedValue([row]);
    auth.api.listQuestionSets
      .mockResolvedValueOnce(setList(0, [builtin()]))
      .mockResolvedValue(setList(0, [draft({ version: 7, profile_id: "p1", drafted_by_model: "m" }), builtin()]));
    auth.api.draftQuestionSet.mockResolvedValue({ ...draft({ version: 7, profile_id: "p1" }) });
    render(<ProfilesPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Draft with AI" }));
    expect(auth.api.draftQuestionSet).toHaveBeenCalledWith("p1");
    expect(await screen.findByRole("link", { name: "Review it" })).toHaveAttribute(
      "href",
      "/triage/questions/7",
    );
    expect(await screen.findByRole("link", { name: "Calibrate" })).toHaveAttribute("href", "/triage/questions/7");
    expect(screen.queryByText("Make a draft in step 2 first.")).toBeNull();
  });

  it("says why a draft wasn't made", async () => {
    auth.api.listProfiles.mockResolvedValue([row]);
    auth.api.draftQuestionSet.mockRejectedValue(new ApiError(503, "The AI models are unavailable right now"));
    render(<ProfilesPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Draft with AI" }));
    expect(await screen.findByText("No draft was made")).toBeInTheDocument();
  });

  it("works with the current profile; older ones are for review and can be uploaded again", async () => {
    const older = {
      ...row,
      id: "p0",
      summary: { ...row.summary, system: "Old shop" },
      current: true,
      in_service_map: true,
    };
    auth.api.listProfiles.mockResolvedValue([
      { ...row, current: false },
      older,
    ]);
    auth.api.profileMapChanges = vi.fn(async () => ({
      added: [],
      restored: [],
      updated: ["cart-service"],
      unchanged: [],
      retired: [],
      links_added: 0,
      links_removed: 0,
    }));
    auth.api.uploadProfileAgain = vi.fn(async () => ({
      ...row,
      id: "p3",
      warnings: [],
      import: {
        services_created: [],
        services_restored: [],
        services_updated: ["cart-service"],
        services_unchanged: [],
        services_retired: [],
        dependencies: {},
        errors: [],
      },
    }));
    nav.search = new URLSearchParams("profile=p1"); // the address no longer chooses
    render(<ProfilesPage />);
    expect(
      await screen.findByText("Current system: Old shop"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Use / })).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: /^Upload Shop from .* again$/ }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(await dialog.findByText(/1 service updated/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Upload again" }));
    await waitFor(() =>
      expect(auth.api.uploadProfileAgain).toHaveBeenCalledWith("p1"),
    );
    expect(await screen.findByText(/uploaded again/)).toBeInTheDocument();
  });

  it("an older profile's page is for review only", async () => {
    nav.params = { id: "p0" };
    auth.api.getProfile.mockResolvedValue({
      ...row,
      id: "p0",
      content: { system: { name: "Shop" }, services: [] },
      yaml: "x",
    });
    auth.api.listQuestionSets.mockResolvedValue({
      ...setList(0, [builtin()]),
      current_profile_id: "p1",
    });
    render(<EditProfilePage />);
    expect(await screen.findByText("Kept for review")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Draft with AI" })).toBeNull();
  });

  it("shows a profile's drafts and the test alerts made from it", async () => {
    nav.params = { id: "p1" };
    auth.api.getProfile.mockResolvedValue({ ...row, content: { system: { name: "Shop" }, services: [] }, yaml: "x" });
    auth.api.listQuestionSets.mockResolvedValue(
      setList(0, [draft({ version: 7, profile_id: "p1", drafted_by_model: "m" }), builtin()]),
    );
    render(<EditProfilePage />);
    expect(await screen.findByText("Version 7")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Draft with AI" })).toBeInTheDocument();
    expect(await screen.findByText(/1 on the severity level boundaries/)).toBeInTheDocument();
    expect(screen.getByText("Severity boundary")).toBeInTheDocument();
    expect(screen.getByText(/roughly a fifth or more failing/)).toBeInTheDocument();
    expect(screen.getByText(/not in this profile/)).toBeInTheDocument();
  });

  it("starts the editor tied to the profile from 'Write it yourself'", async () => {
    auth.api.listProfiles.mockResolvedValue([row]);
    nav.search = new URLSearchParams("from=0&profile=p1");
    render(<NewQuestionSetPage />);
    expect(await screen.findByLabelText(/System profile/)).toHaveValue("p1");
    expect(screen.getByRole("button", { name: "Save draft" })).toBeEnabled();
  });

  it("says where each question's wording came from", async () => {
    nav.params = { version: "7" };
    auth.api.getQuestionSet.mockResolvedValue(
      draft({
        version: 7, profile_id: "p1", profile_name: "Shop", drafted_by_model: "m", based_on_version: 3,
        origin: { by: "ai", questions: { incident_category: "ai", severity: "rubric", needs_escalation: "unchanged" } },
      }),
    );
    render(<QuestionSetPage />);
    expect(await screen.findByText("Written by the AI for this system")).toBeInTheDocument();
    expect(screen.getByText("Standard severity rubric")).toBeInTheDocument();
    expect(screen.getByText("Unchanged from version 3")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Shop" })).toHaveAttribute("href", "/triage/profiles/p1");
  });
});
