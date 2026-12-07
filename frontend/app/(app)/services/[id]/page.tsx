"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";

import { ServiceFacts } from "@/components/service-facts";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { humanize } from "@/lib/format";
import type { ServiceDetail } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { type FactsErrors, factsFromForm, validateFacts } from "@/lib/validation";

const TIERS = ["critical", "standard", "low"];

export default function ServicePage() {
  const params = useParams<{ id: string }>();
  // Next.js leaves dynamic route values percent-encoded on the client.
  const id = decodeURIComponent(params.id);
  const { api } = useAuth();
  const me = useMe();
  const service = useQuery(`service:${id}`, () => api.getService(id));
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const data = service.data;
  const canEdit = hasRole(me, "admin") && !!data && !data.retired_at;

  return (
    <div className="max-w-3xl space-y-5">
      <Link href="/services" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden />
        All services
      </Link>

      {service.error && !data ? (
        <Alert tone="danger" title="Couldn't load this service">
          {service.error}
        </Alert>
      ) : !data ? (
        <p className="py-10 text-center text-sm text-muted-foreground" role="status">
          Loading service…
        </p>
      ) : (
        <>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{data.name}</h1>
            <p className="font-mono text-sm text-muted-foreground">{data.id}</p>
          </div>
          {data.retired_at ? <Alert tone="warning">This service is retired, so it can&apos;t be changed.</Alert> : null}
          {saved ? <Alert tone="success">Saved. Triage uses the new facts from the next alert.</Alert> : null}
          <Card>
            <CardHeader
              title="Facts"
              description="Sent to triage with every alert for this service"
              action={
                canEdit && !editing ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSaved(false);
                      setEditing(true);
                    }}
                  >
                    Edit
                  </Button>
                ) : undefined
              }
            />
            <CardBody>
              {editing && canEdit ? (
                <FactsForm
                  service={data}
                  onCancel={() => setEditing(false)}
                  onSaved={async () => {
                    await service.refresh();
                    setEditing(false);
                    setSaved(true);
                  }}
                />
              ) : (
                <ServiceFacts service={data} />
              )}
            </CardBody>
          </Card>
          {data.dependents.length ? (
            <Card>
              <CardHeader title="Used by" description="Services that depend on this one" />
              <CardBody>
                <ul className="space-y-0.5 text-sm">
                  {data.dependents.map((d) => (
                    <li key={d.id}>
                      <Link href={`/services/${encodeURIComponent(d.id)}`} className="underline-offset-4 hover:underline">
                        {d.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          ) : null}
        </>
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
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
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
