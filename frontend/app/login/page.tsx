"use client";

import { ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Alert, Field, Input } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { safeNext } from "@/lib/redirect";

function LoginForm() {
  const { state, signIn } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.status === "signed_in") router.replace(next);
  }, [state.status, router, next]);

  const accountError = state.status === "signed_out" ? state.error : undefined;

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    setSubmitting(true);
    setError(null);
    const problem = await signIn(email, password);
    setSubmitting(false);
    if (problem) setError(problem);
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      {error || accountError ? <Alert tone="danger">{error || accountError}</Alert> : null}
      <Field label="Email" htmlFor="email">
        <Input
          id="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          autoFocus
        />
      </Field>
      <Field label="Password" htmlFor="password">
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </Field>
      <Button type="submit" className="h-9 w-full" disabled={submitting || state.status === "loading"}>
        {submitting ? "Signing in…" : "Sign in"}
      </Button>
      <p className="text-center text-sm">
        <Link
          href="/forgot-password"
          className="text-muted-foreground underline hover:text-foreground"
        >
          Forgot password?
        </Link>
      </p>
    </form>
  );
}

export default function LoginPage() {
  return (
    <main className="flex flex-1 items-center justify-center bg-background px-4 py-16">
      <div className="w-full max-w-sm rounded-xl border bg-card p-8 shadow-sm">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <ShieldAlert className="size-6" aria-hidden />
          </span>
          <h1 className="text-xl font-bold tracking-tight">Sign in to AegisFlow</h1>
          <p className="text-sm text-muted-foreground">Incident response dashboard</p>
        </div>
        <Suspense>
          <LoginForm />
        </Suspense>
        <p className="mt-6 text-center text-xs text-muted-foreground">
          No account? Ask an AegisFlow administrator.
        </p>
      </div>
    </main>
  );
}
