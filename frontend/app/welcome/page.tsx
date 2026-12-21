"use client";

// Where an invitation link (FR-55) or a "forgot password" link lands.
// Supabase verifies the link and sends the person here with a session in the
// address's #fragment (or an error, when the link expired or was already
// used); `type=recovery` marks a forgotten-password link. They choose a
// password (and, when invited or still unnamed, give their name), then go to
// the dashboard. The fragment is cleared at once so the tokens don't linger
// in the address bar or the browser history.

import { ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Alert, Field, Input } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { getSupabase } from "@/lib/supabase";
import {
  type LinkKind,
  MAX_NAME,
  MIN_PASSWORD,
  type Stage,
  linkProblem,
  nameProblem,
  passwordProblem,
  readFragment,
} from "@/lib/welcome";

export default function WelcomePage() {
  const { state, api, adoptSession } = useAuth();
  const router = useRouter();
  const [stage, setStage] = useState<Stage>({ kind: "checking" });
  const [kind, setKind] = useState<LinkKind>("invite");
  // null until the person types: until then the name an admin gave is shown.
  const [name, setName] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const link = readFragment(window.location.hash);
    if (window.location.hash)
      window.history.replaceState(null, "", window.location.pathname);
    const check = async (): Promise<[Stage, LinkKind]> => {
      if (link.error)
        return [
          { kind: "invalid", message: linkProblem(link.error) },
          link.kind,
        ];
      if (!link.access || !link.refresh) {
        return [
          {
            kind: "invalid",
            message: "This page needs the link from your email.",
          },
          link.kind,
        ];
      }
      const problem = await adoptSession(link.access, link.refresh);
      return [
        problem
          ? { kind: "invalid", message: linkProblem(problem) }
          : { kind: "ready" },
        link.kind,
      ];
    };
    void check().then(([next, linkKind]) => {
      setKind(linkKind);
      setStage(next);
    });
  }, [adoptSession]);

  const me = state.status === "signed_in" ? state.me : null;
  const recovery = kind === "recovery";
  // Invited people always confirm their name; someone resetting a password only when they have none yet.
  const askName = !recovery || !me?.display_name;
  const shownName = name ?? me?.display_name ?? "";

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    const problem =
      (askName ? nameProblem(shownName) : null) ??
      passwordProblem(password, again);
    setError(problem);
    if (problem) return;
    setSaving(true);
    const { error: updateError } = await getSupabase().auth.updateUser({
      password,
    });
    if (updateError) {
      setSaving(false);
      setError(updateError.message);
      return;
    }
    // The password is saved; the name and the "accepted" mark follow. If either call fails the person
    // can still sign in, and can set their name later under My account.
    if (askName && shownName.trim() !== (me?.display_name ?? "")) {
      await api.updateMe(shownName.trim()).catch(() => undefined);
    }
    // Only now is an invitation accepted: opening the link alone doesn't count (no-op for a reset).
    await api.acceptInvitation().catch(() => undefined);
    setSaving(false);
    setStage({ kind: "done" });
    router.replace("/alerts");
  }

  const who = me?.email ?? null;

  return (
    <main className="flex flex-1 items-center justify-center bg-background px-4 py-16">
      <div className="w-full max-w-sm rounded-xl border bg-card p-8 shadow-sm">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <ShieldAlert className="size-6" aria-hidden />
          </span>
          <h1 className="text-xl font-bold tracking-tight">
            {recovery ? "Choose a new password" : "Welcome to AegisFlow"}
          </h1>
          <p className="text-sm text-muted-foreground">
            {who
              ? `${recovery ? "A new password" : "Set up your account"} for ${who}.`
              : "Set up your account."}
          </p>
        </div>
        {stage.kind === "checking" ? (
          <p
            className="text-center text-sm text-muted-foreground"
            role="status"
          >
            Checking your link…
          </p>
        ) : stage.kind === "invalid" ? (
          <div className="space-y-4">
            <Alert tone="danger" title="This link can't be used">
              {stage.message}{" "}
              {recovery
                ? "Ask for a new one from the sign-in page (Forgot password)."
                : "Ask an administrator to send you a new invitation, or use Forgot password on the sign-in page."}
            </Alert>
            <p className="text-center text-sm">
              <Link href="/login" className="underline">
                Go to sign in
              </Link>
            </p>
          </div>
        ) : stage.kind === "done" ? (
          <p className="text-center text-sm" role="status">
            Saved. Opening the dashboard…
          </p>
        ) : (
          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4" noValidate>
            {error ? <Alert tone="danger">{error}</Alert> : null}
            {askName ? (
              <Field
                label="Your name"
                htmlFor="name"
                hint="Shown to your team on incidents"
              >
                <Input
                  id="name"
                  autoComplete="name"
                  maxLength={MAX_NAME}
                  value={shownName}
                  onChange={(e) => setName(e.target.value)}
                  autoFocus
                />
              </Field>
            ) : null}
            <Field
              label="New password"
              htmlFor="password"
              hint={`At least ${MIN_PASSWORD} characters`}
            >
              <Input
                id="password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus={!askName}
              />
            </Field>
            <Field label="Type it again" htmlFor="password-again">
              <Input
                id="password-again"
                type="password"
                autoComplete="new-password"
                value={again}
                onChange={(e) => setAgain(e.target.value)}
              />
            </Field>
            <Button type="submit" className="h-9 w-full" disabled={saving}>
              {saving
                ? "Saving…"
                : recovery
                  ? "Save new password"
                  : "Save and continue"}
            </Button>
          </form>
        )}
      </div>
    </main>
  );
}
