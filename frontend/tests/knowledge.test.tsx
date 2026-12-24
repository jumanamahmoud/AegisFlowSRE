import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { CheckedRunbook, FeedbackSummary, Incident, Me, PastIncident, Runbook, RunbookCheck, RunbookMatch } from "@/lib/types";

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  params: { id: "rb-1" } as Record<string, string>,
  search: new URLSearchParams(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
  useParams: () => nav.params,
  useSearchParams: () => nav.search,
  usePathname: () => "/runbooks",
}));

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import RunbookPage from "@/app/(app)/runbooks/[id]/page";
import NewRunbookPage from "@/app/(app)/runbooks/new/page";
import RunbooksPage from "@/app/(app)/runbooks/page";
import EditRunbookPage from "@/app/(app)/runbooks/[id]/edit/page";
import FeedbackPage from "@/app/(app)/triage/feedback/page";
import { AnalysisFeedbackControl } from "@/components/ai-feedback";
import { knowledgeTags, PastIncidentsCard, RunbooksCard, runbookTested } from "@/components/knowledge";
import { Markdown } from "@/components/markdown";
import { ResolutionCard } from "@/components/resolution";
import { ServicePanel } from "@/components/service-panel";
import { NextStepControl } from "@/components/status-control";
import { durationText, eventDetail } from "@/lib/format";

const admin: Me = { user_id: "u9", email: "ana@example.com", role: "admin" };
const responder: Me = { user_id: "u1", email: "sam@example.com", role: "responder" };
const viewer: Me = { user_id: "u2", email: "vic@example.com", role: "viewer" };

function runbook(o: Partial<Runbook> = {}): Runbook {
  return {
    id: "rb-1", number: 4, ref: "RB-04", title: "Connection pool exhausted", service_ids: ["payment-service"],
    categories: ["database"], body: "1. Check the pool", url: null, triggers: [], trigger_note: "",
    prerequisites: "", rollback: "", escalation: "", failures: [], checks: [], version: 1, last_tested_at: null, last_tested_by: null, created_at: "2026-12-23T10:00:00Z",
    created_by: "ana@example.com", updated_at: "2026-12-23T10:00:00Z", updated_by: "ana@example.com",
    archived_at: null, archived_by: null, ...o,
  };
}
function past(o: Partial<PastIncident> = {}): PastIncident {
  return {
    id: "inc-7", number: 7, service_id: "payment-service", alert: "[grafana] PaymentsSlow", incident_category: "database",
    severity: "High", status: "closed", created_at: "2026-12-04T10:00:00Z", minutes_to_fix: 19,
    worked_on_by: "sam@example.com", root_cause: "The pool was too small", fix: "Raised it to 50",
    strength: "strong", reasons: ["Same service", "Also a database problem"], tag: null, ...o,
  };
}
const match = (o: Partial<RunbookMatch> = {}): RunbookMatch => ({
  runbook: runbook(), reasons: ["Written for payment-service"], tag: null, checks: null, ...o,
});
const incident = (o: Partial<Incident> = {}) =>
  ({
    id: "inc-1", number: 86, service_id: "payment-service", alert: "[manual] Payments failing", status: "mitigating",
    created_at: "2026-12-23T09:00:00Z", assigned_to: null, ...o,
  }) as Incident;

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom has no editing commands.
  Object.assign(document, { execCommand: () => true, queryCommandState: () => false });
  nav.search = new URLSearchParams();
  auth.state.me = responder;
  auth.api = {
    listRunbooks: vi.fn(async () => [runbook({ id: "rb-0", ref: "RB-01", title: "Disk full", service_ids: [] }), runbook()]),
    getRunbook: vi.fn(async () => runbook()),
    runbookCheckOptions: vi.fn(async () => ({
      metrics_connected: true, logs_connected: false,
      services: [{ service_id: "payment-service", logs: true, metrics: [{ name: "Pool in use", unit: "ratio" }] }],
    })),
    runbookVersions: vi.fn(async () => [
      { version: 1, content: { title: "Pool full", rollback: "The old plan" }, saved_at: "2026-12-22T10:00:00Z", saved_by: "sam@example.com" },
    ]),
    runbookAiView: vi.fn(async () => ({ text: "[R1] Runbook RB-04: Pool\nsteps: Check it" })),
    checkRunbooks: vi.fn(async () => ({ yes: 1, no: 0, unknown: 0 })),
    saveRunbook: vi.fn(async () => runbook()),
    archiveRunbook: vi.fn(async () => runbook()),
    markRunbookTested: vi.fn(async () => runbook()),
    schedules: vi.fn(async () => [{ id: "s1", name: "Primary", on_call_now: { person: { user_id: "u1", name: "Sam Lee" } } }]),
    listPeople: vi.fn(async () => [{ user_id: "u1", email: "sam@example.com", role: "responder", display_name: "Sam Lee" }]),
    listServices: vi.fn(async () => [{ id: "payment-service", retired_at: null }, { id: "gone", retired_at: "2026-01-01" }]),
    listIncidents: vi.fn(async ({ status }: { status: string }) => (status === "mitigating" ? [incident()] : [])),
    getIncident: vi.fn(async () => incident({ id: "inc-0", number: 3, status: "closed" })),
    incidentKnowledge: vi.fn(async () => ({ runbooks: [match()], past: [past()] })),
    incidentFeedback: vi.fn(async () => []),
    giveFeedback: vi.fn(async () => ({})),
    changeStatus: vi.fn(async () => incident({ status: "closed" })),
    recordResolution: vi.fn(async () => incident()),
    feedbackSummary: vi.fn(),
  };
});

describe("Runbooks page", () => {
  it("puts the runbooks that fit the newest unfinished incident first, beside similar ones", async () => {
    render(<RunbooksPage />);
    expect(await screen.findByText("Fits INC-86")).toBeInTheDocument();
    const list = screen.getByRole("region", { name: "Runbooks" });
    expect(within(list).getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual([
      "RB-04 Connection pool exhausted",
      "RB-01 Disk full",
    ]);
    const similar = screen.getByRole("region", { name: "Similar past incidents" });
    expect(similar).toHaveTextContent("Raised it to 50");
    expect(await within(similar).findByText(/Fixed in 19 min by Sam Lee/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "New runbook" })).toBeInTheDocument();
  });

  it("can start from any incident in the address, and search", async () => {
    nav.search = new URLSearchParams("incident=inc-0");
    render(<RunbooksPage />);
    expect(await screen.findByRole("option", { name: /INC-3/ })).toBeInTheDocument();
    expect(auth.api.incidentKnowledge).toHaveBeenCalledWith("inc-0");
    await userEvent.type(screen.getByLabelText("Search runbooks"), "disk");
    expect(screen.queryByText("Connection pool exhausted")).toBeNull();
    expect(screen.getByText("Disk full")).toBeInTheDocument();
  });

  it("says so when there is nothing", async () => {
    auth.state.me = viewer;
    auth.api.listRunbooks.mockResolvedValue([]);
    auth.api.listIncidents.mockResolvedValue([]);
    render(<RunbooksPage />);
    expect(await screen.findByText(/No runbooks yet/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New runbook" })).toBeNull();
    expect(await screen.findByText(/no unfinished incident to compare/)).toBeInTheDocument();
    expect(auth.api.incidentKnowledge).not.toHaveBeenCalled();
  });
});

describe("Writing runbooks", () => {
  it("isn't for viewers", () => {
    auth.state.me = viewer;
    render(<NewRunbookPage />);
    expect(screen.getByText("Only responders and administrators can write runbooks")).toBeInTheDocument();
  });

  it.each([responder, admin])("checks the form, then saves and opens it ($role)", async (who) => {
    auth.state.me = who;
    render(<NewRunbookPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Save runbook" }));
    expect(screen.getByText("Name the problem it solves.")).toBeInTheDocument();
    expect(screen.getByText(/Choose at least one service or type/)).toBeInTheDocument();
    expect(screen.getByText(/Write the steps/)).toBeInTheDocument();
    expect(screen.getByText("Give an alert name, or say when to use it.")).toBeInTheDocument();
    expect(auth.api.saveRunbook).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("gone")).toBeNull(); // retired
    await userEvent.type(screen.getByLabelText("Title"), "Pool exhausted");
    await userEvent.click(screen.getByLabelText("payment-service"));
    await userEvent.click(screen.getByLabelText("Database"));
    await userEvent.type(screen.getByRole("textbox", { name: "Steps" }), "Check it");
    await userEvent.type(screen.getByLabelText("Alert names"), "PoolFull{Enter}PoolFull{Enter} PoolSlow ");
    await userEvent.click(screen.getByRole("button", { name: "Save runbook" }));
    expect(screen.getByText(/Say how to undo the steps/)).toBeInTheDocument();
    expect(auth.api.saveRunbook).not.toHaveBeenCalled();
    await userEvent.type(screen.getByRole("textbox", { name: "Rollback plan" }), "Nothing to undo");
    await userEvent.type(screen.getByLabelText("Who else to call"), "The bank");
    await userEvent.click(screen.getByLabelText("Roll back to the version before"));
    await userEvent.click(screen.getByRole("button", { name: "Save runbook" }));
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/runbooks/rb-1"));
    expect(auth.api.saveRunbook).toHaveBeenCalledWith(
      { title: "Pool exhausted", service_ids: ["payment-service"], categories: ["database"], body: "Check it", url: null,
        triggers: ["PoolFull", "PoolSlow"], trigger_note: "", prerequisites: "", rollback: "Nothing to undo", escalation: "The bank",
        failures: [], checks: [], actions: ["rollback"] },
      undefined,
      undefined,
    );
  }, 20_000);

  it("shows every section, its owner and who is on call", async () => {
    auth.api.getRunbook.mockResolvedValue(
      runbook({
        created_by: "sam@example.com", triggers: ["PoolFull"], trigger_note: "Over 90%", prerequisites: "VPN access",
        rollback: "Start the old one", escalation: "Call the bank", body: "```\nkubectl get pods\n```",
      }),
    );
    render(<RunbookPage />);
    for (const [name, text] of [["Trigger", "PoolFull"], ["Trigger", "Over 90%"], ["Prerequisites", "VPN access"],
      ["Rollback plan", "Start the old one"], ["Escalation path", "Call the bank"]])
      expect(await screen.findByRole("region", { name })).toHaveTextContent(text);
    expect(await screen.findByText(/Owner: Sam Lee/)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Escalation path" })).toHaveTextContent("On call now: Sam Lee (Primary)"),
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await navigator.clipboard.readText()).toBe("kubectl get pods");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("is marked as tested only after confirming", async () => {
    render(<RunbookPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Mark as tested" }));
    expect(auth.api.markRunbookTested).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Yes, it works" }));
    await waitFor(() => expect(auth.api.markRunbookTested).toHaveBeenCalledWith("rb-1"));
  });

  it("says when it can no longer be relied on", () => {
    const now = new Date("2026-12-23T12:00:00Z");
    const say = (last_tested_at: string | null, updated_at = "2026-01-01T00:00:00Z") =>
      runbookTested({ last_tested_at, updated_at }, now).text;
    expect(say(null)).toBe("Not tested yet");
    expect(say("2026-12-01T00:00:00Z")).toMatch(/^Tested 1 Dec/);
    expect(say("2026-05-01T00:00:00Z")).toBe("Not tested recently");
    expect(say("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")).toBe("Changed since it was tested");
  });

  it("responders edit one, and only administrators archive it", async () => {
    const { unmount } = render(<RunbookPage />);
    expect(await screen.findByRole("heading", { name: "Connection pool exhausted" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    unmount();
    auth.state.me = admin;
    render(<RunbookPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() => expect(auth.api.archiveRunbook).toHaveBeenCalledWith("rb-1", true));
  });
});

describe("On an incident", () => {
  it("shows matches with their reasons and the tag the AI cites", () => {
    const knowledge = { runbooks: [match({ tag: "R1" })], past: [past({ tag: "P1" })] };
    render(
      <>
        <Markdown citations={new Set(knowledgeTags(knowledge))}>{"Pool [R1], as before [P1]. Priority [P2]."}</Markdown>
        <RunbooksCard knowledge={knowledge} error={null} canWrite={false} />
        <PastIncidentsCard knowledge={knowledge} error={null} />
      </>,
    );
    expect(screen.getByRole("link", { name: "Runbook R1" })).toHaveAttribute("href", "#knowledge-R1");
    expect(screen.getByRole("link", { name: "Past incident P1" })).toHaveAttribute("href", "#knowledge-P1");
    expect(screen.getByText(/Priority \[P2\]/)).toBeInTheDocument();
    expect(document.getElementById("knowledge-R1")).toHaveTextContent("Written for payment-service");
    expect(document.getElementById("knowledge-P1")).toHaveTextContent("Strong match");
  });

  it("is honest about gaps", () => {
    render(
      <>
        <RunbooksCard knowledge={{ runbooks: [], past: [] }} error={null} canWrite />
        <PastIncidentsCard knowledge={{ runbooks: [], past: [past({ fix: null, strength: "partial" })] }} error={null} />
      </>,
    );
    expect(screen.getByRole("link", { name: "Write one" })).toHaveAttribute("href", "/runbooks/new");
    expect(screen.getByText("Nobody wrote down what fixed it.")).toBeInTheDocument();
    expect(screen.getByText("Partial match")).toBeInTheDocument();
  });
});

const POOL: RunbookCheck = {
  kind: "metric", service_id: "payment-service", metric: "Pool in use", unit: "ratio", op: "above", value: 90,
  contains: null, hours: null, confirms: true, if_yes: "Kill idle connections", if_no: "",
};
const checked = (o: Partial<CheckedRunbook> = {}): CheckedRunbook => ({
  verdict: "confirmed", checked_at: "2026-12-23T10:00:00Z", checked_by: null, outdated: false,
  results: [
    { label: "Pool in use on payment-service is above 90%", answer: "yes", detail: "100.0% now", confirms: true, then: "Kill idle connections" },
    { label: "The logs contain “x”", answer: "unknown", detail: "Loki isn't connected", confirms: true, then: null },
  ], ...o,
});

describe("Runbook checks", () => {
  it("are written from what is set up, and must be complete", async () => {
    auth.api.getRunbook.mockResolvedValue(runbook({ version: 3, trigger_note: "x", rollback: "y" }));
    render(<EditRunbookPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a check" }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(screen.getByText("Choose a metric.")).toBeInTheDocument();
    expect(auth.api.saveRunbook).not.toHaveBeenCalled();
    const first = within(screen.getByRole("group", { name: "Check 1" }));
    await userEvent.selectOptions(first.getByLabelText("Metric"), "Pool in use · payment-service");
    await userEvent.type(first.getByLabelText("Number (%)"), "90");
    await userEvent.type(first.getByLabelText("If yes, do (optional)"), "Kill idle connections");
    await userEvent.click(screen.getByRole("button", { name: "Add a check" }));
    const second = within(screen.getByRole("group", { name: "Check 2" }));
    await userEvent.selectOptions(second.getByLabelText("Look at"), "Logs");
    expect(second.getByText(/Loki isn't connected/)).toBeInTheDocument();
    await userEvent.selectOptions(second.getByLabelText("Look at"), "Deploys");
    await userEvent.click(second.getByLabelText(/Yes means this is the problem/));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(auth.api.saveRunbook).toHaveBeenCalled());
    const [input, id, version] = auth.api.saveRunbook.mock.calls[0];
    expect([id, version]).toEqual(["rb-1", 3]); // so a change by someone else isn't overwritten
    expect(input.checks).toEqual([
      POOL,
      { kind: "deploy", service_id: null, metric: null, unit: null, op: null, value: null, contains: null, hours: 1, confirms: false, if_yes: "", if_no: "" },
    ]);
  }, 20_000);

  it("show their answers on an incident, and can be run again", async () => {
    const done = vi.fn();
    const knowledge = { runbooks: [match({ runbook: runbook({ checks: [POOL] }), checks: checked() })], past: [] };
    const { rerender } = render(<RunbooksCard knowledge={knowledge} error={null} canWrite={false} checkIncidentId="inc-1" onChecked={done} />);
    const answers = screen.getByRole("region", { name: "Checks" });
    expect(answers).toHaveTextContent(/Checked before the AI analysis/);
    expect(answers).toHaveTextContent(/Yes.*100.0% now.*Kill idle connections.*Unknown.*Loki isn't connected/);
    expect(screen.queryByRole("region", { name: "Checks AegisFlow runs" })).toBeNull(); // not shown twice
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(auth.api.checkRunbooks).toHaveBeenCalledWith("inc-1");
    auth.api.checkRunbooks.mockRejectedValue(new ApiError(503, "Apply the migration"));
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Apply the migration");
    // Someone who only reads has no button; an edited runbook says so.
    const old = { ...knowledge, runbooks: [match({ runbook: runbook({ checks: [POOL] }), checks: checked({ outdated: true, checked_by: "sam@example.com" }) })] };
    rerender(<RunbooksCard knowledge={old} error={null} canWrite={false} />);
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(screen.getByText(/edited after this/)).toBeInTheDocument();
    expect(screen.getByText(/Checked for sam@example.com/)).toBeInTheDocument();
  });

  it("offers no button when no runbook has checks", () => {
    render(<RunbooksCard knowledge={{ runbooks: [match()], past: [] }} error={null} canWrite checkIncidentId="inc-1" />);
    expect(screen.queryByRole("button", { name: /check/i })).toBeNull();
  });

  it("the runbook page shows them, what the AI sees and earlier versions", async () => {
    auth.api.getRunbook.mockResolvedValue(runbook({ checks: [POOL], version: 2, failures: [{ service_id: "payment-service", failure: "pool exhausted" }] }));
    render(<RunbookPage />);
    const list = await screen.findByRole("region", { name: "Checks AegisFlow runs" });
    expect(list).toHaveTextContent("Pool in use on payment-service is above 90%If yes: Kill idle connections");
    expect(screen.getByText("Covers: pool exhausted (payment-service)")).toBeInTheDocument();
    expect(auth.api.runbookAiView).not.toHaveBeenCalled(); // only when opened
    await userEvent.click(screen.getByText("What the AI sees"));
    expect(await screen.findByLabelText("The runbook as the AI gets it")).toHaveTextContent("steps: Check it");
    await userEvent.click(screen.getByText("Earlier versions (1)"));
    expect(await screen.findByText(/Version 1, saved by Sam Lee/)).toBeInTheDocument();
    expect(screen.getByText("The old plan")).toBeInTheDocument();
  });
});

describe("Known failures", () => {
  const service = {
    id: "payment-service", name: "Payments", type: "service", tier: "critical", purpose: null, retired_at: null,
    known_failure_modes: ["pool exhausted", "bank is down"], dependencies: [], dependents: [], blast_radius: [],
  };

  it("the service says which have no runbook", async () => {
    auth.api.getService = vi.fn(async () => service);
    auth.api.listRunbooks.mockResolvedValue([runbook({ failures: [{ service_id: "payment-service", failure: "pool exhausted" }] })]);
    render(<ServicePanel serviceId="payment-service" />);
    expect(await screen.findByRole("link", { name: "RB-04 Connection pool exhausted" })).toHaveAttribute("href", "/runbooks/rb-1");
    expect(screen.getAllByText("No runbook yet")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Write one" })).toHaveAttribute("href", "/runbooks/new?service=payment-service&failure=bank+is+down");
  });

  it("starts a runbook for one, and drops it with its service", async () => {
    auth.api.listServices.mockResolvedValue([{ ...service }]);
    nav.search = new URLSearchParams("service=payment-service&failure=bank is down");
    render(<NewRunbookPage />);
    expect(await screen.findByLabelText("Title")).toHaveValue("bank is down");
    expect(screen.getByRole("checkbox", { name: /bank is down/ })).toBeChecked();
    expect(await screen.findByRole("checkbox", { name: /pool exhausted/ })).not.toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: "payment-service" }));
    expect(screen.queryByRole("checkbox", { name: /bank is down/ })).toBeNull();
  });
});

describe("Cause and fix", () => {
  it("must both be written before closing", async () => {
    render(<NextStepControl incident={incident({ status: "resolved" })} />);
    await userEvent.click(screen.getByRole("button", { name: "Close incident" }));
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: "Yes, close it" });
    expect(screen.getByLabelText("What caused it?")).toHaveFocus();
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText("What caused it?"), "Pool too small");
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText("What fixed it?"), "Raised it");
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(auth.api.changeStatus).toHaveBeenCalledWith("inc-1", "closed", undefined, {
        root_cause: "Pool too small",
        fix: "Raised it",
      }),
    );
  });

  it("starts from what was already written", async () => {
    render(<NextStepControl incident={incident({ status: "resolved", root_cause: "Pool too small", fix: "Raised it" })} />);
    await userEvent.click(screen.getByRole("button", { name: "Close incident" }));
    expect(await screen.findByLabelText("What fixed it?")).toHaveValue("Raised it");
    expect(screen.getByRole("button", { name: "Yes, close it" })).toBeEnabled();
  });

  it("can be added to an incident that is already closed", async () => {
    const changed = vi.fn();
    const { rerender } = render(<ResolutionCard incident={incident({ status: "closed" })} canEdit={false} onChanged={changed} />);
    expect(screen.getByText(/Nobody wrote down/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<ResolutionCard incident={incident({ status: "closed" })} canEdit onChanged={changed} />);
    await userEvent.click(screen.getByRole("button", { name: "Write it down" }));
    await userEvent.type(screen.getByLabelText("What caused it?"), "Pool too small");
    await userEvent.type(screen.getByLabelText("What fixed it?"), "Raised it");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(auth.api.recordResolution).toHaveBeenCalledWith("inc-1", { root_cause: "Pool too small", fix: "Raised it" });
  });

  it("isn't shown while someone is still working on it", () => {
    const { container } = render(<ResolutionCard incident={incident()} canEdit onChanged={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("Feedback on the AI", () => {
  const mine = { analysis_id: "an-1", incident_id: "inc-1", user_id: "u1", user_email: "sam@example.com", verdict: "wrong", comment: null, updated_at: "" };

  it("saves a verdict, then an optional comment", async () => {
    render(<AnalysisFeedbackControl incidentId="inc-1" analysisId="an-1" />);
    const wrong = await screen.findByRole("button", { name: "Wrong" });
    await waitFor(() => expect(wrong).toBeEnabled());
    auth.api.incidentFeedback.mockResolvedValue([mine]);
    await userEvent.click(wrong);
    expect(auth.api.giveFeedback).toHaveBeenCalledWith("inc-1", "an-1", "wrong", "");
    await userEvent.type(await screen.findByLabelText(/What was right or wrong/), "It was DNS");
    await userEvent.click(screen.getByRole("button", { name: "Save comment" }));
    expect(auth.api.giveFeedback).toHaveBeenLastCalledWith("inc-1", "an-1", "wrong", "It was DNS");
  });

  it("shows others the answers without the buttons, and says why a save failed", async () => {
    auth.api.incidentFeedback.mockResolvedValue([mine]);
    auth.state.me = viewer;
    const { unmount } = render(<AnalysisFeedbackControl incidentId="inc-1" analysisId="an-1" />);
    expect(await screen.findByRole("list", { name: "Answers" })).toHaveTextContent("Wrong sam@example.com");
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    auth.state.me = responder;
    auth.api.giveFeedback.mockRejectedValue(new ApiError(503, "Not set up"));
    render(<AnalysisFeedbackControl incidentId="inc-1" analysisId="an-1" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Right" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Right" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Not set up");
  });

  const summary: FeedbackSummary = {
    days: 90, ai_analyses: 41, rated: 1, verdicts: { right: 0, partly: 0, wrong: 1 },
    by_service: [{ service_id: "payment-service", total: 1, right: 0, partly: 0, wrong: 1 }],
    recent: [{ incident_id: "inc-1", ref: "INC-86", service_id: "payment-service", user_email: "sam@example.com", verdict: "wrong", comment: "It was DNS", updated_at: "2026-12-23T10:00:00Z" }],
    triage: { incidents: 50, skipped: 8, missed: 3, category_changed: 2, severity_changed: 3 },
    suggestions: [{ setting: "AEGIS_ESCALATION_THRESHOLD", name: "Escalation threshold", current: 0.24, suggested: 0.18, why: "Because." }],
  };

  it("sums up for administrators and suggests without changing anything", async () => {
    auth.state.me = admin;
    auth.api.feedbackSummary.mockResolvedValue(summary);
    render(<FeedbackPage />);
    expect(await screen.findByText("1 of 41 AI analyses rated")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Suggestions" })).toHaveTextContent("AEGIS_ESCALATION_THRESHOLD=0.18");
    expect(screen.getByRole("list", { name: "Latest answers" })).toHaveTextContent("It was DNS");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is for administrators only", () => {
    render(<FeedbackPage />);
    expect(auth.api.feedbackSummary).not.toHaveBeenCalled();
  });
});

describe("wording", () => {
  it("writes durations and timeline details", () => {
    expect([19, 60, 185, 1500, 2880].map(durationText)).toEqual(["19 min", "1 h", "3 h 5 min", "1 d 1 h", "2 d"]);
    expect(eventDetail({ event_type: "knowledge.found", payload: { runbooks: ["RB-04"], past_incidents: ["INC-7"] } }))
      .toBe("Given to the AI: RB-04, INC-7");
    expect(eventDetail({ event_type: "knowledge.found", payload: { runbooks: ["RB-04"], checks: { yes: 2, no: 0, unknown: 1 } } }))
      .toBe("Given to the AI: RB-04 · Checks: 2 yes, 1 unknown");
    expect(eventDetail({ event_type: "runbook.checked", payload: { yes: 0, no: 3, unknown: 0 } })).toBe("3 no");
    expect(eventDetail({ event_type: "incident.resolution_recorded", payload: { root_cause: "A", fix: "B" } }))
      .toBe("Cause: A · Fix: B");
    expect(eventDetail({ event_type: "analysis.feedback_given", payload: { verdict: "partly", comment: "x" } }))
      .toBe('Partly right · "x"');
  });
});
