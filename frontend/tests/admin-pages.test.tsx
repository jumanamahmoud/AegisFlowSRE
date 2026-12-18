import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import { dateToLocalInput, windowState } from "@/lib/format";
import type { ApiKey, MaintenanceWindow, Me } from "@/lib/types";
import { validateWindow } from "@/lib/validation";
import { webhookUrl } from "@/lib/webhooks";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/maintenance",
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

import AdminPage from "@/app/(app)/admin/page";
import MaintenancePage from "@/app/(app)/maintenance/page";

const admin: Me = { user_id: "u1", email: "ana@example.com", role: "admin" };
const responder: Me = { user_id: "u3", email: "sam@example.com", role: "responder" };
const viewer: Me = { user_id: "u2", email: "vic@example.com", role: "viewer" };

const HOUR = 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function window_(overrides: Partial<MaintenanceWindow> = {}): MaintenanceWindow {
  return {
    id: "w1",
    service_id: "payment-service",
    starts_at: iso(-HOUR),
    ends_at: iso(HOUR),
    reason: "Database upgrade",
    created_by: "sam@example.com",
    created_at: iso(-2 * HOUR),
    cancelled_at: null,
    cancelled_by: null,
    ...overrides,
  };
}

function key(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: "k1",
    name: "Grafana production",
    key_prefix: "afk_ab12",
    source: "grafana",
    created_by: "ana@example.com",
    created_at: "2026-12-01T10:00:00",
    last_used_at: null,
    revoked_at: null,
    revoked_by: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.state = { status: "signed_in", me: responder };
  auth.api = {
    listMaintenanceWindows: vi.fn(async () => [
      window_(),
      window_({ id: "w2", service_id: "order-service", starts_at: iso(5 * HOUR), ends_at: iso(6 * HOUR), reason: null }),
    ]),
    createMaintenanceWindow: vi.fn(async () => window_({ id: "w3" })),
    cancelMaintenanceWindow: vi.fn(async () => window_({ cancelled_at: iso(0) })),
    listServices: vi.fn(async () => [
      { id: "payment-service", name: "Payment Service", type: "service", tier: "critical", retired_at: null },
      { id: "old-service", name: "Old", type: "service", tier: null, retired_at: "2026-01-01T00:00:00Z" },
    ]),
    listUsers: vi.fn(async () => [
      { user_id: "u1", email: "ana@example.com", role: "admin", updated_at: null, updated_by: null },
      { user_id: "u2", email: "vic@example.com", role: "viewer", updated_at: "2026-12-01T09:00:00", updated_by: "ana@example.com" },
    ]),
    changeRole: vi.fn(async () => ({})),
    adminChanges: vi.fn(async () => []),
    inviteUser: vi.fn(async () => ({
      user: { user_id: "u9", email: "new@example.com", role: "responder", status: "invited", display_name: "Nia New" },
      delivered_by: "email",
      link: null,
      email_error: null,
    })),
    resendInvite: vi.fn(async () => ({
      user: { user_id: "u4", email: "pat@example.com", role: "viewer", status: "invited" },
      delivered_by: "link",
      link: "https://x.supabase.co/auth/v1/verify?token=abc&type=invite",
      email_error: null,
    })),
    switchOffUser: vi.fn(async () => ({})),
    switchOnUser: vi.fn(async () => ({})),
    removeInvitation: vi.fn(async () => undefined),
    listApiKeys: vi.fn(async () => [key(), key({ id: "k2", name: "Old Datadog", source: "datadog", revoked_at: "2026-12-02T08:00:00", revoked_by: "ana@example.com" })]),
    createApiKey: vi.fn(async () => ({ ...key({ id: "k3", name: "Alertmanager staging", source: "alertmanager" }), key: "afk_secret_value" })),
    revokeApiKey: vi.fn(async () => key({ revoked_at: "2026-12-08T10:00:00" })),
  };
});

// --- helpers ---------------------------------------------------------------------

describe("maintenance helpers", () => {
  it("tells active, upcoming and ended windows apart", () => {
    const now = new Date("2026-12-08T12:00:00Z");
    expect(windowState({ starts_at: "2026-12-08T11:00:00Z", ends_at: "2026-12-08T13:00:00Z" }, now)).toBe("active");
    expect(windowState({ starts_at: "2026-12-08T14:00:00Z", ends_at: "2026-12-08T15:00:00Z" }, now)).toBe("upcoming");
    expect(windowState({ starts_at: "2026-12-08T10:00:00Z", ends_at: "2026-12-08T12:00:00Z" }, now)).toBe("ended");
  });

  it("checks the window form like the backend does", () => {
    const now = new Date(2026, 11, 8, 12, 0);
    const at = (h: number, d = 8) => dateToLocalInput(new Date(2026, 11, d, h, 0));
    const form = { service_id: "payment-service", starts_at: "", ends_at: at(13), reason: "" };
    expect(validateWindow(form, now)).toEqual({});
    expect(validateWindow({ ...form, service_id: " " }, now).service_id).toBe("Choose the service.");
    expect(validateWindow({ ...form, ends_at: "" }, now).ends_at).toBe("Choose when it ends.");
    expect(validateWindow({ ...form, ends_at: at(11) }, now).ends_at).toBe("The end time has already passed.");
    expect(validateWindow({ ...form, starts_at: at(15), ends_at: at(14) }, now).ends_at).toBe("It must end after it starts.");
    expect(validateWindow({ ...form, ends_at: at(13, 23) }, now).ends_at).toBe("A window can last at most 14 days.");
    expect(validateWindow({ ...form, reason: "x".repeat(501) }, now).reason).toMatch(/500/);
  });
});

// --- maintenance page ---------------------------------------------------------------

describe("Maintenance page", () => {
  const rows = () => screen.getAllByRole("row").slice(1);

  it("lists current, upcoming and recently ended windows with what each suppressed", async () => {
    auth.api.listMaintenanceWindows.mockResolvedValue([
      window_({ suppressed: 2 }),
      window_({ id: "w2", service_id: "order-service", starts_at: iso(5 * HOUR), ends_at: iso(6 * HOUR), reason: null }),
      window_({ id: "w4", service_id: "auth-service", starts_at: iso(-30 * HOUR), ends_at: iso(-29 * HOUR), suppressed: 1 }),
      window_({ id: "w5", service_id: "cart-service", cancelled_at: iso(-HOUR / 2), cancelled_by: "ana@example.com" }),
    ]);
    render(<MaintenancePage />);
    await screen.findByText("Active now");
    expect(auth.api.listMaintenanceWindows).toHaveBeenCalledWith(7);
    const [active, upcoming, ended, early] = rows();
    expect(active).toHaveTextContent("payment-serviceDatabase upgrade · sam@example.com");
    expect(active).toHaveTextContent("Active now2 alertsEnd early");
    expect(upcoming).toHaveTextContent("order-servicesam@example.com");
    expect(upcoming).toHaveTextContent("Scheduled0 alertsCancel");
    expect(ended).toHaveTextContent("Ended1 alertArchived");
    expect(early).toHaveTextContent("Ended early by ana@example.com");
    expect(early).toHaveTextContent("Ended early0 alertsArchived");
    expect(within(ended).queryByRole("button")).toBeNull();
    // Same day: only times.
    expect(within(active).getByText(/^\d\d:\d\d – \d\d:\d\d$/)).toBeInTheDocument();
  });

  it("shows viewers the windows without the form or buttons", async () => {
    auth.state.me = viewer;
    render(<MaintenancePage />);
    expect(await screen.findByText("Active now")).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Plan a window" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End early" })).toBeNull();
  });

  it("says when nothing is planned", async () => {
    auth.api.listMaintenanceWindows.mockResolvedValue([]);
    render(<MaintenancePage />);
    expect(await screen.findByText("No maintenance is planned.")).toBeInTheDocument();
  });

  it("plans a window for an active service", async () => {
    render(<MaintenancePage />);
    const select = await screen.findByLabelText("Service");
    await waitFor(() => expect(within(select).getByRole("option", { name: "payment-service" })).toBeInTheDocument());
    expect(within(select).queryByRole("option", { name: "old-service" })).toBeNull();
    expect(screen.getByLabelText(/^Start \(/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Schedule window" }));
    expect(await screen.findByText("Choose the service.")).toBeInTheDocument();
    expect(auth.api.createMaintenanceWindow).not.toHaveBeenCalled();

    await userEvent.selectOptions(select, "payment-service");
    await userEvent.type(screen.getByLabelText("Reason"), "Database upgrade");
    await userEvent.click(screen.getByRole("button", { name: "Schedule window" }));
    await waitFor(() => expect(auth.api.createMaintenanceWindow).toHaveBeenCalled());
    const input = auth.api.createMaintenanceWindow.mock.calls[0][0];
    expect(input.service_id).toBe("payment-service");
    expect(input.starts_at).toBeUndefined(); // starts now
    expect(new Date(input.ends_at).getTime()).toBeGreaterThan(Date.now());
    expect(input.reason).toBe("Database upgrade");
    expect(await screen.findByText(/Window scheduled and recorded on the audit log/)).toBeInTheDocument();
  });

  it("asks before ending a window early, and shows a refusal", async () => {
    auth.api.cancelMaintenanceWindow.mockRejectedValue(new ApiError(409, "Maintenance window is already cancelled"));
    render(<MaintenancePage />);
    await userEvent.click(await screen.findByRole("button", { name: "End early" }));
    expect(screen.getByText("End this maintenance window now?")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Yes, end it" }));
    await waitFor(() => expect(auth.api.cancelMaintenanceWindow).toHaveBeenCalledWith("w1"));
    expect(await screen.findByText("Maintenance window is already cancelled")).toBeInTheDocument();
  });

  it("lets people type the service when the service map is down", async () => {
    auth.api.listServices.mockRejectedValue(new ApiError(503, "Service map unavailable"));
    render(<MaintenancePage />);
    const input = await screen.findByPlaceholderText("e.g. payment-service");
    expect(input.tagName).toBe("INPUT");
  });
});

// --- admin page ------------------------------------------------------------------------

const PEOPLE = [
  { user_id: "u1", email: "ana@example.com", role: "admin", status: "active", last_sign_in_at: "2026-12-14T08:00:00", updated_at: null, updated_by: null },
  { user_id: "u2", email: "vic@example.com", role: "viewer", status: "active", display_name: "Vic Viewer", updated_at: null, updated_by: null },
  { user_id: "u4", email: "pat@example.com", role: "viewer", status: "invited", invited_at: "2026-12-14T09:00:00", invited_by: "ana@example.com", updated_at: null, updated_by: null },
  { user_id: "u5", email: "old@example.com", role: "responder", status: "switched_off", disabled_at: "2026-12-10T09:00:00", disabled_by: "ana@example.com", updated_at: null, updated_by: null },
];

/** Opens a person's Manage menu and returns its item labels. */
async function openManage(name: string) {
  await userEvent.click(await screen.findByRole("button", { name: `Manage ${name}` }));
  const menu = await screen.findByRole("menu");
  return within(menu).getAllByRole("menuitem").map((i) => i.textContent);
}

async function pick(item: string) {
  await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: item }));
}

async function invite(fields: { email?: string; name?: string; role?: string }) {
  const form = await screen.findByRole("form", { name: "Invite a person" });
  if (fields.email) await userEvent.type(within(form).getByLabelText("Email"), fields.email);
  if (fields.name) await userEvent.type(within(form).getByLabelText("Name (optional)"), fields.name);
  if (fields.role) await userEvent.selectOptions(within(form).getByLabelText("Role"), fields.role);
  return form;
}

describe("Adding people (FR-55)", () => {
  beforeEach(() => {
    auth.state.me = admin;
    auth.api.listUsers.mockResolvedValue(PEOPLE);
  });

  it("shows each person's role, channels and account state, with the right actions", async () => {
    auth.api.listUsers.mockResolvedValue([
      { ...PEOPLE[0], channels: ["slack", "email", "sms"] },
      { ...PEOPLE[1], channels: ["email"] },
      PEOPLE[2],
      PEOPLE[3],
    ]);
    render(<AdminPage />);
    const vic = await screen.findByRole("row", { name: "Vic Viewer" });
    expect(vic).toHaveTextContent("Vic Viewervic@example.comViewerEmail onlyActive");
    expect(await openManage("Vic Viewer")).toEqual(["Make responder", "Make administrator", "Switch off"]);
    await userEvent.keyboard("{Escape}");

    const pat = screen.getByRole("row", { name: "pat@example.com" });
    expect(within(pat).getByText("Invited · pending password")).toBeInTheDocument();
    expect(within(pat).getByText("None set up")).toBeInTheDocument();
    expect(within(pat).getByText("Invited 14 Dec 2026, 09:00 by ana@example.com")).toBeInTheDocument();
    expect(await openManage("pat@example.com")).toEqual([
      "Make responder", "Make administrator", "Email the invitation again", "Get a new link", "Remove invitation",
    ]);
    await userEvent.keyboard("{Escape}");

    const old = screen.getByRole("row", { name: "old@example.com" });
    expect(within(old).getByText("Switched off")).toBeInTheDocument();
    expect(within(old).getByText("—")).toBeInTheDocument();
    expect((await openManage("old@example.com")).at(-1)).toBe("Switch back on");
    await userEvent.keyboard("{Escape}");

    const ana = screen.getByRole("row", { name: "ana@example.com" });
    expect(within(ana).getByText("Slack · Email · SMS")).toBeInTheDocument();
    expect(within(ana).getByText("Administrator")).toBeInTheDocument();
    expect(within(ana).queryByRole("button")).toBeNull(); // nothing to do to yourself
    expect(within(ana).getByText("(you)")).toBeInTheDocument();
    expect(within(ana).getByText("Last signed in 14 Dec 2026, 08:00")).toBeInTheDocument();
  });

  it("invites a person by email with a name and role", async () => {
    render(<AdminPage />);
    const form = await invite({});
    await userEvent.click(within(form).getByRole("button", { name: "Invite person" }));
    expect(within(form).getByText("Enter an email address, e.g. name@company.com.")).toBeInTheDocument();
    expect(auth.api.inviteUser).not.toHaveBeenCalled();
    await invite({ email: "new@example.com", name: "Nia New" });
    await userEvent.click(within(form).getByRole("button", { name: "Invite person" }));
    await waitFor(() =>
      expect(auth.api.inviteUser).toHaveBeenCalledWith(
        { email: "new@example.com", role: "responder", delivery: "email", display_name: "Nia New" },
        "http://localhost:3000/welcome",
      ),
    );
    expect(await screen.findByText("Invitation emailed to new@example.com")).toBeInTheDocument();
    expect(within(form).getByLabelText("Email")).toHaveValue("");
  });

  it("can give a link instead of emailing", async () => {
    render(<AdminPage />);
    const form = await invite({ email: "new@example.com" });
    await userEvent.click(within(form).getByLabelText(/Give me a link/));
    await userEvent.click(within(form).getByRole("button", { name: "Invite person" }));
    await waitFor(() => expect(auth.api.inviteUser.mock.calls[0][0]).toMatchObject({ delivery: "link" }));
  });

  it("shows the link once when the email couldn't be sent", async () => {
    auth.api.inviteUser.mockResolvedValue({
      user: { user_id: "u9", email: "new@example.com", role: "admin", status: "invited" },
      delivered_by: "link",
      link: "https://x.supabase.co/auth/v1/verify?token=secret&type=invite",
      email_error: "Email address not authorized",
    });
    render(<AdminPage />);
    const form = await invite({ email: "new@example.com", role: "admin" });
    await userEvent.click(within(form).getByRole("button", { name: "Invite person" }));
    expect(within(form).getByText("Type your password to invite an administrator.")).toBeInTheDocument();
    expect(auth.api.inviteUser).not.toHaveBeenCalled();
    await userEvent.type(within(form).getByLabelText("Your password"), "my-password");
    await userEvent.click(within(form).getByRole("button", { name: "Invite person" }));
    expect(auth.api.inviteUser.mock.calls[0][0]).toMatchObject({ role: "admin", password: "my-password" });
    expect(await screen.findByText("Invitation link for new@example.com")).toBeInTheDocument();
    expect(screen.getByText(/Email address not authorized/)).toBeInTheDocument();
    expect(screen.getByText("https://x.supabase.co/auth/v1/verify?token=secret&type=invite")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "I've passed it on" }));
    expect(screen.queryByText(/token=secret/)).toBeNull();
  });

  it("explains when invitation emails are being limited", async () => {
    auth.api.resendInvite.mockRejectedValueOnce(
      new ApiError(429, "An invitation was emailed to this address in the last 10 minutes. Try again in 7 minutes, or use Get a link."),
    );
    render(<AdminPage />);
    await openManage("pat@example.com");
    await pick("Email the invitation again");
    expect(await screen.findByText(/Try again in 7 minutes, or use Get a link/)).toBeInTheDocument();
  });

  it("gets a fresh link, switches someone off after confirming, and removes an invitation", async () => {
    render(<AdminPage />);
    await openManage("pat@example.com");
    await pick("Get a new link");
    await waitFor(() => expect(auth.api.resendInvite).toHaveBeenCalledWith("u4", "link", "http://localhost:3000/welcome"));
    expect(await screen.findByText(/token=abc/)).toBeInTheDocument();

    await openManage("Vic Viewer");
    await pick("Switch off");
    expect(screen.getByText(/Their name stays on incidents/)).toBeInTheDocument();
    expect(auth.api.switchOffUser).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Switch off" }));
    await waitFor(() => expect(auth.api.switchOffUser).toHaveBeenCalledWith("u2"));

    await openManage("pat@example.com");
    await pick("Remove invitation");
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove invitation" }));
    await waitFor(() => expect(auth.api.removeInvitation).toHaveBeenCalledWith("u4"));

    await openManage("old@example.com");
    await pick("Switch back on");
    await waitFor(() => expect(auth.api.switchOnUser).toHaveBeenCalledWith("u5"));
  });

  it("says when an invitation link was opened but no password chosen", async () => {
    auth.api.listUsers.mockResolvedValue([PEOPLE[0], { ...PEOPLE[2], link_opened: true }]);
    render(<AdminPage />);
    const pat = await screen.findByRole("row", { name: "pat@example.com" });
    expect(within(pat).getByText("Invited · link opened")).toBeInTheDocument();
    expect(within(pat).getByText("Opened the link but hasn't chosen a password: send a new invitation")).toBeInTheDocument();
  });

  it("protects the last active administrator", async () => {
    auth.state.me = { user_id: "u7", email: "x@example.com", role: "admin" };
    auth.api.listUsers.mockResolvedValue([
      { ...PEOPLE[0], status: "switched_off" },
      { user_id: "u6", email: "sole@example.com", role: "admin", status: "active", updated_at: null, updated_by: null },
    ]);
    render(<AdminPage />);
    const sole = await screen.findByRole("row", { name: "sole@example.com" });
    expect(within(sole).getByText("Active (protected)")).toBeInTheDocument();
    expect(within(sole).queryByRole("button", { name: /Manage/ })).toBeNull();
  });
});

describe("Admin page", () => {
  it("is for administrators only", () => {
    render(<AdminPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.listUsers).not.toHaveBeenCalled();
  });

  it("changes someone's role after confirming, but not your own", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    expect(await screen.findByRole("heading", { name: "Administration" })).toBeInTheDocument();
    await screen.findByRole("row", { name: "ana@example.com" });
    expect(screen.queryByRole("button", { name: "Manage ana@example.com" })).toBeNull();
    await openManage("vic@example.com");
    await pick("Make responder");
    // nothing changes until it's confirmed
    const dialog = await screen.findByRole("alertdialog", { name: "Change vic@example.com's role to Responder?" });
    expect(auth.api.changeRole).not.toHaveBeenCalled();
    expect(within(dialog).queryByLabelText("Your password")).toBeNull(); // not about administrator rights
    await userEvent.click(within(dialog).getByRole("button", { name: "Change role" }));
    await waitFor(() => expect(auth.api.changeRole).toHaveBeenCalledWith("u2", "responder", undefined));
    await waitFor(() => expect(auth.api.listUsers).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("cancelling a role change changes nothing", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    await openManage("vic@example.com");
    await pick("Make responder");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(auth.api.changeRole).not.toHaveBeenCalled();
  });

  it("making someone an administrator needs their email typed and your password", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    await openManage("vic@example.com");
    await pick("Make administrator");
    const dialog = await screen.findByRole("alertdialog", { name: "Make vic@example.com an administrator?" });
    const confirm = within(dialog).getByRole("button", { name: "Make administrator" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Type their email to confirm"), "VIC@example.com");
    expect(confirm).toBeDisabled(); // still needs the password
    await userEvent.type(within(dialog).getByLabelText("Your password"), "my-password");
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => expect(auth.api.changeRole).toHaveBeenCalledWith("u2", "admin", "my-password"));
  });

  it("keeps the dialog open when the password is wrong", async () => {
    auth.state.me = admin;
    auth.api.changeRole.mockRejectedValue(new ApiError(403, "That password isn't right."));
    render(<AdminPage />);
    await openManage("vic@example.com");
    await pick("Make administrator");
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.type(within(dialog).getByLabelText("Type their email to confirm"), "vic@example.com");
    await userEvent.type(within(dialog).getByLabelText("Your password"), "wrong");
    await userEvent.click(within(dialog).getByRole("button", { name: "Make administrator" }));
    expect(await within(dialog).findByText("That password isn't right.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Your password")).toHaveValue("");
  });

  it("lists recent administrator changes", async () => {
    auth.state.me = admin;
    auth.api.adminChanges.mockResolvedValue([
      {
        occurred_at: "2026-12-14T09:00:00",
        event_type: "user.role_changed",
        actor: "ana@example.com",
        user_id: "u2",
        email: "vic@example.com",
        from: "viewer",
        to: "admin",
      },
    ]);
    render(<AdminPage />);
    const list = await screen.findByRole("list", { name: "Administrator changes" });
    expect(within(list).getByText("vic@example.com")).toBeInTheDocument();
    expect(within(list).getByText(/made an administrator/)).toBeInTheDocument();
    expect(within(list).getByText(/by ana@example.com/)).toBeInTheDocument();
  });

  it("shows a refused role change", async () => {
    auth.state.me = admin;
    auth.api.changeRole.mockRejectedValue(new ApiError(404, "User not found"));
    render(<AdminPage />);
    await openManage("vic@example.com");
    await pick("Make responder");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Change role" }));
    expect(await screen.findByText("User not found")).toBeInTheDocument();
  });

  it("lists keys without their secret, and marks revoked ones", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    expect(await screen.findByText("Grafana production")).toBeInTheDocument();
    expect(screen.getAllByText("afk_ab12••••").length).toBe(2);
    expect(screen.getByText(/Revoked 2 Dec 2026, 08:00 by ana@example.com/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);
    expect(screen.getAllByText("Never").length).toBe(2);
  });

  it("creates a key in a dialog and shows it once with setup instructions", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    await screen.findByText("Grafana production");
    await userEvent.click(screen.getByRole("button", { name: "Create API key" }));
    const dialog = screen.getByRole("alertdialog", { name: "Create an API key" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Create key" }));
    expect(within(dialog).getByText("Give the key a name, e.g. the tool and environment.")).toBeInTheDocument();
    expect(auth.api.createApiKey).not.toHaveBeenCalled();

    await userEvent.type(within(dialog).getByLabelText("Name"), "  Alertmanager staging ");
    await userEvent.selectOptions(within(dialog).getByLabelText("Monitoring tool"), "alertmanager");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create key" }));
    await waitFor(() => expect(auth.api.createApiKey).toHaveBeenCalledWith("Alertmanager staging", "alertmanager"));
    expect(await screen.findByText("afk_secret_value")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByText("Copy it now: it is shown only once.")).toBeInTheDocument();
    expect(screen.getByText(/\/alerts\/webhooks\/alertmanager$/)).toBeInTheDocument();
    expect(screen.queryByText(/\/alerts\/webhooks\/grafana$/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "I've saved it" }));
    expect(screen.queryByText("afk_secret_value")).toBeNull();
  });

  it("asks before revoking a key", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(screen.getByText('Revoke "Grafana production"?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(auth.api.revokeApiKey).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, revoke it" }));
    await waitFor(() => expect(auth.api.revokeApiKey).toHaveBeenCalledWith("k1"));
  });

  it("builds the webhook address from the dashboard's own address", () => {
    const url = webhookUrl("datadog", "http://192.168.1.50:3000");
    expect(url.endsWith("/alerts/webhooks/datadog")).toBe(true);
  });
});
