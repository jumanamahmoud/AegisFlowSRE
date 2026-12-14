// The invitation landing page's rules (FR-55), kept here so they can be tested.

export const MIN_PASSWORD = 10;

export type Stage = { kind: "checking" } | { kind: "invalid"; message: string } | { kind: "ready" } | { kind: "done" };

/** What the invitation link put in the address's #fragment. */
export function readFragment(hash: string): { access?: string; refresh?: string; error?: string } {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const error = params.get("error_description") || params.get("error");
  if (error) return { error: error.replace(/\+/g, " ") };
  return { access: params.get("access_token") ?? undefined, refresh: params.get("refresh_token") ?? undefined };
}

export function linkProblem(raw: string): string {
  if (/expired|invalid/i.test(raw)) return "This invitation link has expired or was already used.";
  return raw;
}

export function passwordProblem(password: string, again: string): string | null {
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password !== again) return "The two passwords don't match.";
  return null;
}
