import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatDateTime } from "@/lib/format";
import { getPreferences, resetPreferencesCache } from "@/lib/preferences";
import type { HistoryEntry, Me } from "@/lib/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/settings",
}));

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import SettingsLayout from "@/app/(app)/settings/layout";
import GeneralSettings from "@/app/(app)/settings/page";
import HistoryPage from "@/app/(app)/settings/history/page";

const admin: Me = { user_id: "u1", email: "ana@example.com", role: "admin" };
const responder: Me = { user_id: "u3", email: "sam@example.com", role: "responder" };

const ENTRIES: HistoryEntry[] = [
  {
    occurred_at: "2026-12-14T09:00:00Z",
    event_type: "user.role_changed",
    area: "people",
    actor: "ana@example.com",
    summary: "Changed vic@example.com from Viewer to Administrator",
    admin_access: true,
  },
  {
    occurred_at: "2026-12-13T09:00:00Z",
    event_type: "api_key.revoked",
    area: "keys",
    actor: "ana@example.com",
    summary: "Revoked the API key Grafana",
    admin_access: false,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.state = { status: "signed_in", me: admin };
  auth.api = { history: vi.fn(async (_days: number, area?: string) => ENTRIES.filter((e) => !area || e.area === area)) };
});

afterEach(() => {
  window.localStorage.clear();
  resetPreferencesCache();
  document.documentElement.classList.remove("dark");
});

describe("Settings", () => {
  it("shows administrators every section, and others only their own", () => {
    const { rerender } = render(<SettingsLayout>x</SettingsLayout>);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getAllByRole("link").map((l) => l.textContent)).toEqual([
      "General",
      "Notifications",
      "Delivery channels",
      "Evidence sources",
      "Actions",
      "History",
    ]);
    auth.state.me = responder;
    rerender(<SettingsLayout>x</SettingsLayout>);
    expect(within(nav).getAllByRole("link").map((l) => l.textContent)).toEqual(["General", "Notifications"]);
  });

  it("keeps theme, clock and time zone choices and applies them", async () => {
    render(<GeneralSettings />);
    await userEvent.click(screen.getByRole("radio", { name: /Dark/ }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await userEvent.selectOptions(screen.getByLabelText("Clock"), "12");
    await userEvent.selectOptions(screen.getByLabelText("Time zone"), "Asia/Tokyo");
    expect(getPreferences()).toEqual({ theme: "dark", clock: "12", timeZone: "Asia/Tokyo" });
    expect(JSON.parse(window.localStorage.getItem("aegisflow.preferences")!)).toMatchObject({ clock: "12" });
    expect(formatDateTime("2026-12-08T12:00:00Z")).toBe("8 Dec 2026, 9:00 pm");
  });
});

describe("History", () => {
  it("lists administrator changes and every setup change, and filters by area", async () => {
    render(<HistoryPage />);
    const adminList = await screen.findByRole("list", { name: "Administrator changes" });
    expect(within(adminList).getAllByRole("listitem")).toHaveLength(1);
    expect(adminList).toHaveTextContent("Changed vic@example.com from Viewer to Administrator · by ana@example.com");
    const all = await screen.findByRole("list", { name: "All changes" });
    expect(within(all).getAllByRole("listitem")).toHaveLength(2);
    expect(all).toHaveTextContent("Revoked the API key Grafana");
    await userEvent.selectOptions(screen.getByLabelText("Show changes to"), "keys");
    await waitFor(() => expect(auth.api.history).toHaveBeenLastCalledWith(30, "keys"));
    await waitFor(() =>
      expect(within(screen.getByRole("list", { name: "All changes" })).getAllByRole("listitem")).toHaveLength(1),
    );
  });

  it("is for administrators only", () => {
    auth.state.me = responder;
    render(<HistoryPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.history).not.toHaveBeenCalled();
  });
});
