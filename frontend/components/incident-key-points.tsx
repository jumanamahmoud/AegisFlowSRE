// The key points on an incident's Overview: one from each of the other tabs,
// each opening the tab with the details.

import { changedMetrics, lastDeployBefore, metricChange, metricValue, whenText } from "@/components/evidence";
import { ACTION_STATUS, actionHeadline } from "@/components/incident-actions";
import { KeyTile } from "@/components/key-tile";
import { Badge } from "@/components/ui/badge";
import type { Incident, IncidentActions, IncidentEvidence, IncidentKnowledge } from "@/lib/types";

export function IncidentKeyPoints({
  incident,
  evidence,
  knowledge,
  actions,
}: {
  incident: Incident;
  /** What the AI analysis saw, or the newest gathering; null when there is none. */
  evidence: IncidentEvidence | null | undefined;
  knowledge: IncidentKnowledge | undefined;
  actions: IncidentActions | undefined;
}) {
  const items = evidence?.items ?? [];
  const status = (name: string) => evidence?.sources.find((s) => s.source === name)?.status;
  const loading = evidence === undefined ? "Loading…" : null;
  const deploy = lastDeployBefore(items, incident.created_at);
  const metric = changedMetrics(items)[0];
  const measured = items.some((i) => i.kind === "metric");
  const best = knowledge?.runbooks[0];
  const checks = best?.checks && !best.checks.outdated ? best.checks : null;
  const latest = actions?.requests.find((r) => !["expired", "cancelled"].includes(r.status));

  return (
    <section aria-label="Key points" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <KeyTile
        label="Last deploy"
        href="#evidence"
        long
        value={
          deploy
            ? deploy.title.replace(/ deployed$/, "")
            : (loading ?? (status("deploys") === "none" ? "None recently" : status("deploys") === "ok" ? "None before it" : "Unknown"))
        }
        note={
          deploy
            ? whenText(deploy.data.minutes_before)
            : loading
              ? null
              : status("deploys") === "ok"
                ? "Only after it opened"
                : status("deploys") === "none"
                  ? "Nothing was deployed shortly before"
                  : "No deploys to look at"
        }
      />
      <KeyTile
        label="Biggest change"
        href="#evidence"
        long
        tone={metric && metricChange(metric)! > 1 ? "danger" : undefined}
        value={
          metric
            ? `${metric.data.name}: ${metricValue(metric.data.now ?? metric.data.at_open, metric.data.unit)}`
            : (loading ?? (measured ? "Nothing unusual" : "Unknown"))
        }
        note={
          metric
            ? `${metric.data.now == null ? "When it opened" : "When last gathered"}. An hour before it opened: ${metricValue(metric.data.before, metric.data.unit)}`
            : loading
              ? null
              : measured
                ? "Metrics are about the same as an hour before"
                : "No metrics to look at"
        }
      />
      <KeyTile
        label="Best runbook"
        href="#runbooks"
        long
        value={best ? best.runbook.title : knowledge ? "None fits" : "Loading…"}
        note={
          best
            ? `${best.runbook.ref} · ${
                checks?.verdict === "confirmed"
                  ? "its checks say this is the problem"
                  : checks?.verdict === "against"
                    ? "its checks say this isn't the problem"
                    : best.runbook.checks.length
                      ? checks
                        ? "its checks don't settle it"
                        : "its checks haven't run"
                      : "has no checks"
              }`
            : knowledge?.past.length
              ? `${knowledge.past.length} similar past ${knowledge.past.length === 1 ? "incident" : "incidents"}`
              : null
        }
      />
      <KeyTile
        label="Latest action"
        href="#remediation"
        long
        value={latest ? actionHeadline(latest) : actions ? "None yet" : "Loading…"}
        note={
          latest ? (
            <Badge tone={ACTION_STATUS[latest.status].tone}>{ACTION_STATUS[latest.status].text}</Badge>
          ) : actions?.actions.length ? (
            `${actions.actions.length} available`
          ) : actions ? (
            "None set up for these services"
          ) : null
        }
      />
    </section>
  );
}
