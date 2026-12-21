"use client";

// "Forgot password?" from the sign-in page. The backend emails a link that
// opens /welcome, where the person chooses a new password. The reply is the
// same whether or not the address has an account, so this page can't be used
// to find out who has one.

import { ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Alert, Field, Input } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export default function ForgotPasswordPage() {
  const { api } = useAuth();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!EMAIL.test(email.trim())) {
      setError("Enter your email address, e.g. name@company.com.");
      return;
    }
    setError(null);
    setSending(true);
    try {
      const reply = await api.forgotPassword(
        email,
        `${window.location.origin}/welcome`,
      );
      setSent(reply.detail);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.detail
          : "Couldn't send the email. Try again in a moment.",
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="flex flex-1 items-center justify-center bg-background px-4 py-16">
      <div className="w-full max-w-sm rounded-xl border bg-card p-8 shadow-sm">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <ShieldAlert className="size-6" aria-hidden />
          </span>
          <h1 className="text-xl font-bold tracking-tight">Forgot your password?</h1>
          <p className="text-sm text-muted-foreground">
            We&apos;ll email you a link to choose a new one.
          </p>
        </div>
        {sent ? (
          <div className="space-y-4">
            <Alert tone="success" title="Check your email">
              {sent}
            </Alert>
            <p className="text-center text-sm">
              <Link href="/login" className="underline">
                Back to sign in
              </Link>
            </p>
          </div>
        ) : (
          <form
            onSubmit={(e) => void onSubmit(e)}
            className="space-y-4"
            noValidate
          >
            {error ? <Alert tone="danger">{error}</Alert> : null}
            <Field label="Email" htmlFor="email">
              <Input
                id="email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoFocus
              />
            </Field>
            <Button type="submit" className="h-9 w-full" disabled={sending}>
              {sending ? "Sending…" : "Email me a link"}
            </Button>
            <p className="text-center text-sm">
              <Link
                href="/login"
                className="text-muted-foreground underline hover:text-foreground"
              >
                Back to sign in
              </Link>
            </p>
          </form>
        )}
      </div>
    </main>
  );
}
