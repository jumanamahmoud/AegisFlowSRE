"use client";

// How pages reach people (FR-22): which delivery channels are set up. Shown in Settings.

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useQuery } from "@/lib/use-query";
import { useState } from "react";

function problem(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.detail : fallback;
}

// --- how pages reach people (FR-22) -------------------------------------------

function ChannelPill({ tone, children }: { tone: "success" | "warning" | "neutral"; children: React.ReactNode }) {
  return <Badge tone={tone}>{children}</Badge>;
}

function ChannelRow({
  name,
  detail,
  pill,
}: {
  name: string;
  detail: React.ReactNode;
  pill: React.ReactNode;
}) {
  return (
    <li className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <p className="font-semibold">{name}</p>
        <p className="text-sm text-muted-foreground">{detail}</p>
      </div>
      <span className="shrink-0">{pill}</span>
    </li>
  );
}

export function ChannelsCard({ admin }: { admin: boolean }) {
  const { api } = useAuth();
  const channels = useQuery("oncall-channels", () => api.channels());
  const [result, setResult] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const c = channels.data;

  async function test() {
    setTesting(true);
    setResult(null);
    try {
      setResult({ tone: "success", text: (await api.slackTest()).detail });
    } catch (err) {
      setResult({ tone: "danger", text: problem(err, "Couldn't reach Slack.") });
    } finally {
      setTesting(false);
    }
  }

  const off = <ChannelPill tone="neutral">Not set up</ChannelPill>;
  return (
    <Card aria-label="Delivery channels">
      <CardBody className="space-y-3 pt-5 text-sm">
        {channels.error ? <Alert tone="danger">{channels.error}</Alert> : null}
        {!c ? (
          <p className="text-muted-foreground" role="status">
            Checking…
          </p>
        ) : (
          <ul className="divide-y">
            <ChannelRow
              name={c.slack.buttons ? "Slack (Socket Mode)" : "Slack"}
              detail={
                !c.slack.configured
                  ? "Add the Slack tokens to backend/.env (docs/notifications.md)."
                  : [
                      "DM to the person paged",
                      c.slack.channel ? "#incidents channel" : "no incidents channel set (SLACK_CHANNEL)",
                      c.slack.buttons ? "with Pick up button" : "buttons need SLACK_APP_TOKEN",
                    ].join(" + ")
              }
              pill={
                !c.slack.configured ? (
                  off
                ) : c.slack.buttons && c.slack.channel ? (
                  <ChannelPill tone="success">Connected</ChannelPill>
                ) : (
                  <ChannelPill tone="warning">Partly set up</ChannelPill>
                )
              }
            />
            <ChannelRow
              name="Email (SMTP)"
              detail={c.email ? "Sent to everyone paged" : "Pages show in the dashboard only (SMTP settings in backend/.env)."}
              pill={c.email ? <ChannelPill tone="success">Connected</ChannelPill> : off}
            />
            <ChannelRow
              name="Twilio SMS"
              detail={
                c.sms
                  ? `Critical pages only, to people who asked for texts on Settings${
                      c.sms_account === "trial" ? " · trial account limits apply" : ""
                    }`
                  : "Twilio settings in backend/.env. People can still add their number on Settings."
              }
              pill={
                !c.sms ? (
                  off
                ) : c.sms_account === "trial" ? (
                  <ChannelPill tone="warning">Trial</ChannelPill>
                ) : (
                  <ChannelPill tone="success">Connected</ChannelPill>
                )
              }
            />
          </ul>
        )}
        {admin && c?.slack.configured ? (
          <div className="border-t pt-3">
            <Button size="sm" variant="outline" disabled={testing} onClick={() => void test()}>
              {testing ? "Sending…" : "Send a test to Slack"}
            </Button>
          </div>
        ) : null}
        {result ? <Alert tone={result.tone}>{result.text}</Alert> : null}
      </CardBody>
    </Card>
  );
}

