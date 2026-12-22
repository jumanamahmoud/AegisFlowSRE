"use client";

// Settings › Evidence sources (module 9, FR-10): where the deploys, metrics and
// log lines for the AI analysis come from. Set up on the server
// (backend/.env) and in the system profile; this shows what works.

import Link from "next/link";
import { useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { Tone } from "@/lib/format";
import type { EvidenceMode } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const MODE: Record<EvidenceMode, { text: string; tone: Tone }> = {
  real: { text: "Connected", tone: "success" },
  off: { text: "Not set up", tone: "neutral" },
};

function TestButton({ source }: { source: "metrics" | "logs" }) {
  const { api } = useAuth();
  const [result, setResult] = useState<{ ok: boolean; detail: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    try {
      setResult(await api.testEvidenceSource(source));
    } catch (e) {
      setResult({
        ok: false,
        detail: e instanceof ApiError ? e.message : "The test couldn't run.",
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" onClick={run} disabled={busy}>
        {busy ? "Testing…" : "Test"}
      </Button>
      {result ? (
        <span
          role="status"
          className={
            result.ok
              ? "text-sm text-emerald-700 dark:text-emerald-300"
              : "text-sm text-red-700 dark:text-red-300"
          }
        >
          {result.detail}
        </span>
      ) : null}
    </div>
  );
}

function SourceRow({
  name,
  what,
  badge,
  children,
}: {
  name: string;
  what: string;
  badge: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <li className="space-y-2 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">{name}</p>
          <p className="text-sm text-muted-foreground">{what}</p>
        </div>
        {badge}
      </div>
      {children}
    </li>
  );
}

export default function EvidenceSettingsPage() {
  return (
    <AdminOnly>
      <EvidenceSources />
    </AdminOnly>
  );
}

function EvidenceSources() {
  const { api } = useAuth();
  const setup = useQuery("evidence-sources", () => api.evidenceSources());
  const s = setup.data;

  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">
          Evidence sources
        </h2>
        <p className="text-sm text-muted-foreground">
          Where the evidence for the AI analysis comes from: recent deploys,
          metrics and error log lines. The analysis cites them as E1, E2… so a
          responder can check each claim. Addresses and tokens are set on the
          server (backend/.env); what to look up for each service is in the{" "}
          <Link
            href="/triage/profiles"
            className="underline underline-offset-2"
          >
            system profile
          </Link>
          .
        </p>
      </div>

      {setup.error ? (
        <Alert tone="danger" title="Couldn't load the evidence sources">
          {setup.error}
        </Alert>
      ) : null}
      {!s && !setup.error ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : null}

      {s ? (
        <>
          <Card aria-label="Sources">
            <CardBody>
              <ul className="divide-y">
                <SourceRow
                  name="Deploys"
                  what={`Deploys to the service and the services it depends on, from ${s.deploy_hours} hours before an incident opened. Looked up for every incident.`}
                  badge={
                    <Badge tone={s.deploys.received_7d ? "success" : "neutral"}>
                      {s.deploys.received_7d === null
                        ? "Unknown"
                        : `${s.deploys.received_7d} in the last 7 days`}
                    </Badge>
                  }
                >
                  <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                    <li>
                      From a deploy script or CI: POST /deployments with an API
                      key made for any source (Admin › API keys).
                    </li>
                    <li>
                      From GitHub: a webhook for deployment_status events to
                      POST /deployments/github.{" "}
                      {s.deploys.github_webhook ? (
                        <span className="text-emerald-700 dark:text-emerald-300">
                          The webhook secret is set.
                        </span>
                      ) : (
                        <span>
                          Set GITHUB_WEBHOOK_SECRET in backend/.env first.
                        </span>
                      )}
                    </li>
                  </ul>
                </SourceRow>
                <SourceRow
                  name="Metrics (Prometheus)"
                  what="Each metric an hour before the incident opened, when it opened, and now if it's still open. Only when the AI analysis runs."
                  badge={
                    <Badge tone={MODE[s.metrics.mode].tone}>
                      {MODE[s.metrics.mode].text}
                    </Badge>
                  }
                >
                  {s.metrics.mode === "real" ? (
                    <TestButton source="metrics" />
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      Set PROMETHEUS_URL (and PROMETHEUS_TOKEN if needed) in
                      backend/.env.
                    </p>
                  )}
                </SourceRow>
                <SourceRow
                  name="Logs (Loki)"
                  what="The newest matching lines from 30 minutes before the incident opened. Only when the AI analysis runs. Lines are cleaned like alert text before anyone or any AI sees them."
                  badge={
                    <Badge tone={MODE[s.logs.mode].tone}>
                      {MODE[s.logs.mode].text}
                    </Badge>
                  }
                >
                  {s.logs.mode === "real" ? (
                    <TestButton source="logs" />
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      Set LOKI_URL (and LOKI_TOKEN, LOKI_ORG_ID if needed) in
                      backend/.env.
                    </p>
                  )}
                </SourceRow>
              </ul>
              <p className="mt-4 text-xs text-muted-foreground">
                All sources together get {s.timeout_s} seconds; a slower one is
                skipped and noted on the incident.
              </p>
            </CardBody>
          </Card>

          <Card aria-label="Services">
            <CardHeader
              title="What each service looks up"
              description="From the evidence blocks in the system profile the service map was loaded from"
            />
            <CardBody>
              {s.services.length ? (
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="pb-2 font-medium">Service</th>
                      <th className="pb-2 font-medium">GitHub repo</th>
                      <th className="pb-2 font-medium">Metrics</th>
                      <th className="pb-2 font-medium">Log query</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {s.services.map((svc) => (
                      <tr key={svc.service_id}>
                        <td className="py-2 font-mono text-xs">
                          {svc.service_id}
                        </td>
                        <td className="py-2 font-mono text-xs">
                          {svc.repo ?? "—"}
                        </td>
                        <td className="py-2">
                          {svc.metrics.length ? svc.metrics.join(", ") : "—"}
                        </td>
                        <td className="py-2">{svc.logs ? "Yes" : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No profile has been loaded into the service map yet. Metrics
                  and logs need a query per service, from the profile&apos;s
                  evidence blocks.
                </p>
              )}
            </CardBody>
          </Card>
        </>
      ) : null}
    </div>
  );
}
