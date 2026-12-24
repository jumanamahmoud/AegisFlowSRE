import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { ActionRequest, Incident, IncidentActions, Me, OfferedAction, ServiceAction } from "@/lib/types";

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import ActionSettingsPage from "@/app/(app)/settings/actions/page";
import { ActionsCard, shownRequests } from "@/components/incident-actions";
import { eventDetail, eventLabel } from "@/lib/format";

const admin: Me = { user_id: "u9", email: "ada@example.com", role: "admin" };
const ana: Me = { user_id: "u1", email: "ana@example.com", role: "responder" };
const ben: Me = { user_id: "u2", email: "ben@example.com", role: "responder" };
const viewer: Me = { user_id: "u3", email: "vic@example.com", role: "viewer" };

const passed = { ok: true, message: "v2.4.1 is available", from_version: "v2.5.0", to_version: "v2.4.1", tested_at: "2026-12-24T10:00:00Z" };
const rollback: OfferedAction = {
  id: "a1", service_id: "payment-service", kind: "rollback", channel: "webhook", approval: "second",
  recommended_by: [{ id: "rb-7", ref: "RB-07", title: "Pool" }],
  versions: [
    { version: "v2.4.1", deployed_at: "2026-12-23T10:00:00Z", rolled_back: false },
    { version: "v2.4.0", deployed_at: "2026-12-22T10:00:00Z", rolled_back: true },
  ],
};
const restart: OfferedAction = { ...rollback, id: "a2", kind: "restart", approval: "confirm", recommended_by: [], versions: [] };
const request = (o: Partial<ActionRequest> = {}): ActionRequest => ({
  id: "r1", incident_id: "inc-1", service_id: "payment-service", kind: "rollback", channel: "webhook", approval: "second",
  from_version: "v2.5.0", to_version: "v2.4.1", test_run: passed, reason: "Errors since the deploy", status: "pending",
  requested_by: "u1", requested_by_email: "ana@example.com", requested_at: "2026-12-24T10:00:00Z",
  expires_at: "2026-12-24T10:15:00Z", decided_by_email: null, decided_at: null, decision_note: null, started_at: null,
  finished_at: null, result: null, run_url: null, check_at: null, follow_up: null, ...o,
});
const incident = (o: Partial<Incident> = {}) =>
  ({ id: "inc-1", number: 90, service_id: "payment-service", status: "mitigating", assigned_to: "u1", ...o }) as Incident;

const changed = vi.fn();
function show(data: IncidentActions, me: Me = ana, inc = incident(), error: string | null = null) {
  auth.state = { status: "signed_in", me };
  return render(<ActionsCard incident={inc} data={error ? undefined : data} error={error} onChanged={changed} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.api = {
    testAction: vi.fn(async () => passed),
    requestAction: vi.fn(async () => request()),
    decideAction: vi.fn(async () => request({ status: "running" })),
  };
});

describe("Actions on an incident", () => {
  it("takes no room when nothing is allowed", () => {
    expect(show({ actions: [], requests: [] }).container).toBeEmptyDOMElement();
  });

  it("asks for a rollback only after a test run, with what the test said", async () => {
    show({ actions: [rollback], requests: [] });
    expect(screen.getByText("Recommended by RB-07")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ask for approval" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Test run" }));
    expect(auth.api.testAction).toHaveBeenCalledWith("inc-1", "a1", null);
    expect(
      await screen.findByText(
        "If another responder approves it, payment-service will go back from v2.5.0, which is running now, to v2.4.1.",
      ),
    ).toBeInTheDocument();
    const ask = screen.getByRole("button", { name: "Ask for approval" });
    expect(ask).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Why"), "Errors since the deploy");
    await userEvent.click(ask);
    expect(auth.api.requestAction).toHaveBeenCalledWith("inc-1", {
      action_id: "a1", reason: "Errors since the deploy", from_version: "v2.5.0", to_version: "v2.4.1",
    });
    await waitFor(() => expect(screen.queryByLabelText("Why")).not.toBeInTheDocument());
  });

  it("forgets the test when another version is chosen", async () => {
    show({ actions: [rollback], requests: [] });
    await userEvent.click(screen.getByRole("button", { name: "Test run" }));
    await screen.findByLabelText("Why");
    await userEvent.selectOptions(screen.getByRole("combobox"), "v2.4.0");
    expect(screen.queryByLabelText("Why")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Test run" }));
    expect(auth.api.testAction).toHaveBeenLastCalledWith("inc-1", "a1", "v2.4.0");
  });

  it("can't be asked for when the test doesn't pass", async () => {
    auth.api.testAction = vi.fn(async () => ({ ...passed, ok: false, message: "It can't be reached" }));
    show({ actions: [rollback], requests: [] });
    await userEvent.click(screen.getByRole("button", { name: "Test run" }));
    expect(await screen.findByText("It can't be reached")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ask for approval" })).not.toBeInTheDocument();
  });

  it("says plainly when there is nothing to roll back", async () => {
    auth.api.testAction = vi.fn(async () => ({
      ...passed, ok: false, nothing_to_do: true, message: "payment-service is already running v2.4.1, so there is nothing to roll back",
    }));
    show({ actions: [rollback], requests: [] });
    await userEvent.click(screen.getByRole("button", { name: "Test run" }));
    expect(await screen.findByText("payment-service is already running v2.4.1, so there is nothing to roll back.")).toBeInTheDocument();
    expect(screen.queryByText(/didn't pass/)).not.toBeInTheDocument();
  });

  it("shows only the result of the action tested last", async () => {
    const done = request({ status: "succeeded", kind: "restart", to_version: null, result: "Restarted fine" });
    show({ actions: [rollback, restart], requests: [done] });
    expect(screen.getByText("Restarted fine")).toBeInTheDocument();
    const item = (name: string) => within(screen.getByRole("listitem", { name }));
    await userEvent.click(item("Roll back payment-service").getByRole("button", { name: "Test run" }));
    expect(await screen.findAllByLabelText("Why")).toHaveLength(1);
    expect(screen.queryByText("Restarted fine")).not.toBeInTheDocument();
    const lower = within(screen.getByRole("list", { name: "Available actions" })).getAllByRole("button", { name: "Test run" })[1];
    await userEvent.click(lower);
    await waitFor(() => expect(screen.getAllByLabelText("Why")).toHaveLength(1));
    expect(item("Roll back payment-service").queryByLabelText("Why")).not.toBeInTheDocument();
  });

  it("makes sure before a restart, which starts at once", async () => {
    auth.api.testAction = vi.fn(async () => ({ ...passed, to_version: null }));
    show({ actions: [restart], requests: [] });
    await userEvent.click(screen.getByRole("button", { name: "Test run" }));
    expect(await screen.findByText("If you go ahead, payment-service will restart and stay on v2.5.0.")).toBeInTheDocument();
    await userEvent.type(await screen.findByLabelText("Why"), "Stuck connections");
    await userEvent.click(screen.getByRole("button", { name: "Restart payment-service…" }));
    expect(auth.api.requestAction).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart payment-service" }));
    expect(auth.api.requestAction).toHaveBeenCalledTimes(1);
  });

  it("shows why the backend refused", async () => {
    auth.api.requestAction = vi.fn(async () => {
      throw new ApiError(409, "Another action on payment-service is already waiting or running");
    });
    show({ actions: [rollback], requests: [] });
    await userEvent.click(screen.getByRole("button", { name: "Test run" }));
    await userEvent.type(await screen.findByLabelText("Why"), "Errors");
    await userEvent.click(screen.getByRole("button", { name: "Ask for approval" }));
    expect(await screen.findByText(/already waiting or running/)).toBeInTheDocument();
  });

  it.each([
    ["someone else's incident", ben, incident(), /Only the responder working on the incident/],
    ["an open one", ana, incident({ status: "open", assigned_to: null }), /Pick the incident up first/],
    ["a viewer", viewer, incident(), null],
    ["an administrator", admin, incident(), null],
    ["one in Review", ana, incident({ status: "resolved" }), null],
  ])("offers no buttons on %s", (_name, me, inc, words) => {
    show({ actions: [rollback], requests: [] }, me, inc);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    if (words) expect(screen.getByText(words)).toBeInTheDocument();
  });

  it("offers nothing on a service that already has one waiting", () => {
    show({ actions: [rollback, restart], requests: [request()] });
    expect(screen.queryByRole("button", { name: "Test run" })).not.toBeInTheDocument();
  });

  it("shows an error, such as a missing migration", () => {
    show({ actions: [], requests: [] }, ana, incident(), "apply the migration");
    expect(screen.getByText("apply the migration")).toBeInTheDocument();
  });
});

describe("Requests", () => {
  it("lets another responder approve, after making sure", async () => {
    show({ actions: [], requests: [request()] }, ben);
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(auth.api.decideAction).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Approve and run" }));
    expect(auth.api.decideAction).toHaveBeenCalledWith("r1", "approve", undefined);
    await waitFor(() => expect(changed).toHaveBeenCalled());
  });

  it("lets another responder reject, saying why", async () => {
    show({ actions: [], requests: [request()] }, ben);
    await userEvent.click(screen.getByRole("button", { name: "Reject" }));
    const dialog = within(screen.getByRole("alertdialog"));
    await userEvent.type(dialog.getByLabelText("Why (optional)"), "Fix forward");
    await userEvent.click(dialog.getByRole("button", { name: "Reject" }));
    expect(auth.api.decideAction).toHaveBeenCalledWith("r1", "reject", "Fix forward");
  });

  it("lets whoever asked only cancel", async () => {
    show({ actions: [], requests: [request()] });
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel request" }));
    expect(auth.api.decideAction).toHaveBeenCalledWith("r1", "cancel", undefined);
  });

  it.each([viewer, admin])("shows $role no buttons", (me) => {
    show({ actions: [], requests: [request()] }, me);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows what is waiting, or else only the latest result", () => {
    const done = request({ id: "d", status: "succeeded" });
    const unknown = request({ id: "u", status: "unknown" });
    const expired = request({ id: "e", status: "expired" });
    const ids = (l: ActionRequest[], testing?: OfferedAction) => shownRequests(l, testing).map((r) => r.id);
    expect(ids([request(), done])).toEqual(["r1"]);
    expect(ids([done, expired, unknown])).toEqual(["d"]);
    expect(ids([expired, done])).toEqual([]);
    expect(ids([])).toEqual([]);
    expect(ids([done], restart)).toEqual([]);
    expect(ids([done], rollback)).toEqual(["d"]);
    expect(ids([unknown], restart)).toEqual(["u"]); // someone still has to look
  });

  it("says whether it worked", () => {
    const result = { label: "Pool full", answer: "no" as const, detail: "1 now" };
    for (const r of [
        request({ id: "1", status: "succeeded", decided_by_email: "ben@example.com", follow_up: { outcome: "cleared", results: [result], checked_at: "" } }),
        request({ id: "2", status: "succeeded", follow_up: { outcome: "unknown", results: [], checked_at: "" } }),
        request({ id: "3", status: "succeeded", check_at: "2026-12-24T10:12:00Z" }),
        request({ id: "4", status: "unknown", result: "No answer came back" }),
    ])
      show({ actions: [], requests: [r] });
    expect(screen.getByText("The problem no longer shows")).toBeInTheDocument();
    expect(screen.getByText(/Pool full: no \(1 now\)/)).toBeInTheDocument();
    expect(screen.getByText("AegisFlow can't tell whether it worked")).toBeInTheDocument();
    expect(screen.getByText(/checks run again at/)).toBeInTheDocument();
    expect(screen.getByText("Check the service")).toBeInTheDocument();
    expect(screen.getByText(/approved by ben@example.com/)).toBeInTheDocument();
  });
});

describe("Settings › Actions", () => {
  const allowed: ServiceAction = {
    id: "a1", service_id: "payment-service", kind: "rollback", channel: "webhook",
    target: { url: "http://127.0.0.1:9101/actions" }, approval: "second", enabled: true, updated_at: "", updated_by: "",
  };
  beforeEach(() => {
    auth.state = { status: "signed_in", me: admin };
    auth.api = {
      serviceActions: vi.fn(async () => ({
        actions: [allowed], webhook_problem: null, github_problem: "GITHUB_ACTIONS_TOKEN isn't set in backend/.env",
      })),
      listServices: vi.fn(async () => [{ id: "payment-service" }, { id: "old", retired_at: "2026-01-01" }]),
      createServiceAction: vi.fn(async () => allowed),
      updateServiceAction: vi.fn(async () => allowed),
      testServiceAction: vi.fn(async () => passed),
    };
  });

  it("is for administrators", () => {
    auth.state = { status: "signed_in", me: ana };
    render(<ActionSettingsPage />);
    expect(auth.api.serviceActions).not.toHaveBeenCalled();
  });

  it("shows what is connected, and tests without changing anything", async () => {
    render(<ActionSettingsPage />);
    expect(await screen.findByText("Ready")).toBeInTheDocument();
    expect(screen.getByText(/GITHUB_ACTIONS_TOKEN isn't set/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("It answers. Nothing was changed.")).toBeInTheDocument();
  });

  it("allows an action through GitHub", async () => {
    render(<ActionSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Allow an action" }));
    await screen.findByRole("option", { name: "payment-service" });
    expect(screen.queryByRole("option", { name: "old" })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Service"), "payment-service");
    await userEvent.selectOptions(screen.getByLabelText("Action"), "restart");
    await userEvent.selectOptions(screen.getByLabelText("Send it as"), "github");
    await userEvent.type(screen.getByLabelText("Repository"), "acme/pay");
    await userEvent.type(screen.getByLabelText("Workflow file"), "aegisflow.yml");
    await userEvent.click(screen.getByRole("button", { name: "Allow it" }));
    expect(auth.api.createServiceAction).toHaveBeenCalledWith({
      service_id: "payment-service", kind: "restart", channel: "github", repo: "acme/pay", workflow: "aegisflow.yml",
      ref: "main", approval: "second", enabled: true,
    });
    await waitFor(() => expect(auth.api.serviceActions).toHaveBeenCalledTimes(2));
  });

  it("switches one off", async () => {
    render(<ActionSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Change" }));
    await userEvent.click(screen.getByLabelText("Responders can ask for it"));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(auth.api.updateServiceAction).toHaveBeenCalledWith("a1", {
      channel: "webhook", url: "http://127.0.0.1:9101/actions", approval: "second", enabled: false,
    });
  });
});

describe("The timeline", () => {
  const event = (event_type: string, payload: Record<string, unknown>) => eventDetail({ event_type, payload });
  const base = { action: "rollback", service_id: "payment-service", from_version: "v2", to_version: "v1" };
  it("says what happened in words", () => {
    expect(eventLabel("action.approved")).toBe("Action approved");
    expect(event("action.approved", { ...base, via: "Slack" })).toBe("Roll back payment-service from v2 to v1 · from Slack");
    expect(event("action.finished", { ...base, outcome: "unknown", message: "No answer" })).toBe(
      "Roll back payment-service from v2 to v1 · No clear result: check the service · No answer",
    );
    expect(event("action.tested", { action: "restart", service_id: "x", ok: false })).toBe("Restart x · Didn't pass");
    expect(event("action.tested", { ...base, ok: false, nothing_to_do: true, message: "Already on v1" })).not.toMatch(/pass/);
    expect(event("action.checked", { outcome: "cleared", checks: ["Pool full: no"] })).toBe(
      "The problem no longer shows · Pool full: no",
    );
  });
});
