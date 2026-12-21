import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { Me, ProfileRow } from "@/lib/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/account",
}));

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
  signOut: vi.fn(async () => undefined),
  refreshMe: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

const sb = vi.hoisted(() => ({
  signInWithPassword: vi.fn(async () => ({
    error: null as { message: string } | null,
  })),
  updateUser: vi.fn(async () => ({
    error: null as { message: string } | null,
  })),
  signOut: vi.fn(async () => ({ error: null as { message: string } | null })),
}));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => ({ auth: sb }) }));

import AccountPage from "@/app/(app)/account/page";
import { NotificationSettings } from "@/components/notification-settings";
import ForgotPasswordPage from "@/app/forgot-password/page";
import { ProfileList, deleteBlocker, versionsText } from "@/components/profile-list";

const me: Me = {
  user_id: "u1",
  email: "rae@example.com",
  role: "responder",
  display_name: "Rae",
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.state = { status: "signed_in", me };
  auth.api = {
    updateMe: vi.fn(async (name: string) => ({ ...me, display_name: name })),
    forgotPassword: vi.fn(async () => ({
      detail:
        "If that address has an AegisFlow account, we've emailed it a link.",
    })),
    archiveProfile: vi.fn(async () => ({})),
    restoreProfile: vi.fn(async () => ({})),
    deleteProfile: vi.fn(async () => undefined),
    findMeInSlack: vi.fn(async () => ({ ...me, slack_linked: true, messaged: true })),
  };
  sb.signInWithPassword.mockResolvedValue({ error: null });
  sb.updateUser.mockResolvedValue({ error: null });
  sb.signOut.mockResolvedValue({ error: null });
});

describe("My account", () => {
  it("shows your details and saves a new name", async () => {
    render(<AccountPage />);
    expect(screen.getByText("rae@example.com")).toBeInTheDocument();
    expect(
      screen.getByText(/Responder: works on incidents/),
    ).toBeInTheDocument();
    const form = screen.getByRole("form", { name: "Your details" });
    const name = within(form).getByLabelText("Name");
    expect(name).toHaveValue("Rae");
    expect(
      within(form).getByRole("button", { name: "Save name" }),
    ).toBeDisabled(); // nothing changed
    await userEvent.clear(name);
    await userEvent.click(
      within(form).getByRole("button", { name: "Save name" }),
    );
    expect(within(form).getByText("Enter your name.")).toBeInTheDocument();
    await userEvent.type(name, "Rae Responder");
    await userEvent.click(
      within(form).getByRole("button", { name: "Save name" }),
    );
    await waitFor(() =>
      expect(auth.api.updateMe).toHaveBeenCalledWith("Rae Responder"),
    );
    expect(auth.refreshMe).toHaveBeenCalled();
    expect(await within(form).findByText("Name saved.")).toBeInTheDocument();
  });

  it("changes the password only after checking the current one", async () => {
    sb.signInWithPassword.mockResolvedValueOnce({
      error: { message: "Invalid login credentials" },
    });
    render(<AccountPage />);
    const form = screen.getByRole("form", { name: "Change password" });
    await userEvent.type(
      within(form).getByLabelText("Current password"),
      "wrong-one",
    );
    await userEvent.type(
      within(form).getByLabelText("New password"),
      "a new password",
    );
    await userEvent.type(
      within(form).getByLabelText("Type it again"),
      "a new password",
    );
    await userEvent.click(
      within(form).getByRole("button", { name: "Change password" }),
    );
    expect(
      await within(form).findByText("Your current password isn't right."),
    ).toBeInTheDocument();
    expect(sb.updateUser).not.toHaveBeenCalled();

    await userEvent.clear(within(form).getByLabelText("Current password"));
    await userEvent.type(
      within(form).getByLabelText("Current password"),
      "the-old-one",
    );
    await userEvent.click(
      within(form).getByRole("button", { name: "Change password" }),
    );
    await waitFor(() =>
      expect(sb.updateUser).toHaveBeenCalledWith({
        password: "a new password",
      }),
    );
    expect(sb.signInWithPassword).toHaveBeenLastCalledWith({
      email: "rae@example.com",
      password: "the-old-one",
    });
    expect(
      await within(form).findByText("Password changed."),
    ).toBeInTheDocument();
    expect(within(form).getByLabelText("Current password")).toHaveValue("");
  });

  it("signs out everywhere after confirming", async () => {
    render(<AccountPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "Sign out everywhere" }),
    );
    const dialog = screen.getByRole("alertdialog", {
      name: "Sign out on every device?",
    });
    expect(sb.signOut).not.toHaveBeenCalled();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Sign out everywhere" }),
    );
    await waitFor(() =>
      expect(sb.signOut).toHaveBeenCalledWith({ scope: "global" }),
    );
    expect(auth.signOut).toHaveBeenCalled();
  });
});

describe("Slack and texts", () => {
  it("saves a mobile number, then turns texts on", async () => {
    const { rerender } = render(<NotificationSettings />);
    const form = screen.getByRole("form", { name: "Texts" });
    const box = within(form).getByRole("checkbox", { name: /Text me when a Critical incident pages me/ });
    expect(box).toBeDisabled();
    expect(within(form).getByText("Save a number first to turn texts on.")).toBeInTheDocument();
    await userEvent.type(within(form).getByLabelText("Mobile number"), "+44 7700 900123");
    await userEvent.click(within(form).getByRole("button", { name: "Save number" }));
    expect(auth.api.updateMe).toHaveBeenCalledWith({ phone: "+44 7700 900123" });
    expect(await within(form).findByText("Number saved.")).toBeInTheDocument();
    expect(auth.refreshMe).toHaveBeenCalled();

    auth.state.me = { ...me, phone: "+447700900123", sms_pages: false };
    rerender(<NotificationSettings />);
    await userEvent.click(within(form).getByRole("checkbox", { name: /Text me/ }));
    expect(auth.api.updateMe).toHaveBeenLastCalledWith({ sms_pages: true });
    expect(await within(form).findByText("Texts turned on.")).toBeInTheDocument();
  });

  it("shows why a number was refused", async () => {
    auth.api.updateMe.mockRejectedValueOnce(
      new ApiError(422, "Enter the number in international form, starting with + and the country code"),
    );
    render(<NotificationSettings />);
    const form = screen.getByRole("form", { name: "Texts" });
    await userEvent.type(within(form).getByLabelText("Mobile number"), "07700 900123");
    await userEvent.click(within(form).getByRole("button", { name: "Save number" }));
    expect(await within(form).findByText(/international form/)).toBeInTheDocument();
  });

  it("finds you in Slack, or says why it couldn't", async () => {
    auth.api.findMeInSlack.mockRejectedValueOnce(new ApiError(409, "No Slack member has your email."));
    const { rerender } = render(<NotificationSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Find me in Slack" }));
    expect(await screen.findByText("No Slack member has your email.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Find me in Slack" }));
    expect(await screen.findByText(/Found you in Slack\. AegisFlow has sent you a direct message/)).toBeInTheDocument();
    expect(auth.refreshMe).toHaveBeenCalled();
    auth.state.me = { ...me, slack_linked: true };
    rerender(<NotificationSettings />);
    expect(screen.getByText(/Slack:/).textContent).toMatch(/linked\. Pages come as a direct message/);
    expect(screen.queryByRole("button", { name: "Find me in Slack" })).not.toBeInTheDocument();
    auth.api.findMeInSlack.mockResolvedValueOnce({ ...me, slack_linked: true, messaged: false });
    await userEvent.click(screen.getByRole("button", { name: "Send me a test in Slack" }));
    expect(await screen.findByText(/the direct message didn't go through/)).toBeInTheDocument();
  });
});

describe("Forgot password", () => {
  it("asks for an email and shows the same reply whoever it is", async () => {
    render(<ForgotPasswordPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "Email me a link" }),
    );
    expect(screen.getByText(/Enter your email address/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Email"), "rae@example.com");
    await userEvent.click(
      screen.getByRole("button", { name: "Email me a link" }),
    );
    await waitFor(() =>
      expect(auth.api.forgotPassword).toHaveBeenCalledWith(
        "rae@example.com",
        "http://localhost:3000/welcome",
      ),
    );
    expect(
      await screen.findByText(/we've emailed it a link/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Back to sign in" }),
    ).toHaveAttribute("href", "/login");
  });

  it("shows a problem reaching the server", async () => {
    auth.api.forgotPassword.mockRejectedValue(
      new ApiError(0, "Can't reach the AegisFlow server."),
    );
    render(<ForgotPasswordPage />);
    await userEvent.type(screen.getByLabelText("Email"), "rae@example.com");
    await userEvent.click(
      screen.getByRole("button", { name: "Email me a link" }),
    );
    expect(
      await screen.findByText("Can't reach the AegisFlow server."),
    ).toBeInTheDocument();
  });
});

// --- system profiles ------------------------------------------------------------------

function profile(overrides: Partial<ProfileRow> = {}): ProfileRow {
  return {
    id: "p1",
    sha256: "a".repeat(64),
    filename: "shop.yaml",
    uploaded_by: "ana@example.com",
    uploaded_at: "2026-12-02T10:00:00Z",
    summary: {
      system: "Shop",
      services: 3,
      dependencies: 1,
      sample_alerts: 2,
      notes_chars: 0,
    },
    archived_at: null,
    used_by_versions: [],
    in_service_map: false,
    ...overrides,
  };
}

function renderList(profiles: ProfileRow[]) {
  const onChanged = vi.fn(async () => undefined);
  render(<ProfileList profiles={profiles} onChanged={onChanged} />);
  return onChanged;
}

describe("Archiving and deleting system profiles", () => {
  it("says why a profile can't be deleted", () => {
    expect(deleteBlocker(profile())).toBeNull();
    // Its question sets go with it, unless one is the version triage uses now.
    expect(deleteBlocker(profile({ used_by_versions: [3, 5] }), 4)).toBeNull();
    expect(deleteBlocker(profile({ used_by_versions: [3, 5] }), 5)).toBe(
      "Version 5, made from it, is the one triage uses: activate another version first",
    );
    expect(deleteBlocker(profile({ in_service_map: true }))).toBe(
      "The service map was loaded from it",
    );
  });

  it("deletes a profile and its question sets after two confirmations", async () => {
    const onChanged = renderList([profile({ used_by_versions: [2, 3] })]);
    await userEvent.click(screen.getByRole("button", { name: /^Delete Shop/ }));
    const first = screen.getByRole("alertdialog", { name: "Delete the Shop profile?" });
    expect(first).toHaveTextContent("Its question sets (Versions 2, 3), with their calibration results, will be deleted too.");
    await userEvent.click(within(first).getByRole("button", { name: "Continue" }));
    const dialog = screen.getByRole("alertdialog", { name: "This can't be undone" });
    expect(dialog).toHaveTextContent("The Shop profile and its question sets (Versions 2, 3) will be deleted for good.");
    const confirm = within(dialog).getByRole("button", {
      name: "Delete profile and question sets",
    });
    expect(confirm).toBeDisabled();
    await userEvent.type(
      within(dialog).getByLabelText("Type Shop to confirm"),
      "shop",
    );
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(auth.api.deleteProfile).toHaveBeenCalledWith("p1"),
    );
    expect(onChanged).toHaveBeenCalled();
  });

  it("keeps a profile whose question set is in use, and archives it", async () => {
    render(<ProfileList profiles={[profile({ used_by_versions: [4] })]} activeVersion={4} onChanged={vi.fn()} />);
    expect(screen.getByRole("button", { name: /^Delete Shop/ })).toBeDisabled();
    await userEvent.click(
      screen.getByRole("button", { name: /^Archive Shop/ }),
    );
    const dialog = screen.getByRole("alertdialog", {
      name: "Archive the Shop profile?",
    });
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Archive" }),
    );
    await waitFor(() =>
      expect(auth.api.archiveProfile).toHaveBeenCalledWith("p1"),
    );
  });

  it("keeps the service-map profile: no archive or delete", () => {
    renderList([profile({ in_service_map: true })]);
    expect(screen.getByText("Service map")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Archive Shop/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Delete Shop/ })).toBeDisabled();
  });

  it("lists archived profiles apart, with Restore", async () => {
    renderList([
      profile({
        id: "p2",
        summary: {
          system: "Bank",
          services: 2,
          dependencies: 0,
          sample_alerts: 0,
          notes_chars: 0,
        },
      }),
      profile({
        archived_at: "2026-12-10T09:00:00Z",
        archived_by: "ana@example.com",
        used_by_versions: [2],
      }),
    ]);
    expect(screen.getByText("Archived profiles (1)")).toBeInTheDocument();
    expect(screen.getByText(/Archived 10 Dec 2026/)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /^Restore Shop/ }),
    );
    await waitFor(() =>
      expect(auth.api.restoreProfile).toHaveBeenCalledWith("p1"),
    );
  });

  it("shows why the backend refused", async () => {
    auth.api.deleteProfile.mockRejectedValue(
      new ApiError(409, "Version 7, made from this profile, is the one triage uses. Activate another version first."),
    );
    renderList([profile()]);
    await userEvent.click(screen.getByRole("button", { name: /^Delete Shop/ }));
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    const dialog = screen.getByRole("alertdialog");
    await userEvent.type(
      within(dialog).getByLabelText("Type Shop to confirm"),
      "Shop",
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Delete profile" }),
    );
    expect(await screen.findByText(/Activate another version first/)).toBeInTheDocument();
  });
});

describe("Telling profiles apart", () => {
  it("shortens version lists", () => {
    expect(versionsText([3])).toBe("Version 3");
    expect(versionsText([4, 1, 2, 3])).toBe("Versions 1–4");
    expect(versionsText([2, 5, 6, 9])).toBe("Versions 2, 5, 6, 9");
    expect(versionsText([1, 2, 3, 7])).toBe("Versions 1–3, 7");
  });

  it("shows each upload's label, fingerprint, twins, source and versions", () => {
    renderList([
      profile({ id: "p3", uploaded_at: "2026-12-04T09:00:00Z", label: "Back to the old map", copied_from: "p1" }),
      profile({ id: "p2", sha256: "b".repeat(64), uploaded_at: "2026-12-03T09:00:00Z", used_by_versions: [5] }),
      profile({ id: "p1", used_by_versions: [1, 2, 3, 4] }),
    ]);
    const [newest, middle, oldest] = screen.getAllByRole("listitem");
    expect(within(newest).getByText("“Back to the old map”")).toBeInTheDocument();
    expect(within(newest).getAllByText("#aaaaaaa")).toHaveLength(1);
    expect(newest).toHaveTextContent(/Same content as the .*2 Dec.* upload/);
    expect(newest).toHaveTextContent(/Uploaded again from the .*2 Dec.* upload/);
    expect(newest).toHaveTextContent("No question versions yet");
    expect(within(middle).getByText("no label")).toBeInTheDocument();
    expect(middle).toHaveTextContent("#bbbbbbb · Version 5 made from it");
    expect(middle).not.toHaveTextContent("Same content");
    expect(oldest).toHaveTextContent("Versions 1–4 made from it");
    expect(oldest).toHaveTextContent(/Same content as the .*4 Dec.* upload/);
  });
});
