import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { AlertRecord, Analysis, Incident, Me } from "@/lib/types";

// --- mocks -------------------------------------------------------------------

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  params: { id: "inc-1" } as Record<string, string>,
  search: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
  useParams: () => nav.params,
  useSearchParams: () => nav.search,
  usePathname: () => "/incidents",
}));

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...real,
    useAuth: () => auth,
    useMe: () => auth.state.me as Me,
  };
});

import NewTicketPage from "@/app/(app)/tickets/new/page";
import AlertsPage from "@/app/(app)/alerts/page";
import IncidentPage from "@/app/(app)/incidents/[id]/page";
import LoginPage from "@/app/login/page";

// --- fixtures ----------------------------------------------------------------

function ticket(overrides: Partial<AlertRecord> = {}): AlertRecord {
  return {
    id: "al-1",
    source: "manual",
    status: "firing",
    service_id: "checkout-service",
    title: "Customers can't pay",
    description: "Three customers called about declined cards",
    source_severity: "high",
    labels: {},
    url: null,
    disposition: "created",
    incident_id: "inc-1",
    maintenance_window_id: null,
    received_by: "sam@example.com",
    received_at: "2026-12-08T09:30:00Z",
    incident: {
      id: "inc-1",
      status: "acknowledged",
      severity: "Critical",
      incident_category: "application",
      needs_review: true,
      service_id: "checkout-service",
    },
    ...overrides,
  };
}

const responder: Me = { user_id: "u1", email: "sam@example.com", role: "responder" };
const viewer: Me = { user_id: "u2", email: "vic@example.com", role: "viewer" };

function incident(overrides: Partial<Incident> = {}): Incident {
  return {
    id: "inc-1",
    service_id: "checkout-service",
    alert: "[alertmanager] CheckoutErrors\nReported severity: high",
    metadata: {},
    created_at: new Date().toISOString(),
    status: "open",
    incident_category: "application",
    severity: "High",
    updated_at: null,
    acknowledged_at: null,
    resolved_at: null,
    closed_at: null,
    analysis_status: "completed",
    analysis_error: null,
    analysis_updated_at: null,
    source: "alertmanager",
    probable_cause: null,
    grouped_services: [],
    needs_review: false,
    review_reasons: [],
    reviewed_at: null,
    reviewed_by: null,
    assigned_to: null,
    assigned_to_email: null,
    assigned_at: null,
    ...overrides,
  };
}

function analysis(overrides: Partial<Analysis> = {}): Analysis {
  return {
    id: "an-1",
    incident_id: "inc-1",
    incident_category: "application",
    severity_score: 2,
    severity: "High",
    escalation_noul: 0.58,
    needs_escalation: true,
    analysis_source: "llm",
    llm_reasoning: "**1) Likely root cause**\n\nThe payment API is failing.\n\n- gRPC deadline exceeded",
    model_name: "openai/gpt-oss-120b",
    total_tokens: 885,
    llm_latency_ms: 3517,
    category_confidence: 0.87,
    severity_confidence: 0.91,
    needs_review: false,
    review_reasons: [],
    service_context: [{ name: "Payment Service", type: "service", protocol: "gRPC" }],
    blast_radius: [{ id: "api-gateway", name: "API Gateway", hops: 1 }],
    started_at: "",
    completed_at: "",
    created_at: "",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  nav.params = { id: "inc-1" };
  nav.search = new URLSearchParams();
  window.location.hash = "";
  auth.state = { status: "signed_in", me: responder };
  auth.api = {
    listIncidents: vi.fn(async () => [incident()]),
    getIncident: vi.fn(async () => incident()),
    getAnalyses: vi.fn(async () => [analysis()]),
    incidentKnowledge: vi.fn(async () => ({ runbooks: [], past: [] })),
    incidentActions: vi.fn(async () => ({ actions: [], requests: [] })),
    incidentCommunication: vi.fn(async () => ({ postmortem: null, updates: [], items: [], services: ["checkout-service"], email_readers: 0 })),
    incidentFeedback: vi.fn(async () => []),
    getTimeline: vi.fn(async () => [
      {
        id: 1,
        incident_id: "inc-1",
        event_type: "incident.created",
        actor: "alertmanager",
        payload: {},
        occurred_at: new Date().toISOString(),
        recorded_at: "",
      },
    ]),
    listServices: vi.fn(async () => [
      { id: "checkout-service", name: "Checkout Service", type: "service", tier: null, retired_at: null },
      { id: "old-service", name: "Old", type: "service", tier: null, retired_at: "2026-01-01T00:00:00Z" },
    ]),
    listRunbooks: vi.fn(async () => []),
    getService: vi.fn(async () => ({
      id: "checkout-service",
      name: "Checkout Service",
      type: "service",
      tier: "critical",
      purpose: "Builds the basket and starts the card payment.",
      known_failure_modes: ["payment timeouts surfacing as checkout errors"],
      retired_at: null,
      dependencies: [{ id: "redis", name: "redis-cache", type: "cache", kind: "external", protocol: "TCP" }],
      dependents: [],
      blast_radius: [],
    })),
    submitAlert: vi.fn(),
    listIncidentIntake: vi.fn(async () => [monitoringAlert(), ticket()]),
    incidentOrigins: vi.fn(async () => ({ alert: 2, ticket: 1 })),
    myOncall: vi.fn(async () => ({ on_call_now: [], shifts: [], paged: [] })),
    incidentPaging: vi.fn(async () => ({ paging: null, pageable: false })),
    notifications: vi.fn(async () => ({ unread: 0, items: [] })),
    markNotificationsRead: vi.fn(async () => ({ marked: 0 })),
    updateMe: vi.fn(async () => ({})),
    changeStatus: vi.fn(),
    correctTriage: vi.fn(),
    completeReview: vi.fn(),
    requestAiAnalysis: vi.fn(async () => ({ incident_id: "inc-1", analysis_status: "queued" })),
    handOver: vi.fn(),
    listPeople: vi.fn(async () => [
      { user_id: "u1", email: "sam@example.com", role: "responder" },
      { user_id: "u3", email: "ana@example.com", role: "responder" },
    ]),
    summary: vi.fn(async () => ({ open: 1, mitigating: 0, resolved: 0, closed: 0, active: 1, needs_review: 0, paging: 0, paging_critical: 0 })),
    activeQuestionSet: vi.fn(async () => ({
      active_version: 4,
      policy: { severity_threshold: 2, escalation_threshold: 0.24, min_category_confidence: 0.6, min_severity_confidence: 0.6 },
    })),
  };
});

// --- triage details on an incident -------------------------------------------

describe("Triage details", () => {
  it("shows the question set used and the affected service's facts", async () => {
    auth.api.getAnalyses.mockResolvedValue([analysis({ question_set_version: 0 })]);
    render(<IncidentPage />);
    // The first test in this file: on a full run it also waits for the page's modules to load.
    expect(await screen.findByRole("link", { name: "Built-in (version 0)" }, { timeout: 5000 })).toHaveAttribute(
      "href",
      "/triage/questions/0",
    );
    expect(await screen.findByText("Builds the basket and starts the card payment.")).toBeInTheDocument();
    expect(screen.getByText("payment timeouts surfacing as checkout errors")).toBeInTheDocument();
    // One card: the facts, then the picture, which already shows what it depends on.
    const card = screen.getByRole("heading", { name: "Affected service" }).closest("section")!;
    expect(within(card).getByRole("group", { name: "Services around this incident" })).toBeInTheDocument();
    expect(screen.queryByText("redis-cache (TCP)")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Affected services" })).toBeNull();
    expect(auth.api.getService).toHaveBeenCalledWith("checkout-service");
  });

  it("shows a person's correction next to what triage said, and whose confidence it is", async () => {
    auth.api.getIncident.mockResolvedValue(
      incident({
        incident_category: "security",
        severity: "High",
        review_reasons: ["low_severity_confidence"],
        reviewed_at: "2026-12-08T05:40:09Z",
        reviewed_by: "sam@example.com",
        triage_corrected_at: "2026-12-08T05:40:09Z",
        triage_corrected_by: "sam@example.com",
      }),
    );
    auth.api.getAnalyses.mockResolvedValue([
      analysis({ incident_category: "security", severity: "Moderate", severity_confidence: 0.54 }),
    ]);
    render(<IncidentPage />);
    expect(await screen.findByText("triage said Moderate")).toBeInTheDocument();
    expect(screen.queryByText(/triage said security/)).toBeNull(); // the category wasn't changed
    // The confidence is triage's own, the lower of the two; both are on hover.
    const badge = screen.getByText("54% confidence");
    expect(badge.closest("[title]")).toHaveAttribute("title", "Category 87% · severity 54%");
    expect(screen.getByText(/Checked by sam@example.com on 8 Dec 2026/)).toBeInTheDocument();
  });

  it("lists what the service depends on when there is no picture", async () => {
    auth.api.getAnalyses.mockResolvedValue([analysis({ service_context: [], blast_radius: [] })]);
    render(<IncidentPage />);
    expect(await screen.findByText("redis-cache (TCP)")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Services around this incident" })).toBeNull();
  });

  it("copes with older analyses and services that aren't in the map", async () => {
    auth.api.getAnalyses.mockResolvedValue([analysis({ question_set_version: null })]);
    auth.api.getService.mockRejectedValue(new ApiError(404, "Service not found: checkout-service"));
    render(<IncidentPage />);
    expect(await screen.findByText(/questions not recorded/)).toBeInTheDocument();
    expect(await screen.findByText(/isn't in the service map/)).toBeInTheDocument();
  });
});

// --- login -------------------------------------------------------------------

describe("Login page", () => {
  beforeEach(() => {
    auth.state = { status: "signed_out" };
  });

  it("asks for both fields before signing in", async () => {
    render(<LoginPage />);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Enter your email and password.")).toBeInTheDocument();
    expect(auth.signIn).not.toHaveBeenCalled();
  });

  it("shows a sign-in failure", async () => {
    auth.signIn.mockResolvedValue("Wrong email or password.");
    render(<LoginPage />);
    await userEvent.type(screen.getByLabelText("Email"), "sam@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "nope");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Wrong email or password.")).toBeInTheDocument();
    expect(auth.signIn).toHaveBeenCalledWith("sam@example.com", "nope");
  });

  it("shows why an account was signed out (no role)", () => {
    auth.state = { status: "signed_out", error: "Your account has no role yet." };
    render(<LoginPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("Your account has no role yet.");
  });

  it("sends a signed-in person on to the page they wanted", () => {
    auth.state = { status: "signed_in", me: responder };
    nav.search = new URLSearchParams("next=/incidents/inc-9");
    render(<LoginPage />);
    expect(nav.replace).toHaveBeenCalledWith("/incidents/inc-9");
  });

  it("never redirects off-site after sign-in", () => {
    auth.state = { status: "signed_in", me: responder };
    nav.search = new URLSearchParams("next=//evil.example");
    render(<LoginPage />);
    expect(nav.replace).toHaveBeenCalledWith("/alerts");
  });
});

// --- incident list -------------------------------------------------------------

describe("Incident list", () => {
  it("lists incidents with their number, source, service, severity and status", async () => {
    auth.api.listIncidents.mockResolvedValue([incident({ number: 418, severity: "Critical", incident_category: "application" })]);
    render(<AlertsPage />);
    const link = await screen.findByRole("link", { name: "Checkout errors" });
    expect(link).toHaveAttribute("href", "/incidents/inc-1");
    const table = within(screen.getByRole("table"));
    expect(table.getByText("INC-418")).toBeInTheDocument();
    expect(table.getByText("Alert · Alertmanager")).toBeInTheDocument();
    expect(table.getAllByText("checkout-service").length).toBeGreaterThan(0);
    expect(table.getByText("Application")).toBeInTheDocument();
    expect(table.getByText("Critical")).toBeInTheDocument();
    expect(table.getByText("Open")).toBeInTheDocument();
    expect(table.getByRole("columnheader", { name: "Incident & source" })).toBeInTheDocument();
    expect(table.queryByRole("columnheader", { name: "Analysis" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Needs review only")).not.toBeInTheDocument();
  });

  it("picks up an open incident from the list without opening it", async () => {
    auth.api.changeStatus.mockResolvedValue(incident({ status: "mitigating" }));
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    const before = auth.api.listIncidents.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Pick up" }));
    await waitFor(() => expect(auth.api.changeStatus).toHaveBeenCalledWith("inc-1", "mitigating"));
    expect(nav.push).not.toHaveBeenCalled();
    await waitFor(() => expect(auth.api.listIncidents.mock.calls.length).toBeGreaterThan(before));
  });

  it("shows why a pick-up was refused", async () => {
    auth.api.changeStatus.mockRejectedValue(new ApiError(409, "Cannot move incident from 'open' to 'mitigating'."));
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    await userEvent.click(screen.getByRole("button", { name: "Pick up" }));
    expect(await screen.findByText(/Cannot move incident/)).toBeInTheDocument();
  });

  it.each([
    [{ status: "mitigating" as const }, "Inspect", "/incidents/inc-1"],
    [{ status: "mitigating" as const, needs_review: true }, "Confirm triage", "/incidents/inc-1#triage"],
    [{ status: "closed" as const }, "View", "/incidents/inc-1"],
  ])("offers the next step for %o", async (overrides, label, href) => {
    auth.api.listIncidents.mockResolvedValue([incident(overrides)]);
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.queryByRole("button", { name: "Pick up" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: label }));
    expect(nav.push).toHaveBeenCalledWith(href);
  });

  it("does not offer the old acknowledged status as a filter", () => {
    render(<AlertsPage />);
    const filter = screen.getByLabelText("Filter by status");
    expect(within(filter).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "All statuses",
      "Open",
      "Mitigating",
      "Review",
      "Closed",
    ]);
  });

  it("searches by incident name, whatever style the alert name uses", async () => {
    auth.api.listIncidents.mockResolvedValue([
      incident({ id: "a", alert: "[alertmanager] InventoryDiskFull" }),
      incident({ id: "b", alert: "[cloudwatch] orders-queue-backlog" }),
    ]);
    render(<AlertsPage />);
    await screen.findByText("Inventory disk full");
    await userEvent.type(screen.getByLabelText("Search by name"), "disk full");
    expect(screen.getByText("Inventory disk full")).toBeInTheDocument();
    expect(screen.queryByText("Orders queue backlog")).not.toBeInTheDocument();
    expect(screen.getByText("1 item")).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Search by name"));
    await userEvent.type(screen.getByLabelText("Search by name"), "nothing like this");
    expect(screen.getByText("No items match these filters.")).toBeInTheDocument();
  });

  it("searches by INC number", async () => {
    auth.api.listIncidents.mockResolvedValue([
      incident({ id: "a", number: 418, alert: "[alertmanager] InventoryDiskFull" }),
      incident({ id: "b", number: 7, alert: "[cloudwatch] orders-queue-backlog" }),
    ]);
    render(<AlertsPage />);
    await screen.findByText("Inventory disk full");
    await userEvent.type(screen.getByLabelText("Search by name"), "inc-418");
    expect(screen.queryByText("Orders queue backlog")).not.toBeInTheDocument();
    expect(screen.getByText("Inventory disk full")).toBeInTheDocument();
  });

  it("filters by severity, and by service and opened time behind More filters", async () => {
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.queryByLabelText("Filter by service")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /More filters/ }));
    await screen.findByRole("option", { name: "checkout-service" });
    await userEvent.selectOptions(screen.getByLabelText("Filter by service"), "checkout-service");
    await userEvent.selectOptions(screen.getByLabelText("Filter by severity"), "High");
    const from = screen.getByLabelText("Opened from");
    await userEvent.type(from, "2026-11-25T09:30");
    const expectedFrom = new Date("2026-11-25T09:30").toISOString();
    await waitFor(() =>
      expect(auth.api.listIncidents).toHaveBeenLastCalledWith({
        service_id: "checkout-service",
        severity: "High",
        opened_from: expectedFrom,
        with_intake: true,
        limit: 200,
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(auth.api.listIncidents).toHaveBeenLastCalledWith({ with_intake: true, limit: 200 }));
  });

  it("shows opened and closed times in your time zone, with the full date on hover", async () => {
    auth.api.listIncidents.mockResolvedValue([
      incident({ status: "closed", created_at: "2026-11-25T16:18:00", closed_at: "2026-11-26T07:05:00" }),
    ]);
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    const table = within(screen.getByRole("table"));
    expect(table.getByRole("columnheader", { name: /^Opened/ })).toBeInTheDocument();
    expect(table.getByTitle(/25 Nov 2026, 16:18/)).toHaveTextContent(/25 Nov.*16:18/);
    expect(table.getByText(/closed 26 Nov.*07:05/)).toBeInTheDocument();
  });

  it("says who is working on it, or who is being paged", async () => {
    auth.api.listIncidents.mockResolvedValue([
      incident({ assigned_to: "u3", assigned_to_email: "ana@example.com" }),
      incident({ id: "inc-2", alert: "[alertmanager] DiskFull", paging: ["Maya"] }),
    ]);
    render(<AlertsPage />);
    expect(await screen.findByText("ana")).toHaveAttribute("title", "ana@example.com");
    expect(screen.getByText("Unassigned (Paging Maya)")).toBeInTheDocument();
  });

  it("has summary cards that filter the list", async () => {
    auth.api.summary.mockResolvedValue({ open: 3, mitigating: 4, resolved: 2, closed: 9, active: 7, needs_review: 2, paging: 1, paging_critical: 1 });
    render(<AlertsPage />);
    const cards = within(await screen.findByLabelText("Summary"));
    expect(await cards.findByText("1 Critical paging now")).toBeInTheDocument();
    expect(cards.getByRole("button", { name: /Needs triage review\s*2/ })).toBeInTheDocument();
    await userEvent.click(cards.getByRole("button", { name: /^Mitigating/ }));
    expect(nav.replace).toHaveBeenCalledWith(expect.stringMatching(/\?status=mitigating$/));
    await userEvent.click(cards.getByRole("button", { name: /Needs triage review/ }));
    expect(nav.replace).toHaveBeenLastCalledWith(expect.stringMatching(/\?review=1$/));
  });

  it("names the active triage version", async () => {
    render(<AlertsPage />);
    expect(await screen.findByText(/Triage v4 active/)).toBeInTheDocument();
  });

  it("shows who is working on each incident, by name only", async () => {
    auth.state = { status: "signed_in", me: viewer };
    auth.api.listIncidents.mockResolvedValue([incident({ assigned_to: "u3", assigned_to_email: "ana@example.com" })]);
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.queryByRole("combobox", { name: "Assigned to" })).not.toBeInTheDocument();
    expect(screen.getByText("ana")).toHaveAttribute("title", "ana@example.com");
  });

  it("offers Pick up only on incidents nobody else has", async () => {
    auth.api.listIncidents.mockResolvedValue([
      incident({ id: "free", alert: "Free one" }),
      incident({ id: "anas", alert: "Ana's one", assigned_to: "u3", assigned_to_email: "ana@example.com" }),
    ]);
    render(<AlertsPage />);
    await screen.findByText("Free one");
    await waitFor(() => expect(auth.api.listPeople).toHaveBeenCalled());
    const rows = screen.getAllByRole("row");
    const free = rows.find((r) => r.textContent?.includes("Free one"))!;
    const anas = rows.find((r) => r.textContent?.includes("Ana's one"))!;
    expect(within(free).getByRole("button", { name: "Pick up" })).toBeInTheDocument();
    await waitFor(() => expect(within(anas).queryByRole("button", { name: "Pick up" })).toBeNull());
  });

  it("administrators only look: no Pick up", async () => {
    auth.state = { status: "signed_in", me: { user_id: "u9", email: "boss@example.com", role: "admin" } };
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.queryByRole("button", { name: "Pick up" })).toBeNull();
  });

  it("shows viewers the status without a dropdown", async () => {
    auth.state = { status: "signed_in", me: viewer };
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.queryByRole("combobox", { name: "Change status" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("table")).getByText("Open")).toBeInTheDocument();
  });

  it("shows closed incidents without a dropdown", async () => {
    auth.api.listIncidents.mockResolvedValue([incident({ status: "closed" })]);
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.queryByRole("combobox", { name: "Change status" })).not.toBeInTheDocument();
  });

  it("says when there are no incidents", async () => {
    auth.api.listIncidents.mockResolvedValue([]);
    render(<AlertsPage />);
    expect(await screen.findByText("No items yet.")).toBeInTheDocument();
  });

  it("shows load errors", async () => {
    auth.api.listIncidents.mockRejectedValue(new ApiError(0, "Can't reach the AegisFlow backend. Is it running?"));
    render(<AlertsPage />);
    expect(await screen.findByText(/Can't reach the AegisFlow backend/)).toBeInTheDocument();
  });
});

// --- incident detail -----------------------------------------------------------

describe("Incident detail", () => {
  it("shows the AI analysis, triage and related services", async () => {
    render(<IncidentPage />);
    expect(await screen.findByRole("heading", { name: "Checkout errors" })).toBeInTheDocument();
    expect(await screen.findByText("The payment API is failing.")).toBeInTheDocument();
    expect(screen.getByText("1) Likely root cause").tagName).toBe("STRONG");
    expect(screen.getByRole("region", { name: "Quick triage" })).toHaveTextContent("Chance it escalates58% (≥24%)");
    const picture = screen.getByRole("group", { name: "Services around this incident" });
    const deps = within(within(picture).getByRole("region", { name: "It depends on" }));
    expect(deps.getByText("Payment Service")).toBeInTheDocument();
    expect(deps.getByText("service · gRPC")).toBeInTheDocument();
    const direct = within(within(picture).getByRole("region", { name: "Depend on it directly" }));
    expect(direct.getByText("API Gateway")).toBeInTheDocument();
    expect(await screen.findByText("Incident opened")).toBeInTheDocument();
  });

  it("has the mockup's header: number, badges, assignee and the next step", async () => {
    auth.api.getIncident.mockResolvedValue(
      incident({ number: 418, status: "mitigating", assigned_to: "u1", assigned_to_email: "sam@example.com" }),
    );
    render(<IncidentPage />);
    const header = within((await screen.findByRole("heading", { name: "Checkout errors" })).closest("header")!);
    expect(header.getByText("INC-418")).toBeInTheDocument();
    expect(header.getByText("Mitigating")).toBeInTheDocument();
    expect(header.getByRole("link", { name: /Back to Alerts & tickets/ })).toHaveAttribute("href", "/alerts");
    await waitFor(() => expect(header.getByLabelText("Working on it")).toHaveTextContent("sam (you)"));
    expect(header.queryByRole("combobox", { name: "Assigned to" })).toBeNull(); // no picker
    expect(header.getByRole("button", { name: /Hand over/ })).toBeInTheDocument();
    expect(header.getByRole("button", { name: "Move to Review" })).toBeInTheDocument();
    expect(screen.queryByText("Who and when")).toBeNull();
  });

  it.each([
    ["open", "Pick up incident", "mitigating"],
    ["mitigating", "Move to Review", "resolved"],
  ] as const)("moves a %s incident on with one button", async (status, label, target) => {
    auth.api.getIncident.mockResolvedValue(incident({ status }));
    auth.api.changeStatus.mockResolvedValue(incident({ status: target }));
    render(<IncidentPage />);
    await userEvent.click(await screen.findByRole("button", { name: label }));
    await waitFor(() => expect(auth.api.changeStatus).toHaveBeenCalledWith("inc-1", target));
  });

  it("asks before closing, and offers reopening from Review in the menu", async () => {
    auth.api.getIncident.mockResolvedValue(incident({ status: "resolved" }));
    auth.api.changeStatus.mockResolvedValue(incident({ status: "open" }));
    auth.api.incidentCommunication.mockResolvedValue({
      postmortem: { status: "published", missing: [], suggested_actions: [], updated_at: "2026-12-22T12:00:00Z" },
      updates: [], items: [], services: ["checkout-service"], email_readers: 0,
    });
    render(<IncidentPage />);
    const close = await screen.findByRole("button", { name: "Close incident" });
    await waitFor(() => expect(close).toBeEnabled());
    await userEvent.click(close);
    const dialog = await screen.findByRole("alertdialog", { name: "Close this incident?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(auth.api.changeStatus).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Other status changes" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reopen (back to Open)" }));
    await waitFor(() => expect(auth.api.changeStatus).toHaveBeenCalledWith("inc-1", "open"));
  });

  it.each([
    ["viewers", { user_id: "u2", email: "vic@example.com", role: "viewer" }],
    ["administrators", { user_id: "u9", email: "boss@example.com", role: "admin" }],
  ] as const)("gives %s no status or hand-over controls", async (_, who) => {
    auth.state = { status: "signed_in", me: who };
    render(<IncidentPage />);
    await screen.findByRole("heading", { name: "Checkout errors" });
    expect(screen.getByLabelText("Working on it")).toHaveTextContent("Not picked up yet");
    expect(screen.queryByRole("button", { name: "Pick up incident" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Hand over/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Assigned to" })).toBeNull();
  });

  it("only the responder working on it can change it", async () => {
    auth.api.getIncident.mockResolvedValue(
      incident({ status: "mitigating", assigned_to: "u3", assigned_to_email: "ana@example.com" }),
    );
    render(<IncidentPage />);
    expect(await screen.findByText("Only ana can change its status.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Move to Review" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Hand over/ })).toBeNull();
  });

  it("hands it over to another responder after confirming", async () => {
    const mine = incident({ status: "mitigating", assigned_to: "u1", assigned_to_email: "sam@example.com" });
    auth.api.getIncident.mockResolvedValue(mine);
    auth.api.handOver.mockResolvedValue({ ...mine, assigned_to: "u3", assigned_to_email: "ana@example.com" });
    render(<IncidentPage />);
    await userEvent.click(await screen.findByRole("button", { name: /Hand over/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "ana" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Hand this incident over to ana?" });
    expect(auth.api.handOver).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Hand over" }));
    await waitFor(() => expect(auth.api.handOver).toHaveBeenCalledWith("inc-1", "u3"));
  });

  it("shows triage as tiles, with the escalation threshold and service tier", async () => {
    render(<IncidentPage />);
    const card = within(await screen.findByRole("region", { name: "Quick triage" }));
    expect(card.getByRole("heading", { name: "Quick triage" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("region", { name: "Quick triage" })).toHaveTextContent("(≥24%)"));
    // Severity and tier are coloured badges.
    expect(screen.getByRole("region", { name: "Quick triage" })).toHaveTextContent("Service tierCritical");
    expect(card.getByText("87% confidence")).toBeInTheDocument();
  });

  it("lists the alerts behind the incident, each opening to its full text", async () => {
    render(<IncidentPage />);
    const card = (await screen.findByRole("heading", { name: /behind this incident \(\d+\)/ })).closest("section")!;
    expect(within(card).getByRole("list", { name: "What came in" })).toBeInTheDocument();
  });

  it("shows an API-made incident's own text when nothing came in", async () => {
    auth.api.listIncidentIntake.mockResolvedValue([]);
    render(<IncidentPage />);
    expect(await screen.findByText("Made directly through the API. What it said:")).toBeInTheDocument();
  });

  it("shows the timeline newest first", async () => {
    auth.api.getTimeline.mockResolvedValue([
      { id: 1, incident_id: "inc-1", event_type: "incident.created", actor: "system", payload: {}, occurred_at: "2026-11-25T16:18:00", recorded_at: "2026-11-25T16:18:00" },
      { id: 2, incident_id: "inc-1", event_type: "incident.status_changed", actor: "sam", payload: {}, occurred_at: "2026-11-25T16:20:00", recorded_at: "2026-11-25T16:20:00" },
    ]);
    render(<IncidentPage />);
    // Closed at first, with a one-line summary; opening it shows the events.
    const summary = await screen.findByText(/2 events · latest:/);
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    await userEvent.click(summary);
    expect(details.open).toBe(true);
    const items = within(screen.getByRole("list", { name: "Timeline events" })).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("by sam");
    expect(items[1]).toHaveTextContent("by system");
  });

  it("shows progress while the analysis runs", async () => {
    auth.api.getIncident.mockResolvedValue(incident({ analysis_status: "running", severity: null }));
    auth.api.getAnalyses.mockResolvedValue([]);
    render(<IncidentPage />);
    expect(await screen.findByText("Analysing the incident…")).toBeInTheDocument();
    expect(screen.getByText("Severity pending")).toBeInTheDocument();
  });

  it("explains why an incident needs review", async () => {
    auth.api.getIncident.mockResolvedValue(
      incident({ needs_review: true, review_reasons: ["category_unknown", "low_severity_confidence"] }),
    );
    render(<IncidentPage />);
    expect(await screen.findByText("This incident needs a person to check it")).toBeInTheDocument();
    expect(screen.getByText(/The type of problem couldn't be identified; Unsure how serious this is/)).toBeInTheDocument();
  });

  it("says why an unsure low-risk incident has no AI analysis", async () => {
    auth.api.getIncident.mockResolvedValue(incident({ needs_review: true, review_reasons: ["category_unknown"] }));
    auth.api.getAnalyses.mockResolvedValue([
      analysis({ analysis_source: "skipped", llm_reasoning: null, model_name: null, needs_review: true }),
    ]);
    render(<IncidentPage />);
    expect(await screen.findByText(/wasn't sure about it, so a person checks it instead/)).toBeInTheDocument();
  });

  it("shows the grouping result and probable cause", async () => {
    auth.api.getIncident.mockResolvedValue(
      incident({ grouped_services: ["order-service"], probable_cause: { id: "payment-service", name: "Payment Service" } }),
    );
    render(<IncidentPage />);
    // Once the analysis has loaded, the cause is the direct dependency it names.
    await waitFor(() => {
      const deps = within(screen.getByRole("region", { name: "It depends on" }));
      expect(deps.getByText("Payment Service").closest("li")).toHaveTextContent("Probable cause");
    });
    expect(screen.getByText("Also alerting, through a shared dependency")).toBeInTheDocument();
    expect(screen.getByText("order-service")).toBeInTheDocument();
  });

  it("marks a dependency that has its own active incident", async () => {
    auth.api.listServices.mockResolvedValue([
      { id: "payment-service", name: "Payment Service", type: "service", tier: "critical", retired_at: null },
    ]);
    auth.api.listIncidents.mockImplementation(async (filters: { status?: string }) =>
      filters.status === "open" ? [incident(), incident({ id: "inc-pay", service_id: "payment-service" })] : [],
    );
    render(<IncidentPage />);
    const link = await screen.findByRole("link", { name: /Also alerting: open Payment Service's active incident/ });
    expect(link).toHaveAttribute("href", "/incidents/inc-pay");
    expect(auth.api.listIncidents).toHaveBeenCalledWith({ status: "mitigating", limit: 200 });
  });

  it("changes the status from the detail page and reloads the timeline", async () => {
    auth.api.changeStatus.mockResolvedValue(incident({ status: "mitigating" }));
    render(<IncidentPage />);
    await screen.findByRole("heading", { name: "Checkout errors" });
    const timelineCalls = auth.api.getTimeline.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Pick up incident" }));
    await waitFor(() => expect(auth.api.changeStatus).toHaveBeenCalledWith("inc-1", "mitigating"));
    await waitFor(() => expect(auth.api.getTimeline.mock.calls.length).toBeGreaterThan(timelineCalls));
  });

  it("confirms a just-submitted alert", async () => {
    nav.search = new URLSearchParams("from=alert&d=grouped");
    render(<IncidentPage />);
    expect(await screen.findByText("Alert received")).toBeInTheDocument();
    expect(screen.getByText(/related to a recent incident/)).toBeInTheDocument();
  });

  it("explains a skipped AI analysis", async () => {
    auth.api.getAnalyses.mockResolvedValue([analysis({ llm_reasoning: null, analysis_source: "jev_only" })]);
    render(<IncidentPage />);
    expect(await screen.findByText(/rated this incident low risk/)).toBeInTheDocument();
  });

  it("corrects the category and severity during review", async () => {
    auth.api.getIncident.mockResolvedValue(
      incident({ needs_review: true, review_reasons: ["category_unknown"], incident_category: "unknown", severity: "Low" }),
    );
    auth.api.correctTriage.mockResolvedValue(incident({ incident_category: "dependency", severity: "High" }));
    render(<IncidentPage />);
    const form = within(await screen.findByRole("region", { name: "Quick triage" }));
    expect(form.getByText("This incident needs a person to check it")).toBeInTheDocument();
    await userEvent.click(form.getByRole("button", { name: "Correct category or severity" }));
    expect(form.getByRole("button", { name: "Confirm it's right" })).toBeEnabled();
    await userEvent.selectOptions(form.getByLabelText("Category"), "dependency");
    await userEvent.selectOptions(form.getByLabelText("Severity"), "High");
    await userEvent.type(form.getByLabelText("Note (optional)"), "card provider outage");
    await userEvent.click(form.getByRole("button", { name: "Save correction" }));
    await waitFor(() =>
      expect(auth.api.correctTriage).toHaveBeenCalledWith("inc-1", {
        incident_category: "dependency",
        severity: "High",
        note: "card provider outage",
      }),
    );
    expect(auth.api.completeReview).not.toHaveBeenCalled();
  });

  it("confirms an unsure triage without changing it", async () => {
    auth.api.getIncident.mockResolvedValue(incident({ needs_review: true, review_reasons: ["low_severity_confidence"] }));
    auth.api.completeReview.mockResolvedValue(incident());
    render(<IncidentPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Confirm triage" }));
    await waitFor(() => expect(auth.api.completeReview).toHaveBeenCalledWith("inc-1", ""));
    expect(auth.api.correctTriage).not.toHaveBeenCalled();
  });

  it("lets a responder correct the triage later, and shows who did", async () => {
    auth.api.getIncident.mockResolvedValue(
      incident({ triage_corrected_at: "2026-12-08T09:30:00", triage_corrected_by: "sam@example.com" }),
    );
    auth.api.correctTriage.mockRejectedValue(new ApiError(409, "A closed incident can't be changed"));
    render(<IncidentPage />);
    expect(await screen.findByText(/Set by sam@example.com on 8 Dec 2026, 09:30/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Correct category or severity" }));
    expect(screen.getByRole("button", { name: "Confirm it's right" })).toBeDisabled(); // nothing changed yet
    await userEvent.selectOptions(screen.getByLabelText("Severity"), "Moderate");
    await userEvent.click(screen.getByRole("button", { name: "Save correction" }));
    expect(await screen.findByText("A closed incident can't be changed")).toBeInTheDocument();
    expect(auth.api.correctTriage).toHaveBeenCalledWith("inc-1", { incident_category: undefined, severity: "Moderate", note: "" });
  });

  it("does not offer corrections or the AI to viewers", async () => {
    auth.state = { status: "signed_in", me: viewer };
    auth.api.getAnalyses.mockResolvedValue([analysis({ llm_reasoning: null, analysis_source: "skipped" })]);
    render(<IncidentPage />);
    expect(await screen.findByText(/rated this incident low risk/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Correct category or severity" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Run the AI analysis/ })).not.toBeInTheDocument();
  });

  it("runs the AI analysis on request when it was skipped", async () => {
    auth.api.getAnalyses.mockResolvedValue([analysis({ llm_reasoning: null, analysis_source: "skipped" })]);
    render(<IncidentPage />);
    const calls = auth.api.getIncident.mock.calls.length;
    await userEvent.click(await screen.findByRole("button", { name: "Run the AI analysis anyway" }));
    await waitFor(() => expect(auth.api.requestAiAnalysis).toHaveBeenCalledWith("inc-1"));
    await waitFor(() => expect(auth.api.getIncident.mock.calls.length).toBeGreaterThan(calls));
  });

  it("does not offer the AI again when it already ran", async () => {
    render(<IncidentPage />);
    await screen.findByText("The payment API is failing.");
    expect(screen.queryByRole("button", { name: /Run the AI analysis/ })).not.toBeInTheDocument();
  });

  it("says when the incident doesn't exist", async () => {
    auth.api.getIncident.mockRejectedValue(new ApiError(404, "Incident not found"));
    render(<IncidentPage />);
    expect(await screen.findByText("There is no incident with this id.")).toBeInTheDocument();
  });
});

describe("Incident tabs", () => {
  const tabs = () => within(screen.getByRole("navigation", { name: "Incident views" }));
  const evidence = {
    id: "ev1", incident_id: "inc-1", analysis_id: "an-1", gathered_at: "2026-12-22T10:42:05Z", gathered_by: null, scope: "full",
    window_start: null, window_end: null, sources: [],
    items: [{ id: "E1", kind: "deploy", service_id: "payment-service", title: "payment-service v2.5.0 deployed", detail: null,
      at: "2020-01-01T00:00:00Z", url: null, source: "deployments", data: { minutes_before: 3 } }],
  };
  const pending = {
    id: "r1", incident_id: "inc-1", service_id: "payment-service", kind: "rollback", channel: "webhook", approval: "second",
    from_version: "v2.5.0", to_version: "v2.4.1", test_run: { ok: true, message: "ok" }, reason: "Errors after the deploy",
    status: "pending", requested_by: "u3", requested_by_email: "ana@example.com", requested_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 9e5).toISOString(), decided_by_email: null, decided_at: null, decision_note: null,
    started_at: null, finished_at: null, result: null, run_url: null, check_at: null, follow_up: null,
  };

  beforeEach(() => {
    auth.api.getEvidence = vi.fn(async () => [evidence]);
  });

  it("opens on Overview and shows one tab at a time", async () => {
    render(<IncidentPage />);
    expect(await screen.findByRole("region", { name: "Quick triage" })).toBeInTheDocument();
    expect(tabs().getAllByRole("link").map((a) => a.textContent)).toEqual([
      "Overview", "Evidence", "Runbooks", "Remediation", "Postmortem & updates",
    ]);
    expect(tabs().getByRole("link", { name: "Overview" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("region", { name: "Evidence" })).toBeNull();
    for (const [name, region] of [["Evidence", "Evidence"], ["Runbooks", "Similar past incidents"], ["Remediation", "Actions"], ["Postmortem & updates", "Postmortem"]]) {
      await userEvent.click(tabs().getByRole("link", { name }));
      expect(await screen.findByRole("region", { name: region })).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Quick triage" })).toBeNull();
      expect(tabs().getByRole("link", { name })).toHaveAttribute("aria-current", "page");
    }
  });

  it("goes from a citation to that item on the Evidence tab", async () => {
    auth.api.getAnalyses.mockResolvedValue([analysis({ llm_reasoning: "The deploy broke it [E1]." })]);
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(<IncidentPage />);
    await userEvent.click(await screen.findByRole("link", { name: "Evidence E1" }));
    expect(await screen.findByRole("row", { name: "Evidence E1" })).toHaveTextContent("Cited by the AI");
    expect(scrolled.mock.contexts.at(-1)).toHaveAttribute("id", "evidence-E1");
  });

  it.each([
    ["#evidence", "Evidence"],
    ["#knowledge-R1", "Similar past incidents"],
    ["#triage", "Quick triage"],
  ])("opens the right tab for %s in the address", async (hash, region) => {
    window.location.hash = hash;
    render(<IncidentPage />);
    expect(await screen.findByRole("region", { name: region })).toBeInTheDocument();
  });

  it("shows the key points, each opening its tab", async () => {
    render(<IncidentPage />);
    const points = within(await screen.findByRole("region", { name: "Key points" }));
    expect(await points.findByText("payment-service v2.5.0")).toBeInTheDocument();
    expect(points.getByRole("link", { name: "Last deploy" })).toHaveAttribute("href", "#evidence");
    expect(points.getByRole("link", { name: "Best runbook" })).toHaveTextContent("None fits");
    expect(points.getByRole("link", { name: "Latest action" })).toHaveTextContent("None yet");
  });

  it("says on Overview that an action is waiting for approval", async () => {
    auth.api.incidentActions.mockResolvedValue({ actions: [], requests: [pending] });
    render(<IncidentPage />);
    expect(await screen.findByText("An action is waiting for approval")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Latest action" })).toHaveTextContent(
      /Roll back payment-service from v2.5.0 to v2.4.1Waiting for approval$/,
    );
    expect(tabs().getByRole("link", { name: /Remediation/ })).toHaveTextContent("1 waiting");
    await userEvent.click(screen.getByRole("link", { name: "Open Remediation" }));
    expect(await screen.findByRole("button", { name: /Approve/ })).toBeInTheDocument();
  });

  it("closes and reopens the AI analysis, and remembers it between tabs", async () => {
    render(<IncidentPage />);
    const text = () => screen.getByText("The payment API is failing.");
    await screen.findByText("The payment API is failing.");
    expect(text()).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(text()).not.toBeVisible();
    await userEvent.click(tabs().getByRole("link", { name: "Evidence" }));
    await userEvent.click(tabs().getByRole("link", { name: "Overview" }));
    await userEvent.click(await screen.findByRole("button", { name: "Show" }));
    expect(text()).toBeVisible();
  });

  it("puts the cause, fix, times and actions in the postmortem", async () => {
    window.location.hash = "#postmortem";
    auth.api.getIncident.mockResolvedValue(
      incident({
        status: "closed", created_at: "2026-12-22T10:00:00Z", acknowledged_at: "2026-12-22T10:00:20Z",
        resolved_at: "2026-12-22T11:05:00Z", closed_at: "2026-12-22T12:00:00Z", root_cause: "v2.5.0 held connections", fix: "Rolled back",
      }),
    );
    auth.api.incidentActions.mockResolvedValue({
      actions: [],
      requests: [{ ...pending, id: "r2", status: "rejected" }, { ...pending, status: "succeeded", decided_by_email: "sam@example.com" }],
    });
    render(<IncidentPage />);
    const report = within(await screen.findByRole("region", { name: "Postmortem" }));
    expect(report.getByRole("group", { name: "Time to pick up" })).toHaveTextContent("Under 1 min");
    expect(report.getByRole("group", { name: "Time to fix" })).toHaveTextContent("1 h 5 min");
    expect(report.getByText(/· Closed .* \(2 h\)/)).toBeInTheDocument();
    // Closed before postmortems were needed: what was written down then is still there.
    expect(await report.findByText("v2.5.0 held connections")).toBeInTheDocument();
    const taken = within(report.getByRole("region", { name: "Actions taken" })).getByRole("list");
    expect(within(taken).getAllByRole("listitem")).toHaveLength(1);
    expect(taken).toHaveTextContent("Why: Errors after the deploy");
    expect(taken).toHaveTextContent("approved by sam@example.com");
  });

  it("doesn't call a reopened incident fixed", async () => {
    window.location.hash = "#postmortem";
    auth.api.getIncident.mockResolvedValue(
      incident({ status: "mitigating", created_at: "2026-12-22T10:00:00Z", resolved_at: "2026-12-22T11:05:00Z" }),
    );
    auth.api.getTimeline.mockResolvedValue(
      [["12:00", 2], ["10:26", 1]].map(([time, id]) => ({
        id, incident_id: "inc-1", event_type: "incident.status_changed", actor: "sam", payload: { from: "open", to: "mitigating" },
        occurred_at: `2026-12-22T${time}:00Z`, recorded_at: "",
      })),
    );
    render(<IncidentPage />);
    const report = within(await screen.findByRole("region", { name: "Postmortem" }));
    // The stored time can be missing; the timeline still knows.
    await waitFor(() => expect(report.getByRole("group", { name: "Time to pick up" })).toHaveTextContent("26 min"));
    expect(report.getByText("This incident isn't over yet")).toBeInTheDocument();
    expect(report.getByRole("group", { name: "Time to fix" })).toHaveTextContent("Not fixed yet");
  });
});

// --- alerts & tickets ------------------------------------------------------------

function monitoringAlert(overrides: Partial<AlertRecord> = {}): AlertRecord {
  return ticket({
    id: "al-9",
    source: "alertmanager",
    title: "CheckoutHttp5xxRateHigh",
    description: "checkout-api 5xx error rate is 8.4% (threshold > 2% for 5m)",
    source_severity: "page",
    labels: { alertname: "CheckoutHttp5xxRateHigh", service: "checkout-api", env: "prod", region: "ap-southeast-1" },
    url: "https://runbooks.internal/checkout-5xx",
    received_by: "apikey:prometheus-prod",
    service_id: "checkout-api",
    ...overrides,
  });
}

describe("Alerts & tickets", () => {
  it("marks each row by what opened it, with the ticket rows striped", async () => {
    auth.api.listIncidents.mockResolvedValue([
      incident({ intake: { alerts: 2, tickets: 1 } }),
      incident({ id: "inc-2", source: "manual", alert: "[manual] Customers can't pay", intake: { alerts: 0, tickets: 1 } }),
      incident({ id: "inc-3", source: null, alert: "Made by a script", intake: { alerts: 0, tickets: 0 } }),
    ]);
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    const [alertRow, ticketRow, apiRow] = screen.getAllByRole("row").slice(1);
    expect(within(alertRow).getByText("Alert · 2 grouped")).toBeInTheDocument();
    expect(within(ticketRow).getByText("Ticket")).toBeInTheDocument();
    expect(within(apiRow).getByText("API")).toBeInTheDocument();
    expect(ticketRow).toHaveAttribute("data-kind", "ticket");
    expect(ticketRow.firstElementChild).toHaveClass("border-l-violet-400");
    expect(alertRow.firstElementChild).not.toHaveClass("border-l-violet-400");
    // Every row has its next step.
    expect(within(alertRow).getByRole("button", { name: "Pick up" })).toBeInTheDocument();
    // What came in is summed up; an incident made through the API has nothing to show.
    expect(within(alertRow).getByRole("button", { name: "Show 2 alerts · 1 ticket" })).toBeInTheDocument();
    expect(within(apiRow).queryByRole("button", { name: /Show/ })).toBeNull();
    expect(auth.api.listIncidents).toHaveBeenCalledWith(expect.objectContaining({ with_intake: true }));
  });

  it("expands a row to show the alerts and tickets behind it, without opening it", async () => {
    auth.api.listIncidents.mockResolvedValue([incident({ intake: { alerts: 1, tickets: 1 } })]);
    render(<AlertsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Show 1 alert · 1 ticket" }));
    const list = within(await screen.findByRole("list", { name: "What came in" }));
    expect(auth.api.listIncidentIntake).toHaveBeenCalledWith("inc-1");
    expect(nav.push).not.toHaveBeenCalled();
    // The alert: the tool, its key, labels, runbook and the tool's own severity.
    expect(list.getByText("Alert · Alertmanager")).toBeInTheDocument();
    expect(list.getByText(/Sent by Alertmanager \(key prometheus-prod\)/)).toBeInTheDocument();
    expect(list.getByText("env=prod")).toBeInTheDocument();
    expect(list.queryByText(/alertname=/)).toBeNull();
    expect(list.getByRole("link", { name: /Runbook/ })).toHaveAttribute("href", "https://runbooks.internal/checkout-5xx");
    expect(list.getByText("Tool's severity: page")).toBeInTheDocument();
    // The ticket: who filed it, their words and their estimate.
    expect(list.getByText(/Filed by sam@example.com/)).toBeInTheDocument();
    expect(list.getByText("Three customers called about declined cards")).toBeInTheDocument();
    expect(list.getByText("Filer's estimate: High")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Hide 1 alert · 1 ticket" }));
    expect(screen.queryByRole("list", { name: "What came in" })).toBeNull();
  });

  it("has tabs with counts that switch the list", async () => {
    render(<AlertsPage />);
    expect(await screen.findByRole("tab", { name: /All\s*\(3\)/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /Alerts\s*\(2\)/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Tickets\s*\(1\)/ }));
    expect(nav.replace).toHaveBeenCalledWith(expect.stringMatching(/\?type=ticket$/));
  });

  it("opens on the tab in the address", async () => {
    nav.search = new URLSearchParams("type=ticket");
    render(<AlertsPage />);
    expect(await screen.findByRole("tab", { name: /Tickets/ })).toHaveAttribute("aria-selected", "true");
    expect(auth.api.listIncidents).toHaveBeenCalledWith(expect.objectContaining({ origin: "ticket" }));
    expect(await screen.findByText("1 ticket")).toBeInTheDocument();
  });

  it("offers 'File a ticket' to responders only", async () => {
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.getByRole("link", { name: "File a ticket" })).toHaveAttribute("href", "/tickets/new");
    cleanup();
    auth.state = { status: "signed_in", me: viewer };
    render(<AlertsPage />);
    await screen.findByText("Checkout errors");
    expect(screen.queryByRole("link", { name: "File a ticket" })).not.toBeInTheDocument();
  });
});

describe("File a ticket", () => {
  it("is not available to viewers", () => {
    auth.state = { status: "signed_in", me: viewer };
    render(<NewTicketPage />);
    expect(screen.getByText("You can't file tickets")).toBeInTheDocument();
  });

  async function fillIn(summary = "Checkout is down") {
    await screen.findByRole("option", { name: /checkout-service/ });
    await userEvent.selectOptions(screen.getByLabelText("Affected service"), "checkout-service");
    await userEvent.type(screen.getByLabelText("Summary"), summary);
    await userEvent.type(screen.getByLabelText("Symptoms & context"), "Three customers report declined cards");
  }

  it("offers active services from the service map, with their tier", async () => {
    auth.api.listServices.mockResolvedValue([
      { id: "checkout-service", name: "Checkout Service", type: "service", tier: "Critical", retired_at: null },
      { id: "old-service", name: "Old", type: "service", tier: null, retired_at: "2026-01-01T00:00:00Z" },
    ]);
    render(<NewTicketPage />);
    expect(await screen.findByRole("option", { name: "checkout-service (critical tier)" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /old-service/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", "/alerts?type=ticket");
  });

  it("checks the form before sending", async () => {
    render(<NewTicketPage />);
    await userEvent.type(screen.getByLabelText("Dashboard or runbook link (optional)"), "grafana/d/x");
    await userEvent.click(screen.getByRole("button", { name: "Submit ticket" }));
    expect(await screen.findByText("Choose the affected service.")).toBeInTheDocument();
    expect(screen.getByText("Describe the problem in a few words.")).toBeInTheDocument();
    expect(screen.getByText("Describe what you saw in a few words.")).toBeInTheDocument();
    expect(screen.getByText(/starting with http/)).toBeInTheDocument();
    expect(auth.api.submitAlert).not.toHaveBeenCalled();
  });

  it("submits, shows the incident it opened, and clears the form", async () => {
    auth.api.submitAlert.mockResolvedValue({
      disposition: "created", incident_id: "inc-7", service_id: "checkout-service", analysis_queued: true,
    });
    auth.api.getIncident.mockResolvedValue(incident({ id: "inc-7", number: 419 }));
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(<NewTicketPage />);
    await fillIn();
    await userEvent.selectOptions(screen.getByLabelText("Reported severity (fixed rubric)"), "high");
    await userEvent.type(screen.getByLabelText("Dashboard or runbook link (optional)"), "https://grafana.example.com/d/c");
    await userEvent.click(screen.getByRole("button", { name: "Submit ticket" }));
    const banner = await screen.findByRole("status");
    await waitFor(() => expect(banner).toHaveTextContent("Ticket filed: INC-419 opened and queued for triage."));
    expect(within(banner).getByRole("link", { name: "INC-419" })).toHaveAttribute("href", "/incidents/inc-7");
    expect(within(banner).getByRole("link", { name: "View queue" })).toHaveAttribute("href", "/alerts");
    // The banner sits above the form, so the page scrolls up to it.
    expect(scrolled).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(scrolled.mock.contexts.at(-1)).toContainElement(banner);
    expect(auth.api.submitAlert).toHaveBeenCalledWith({
      service_id: "checkout-service",
      title: "Checkout is down",
      description: "Three customers report declined cards",
      severity: "high",
      url: "https://grafana.example.com/d/c",
    });
    expect(nav.push).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Summary")).toHaveValue("");
  });

  it("explains a ticket that joined an open incident", async () => {
    auth.api.submitAlert.mockResolvedValue({ disposition: "deduplicated", incident_id: "inc-1", service_id: "checkout-service" });
    render(<NewTicketPage />);
    await fillIn();
    await userEvent.click(screen.getByRole("button", { name: "Submit ticket" }));
    expect(await screen.findByText("Ticket recorded")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Open / })).toHaveAttribute("href", "/incidents/inc-1");
  });

  it("explains a ticket that opened no incident", async () => {
    auth.api.submitAlert.mockResolvedValue({ disposition: "suppressed", incident_id: null, service_id: "checkout-service" });
    render(<NewTicketPage />);
    await fillIn("Planned restart");
    await userEvent.click(screen.getByRole("button", { name: "Submit ticket" }));
    expect(await screen.findByText(/is in a maintenance window/)).toBeInTheDocument();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("shows the backend's error and keeps what was typed", async () => {
    auth.api.submitAlert.mockRejectedValue(new ApiError(503, "Alert could not be stored; please retry"));
    render(<NewTicketPage />);
    await fillIn();
    await userEvent.click(screen.getByRole("button", { name: "Submit ticket" }));
    expect(await screen.findByText("Alert could not be stored; please retry")).toBeInTheDocument();
    expect(screen.getByLabelText("Summary")).toHaveValue("Checkout is down");
  });

  it("lets people type the service when the service map is down", async () => {
    auth.api.listServices.mockRejectedValue(new ApiError(503, "Service map unavailable"));
    render(<NewTicketPage />);
    const input = await screen.findByPlaceholderText("payment-service");
    expect(input.tagName).toBe("INPUT");
    expect(screen.getByText(/service map can't be reached/)).toBeInTheDocument();
  });
});
