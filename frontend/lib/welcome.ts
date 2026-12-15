// The invitation landing page's rules (FR-55), kept here so they can be tested.

export const MIN_PASSWORD = 10;

export type Stage = { kind: "checking" } | { kind: "invalid"; message: string } | { kind: "ready" } | { kind: "done" };

/** Why the person is here: an invitation, or "forgot password" (Supabase calls it recovery). */
export type LinkKind = "invite" | "recovery";

/** What the invitation or password link put in the address's #fragment. */
export function readFragment(hash: string): {
  access?: string;
  refresh?: string;
  error?: string;
  kind: LinkKind;
} {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const kind: LinkKind =
    params.get("type") === "recovery" ? "recovery" : "invite";
  const error = params.get("error_description") || params.get("error");
  if (error) return { error: error.replace(/\+/g, " "), kind };
  return {
    access: params.get("access_token") ?? undefined,
    refresh: params.get("refresh_token") ?? undefined,
    kind,
  };
}

export const MAX_NAME = 80;

export function nameProblem(name: string): string | null {
  const clean = name.trim();
  if (!clean) return "Enter your name.";
  if (clean.length > MAX_NAME) return `Use at most ${MAX_NAME} characters.`;
  return null;
}

export function linkProblem(raw: string): string {
  if (/expired|invalid/i.test(raw))
    return "This link has expired or was already used.";
  return raw;
}

export function passwordProblem(password: string, again: string): string | null {
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password !== again) return "The two passwords don't match.";
  return null;
}
