/** Where to go after signing in. Only pages of this dashboard are allowed. */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\") || next.startsWith("/login")) {
    return "/incidents";
  }
  return next;
}
