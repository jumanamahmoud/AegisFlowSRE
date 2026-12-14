"use client";

// Where an invitation link lands (FR-55). Supabase verifies the link and
// sends the person here with a session in the address's #fragment (or an
// error, when the link expired or was already used). They choose their own
// password, then go to the dashboard. The fragment is cleared at once so the
// tokens don't linger in the address bar or the browser history.

import { ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Alert, Field, Input } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { getSupabase } from "@/lib/supabase";
import { MIN_PASSWORD, type Stage, linkProblem, passwordProblem, readFragment } from "@/lib/welcome";

export default function WelcomePage() {
  const { state, api, adoptSession } = useAuth();
  const router = useRouter();
  const [stage, setStage] = useState<Stage>({ kind: "checking" });
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { access, refresh, error: linkError } = readFragment(window.location.hash);
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
    const check = async (): Promise<Stage> => {
      if (linkError) return { kind: "invalid", message: linkProblem(linkError) };
      if (!access || !refresh) return { kind: "invalid", message: "This page needs the link from your invitation." };
      const problem = await adoptSession(access, refresh);
      return problem ? { kind: "invalid", message: linkProblem(problem) } : { kind: "ready" };
    };
    void check().then(setStage);
  }, [adoptSession]);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    const problem = passwordProblem(password, again);
    setError(problem);
    if (problem) return;
    setSaving(true);
    const { error: updateError } = await getSupabase().auth.updateUser({ password });
    setSaving(false);
    if (updateError) {
      setError(updateError.message);
      return;
    }
    // Only now is the invitation accepted: opening the link alone doesn't count.
    // If this call fails the password is still saved; the admin just sees "Invited" a while longer.
    await api.acceptInvitation().catch(() => undefined);
    setStage({ kind: "done" });
    router.replace("/alerts");
  }

  const who = state.status === "signed_in" ? state.me.email : null;

  return (
    <main className="flex flex-1 items-center justify-center bg-muted/40 px-4 py-16">
      <div className="w-full max-w-sm rounded-xl border bg-card p-8 shadow-sm">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <ShieldAlert className="size-8" aria-hidden />
          <h1 className="text-xl font-semibold">Welcome to AegisFlow</h1>
          <p className="text-sm text-muted-foreground">
            {who ? `Choose a password for ${who}.` : "Set up your account."}
          </p>
        </div>
        {stage.kind === "checking" ? (
          <p className="text-center text-sm text-muted-foreground" role="status">
            Checking your invitation…
          </p>
        ) : stage.kind === "invalid" ? (
          <div className="space-y-4">
            <Alert tone="danger" title="This link can't be used">
              {stage.message} Ask an administrator to send you a new invitation.
            </Alert>
            <p className="text-center text-sm">
              <Link href="/login" className="underline">
                Go to sign in
              </Link>
            </p>
          </div>
        ) : stage.kind === "done" ? (
          <p className="text-center text-sm" role="status">
            Password saved. Opening the dashboard…
          </p>
        ) : (
          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4" noValidate>
            {error ? <Alert tone="danger">{error}</Alert> : null}
            <Field label="New password" htmlFor="password" hint={`At least ${MIN_PASSWORD} characters`}>
              <Input
                id="password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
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
              {saving ? "Saving…" : "Save password and continue"}
            </Button>
          </form>
        )}
      </div>
    </main>
  );
}
