import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { ActionItem, Communication, Incident, IncidentUpdate, Me, Person, Postmortem, StatusPageData } from "@/lib/types";

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  refreshMe: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import ActionItemsPage from "@/app/(app)/action-items/page";
import StatusPage from "@/app/(app)/status/page";
import { isOverdue } from "@/components/action-items";
import { StatusEmailSettings } from "@/components/notification-settings";
import { PostmortemPanel } from "@/components/postmortem";
import { eventDetail } from "@/lib/format";
import { tabForHash } from "@/lib/use-incident-tab";

const me: Me = { user_id: "u1", email: "sam@example.com", role: "responder" };
const people: Person[] = [
  { user_id: "u1", email: "sam@example.com", role: "responder", display_name: "Sam Lee" },
  { user_id: "u2", email: "ana@example.com", role: "responder", display_name: "Ana" },
];
const incident = (o: Partial<Incident> = {}) =>
  ({
    id: "inc-1", number: 86, service_id: "payment-service", grouped_services: ["checkout-api"], alert: "Payments failing",
    status: "resolved", severity: "High", created_at: "2026-12-23T09:00:00Z", resolved_at: "2026-12-23T09:14:00Z",
    root_cause: null, fix: null, ...o,
  }) as Incident;
const written = (o: Partial<Postmortem> = {}): Postmortem => ({
  incident_id: "inc-1", status: "draft", version: 3, summary: "Payments **failed**.", impact: "Checkout was slow.",
  timeline: "- 09:00 opened", root_cause: "Pool too small", fix: "Raised it", went_well: "", improve: "", suggested_actions: [],
  drafted_by_model: "m", updated_at: "2026-12-23T10:00:00Z", updated_by: "sam@example.com", published_at: null, published_by: null,
  missing: [], ...o,
});
const item = (o: Partial<ActionItem> = {}): ActionItem => ({
  id: "a1", incident_id: "inc-1", title: "Cap the pool", owner_id: "u2", owner_email: "ana@example.com", due_on: "2027-01-10",
  status: "open", created_at: "2026-12-23T10:00:00Z", done_at: null, ...o,
});
const update = (o: Partial<IncidentUpdate> = {}): IncidentUpdate => ({
  id: "p1", incident_id: "inc-1", state: "investigating", body: "We are looking into slow payments.", service_ids: ["payment-service"],
  ai_drafted: true, published_at: "2026-12-23T09:05:00Z", published_by_email: "sam@example.com", ...o,
});
const said = (o: Partial<Communication> = {}): Communication => ({
  postmortem: null, updates: [], items: [], services: ["payment-service", "checkout-api"], email_readers: 0, ...o,
});

const changed = vi.fn();
function panel(communication: Communication, props: Partial<React.ComponentProps<typeof PostmortemPanel>> = {}) {
  return (
    <PostmortemPanel
      incident={incident()} events={[]} actions={{ actions: [], requests: [] }} actionsError={null} people={people}
      communication={communication} communicationError={null} isResponder canEdit onChanged={changed} {...props}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(document, { execCommand: () => true, queryCommandState: () => false });
  auth.state.me = me;
  auth.api = {
    draftPostmortem: vi.fn(async () => written()),
    savePostmortem: vi.fn(async () => written()),
    publishPostmortem: vi.fn(async () => written()),
    draftUpdate: vi.fn(async () => ({ text: "Payments work again.", ai: true })),
    publishUpdate: vi.fn(async () => update()),
    addActionItem: vi.fn(async () => item()),
    changeActionItem: vi.fn(async () => item()),
    removeActionItem: vi.fn(async () => undefined),
    listPeople: vi.fn(async () => people),
    updateMe: vi.fn(async () => me),
  };
});

describe("The postmortem", () => {
  it("is drafted, then approved after a confirmation", async () => {
    const { rerender } = render(panel(said()));
    expect(screen.getByText("Needed before the incident can be closed")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Services affected" })).toHaveTextContent("2 servicespayment-service, checkout-api");
    await userEvent.click(screen.getByRole("button", { name: "Draft with AI" }));
    expect(auth.api.draftPostmortem).toHaveBeenCalledWith("inc-1", 0);
    rerender(panel(said({ postmortem: written() })));
    expect(screen.getByText("Draft · Awaiting review")).toBeInTheDocument();
    expect(screen.getByText("failed").tagName).toBe("STRONG");
    await userEvent.click(screen.getByRole("button", { name: "Approve & publish postmortem" }));
    expect(auth.api.publishPostmortem).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Publish it" }));
    expect(auth.api.publishPostmortem).toHaveBeenCalledWith("inc-1", 3);
  });

  it("can't be published with parts missing or while it is being edited", async () => {
    const { rerender } = render(panel(said({ postmortem: written({ root_cause: "", missing: ["the cause"] }) })));
    expect(screen.getByText("Still to write: the cause.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve & publish postmortem" })).toBeDisabled();
    rerender(panel(said({ postmortem: written() })));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Approve & publish postmortem" })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Cause"), "!");
    // Someone else saves meanwhile: the version this text started from is what's sent.
    rerender(panel(said({ postmortem: written({ version: 9 }) })));
    auth.api.savePostmortem.mockRejectedValueOnce(new ApiError(409, "Someone else changed this postmortem"));
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(auth.api.savePostmortem).toHaveBeenCalledWith("inc-1", expect.objectContaining({ root_cause: "Pool too small!" }), 3);
    expect(await screen.findByText("Someone else changed this postmortem")).toBeInTheDocument();
    expect(screen.getByLabelText("Cause")).toHaveValue("Pool too small!"); // nothing typed is lost
  });

  it("starts from the cause and fix already recorded when written by hand", async () => {
    render(panel(said(), { incident: incident({ root_cause: "A leak", fix: "Restarted" }) }));
    await userEvent.click(screen.getByRole("button", { name: "Write it myself" }));
    expect(screen.getByLabelText("Cause")).toHaveValue("A leak");
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(auth.api.savePostmortem).toHaveBeenCalledWith("inc-1", expect.objectContaining({ fix: "Restarted", summary: "" }), 0);
  });

  it("once published only offers a correction, and only to its owner", () => {
    const published = said({ postmortem: written({ status: "published", published_at: "2026-12-23T11:00:00Z", published_by: "sam@example.com" }) });
    const { rerender } = render(panel(published));
    expect(screen.getByRole("button", { name: "Postmortem published" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Correct it" })).toBeInTheDocument();
    expect(screen.getByText(/Published by Sam Lee/)).toBeInTheDocument();
    rerender(panel(published, { canEdit: false }));
    expect(screen.queryByRole("button", { name: "Correct it" })).toBeNull();
  });

  it("someone who only reads can't change anything", () => {
    render(panel(said({ postmortem: written({ suggested_actions: ["Cap it"] }), items: [item()] }), { isResponder: false, canEdit: false }));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("Cap it")).toBeNull();
    expect(screen.getByText("Only the responder working on this incident can post updates.")).toBeInTheDocument();
  });

  it("says why it couldn't be loaded", () => {
    render(panel(said(), { communication: undefined, communicationError: "apply the migration" }));
    expect(screen.getByRole("alert")).toHaveTextContent("apply the migration");
  });
});

describe("Stakeholder updates", () => {
  const card = () => within(screen.getByRole("region", { name: "Stakeholder update" }));

  it("are drafted, changed and posted for the chosen services", async () => {
    render(panel(said({ updates: [update()], email_readers: 2 })));
    expect(card().getByLabelText("Where things stand")).toHaveValue("resolved");
    expect(card().getByText(/emailed to 2 people/)).toBeInTheDocument();
    await userEvent.click(card().getByLabelText("checkout-api"));
    await userEvent.click(card().getByRole("button", { name: "Draft an update with AI" }));
    expect(auth.api.draftUpdate).toHaveBeenCalledWith("inc-1", { state: "resolved", service_ids: ["payment-service"] });
    expect(auth.api.publishUpdate).not.toHaveBeenCalled();
    await userEvent.type(card().getByLabelText("Update"), " Sorry!");
    // Drafting again would lose that change, so it asks.
    await userEvent.click(card().getByRole("button", { name: "Draft again" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await userEvent.click(card().getByRole("button", { name: "Approve & post to status page" }));
    expect(auth.api.publishUpdate).toHaveBeenCalledWith("inc-1", {
      state: "resolved", service_ids: ["payment-service"], body: "Payments work again. Sorry!", ai_drafted: true,
    });
    expect(await card().findByText("Posted to the Status page.")).toBeInTheDocument();
    expect(card().getByLabelText("Update")).toHaveValue("");
    expect(changed).toHaveBeenCalled();
  });

  it("can't say it is resolved while someone is still working on it", () => {
    const { rerender } = render(panel(said({ updates: [update({ state: "fixing" })] }), { incident: incident({ status: "mitigating" }) }));
    expect(card().getByLabelText("Where things stand")).toHaveValue("fixing");
    expect(card().queryByRole("option", { name: "Resolved" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Draft with AI" })).toBeNull(); // no postmortem yet
    rerender(panel(said(), { incident: incident({ status: "open" }) }));
    expect(card().getByText(/Pick the incident up first/)).toBeInTheDocument();
  });

  it("says when the AI wasn't available and keeps the text when posting fails", async () => {
    auth.api.draftUpdate.mockResolvedValue({ text: "We are looking into it.", ai: false });
    auth.api.publishUpdate.mockRejectedValue(new ApiError(409, "This update is already on the status page"));
    render(panel(said()));
    await userEvent.click(card().getByRole("button", { name: "Draft an update with AI" }));
    expect(await card().findByText(/The AI wasn't available/)).toBeInTheDocument();
    await userEvent.click(card().getByRole("button", { name: "Approve & post to status page" }));
    expect(await card().findByRole("alert")).toHaveTextContent("already on the status page");
    expect(card().getByLabelText("Update")).toHaveValue("We are looking into it.");
  });
});

describe("Action items", () => {
  it("a suggestion becomes one only with an owner and a date", async () => {
    render(panel(said({ postmortem: written({ suggested_actions: ["Cap the pool", "Add an alert"] }), items: [item()] })));
    expect(screen.queryByRole("button", { name: "Add Cap the pool" })).toBeNull(); // already added
    await userEvent.click(screen.getByRole("button", { name: "Add Add an alert" }));
    const form = within(screen.getByRole("form", { name: "Action item" }));
    expect(form.getByLabelText("What has to be done?")).toHaveValue("Add an alert");
    expect(form.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.selectOptions(form.getByLabelText("Owner"), "Ana");
    await userEvent.type(form.getByLabelText("Due"), "2027-01-12");
    await userEvent.click(form.getByRole("button", { name: "Save" }));
    expect(auth.api.addActionItem).toHaveBeenCalledWith("inc-1", { title: "Add an alert", owner_id: "u2", due_on: "2027-01-12" });
  });

  it("the page lists every incident's, filters them and changes a status", async () => {
    auth.api.listActionItems = vi.fn(async () => [
      { ...item({ due_on: "2020-01-01" }), incident_ref: "INC-86", service_id: "payment-service" },
      { ...item({ id: "a2", title: "Add an alert", owner_id: "u1", status: "done", due_on: "2020-01-01" }), incident_ref: "INC-85", service_id: "auth" },
    ]);
    render(<ActionItemsPage />);
    expect(await screen.findByText("1 overdue")).toBeInTheDocument();
    expect(screen.getByText("1 Jan 2020")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "INC-86" })).toHaveAttribute("href", "/incidents/inc-1#postmortem-actions");
    expect(screen.queryByText("Add an alert")).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("Status of Cap the pool"), "In progress");
    expect(auth.api.changeActionItem).toHaveBeenCalledWith("a1", { status: "in_progress" });
    await userEvent.click(screen.getByRole("button", { name: "Remove Cap the pool" }));
    expect(auth.api.removeActionItem).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    expect(auth.api.removeActionItem).toHaveBeenCalledWith("a1");
    await userEvent.selectOptions(screen.getByLabelText("Which action items"), "Done");
    expect(screen.getByText("Add an alert")).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Which action items"), "Mine, not finished");
    expect(screen.getByText("None here.")).toBeInTheDocument();
  });

  it("is overdue from the day after", () => {
    const now = new Date(2027, 0, 10, 12);
    expect(isOverdue(item(), now)).toBe(false);
    expect(isOverdue(item({ due_on: "2027-01-09" }), now)).toBe(true);
    expect(isOverdue(item({ due_on: "2027-01-09", status: "done" }), now)).toBe(false);
  });
});

describe("Status page", () => {
  const page = (o: Partial<StatusPageData> = {}): StatusPageData => ({
    services: [
      { id: "payment-service", name: "Payments", status: "problem", incident_id: "inc-1", until: null },
      { id: "auth", name: "Accounts", status: "maintenance", incident_id: null, until: "2026-12-23T12:00:00Z" },
    ],
    services_known: true,
    current: [{ incident_id: "inc-1", ref: "INC-86", service_ids: ["payment-service"], state: "investigating", started_at: "2026-12-23T09:00:00Z", updates: [update()] }],
    recent: [], ...o,
  });

  it("shows what is wrong now and what was said", async () => {
    auth.api.statusPage = vi.fn(async () => page());
    render(<StatusPage />);
    expect(await screen.findByText("1 service having problems")).toBeInTheDocument();
    const now = within(screen.getByRole("region", { name: "Happening now" }));
    expect(now.getByRole("heading", { name: "Payments" })).toBeInTheDocument();
    expect(now.getByText("We are looking into slow payments.")).toBeInTheDocument();
    expect(screen.getByText("Under maintenance")).toBeInTheDocument();
    expect(screen.getByText("Nothing was reported.")).toBeInTheDocument();
  });

  it("says when all is well, and when the service list is missing", async () => {
    auth.api.statusPage = vi.fn(async () => page({ services: [], services_known: false, current: [] }));
    render(<StatusPage />);
    expect(await screen.findByText("No known problems")).toBeInTheDocument();
    expect(screen.getByText(/can't be read right now/)).toBeInTheDocument();
  });
});

it("status emails are off until asked for", async () => {
  render(<StatusEmailSettings />);
  const box = screen.getByRole("checkbox", { name: /Email me every status update/ });
  expect(box).not.toBeChecked();
  await userEvent.click(box);
  expect(auth.api.updateMe).toHaveBeenCalledWith({ status_emails: true });
  await waitFor(() => expect(auth.refreshMe).toHaveBeenCalled());
});

it("links to a part of the postmortem open its tab, and the timeline says what happened", () => {
  expect(tabForHash("#postmortem-update")).toBe("postmortem");
  expect(eventDetail({ event_type: "update.published", payload: { state: "fixing", body: "On it." } })).toBe("Fixing it: On it.");
  expect(eventDetail({ event_type: "action_item.updated", payload: { title: "Cap it", changes: { status: "in_progress", due_on: "2027-01-02" } } }))
    .toBe("Cap it · now in progress · due 2027-01-02");
});
