import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventDetail, eventLabel } from "@/lib/format";
import type { EscalationPolicy, Me, Schedule } from "@/lib/types";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/oncall",
}));

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  refreshMe: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import { ChannelsCard } from "@/components/delivery-channels";
import OncallPage from "@/app/(app)/oncall/page";
import { IncidentPagingCard, MyOncallCard, channelsText, countdown, untilText } from "@/components/oncall";
import { NotificationBell, TimeZoneSync } from "@/components/notifications";

const ADMIN: Me = { user_id: "u-ada", email: "ada@example.com", role: "admin", display_name: "Ada" };
const VIEWER: Me = { user_id: "u-vic", email: "vic@example.com", role: "viewer" };
const RESPONDER: Me = { user_id: "u-ana", email: "ana@example.com", role: "responder", time_zone: "Europe/London" };
const ana = { user_id: "u-ana", name: "Ana", email: "ana@example.com", active: true };
const ben = { user_id: "u-ben", name: "Ben", email: "ben@example.com", active: true };

const SCHEDULE: Schedule = {
  id: "s1", name: "Primary", time_zone: "Europe/London", starts_on: "2026-12-07", handover_time: "09:00",
  members: [ana, ben],
  on_call_now: { person: { ...ana, channels: ["slack", "email"] }, until: "2026-12-21T09:00:00+00:00", cover: false },
  next: { person: ben, starts_at: "2026-12-21T09:00:00+00:00" },
  shifts: [{ user_id: "u-ana", person: ana, starts_at: "2026-12-16T10:00:00+00:00", ends_at: "2026-12-21T09:00:00+00:00", cover: false }],
  overrides: [],
};
const POLICY: EscalationPolicy = {
  id: "p1", name: "Default", is_default: true, enabled: false, enabled_at: null, repeat_last: 2, service_ids: [],
  steps: [
    { target: { kind: "schedule", schedule_id: "s1" }, wait_minutes: 5, label: "Primary on-call", pages_after_minutes: 0 },
    { target: { kind: "admins" }, wait_minutes: 10, label: "all responders", pages_after_minutes: 5 },
  ],
};

beforeEach(() => {
  push.mockReset();
  auth.state.me = ADMIN;
  auth.api = {
    schedules: vi.fn(async () => [SCHEDULE]),
    policies: vi.fn(async () => [POLICY]),
    oncallPeople: vi.fn(async () => [
      { user_id: "u-ana", email: "ana@example.com", role: "responder", display_name: "Ana", time_zone: null },
      { user_id: "u-ben", email: "ben@example.com", role: "responder", display_name: "Ben", time_zone: null },
    ]),
    listServices: vi.fn(async () => [{ id: "payment-service", retired_at: null }]),
    myOncall: vi.fn(async () => ({ on_call_now: [], shifts: [], paged: [] })),
    listIncidents: vi.fn(async () => [{ id: "x" }, { id: "y" }]),
    updatePolicy: vi.fn(async () => POLICY),
    createPolicy: vi.fn(async () => POLICY),
    createSchedule: vi.fn(async () => SCHEDULE),
    updateSchedule: vi.fn(async () => SCHEDULE),
    addCover: vi.fn(async () => ({})),
    removeCover: vi.fn(async () => undefined),
    deleteSchedule: vi.fn(async () => undefined),
    channels: vi.fn(async () => ({ email: true, slack: { configured: false, buttons: false, channel: false } })),
    slackTest: vi.fn(async () => ({ detail: "Sent. Check the incidents channel in Slack." })),
  };
});

describe("On-call page", () => {
  it("shows who is on call now and next, and what the policy pages", async () => {
    render(<OncallPage />);
    const card = (await screen.findByRole("heading", { name: "Primary" })).closest("section")!;
    expect(card).toHaveTextContent("On call nowAna");
    expect(card).toHaveTextContent("Slack · Email");
    expect(card).toHaveTextContent("NextBen");
    // In the rotation's own time zone, and also in the viewer's when that differs.
    expect(card).toHaveTextContent(/Handover Mondays at 09:00 \(Europe\/London\)( · \w+ at \d\d:\d\d your time)? · 2 people/);
    expect(within(card).getByText("Active")).toBeInTheDocument();
    expect(card).toHaveTextContent("Rotation: 1. Ana · 2. Ben");
    const policy = within(await screen.findByRole("region", { name: "Default escalation policy (High & Critical)" }));
    const rows = policy.getAllByRole("row").slice(1).map((r) => r.textContent);
    expect(rows).toEqual(["01Primary on-callImmediate", "02all respondersAfter 5 min (repeats ×2 every 10m)"]);
    expect(screen.getByText("Paging off")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Your on-call" })).toBeNull();
  });
  it("turns paging on only after confirming", async () => {
    render(<OncallPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Paging off: turn paging on" }));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText(/Older incidents aren't paged/)).toBeInTheDocument();
    expect(auth.api.updatePolicy).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Turn on" }));
    expect(auth.api.updatePolicy).toHaveBeenCalledWith("p1", expect.objectContaining({ enabled: true, repeat_last: 2 }));
    expect(auth.api.updatePolicy.mock.calls[0][1].steps).toEqual([
      { target: { kind: "schedule", schedule_id: "s1" }, wait_minutes: 5 },
      { target: { kind: "admins" }, wait_minutes: 10 },
    ]);
  });

  it("is read-only for viewers", async () => {
    auth.state.me = VIEWER;
    render(<OncallPage />);
    expect(await screen.findByText("On call now")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /turn paging/ })).toBeNull();
    expect(screen.getByText("Paging off")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add shift cover" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Add a schedule/ })).toBeNull();
  });

  it("says when cover is active, and whose shift it covers", async () => {
    auth.api.schedules.mockResolvedValue([
      { ...SCHEDULE, on_call_now: { person: ben, until: null, cover: true, covering_for: ana } },
    ]);
    render(<OncallPage />);
    const card = (await screen.findByRole("heading", { name: "Primary" })).closest("section")!;
    expect(within(card).getByText("Cover active")).toBeInTheDocument();
    expect(card).toHaveTextContent("On call now (cover)Ben");
    expect(card).toHaveTextContent("Covering for Ana");
  });

  it("adds a schedule with a rotation in order", async () => {
    render(<OncallPage />);
    await userEvent.click(await screen.findByRole("button", { name: /Add a schedule/ }));
    await userEvent.type(screen.getByLabelText("Name"), "Secondary");
    await userEvent.selectOptions(screen.getByLabelText("Add a person"), "u-ben");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await userEvent.selectOptions(screen.getByLabelText("Add a person"), "u-ana");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await userEvent.click(screen.getByRole("button", { name: "Move Ana up" }));
    await userEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(auth.api.createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Secondary", handover_time: "09:00", members: ["u-ana", "u-ben"] }),
    );
  });

  it("adds cover from and until a time", async () => {
    render(<OncallPage />);
    await screen.findByRole("heading", { name: "Primary" });
    await userEvent.click(screen.getByRole("button", { name: "Add shift cover" }));
    const form = within(screen.getByRole("form", { name: "Add cover" }));
    expect(form.getByLabelText("Schedule")).toHaveValue("s1"); // the only one
    await userEvent.selectOptions(form.getByLabelText("Who covers"), "u-ben");
    await userEvent.type(form.getByLabelText("From (your time)"), "2026-12-20T08:00");
    await userEvent.type(form.getByLabelText("Until (your time)"), "2026-12-21T08:00");
    await userEvent.click(form.getByRole("button", { name: "Add cover" }));
    expect(auth.api.addCover).toHaveBeenCalledWith("s1", expect.objectContaining({ user_id: "u-ben" }));
    const input = auth.api.addCover.mock.calls[0][1];
    expect(new Date(input.ends_at).getTime() - new Date(input.starts_at).getTime()).toBe(24 * 3600_000);
  });

  it("shows why a change was refused", async () => {
    auth.api.deleteSchedule.mockRejectedValue(
      new (await import("@/lib/api")).ApiError(409, "The Default escalation policy pages this schedule. Change it first."),
    );
    render(<OncallPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText(/pages this schedule/)).toBeInTheDocument();
  });

  it("edits a policy's steps", async () => {
    render(<OncallPage />);
    await screen.findByText("Primary on-call");
    await userEvent.click(screen.getByRole("button", { name: /^Edit Default escalation policy/ }));
    await userEvent.click(screen.getByRole("button", { name: /Add a step/ }));
    await userEvent.selectOptions(screen.getByLabelText("Page", { selector: "#step-2-target" }), "user:u-ben");
    await userEvent.clear(screen.getByLabelText("Then wait (minutes)", { selector: "#step-0-wait" }));
    await userEvent.type(screen.getByLabelText("Then wait (minutes)", { selector: "#step-0-wait" }), "3");
    await userEvent.click(screen.getByRole("button", { name: "Save policy" }));
    const input = auth.api.updatePolicy.mock.calls[0][1];
    expect(input.steps).toEqual([
      { target: { kind: "schedule", schedule_id: "s1" }, wait_minutes: 3 },
      { target: { kind: "responders" }, wait_minutes: 10 }, // an old "all administrators" step is saved as all responders
      { target: { kind: "user", user_id: "u-ben" }, wait_minutes: 10 },
    ]);
    expect(input.service_ids).toEqual([]);
  });
});

describe("How pages reach people", () => {
  it("says which channels are set up", async () => {
    render(<OncallPage />);
    await screen.findByText("Primary on-call");
    // The channels moved to Settings › Delivery channels.
    expect(screen.queryByRole("region", { name: "Delivery channels" })).toBeNull();
    render(<ChannelsCard admin />);
    const card = await screen.findByRole("region", { name: "Delivery channels" });
    await waitFor(() => expect(card).toHaveTextContent(/SlackAdd the Slack tokens.*Not set up/));
    expect(card).toHaveTextContent(/Email \(SMTP\)Sent to everyone pagedConnected/);
    expect(card).not.toHaveTextContent(/SMS|text/i);
    expect(screen.queryByRole("button", { name: "Send a test to Slack" })).not.toBeInTheDocument();
  });

  it("shows Slack as connected when its buttons and channel are set up", async () => {
    auth.api.channels.mockResolvedValue({ email: true, slack: { configured: true, buttons: true, channel: true } });
    render(<ChannelsCard admin />);
    const card = await screen.findByRole("region", { name: "Delivery channels" });
    await waitFor(() => expect(card).toHaveTextContent(/Slack \(Socket Mode\)DM to the person paged \+ #incidents channel \+ with Pick up buttonConnected/));
  });
  it("lets administrators send a test to Slack and shows why it failed", async () => {
    auth.api.channels.mockResolvedValue({ email: true, slack: { configured: true, buttons: false, channel: true } });
    render(<ChannelsCard admin />);
    expect(await screen.findByText(/buttons need SLACK_APP_TOKEN/)).toBeInTheDocument();
    expect(screen.getByText("Partly set up")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send a test to Slack" }));
    expect(await screen.findByText("Sent. Check the incidents channel in Slack.")).toBeInTheDocument();
    const { ApiError } = await import("@/lib/api");
    auth.api.slackTest.mockRejectedValueOnce(new ApiError(409, "Invite the AegisFlow app to the channel (/invite @AegisFlow)"));
    await userEvent.click(screen.getByRole("button", { name: "Send a test to Slack" }));
    expect(await screen.findByText(/Invite the AegisFlow app/)).toBeInTheDocument();
  });

  it("hides the Slack test from everyone else", async () => {
    auth.state.me = RESPONDER;
    auth.api.channels.mockResolvedValue({ email: true, slack: { configured: true, buttons: true, channel: true } });
    render(<ChannelsCard admin={false} />);
    expect(await screen.findByText(/with Pick up button/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send a test to Slack" })).not.toBeInTheDocument();
  });
});

describe("Your on-call and an incident's paging", () => {
  it("turns red while you're paged, with a live countdown to the next step", async () => {
    auth.state.me = RESPONDER;
    auth.api.myOncall.mockResolvedValue({
      on_call_now: ["Primary"],
      shifts: [{ schedule_id: "s1", schedule: "Primary", starts_at: "2026-12-14T09:00:00Z", ends_at: "2099-12-21T09:00:00Z", cover: false }],
      paged: [{ incident_id: "i1", number: 418, severity: "Critical", service_id: "payment-service", alert: "Payments failing",
                paged_at: new Date(Date.now() - 4 * 60_000).toISOString(),
                next_at: new Date(Date.now() + 222_000).toISOString(), next_target: "Secondary on-call",
                target: "Primary on-call", step: 1, steps: 3, emailed: 1, slacked: 1 }],
    });
    render(<MyOncallCard />);
    const banner = await screen.findByRole("region", { name: "Your on-call" });
    expect(banner).toHaveTextContent("INC-418 (payment-service) paged you 4m ago via Slack DM and Email.");
    expect(banner).toHaveTextContent(/Escalates to Secondary on-call in 0[34]:\d\d/);
    expect(within(banner).getByRole("link", { name: "Inspect INC-418" })).toHaveAttribute("href", "/incidents/i1");
    expect(within(banner).getByRole("link", { name: "Unassigned (2)" })).toHaveAttribute("href", "/alerts?assigned=none&status=open");
  });

  it("is a quiet card with your shift and your work when nothing is paging you", async () => {
    auth.state.me = RESPONDER;
    auth.api.myOncall.mockResolvedValue({
      on_call_now: ["Primary"],
      shifts: [{ schedule_id: "s1", schedule: "Primary", starts_at: "2026-12-14T09:00:00Z", ends_at: new Date(Date.now() + 3 * 24 * 3_600_000).toISOString(), cover: false }],
      paged: [],
    });
    render(<MyOncallCard />);
    const card = await screen.findByRole("region", { name: "Your on-call" });
    expect(card).toHaveTextContent(/On call for Primary · shift ends/);
    expect(within(card).getByRole("link", { name: "Assigned to me" })).toHaveAttribute("href", "/alerts?assigned=me");
    expect(within(card).getByRole("link", { name: "Review queue" })).toHaveAttribute("href", "/alerts?review=1");
  });

  it("joins the ways a page reached you", () => {
    expect(channelsText({ slacked: 1 })).toBe("Slack DM");
    expect(channelsText({ emailed: 1, slacked: 1 })).toBe("Slack DM and Email");
    expect(countdown(new Date(Date.now() + 222_500).toISOString())).toMatch(/^03:4[12]$/);
    expect(countdown(new Date(Date.now() - 1000).toISOString())).toBe("00:00");
  });

  it("doesn't call the end of the four-week window a handover", async () => {
    auth.state.me = RESPONDER;
    const day = 24 * 3_600_000;
    auth.api.myOncall.mockResolvedValue({
      on_call_now: ["Primary"],
      shifts: [{ schedule_id: "s1", schedule: "Primary", starts_at: new Date(Date.now() - day).toISOString(),
                 ends_at: new Date(Date.now() + 28 * day).toISOString(), cover: false }],
      paged: [],
    });
    render(<MyOncallCard />);
    expect(await screen.findByText(/for at least the next four weeks/)).toBeInTheDocument();
  });

  it.each([["viewers"], ["administrators"]])("isn't shown to %s", (who) => {
    auth.state.me = who === "viewers" ? VIEWER : ADMIN;
    const { container } = render(<MyOncallCard />);
    expect(container).toBeEmptyDOMElement();
    expect(auth.api.myOncall).not.toHaveBeenCalled();
  });

  it("says who was paged and what happens next", async () => {
    auth.api.incidentPaging = vi.fn(async () => ({
      pageable: true,
      paging: { status: "active", policy: "Default", step: 1, steps: 3, round: 0, target: "Primary on-call",
                paged: [ana], started_at: "2026-12-16T10:00:00Z", last_paged_at: "2026-12-16T10:00:00Z",
                next_at: new Date(Date.now() + 4 * 60_000).toISOString(), next_target: "Secondary on-call",
                stopped_at: null, stopped_reason: null },
    }));
    render(<IncidentPagingCard incidentId="i1" />);
    const card = await screen.findByRole("region", { name: "Paging and escalation" });
    expect(card).toHaveTextContent("Step 1 of 3");
    expect(card).toHaveTextContent(/Next: Secondary on-call0[34]:\d\d/);
    expect(screen.getByText("Ana")).toBeInTheDocument();
  });

  it("says when a step was skipped and when the next one is due", async () => {
    auth.api.incidentPaging = vi.fn(async () => ({
      pageable: true,
      paging: { status: "active", policy: "Default", step: 2, steps: 3, round: 0, target: "Secondary on-call",
                paged: [], started_at: "2026-12-16T10:00:00Z", last_paged_at: "2026-12-16T10:00:00Z",
                next_at: new Date(Date.now() + 10 * 60_000).toISOString(), next_target: "all administrators",
                stopped_at: null, stopped_reason: null },
    }));
    render(<IncidentPagingCard incidentId="i1" />);
    expect(await screen.findByText(/Nobody to page for Secondary on-call \(step 2 of 3\), so this step was skipped/))
      .toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Paging and escalation" })).toHaveTextContent(
      /Next: all administrators(09|10):\d\d/,
    );
  });

  it("counts what the pages sent", async () => {
    auth.api.incidentPaging = vi.fn(async () => ({
      pageable: true,
      paging: { status: "acknowledged", policy: "Default", step: 1, steps: 3, round: 0, target: "Primary on-call",
                paged: [ana], started_at: "2026-12-16T10:00:00Z", last_paged_at: "2026-12-16T10:00:00Z",
                next_at: null, next_target: null, stopped_at: null, stopped_reason: null,
                emailed: 1, slacked: 2 },
    }));
    render(<IncidentPagingCard incidentId="i1" />);
    const sent = within(await screen.findByRole("list", { name: "Sent" }));
    expect(sent.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Slack (2)", "Email (1)"]);
  });

  it("is hidden for incidents that never page", async () => {
    auth.api.incidentPaging = vi.fn(async () => ({ pageable: false, paging: null }));
    const { container } = render(<IncidentPagingCard incidentId="i1" />);
    await waitFor(() => expect(auth.api.incidentPaging).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("words times until escalation", () => {
    const now = new Date("2026-12-16T10:00:00Z");
    expect(untilText("2026-12-16T10:05:00Z", now)).toBe("in 5 min");
    expect(untilText("2026-12-16T13:00:00Z", now)).toBe("in 3 h");
    expect(untilText("2026-12-16T09:00:00Z", now)).toBe("now");
  });

  it("describes paging on the timeline", () => {
    expect(eventLabel("incident.paged")).toBe("On-call paged");
    expect(eventDetail({ event_type: "incident.paged",
      payload: { people: ["Ana"], target: "Primary on-call", step: 1, steps: 3, round: 1 } })).toBe(
      "Ana (Primary on-call) · step 1 of 3 · reminder 1");
    expect(eventDetail({ event_type: "incident.paged",
      payload: { people: ["Ana"], target: "Primary on-call", step: 1, steps: 2, emailed: 1, slacked: 1 } })).toBe(
      "Ana (Primary on-call) · step 1 of 2 · sent 1 email, 1 Slack message");
    expect(eventDetail({ event_type: "incident.paging_stopped", payload: { reason: "Picked up by ana@example.com" } }))
      .toBe("Picked up by ana@example.com");
  });
});

describe("Notifications", () => {
  const page = (id: string, read = false) => ({
    id, incident_id: "i1", kind: "page", title: `Critical incident on payment-service ${id}`, body: "Paged as Primary on-call.",
    created_at: "2026-12-16T10:00:00Z", read_at: read ? "2026-12-16T10:01:00Z" : null,
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("counts unread pages and marks them read", async () => {
    auth.api.notifications = vi.fn(async () => ({ unread: 1, items: [page("n1"), page("n0", true)] }));
    auth.api.markNotificationsRead = vi.fn(async () => ({ marked: 1 }));
    render(<NotificationBell />);
    await userEvent.click(await screen.findByRole("button", { name: "Notifications: 1 unread" }));
    const panel = within(screen.getByRole("dialog", { name: "Notifications" }));
    expect(panel.getByRole("link", { name: /Open incident .*payment-service n1/ })).toHaveAttribute("href", "/incidents/i1");
    expect(panel.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings/notifications");
    await userEvent.click(panel.getByRole("button", { name: "Mark all read" }));
    expect(auth.api.markNotificationsRead).toHaveBeenCalledWith();
  });

  const incident = (overrides = {}) => ({
    number: 418, service_id: "payment-service", alert: "Connection pool exhausted", severity: "Critical", status: "open",
    assigned_to: null, assigned_to_email: null, ...overrides,
  });
  const open = async () => {
    render(<NotificationBell />);
    await userEvent.click(await screen.findByRole("button", { name: /^Notifications/ }));
    return within(screen.getByRole("dialog", { name: "Notifications" }));
  };

  it("shows who is being paged with a countdown, and picks the incident up", async () => {
    auth.state.me = RESPONDER;
    const paging = { target: "Primary on-call", next_target: "Secondary on-call", next_at: new Date(Date.now() + 179_500).toISOString() };
    let items: object[] = [{ ...page("n1"), incident: incident(), paging }, { ...page("n0", true), incident: incident(), paging: null }];
    auth.api.notifications = vi.fn(async () => ({ unread: 1, items }));
    auth.api.listPeople = vi.fn(async () => [{ user_id: "u9", email: "xiao.x@example.com", display_name: "Xiao", role: "responder" }]);
    auth.api.markNotificationsRead = vi.fn(async () => ({ marked: 1 }));
    auth.api.changeStatus = vi.fn(async () => {
      items = [{ ...page("n1", true), incident: incident({ status: "mitigating", assigned_to: "u9" }), paging: null }];
      return {};
    });
    const panel = await open();
    const [newest, older] = panel.getAllByRole("listitem");
    expect(newest).toHaveTextContent("INC-4183Critical");
    expect(newest).toHaveTextContent("Connection pool exhausted");
    expect(newest).toHaveTextContent(/Paging you as Primary on-call · Escalates in 02:5\d/);
    expect(within(older).queryByRole("button", { name: "Pick up" })).toBeNull();
    await userEvent.click(within(newest).getByRole("button", { name: "Pick up" }));
    expect(auth.api.changeStatus).toHaveBeenCalledWith("i1", "mitigating");
    expect(auth.api.markNotificationsRead).toHaveBeenCalledWith(["n1"]);
    expect(await panel.findByText("Picked up by Xiao")).toBeInTheDocument();
    expect(panel.queryByRole("button", { name: "Pick up" })).toBeNull();
  });

  it("says why an incident couldn't be picked up, and keeps it unread", async () => {
    auth.state.me = RESPONDER;
    auth.api.notifications = vi.fn(async () => ({ unread: 1, items: [{ ...page("n1"), incident: incident(), paging: null }] }));
    auth.api.listPeople = vi.fn(async () => []);
    auth.api.markNotificationsRead = vi.fn();
    const { ApiError } = await import("@/lib/api");
    auth.api.changeStatus = vi.fn(async () => {
      throw new ApiError(409, "Someone else just picked it up");
    });
    const panel = await open();
    await userEvent.click(panel.getByRole("button", { name: "Pick up" }));
    expect(await panel.findByRole("alert")).toHaveTextContent("Someone else just picked it up");
    expect(auth.api.markNotificationsRead).not.toHaveBeenCalled();
  });

  it("sends an approval to the Remediation tab, without a Pick up button", async () => {
    auth.state.me = RESPONDER;
    auth.api.notifications = vi.fn(async () => ({ unread: 1, items: [
      { ...page("n1"), kind: "action", title: "Approval needed: Restart payment-service", body: "ana asks for INC-418: stuck", incident: incident(), paging: null },
    ] }));
    auth.api.listPeople = vi.fn(async () => []);
    const panel = await open();
    const item = panel.getByRole("listitem");
    expect(item).toHaveTextContent("Approval needed");
    expect(item).toHaveTextContent("Restart payment-serviceana asks for INC-418: stuck");
    expect(within(item).getByRole("link", { name: "Open request INC-418" })).toHaveAttribute("href", "/incidents/i1#remediation");
    expect(within(item).queryByRole("button", { name: "Pick up" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
  });

  it.each([
    ["update_reminder", "Status update", "Write update INC-418", "#postmortem-update"],
    ["action_item", "Action item", "Open action item INC-418", "#postmortem-actions"],
  ])("sends %s to where it is dealt with", async (kind, label, link, hash) => {
    auth.state.me = RESPONDER;
    auth.api.notifications = vi.fn(async () => ({ unread: 1, items: [
      { ...page("n1"), kind, title: "Tell people", body: null, incident: incident(), paging: null },
    ] }));
    auth.api.listPeople = vi.fn(async () => []);
    const panel = await open();
    expect(panel.getByText(label)).toBeInTheDocument();
    expect(panel.getByRole("link", { name: link })).toHaveAttribute("href", `/incidents/i1${hash}`);
  });

  it("pops up a desktop notification for new pages only", async () => {
    const shown: string[] = [];
    class FakeNotification {
      static permission = "granted";
      static requestPermission = vi.fn();
      onclick: (() => void) | null = null;
      constructor(title: string) {
        shown.push(title);
      }
      close() {}
    }
    vi.stubGlobal("Notification", FakeNotification);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let items = [page("n0")];
    auth.api.notifications = vi.fn(async () => ({ unread: items.length, items }));
    render(<NotificationBell />);
    await screen.findByRole("button", { name: "Notifications: 1 unread" });
    expect(shown).toEqual([]); // what was already there doesn't pop up
    items = [page("n1"), page("n0")];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await waitFor(() => expect(shown).toEqual(["Critical incident on payment-service n1"]));
  });

  it("saves the browser's time zone when it differs", async () => {
    auth.state.me = { ...RESPONDER, time_zone: "Mars/Base" };
    auth.api.updateMe = vi.fn(async () => ({}));
    render(<TimeZoneSync />);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await waitFor(() => expect(auth.api.updateMe).toHaveBeenCalledWith({ time_zone: zone }));
    expect(auth.refreshMe).toHaveBeenCalled();
  });

  it("leaves a matching time zone alone", () => {
    auth.state.me = { ...RESPONDER, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    auth.api.updateMe = vi.fn(async () => ({}));
    render(<TimeZoneSync />);
    expect(auth.api.updateMe).not.toHaveBeenCalled();
  });
});
