"use client";

// How on-call pages reach you: Slack, texts and desktop notifications. Shown in Settings.

import { useState } from "react";

import { askDesktopPermission, browserTimeZone, desktopPermission } from "@/components/notifications";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Input } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe } from "@/lib/auth";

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
export function NotificationSettings() {
  const me = useMe();
  const [permission, setPermission] = useState(() => desktopPermission());
  const zone = browserTimeZone();
  return (
    <Card>
      <CardHeader title="How pages reach you" description="When you're on call and an incident pages you" />
      <CardBody className="space-y-3 text-sm">
        <p>
          On-call emails show times in <span className="font-medium">{me.time_zone ?? zone ?? "your time zone"}</span>{" "}
          <span className="text-muted-foreground">(set under General).</span>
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

