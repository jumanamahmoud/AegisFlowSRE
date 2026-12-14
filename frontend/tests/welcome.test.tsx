import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { linkProblem, passwordProblem, readFragment } from "@/lib/welcome";

const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: nav.replace }) }));

const auth = vi.hoisted(() => ({
  state: { status: "loading" } as Record<string, unknown>,
  adoptSession: vi.fn(async (): Promise<string | null> => null),
  api: { acceptInvitation: vi.fn(async () => undefined) },
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => auth }));

const sb = vi.hoisted(() => ({ updateUser: vi.fn(async () => ({ error: null as { message: string } | null })) }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => ({ auth: { updateUser: sb.updateUser } }) }));

import WelcomePage from "@/app/welcome/page";

beforeEach(() => {
  vi.clearAllMocks();
  auth.adoptSession.mockResolvedValue(null);
  sb.updateUser.mockResolvedValue({ error: null });
  window.history.replaceState(null, "", "/welcome");
});

describe("welcome rules", () => {
  it("reads the session or the error from the link", () => {
    expect(readFragment("#access_token=a&refresh_token=r&type=invite")).toEqual({ access: "a", refresh: "r" });
    expect(readFragment("#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired"))
      .toEqual({ error: "Email link is invalid or has expired" });
    expect(linkProblem("Email link is invalid or has expired")).toBe("This invitation link has expired or was already used.");
  });

  it("checks the new password", () => {
    expect(passwordProblem("short", "short")).toBe("Use at least 10 characters.");
    expect(passwordProblem("long-enough-1", "long-enough-2")).toBe("The two passwords don't match.");
    expect(passwordProblem("long-enough-1", "long-enough-1")).toBeNull();
  });
});

describe("Welcome page", () => {
  it("signs in from the link, clears it from the address, and saves the password", async () => {
    window.history.replaceState(null, "", "/welcome#access_token=a&refresh_token=r&type=invite");
    render(<WelcomePage />);
    const password = await screen.findByLabelText("New password");
    expect(auth.adoptSession).toHaveBeenCalledWith("a", "r");
    expect(window.location.hash).toBe("");
    await userEvent.type(password, "short");
    await userEvent.type(screen.getByLabelText("Type it again"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Save password and continue" }));
    expect(screen.getByText("Use at least 10 characters.")).toBeInTheDocument();
    expect(sb.updateUser).not.toHaveBeenCalled();
    await userEvent.clear(password);
    await userEvent.clear(screen.getByLabelText("Type it again"));
    await userEvent.type(password, "correct horse");
    await userEvent.type(screen.getByLabelText("Type it again"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Save password and continue" }));
    await waitFor(() => expect(sb.updateUser).toHaveBeenCalledWith({ password: "correct horse" }));
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/alerts"));
    expect(auth.api.acceptInvitation).toHaveBeenCalledTimes(1);
  });

  it("only accepts the invitation once the password is saved", async () => {
    sb.updateUser.mockResolvedValue({ error: { message: "Password should be different" } });
    window.history.replaceState(null, "", "/welcome#access_token=a&refresh_token=r");
    render(<WelcomePage />);
    await userEvent.type(await screen.findByLabelText("New password"), "correct horse");
    await userEvent.type(screen.getByLabelText("Type it again"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Save password and continue" }));
    expect(await screen.findByText("Password should be different")).toBeInTheDocument();
    expect(auth.api.acceptInvitation).not.toHaveBeenCalled();
  });

  it("explains an expired link", async () => {
    window.history.replaceState(null, "", "/welcome#error=access_denied&error_description=Email+link+is+invalid+or+has+expired");
    render(<WelcomePage />);
    expect(await screen.findByText(/This invitation link has expired or was already used/)).toBeInTheDocument();
    expect(auth.adoptSession).not.toHaveBeenCalled();
  });

  it("needs the link", async () => {
    render(<WelcomePage />);
    expect(await screen.findByText(/This page needs the link from your invitation/)).toBeInTheDocument();
  });

  it("shows a refused session", async () => {
    auth.adoptSession.mockResolvedValue("This account is switched off. Ask an administrator.");
    window.history.replaceState(null, "", "/welcome#access_token=a&refresh_token=r");
    render(<WelcomePage />);
    expect(await screen.findByText(/switched off/)).toBeInTheDocument();
  });
});
