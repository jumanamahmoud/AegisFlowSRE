"use client";

// My account: your name, email and role, changing your password, and
// signing out on every device. Anyone signed in can use it.

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe } from "@/lib/auth";
import { askDesktopPermission, browserTimeZone, desktopPermission } from "@/components/notifications";
import { getSupabase } from "@/lib/supabase";
import type { Role } from "@/lib/types";
import { MAX_NAME, nameProblem, passwordProblem } from "@/lib/welcome";

const ROLE_TEXT: Record<Role, string> = {
  viewer: "Viewer: can look, can't change anything",
  responder: "Responder: works on incidents",
  admin: "Administrator: also manages people, keys and triage",
};

export default function AccountPage() {
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">My account</h1>
        <p className="text-sm text-muted-foreground">
          Your details, your password, and where you&apos;re signed in.
        </p>
      </div>
      <Details />
      <Notifications />
      <ChangePassword />
      <SignOutEverywhere />
    </div>
  );
}

function Details() {
  const me = useMe();
  const { api, refreshMe } = useAuth();
  // null until edited: the saved name is shown.
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const shown = name ?? me.display_name ?? "";
  const changed = shown.trim() !== (me.display_name ?? "");

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    const problem = nameProblem(shown);
    setError(problem);
    setSaved(false);
    if (problem) return;
    setSaving(true);
    try {
      await api.updateMe(shown.trim());
      await refreshMe();
      setName(null);
      setSaved(true);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.detail : "Couldn't save your name.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader
        title="Your details"
        description="Your name is shown to your team on incidents and assignments."
      />
      <CardBody>
        <form
          onSubmit={(e) => void onSubmit(e)}
          className="max-w-md space-y-4"
          noValidate
          aria-label="Your details"
        >
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {saved ? <Alert tone="success">Name saved.</Alert> : null}
          <Field label="Name" htmlFor="account-name">
            <Input
              id="account-name"
              autoComplete="name"
              maxLength={MAX_NAME}
              value={shown}
              onChange={(e) => {
                setName(e.target.value);
                setSaved(false);
              }}
            />
          </Field>
          <dl className="grid grid-cols-[6rem_1fr] gap-y-2 text-sm">
            <dt className="text-muted-foreground">Email</dt>
            <dd>{me.email ?? "—"}</dd>
            <dt className="text-muted-foreground">Role</dt>
            <dd>
              {ROLE_TEXT[me.role]}
              <span className="block text-xs text-muted-foreground">
                Only an administrator can change it.
              </span>
            </dd>
          </dl>
          <Button type="submit" disabled={saving || !changed}>
            {saving ? "Saving…" : "Save name"}
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}

function ChangePassword() {
  const me = useMe();
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaved(false);
    const problem = !current
      ? "Enter your current password."
      : (passwordProblem(password, again) ??
        (password === current
          ? "Choose a password different from your current one."
          : null));
    setError(problem);
    if (problem) return;
    setSaving(true);
    const supabase = getSupabase();
    // Check the current password first, so an unattended signed-in screen can't be used to change it.
    const { error: wrong } = await supabase.auth.signInWithPassword({
      email: me.email ?? "",
      password: current,
    });
    if (wrong) {
      setSaving(false);
      setError(
        /invalid login credentials/i.test(wrong.message)
          ? "Your current password isn't right."
          : wrong.message,
      );
      return;
    }
    const { error: updateError } = await supabase.auth.updateUser({ password });
    setSaving(false);
    if (updateError) {
      setError(updateError.message);
      return;
    }
    setCurrent("");
    setPassword("");
    setAgain("");
    setSaved(true);
  }

  return (
    <Card>
      <CardHeader title="Change password" />
      <CardBody>
        <form
          onSubmit={(e) => void onSubmit(e)}
          className="max-w-md space-y-4"
          noValidate
          aria-label="Change password"
        >
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {saved ? <Alert tone="success">Password changed.</Alert> : null}
          <Field label="Current password" htmlFor="current-password">
            <Input
              id="current-password"
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </Field>
          <Field
            label="New password"
            htmlFor="new-password"
            hint="At least 10 characters"
          >
            <Input
              id="new-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
          <Field label="Type it again" htmlFor="new-password-again">
            <Input
              id="new-password-again"
              type="password"
              autoComplete="new-password"
              value={again}
              onChange={(e) => setAgain(e.target.value)}
            />
          </Field>
          <Button type="submit" disabled={saving}>
            {saving ? "Saving…" : "Change password"}
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}

function SignOutEverywhere() {
  const { signOut } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function everywhere() {
    setConfirming(false);
    const { error: failed } = await getSupabase().auth.signOut({
      scope: "global",
    });
    if (failed) {
      setError(failed.message);
      return;
    }
    await signOut();
  }

  return (
    <Card>
      <CardHeader
        title="Sign out everywhere"
        description="Ends every session of yours: other browsers, phones, and this one. Use it if you signed in on a device you no longer have."
        action={
          <Button variant="outline" onClick={() => setConfirming(true)}>
            Sign out everywhere
          </Button>
        }
      />
      {error ? (
        <CardBody>
          <Alert tone="danger">{error}</Alert>
        </CardBody>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Sign out on every device?"
        confirmLabel="Sign out everywhere"
        destructive
        onConfirm={() => void everywhere()}
        onCancel={() => setConfirming(false)}
      >
        You&apos;ll need your password to sign in again, here and everywhere
        else.
      </ConfirmDialog>
    </Card>
  );
}

/** Whether AegisFlow knows your Slack account (matched by your email). */
function SlackLink() {
  const me = useMe();
  const { api, refreshMe } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function find() {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const result = await api.findMeInSlack();
      await refreshMe();
      setDone(
        result.messaged
          ? "Found you in Slack. AegisFlow has sent you a direct message there: check Slack."
          : "Found you in Slack, but the direct message didn't go through. Ask an administrator to check the Slack app's permissions.",
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't reach Slack.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1.5">
      <p className="flex flex-wrap items-center gap-2">
        {me.slack_linked ? (
          <span>
            Slack: <span className="font-medium">linked</span>. Pages come as a direct message, and its buttons act as
            you.
          </span>
        ) : (
          <span>Slack: not linked yet. It links by itself the first time you&apos;re paged.</span>
        )}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void find()}>
          {busy ? "Looking…" : me.slack_linked ? "Send me a test in Slack" : "Find me in Slack"}
        </Button>
      </p>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {done ? <Alert tone={done.includes("didn't") ? "warning" : "success"}>{done}</Alert> : null}
    </div>
  );
}

/** A mobile number and whether Critical pages text it. */
function TextMe() {
  const me = useMe();
  const { api, refreshMe } = useAuth();
  // null until edited: the saved number is shown.
  const [phone, setPhone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const shown = phone ?? me.phone ?? "";

  async function save(changes: { phone?: string; sms_pages?: boolean }, done: string) {
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      await api.updateMe(changes);
      await refreshMe();
      setPhone(null);
      setSaved(done);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="max-w-md space-y-2"
      aria-label="Texts"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save({ phone: shown.trim() }, shown.trim() ? "Number saved." : "Number removed.");
      }}
    >
      <Field
        label="Mobile number"
        htmlFor="account-phone"
        hint="With + and the country code, e.g. +44 7700 900123. Only used for texts about Critical pages."
      >
        <div className="flex gap-2">
          <Input
            id="account-phone"
            type="tel"
            autoComplete="tel"
            maxLength={32}
            value={shown}
            onChange={(e) => {
              setPhone(e.target.value);
              setSaved(null);
            }}
          />
          <Button type="submit" size="sm" variant="outline" disabled={saving || shown.trim() === (me.phone ?? "")}>
            Save number
          </Button>
        </div>
      </Field>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={Boolean(me.sms_pages)}
          disabled={saving || !me.phone}
          onChange={(e) =>
            void save({ sms_pages: e.target.checked }, e.target.checked ? "Texts turned on." : "Texts turned off.")
          }
        />
        Text me when a Critical incident pages me
      </label>
      {!me.phone ? <p className="text-xs text-muted-foreground">Save a number first to turn texts on.</p> : null}
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {saved ? <Alert tone="success">{saved}</Alert> : null}
    </form>
  );
}

/** Your time zone (from the browser) and desktop notifications for pages. */
function Notifications() {
  const me = useMe();
  const [permission, setPermission] = useState(() => desktopPermission());
  const zone = browserTimeZone();
  return (
    <Card>
      <CardHeader title="Time zone and notifications" description="How on-call pages reach you" />
      <CardBody className="space-y-3 text-sm">
        <p>
          Time zone: <span className="font-medium">{me.time_zone ?? zone ?? "not known yet"}</span>
          <span className="text-muted-foreground">
            {" "}
            · taken from your browser each time you open AegisFlow; on-call emails show times in it.
          </span>
        </p>
        <p>
          When you&apos;re paged you get an email and a Slack message (when Slack is set up), and the bell at the
          top of every page shows it. Critical incidents can also text you.
        </p>
        <SlackLink />
        <TextMe />
        {permission === "granted" ? (
          <p>Desktop notifications are on: a pop-up appears while AegisFlow is open in any tab.</p>
        ) : permission === "denied" ? (
          <p className="text-muted-foreground">
            Desktop notifications are blocked for this site. Allow them in your browser&apos;s site settings.
          </p>
        ) : permission === "unsupported" ? (
          <p className="text-muted-foreground">This browser can&apos;t show desktop notifications.</p>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void askDesktopPermission().then(setPermission)}>
            Turn on desktop notifications
          </Button>
        )}
      </CardBody>
    </Card>
  );
}

