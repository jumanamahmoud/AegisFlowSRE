"use client";

import { ExternalLink, History } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { TierBadge } from "@/components/service-facts";
import { Button } from "@/components/ui/button";
import { Alert, Field, Input, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe, writesRunbooks } from "@/lib/auth";
import { formatDateTime, humanize } from "@/lib/format";
import type { ServiceDetail, ServiceLink } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { type FactsErrors, factsFromForm, validateFacts } from "@/lib/validation";

const TIERS = ["critical", "standard", "low"];

const label = "text-xs font-semibold tracking-wide text-muted-foreground uppercase";

function linkText(d: ServiceLink) {
  return `${d.name}${d.protocol ? ` (${d.protocol})` : ""}`;
}

/** The end of a chosen day in the browser's time zone, as an ISO time. */
function endOfDay(day: string): string {
  return new Date(`${day}T23:59:59`).toISOString();
}

/**
 * One service's facts as triage is told them, its dependencies and blast
 * radius, and (for administrators) editing. Used beside the service list and
 * on the service's own page.
 */
export function ServicePanel({ serviceId, standalone = false }: { serviceId: string; standalone?: boolean }) {
  const { api } = useAuth();
  const me = useMe();
  const service = useQuery(`service:${serviceId}`, () => api.getService(serviceId));
  const [editing, setEditing] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const data = service.data;
  const canEdit = hasRole(me, "admin") && !!data && !data.retired_at;
  const isEditing = editing === serviceId;

  if (service.error && !data) {
    return (
      <Alert tone="danger" title="Couldn't load this service">
        {service.error}
      </Alert>
    );
  }
  if (!data) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground" role="status">
        Loading service…
      </p>
    );
  }

  const Title = standalone ? "h1" : "h2";
  return (
    <article
      aria-label={`${data.name} facts`}
      className="flex flex-col gap-4 rounded-xl border bg-card p-6 text-card-foreground shadow-xs"
    >
      <header className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className={label}>Service facts (sent to triage)</p>
          <Title className={standalone ? "text-3xl font-bold tracking-tight" : "text-lg font-semibold tracking-tight"}>
            {data.name}
          </Title>
          <p className="font-mono text-xs text-muted-foreground">{data.id}</p>
        </div>
        {data.tier ? <TierBadge tier={data.tier} suffix=" tier" /> : null}
      </header>

      {data.retired_at ? <Alert tone="warning">This service is retired, so it can&apos;t be changed.</Alert> : null}
      {saved === serviceId && !isEditing ? (
        <Alert tone="success">Saved. Triage uses the new facts from the next alert.</Alert>
      ) : null}

      {isEditing && canEdit ? (
        <FactsForm
          service={data}
          onCancel={() => setEditing(null)}
          onSaved={async () => {
            await service.refresh();
            setEditing(null);
            setSaved(serviceId);
          }}
        />
      ) : (
        <>
          <div>
            <h3 className="mb-1 text-sm font-semibold">Purpose</h3>
            {data.purpose ? (
              <p className="text-sm text-pretty text-muted-foreground">{data.purpose}</p>
            ) : (
              <p className="text-sm text-muted-foreground">Not set</p>
            )}
          </div>
          <div>
            <h3 className="mb-1 text-sm font-semibold">Known failure modes</h3>
            {data.known_failure_modes?.length ? (
              <FailureModes serviceId={data.id} failures={data.known_failure_modes} />
            ) : (
              <p className="text-sm text-muted-foreground">None recorded</p>
            )}
          </div>
          <div className="grid grid-cols-2 gap-4 border-t pt-3">
            <div>
              <h3 className={`${label} mb-1`}>Depends on</h3>
              <MonoList items={data.dependencies.map(linkText)} empty="Nothing" />
            </div>
            <div>
              <h3 className={`${label} mb-1`}>Blast radius</h3>
              <MonoList
                items={data.blast_radius.map((b) => `${b.name ?? b.id}${b.hops > 1 ? ` (${b.hops} hops)` : ""}`)}
                empty="Nothing depends on it"
              />
            </div>
          </div>
          <DependencyHistory serviceId={serviceId} />
        </>
      )}

      {!isEditing && (canEdit || !standalone) ? (
        <footer className="flex flex-wrap items-center gap-2 border-t pt-3">
          {canEdit ? (
            <Button
              onClick={() => {
                setSaved(null);
                setEditing(serviceId);
              }}
            >
              Edit service facts
            </Button>
          ) : null}
          {!standalone ? (
            <Link
              href={`/services/${encodeURIComponent(serviceId)}`}
              className="inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Open full page
              <ExternalLink className="size-3.5" aria-hidden />
            </Link>
          ) : null}
        </footer>
      ) : null}
    </article>
  );
}

/** The known failures, each with the runbooks that cover it. */
function FailureModes({ serviceId, failures }: { serviceId: string; failures: string[] }) {
  const { api } = useAuth();
  const canWrite = writesRunbooks(useMe());
  const runbooks = useQuery("runbooks:false", () => api.listRunbooks());
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {failures.map((m) => {
        const covering = (runbooks.data ?? []).filter((r) =>
          r.failures.some((f) => f.service_id === serviceId && f.failure === m),
        );
        return (
          <li key={m} className="rounded-md bg-muted/60 px-2.5 py-2 break-words">
            {m}
            {/* Until the runbooks load, or if they can't, nothing is claimed. */}
            {runbooks.data ? (
              <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                {covering.length ? (
                  covering.map((r) => (
                    <Link key={r.id} href={`/runbooks/${r.id}`} className="underline underline-offset-4">
                      {r.ref} {r.title}
                    </Link>
                  ))
                ) : (
                  <>
                    <span className="text-amber-700 dark:text-amber-300">No runbook yet</span>
                    {canWrite ? (
                      <Link
                        href={`/runbooks/new?${new URLSearchParams({ service: serviceId, failure: m })}`}
                        className="underline underline-offset-4"
                      >
                        Write one
                      </Link>
                    ) : null}
                  </>
                )}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function MonoList({ items, empty }: { items: string[]; empty: string }) {
  if (!items.length) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="flex flex-col gap-1 font-mono text-xs break-words">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

/** The service's dependencies as they were on an earlier day (FR-29 history). */
function DependencyHistory({ serviceId }: { serviceId: string }) {
  const { api } = useAuth();
  const [day, setDay] = useState("");
  const at = day ? endOfDay(day) : "";
  const links = useQuery(`service-deps:${serviceId}:${at}`, () => api.serviceDependencies(serviceId, at), {
    enabled: !!at,
  });
  const today = new Date().toLocaleDateString("en-CA");

  return (
    <div className="space-y-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <History className="size-4 text-muted-foreground" aria-hidden />
        <label htmlFor={`as-of-${serviceId}`} className="text-sm font-semibold">
          Dependencies as of
        </label>
        <Input
          id={`as-of-${serviceId}`}
          type="date"
          max={today}
          value={day}
          onChange={(e) => setDay(e.target.value)}
          className="w-auto font-mono text-xs"
        />
        {day ? (
          <Button size="sm" variant="ghost" onClick={() => setDay("")}>
            Back to now
          </Button>
        ) : null}
      </div>
      {!day ? (
        <p className="text-xs text-muted-foreground">Pick a day to see the links this service had then.</p>
      ) : links.error ? (
        <p className="text-sm text-destructive">{links.error}</p>
      ) : !links.data ? (
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      ) : links.data.length ? (
        <ul className="divide-y text-sm" aria-label="Dependencies on that day">
          {links.data.map((d) => (
            <li key={`${d.kind}:${d.id}:${d.valid_from}`} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
              <span className="font-mono text-xs">{linkText(d)}</span>
              <span className="text-xs text-muted-foreground">
                since {formatDateTime(d.valid_from)}
                {d.valid_to ? `, ended ${formatDateTime(d.valid_to)}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No dependencies on that day.</p>
      )}
    </div>
  );
}

function FactsForm({
  service,
  onCancel,
  onSaved,
}: {
  service: ServiceDetail;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const { api } = useAuth();
  const [tier, setTier] = useState(service.tier ?? "");
  const [purpose, setPurpose] = useState(service.purpose ?? "");
  const [modes, setModes] = useState((service.known_failure_modes ?? []).join("\n"));
  const [errors, setErrors] = useState<FactsErrors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // A tier that isn't one of the usual three stays selectable.
  const tiers = service.tier && !TIERS.includes(service.tier) ? [service.tier, ...TIERS] : TIERS;

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    const facts = factsFromForm({ tier, purpose, modes });
    const found = validateFacts(facts);
    setErrors(found);
    if (Object.keys(found).length) return;
    setSaving(true);
    setProblem(null);
    try {
      await api.updateService(service.id, facts);
      await onSaved();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.detail : "Something went wrong. Please try again.");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate aria-label="Edit service facts">
      {problem ? (
        <Alert tone="danger" title="Not saved">
          {problem}
        </Alert>
      ) : null}
      <Field label="Tier" htmlFor="tier">
        <Select id="tier" value={tier} onChange={(e) => setTier(e.target.value)} disabled={saving}>
          <option value="">Not set</option>
          {tiers.map((t) => (
            <option key={t} value={t}>
              {humanize(t)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Purpose" htmlFor="purpose" error={errors.purpose} hint="One sentence: what it does for customers.">
        <Textarea
          id="purpose"
          className="min-h-20"
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
          disabled={saving}
          aria-invalid={!!errors.purpose}
        />
      </Field>
      <Field
        label="Known failure modes"
        htmlFor="modes"
        error={errors.known_failure_modes}
        hint="One per line, up to 20. Don't include passwords or personal data."
      >
        <Textarea
          id="modes"
          value={modes}
          onChange={(e) => setModes(e.target.value)}
          disabled={saving}
          aria-invalid={!!errors.known_failure_modes}
        />
      </Field>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving}>
          {saving ? "Saving…" : "Save facts"}
        </Button>
      </div>
    </form>
  );
}
