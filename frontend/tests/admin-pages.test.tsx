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
  it("lists active and upcoming windows", async () => {
    render(<MaintenancePage />);
    expect(await screen.findByText("Active now")).toBeInTheDocument();
    expect(screen.getByText("Upcoming")).toBeInTheDocument();
    expect(screen.getByText("Database upgrade")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "End now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("shows viewers the windows without the form or buttons", async () => {
    auth.state.me = viewer;
    render(<MaintenancePage />);
    expect(await screen.findByText("Active now")).toBeInTheDocument();
    expect(screen.queryByText("Plan maintenance")).toBeNull();
    expect(screen.queryByRole("button", { name: "End now" })).toBeNull();
  });

  it("says when nothing is planned", async () => {
    auth.api.listMaintenanceWindows.mockResolvedValue([]);
    render(<MaintenancePage />);
    expect(await screen.findByText("No maintenance is planned.")).toBeInTheDocument();
  });

  it("plans a window for an active service", async () => {
    render(<MaintenancePage />);
    const select = await screen.findByLabelText("Service");
    await waitFor(() => expect(within(select).getByRole("option", { name: /Payment Service/ })).toBeInTheDocument());
    expect(within(select).queryByRole("option", { name: /Old/ })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Plan maintenance" }));
    expect(await screen.findByText("Choose the service.")).toBeInTheDocument();
    expect(auth.api.createMaintenanceWindow).not.toHaveBeenCalled();

    await userEvent.selectOptions(select, "payment-service");
    await userEvent.type(screen.getByLabelText("Reason (optional)"), "Database upgrade");
    await userEvent.click(screen.getByRole("button", { name: "Plan maintenance" }));
    await waitFor(() => expect(auth.api.createMaintenanceWindow).toHaveBeenCalled());
    const input = auth.api.createMaintenanceWindow.mock.calls[0][0];
    expect(input.service_id).toBe("payment-service");
    expect(input.starts_at).toBeUndefined(); // starts now
    expect(new Date(input.ends_at).getTime()).toBeGreaterThan(Date.now());
    expect(input.reason).toBe("Database upgrade");
    expect(await screen.findByText("Maintenance planned")).toBeInTheDocument();
  });

  it("asks before ending a window early, and shows a refusal", async () => {
    auth.api.cancelMaintenanceWindow.mockRejectedValue(new ApiError(409, "Maintenance window is already cancelled"));
    render(<MaintenancePage />);
    await userEvent.click(await screen.findByRole("button", { name: "End now" }));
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

describe("Admin page", () => {
  it("is for administrators only", () => {
    render(<AdminPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.listUsers).not.toHaveBeenCalled();
  });

  it("changes someone's role, but not your own", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    const own = await screen.findByRole("combobox", { name: "Role for ana@example.com" });
    expect(own).toBeDisabled();
    expect(screen.getByText("(you)")).toBeInTheDocument();
    const other = screen.getByRole("combobox", { name: "Role for vic@example.com" });
    expect(other).toHaveValue("viewer");
    expect(screen.getByText("1 Dec 2026, 09:00 by ana@example.com")).toBeInTheDocument();
    await userEvent.selectOptions(other, "responder");
    await waitFor(() => expect(auth.api.changeRole).toHaveBeenCalledWith("u2", "responder"));
    await waitFor(() => expect(auth.api.listUsers).toHaveBeenCalledTimes(2));
  });

  it("shows a refused role change", async () => {
    auth.state.me = admin;
    auth.api.changeRole.mockRejectedValue(new ApiError(404, "User not found"));
    render(<AdminPage />);
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Role for vic@example.com" }), "admin");
    expect(await screen.findByText("User not found")).toBeInTheDocument();
  });

  it("lists keys without their secret, and marks revoked ones", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    expect(await screen.findByText("Grafana production")).toBeInTheDocument();
    expect(screen.getAllByText("afk_ab12…").length).toBe(2);
    expect(screen.getByText(/Revoked 2 Dec 2026, 08:00 by ana@example.com/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);
    expect(screen.getAllByText("Never").length).toBe(2);
  });

  it("creates a key and shows it once with setup instructions", async () => {
    auth.state.me = admin;
    render(<AdminPage />);
    await screen.findByText("Grafana production");
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));
    expect(screen.getByText("Give the key a name, e.g. the tool and environment.")).toBeInTheDocument();
    expect(auth.api.createApiKey).not.toHaveBeenCalled();

    await userEvent.type(screen.getByLabelText("Name"), "  Alertmanager staging ");
    await userEvent.selectOptions(screen.getByLabelText("Monitoring tool"), "alertmanager");
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));
    await waitFor(() => expect(auth.api.createApiKey).toHaveBeenCalledWith("Alertmanager staging", "alertmanager"));
    expect(await screen.findByText("afk_secret_value")).toBeInTheDocument();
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
