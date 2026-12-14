"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Input, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { dispositionMessage } from "@/lib/format";
import type { IntakeResult, ManualAlertInput } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { type AlertErrors, validateAlert } from "@/lib/validation";

const SEVERITIES = [
  { value: "", label: "Let AegisFlow decide" },
  { value: "critical", label: "Critical" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

type Errors = AlertErrors;

export default function NewTicketPage() {
  const me = useMe();
  if (!hasRole(me, "responder")) {
    return (
      <Alert tone="warning" title="You can't file tickets">
        Your role is <strong>{me.role}</strong>. Filing tickets needs the responder role. Ask an administrator if you
        need it.
      </Alert>
    );
  }
  return <NewTicketForm />;
}

function NewTicketForm() {
  const { api } = useAuth();
  const router = useRouter();
  const services = useQuery("services", () => api.listServices());
  const [form, setForm] = useState<ManualAlertInput>({ service_id: "", title: "", description: "", severity: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<IntakeResult | null>(null);

  const set = (field: keyof ManualAlertInput) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [field]: e.target.value }));

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    const found = validateAlert(form);
    setErrors(found);
    if (Object.keys(found).length) return;
    setSubmitting(true);
    setProblem(null);
    setResult(null);
    try {
      const res = await api.submitAlert(form);
      if (res.incident_id) {
        router.push(`/incidents/${res.incident_id}?from=ticket&d=${res.disposition}`);
        return;
      }
      setResult(res);
      setSubmitting(false);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.detail : "Something went wrong. Please try again.");
      setSubmitting(false);
    }
  }

  // If the service map can't be read, let people type the service id instead.
  const serviceOptions = services.data?.filter((s) => !s.retired_at) ?? [];
  const typeService = !!services.error || (!services.loading && serviceOptions.length === 0);

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <Link
        href="/alerts?type=ticket"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Alerts &amp; tickets
      </Link>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">File a ticket</h1>
        <p className="text-sm text-muted-foreground">
          For problems a person noticed that no monitoring tool caught, such as a customer report. AegisFlow treats a
          ticket like an alert: it opens an incident and is triaged, repeats join the open incident, and maintenance
          windows are respected.
        </p>
      </div>

      {problem ? <Alert tone="danger" title="The ticket wasn't filed">{problem}</Alert> : null}
      {result ? (
        <Alert tone="info" title="Ticket recorded">
          {dispositionMessage(result.disposition, result.service_id, "ticket")}{" "}
          <Link href="/alerts?type=ticket" className="font-medium underline">
            All tickets
          </Link>
        </Alert>
      ) : null}

      <Card>
        <CardHeader title="What's wrong?" />
        <CardBody>
          <form onSubmit={onSubmit} className="space-y-4" noValidate>
            <Field
              label="Affected service"
              htmlFor="service_id"
              error={errors.service_id}
              hint={
                typeService
                  ? services.error
                    ? "The service map can't be reached, so type the service id (for example payment-service)."
                    : "No services are in the service map yet, so type the service id."
                  : undefined
              }
            >
              {typeService ? (
                <Input
                  id="service_id"
                  value={form.service_id}
                  onChange={set("service_id")}
                  placeholder="payment-service"
                  aria-invalid={!!errors.service_id}
                />
              ) : (
                <Select
                  id="service_id"
                  value={form.service_id}
                  onChange={set("service_id")}
                  disabled={services.loading}
                  aria-invalid={!!errors.service_id}
                >
                  <option value="">{services.loading ? "Loading services…" : "Choose a service"}</option>
                  {serviceOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name && s.name !== s.id ? `${s.name} (${s.id})` : s.id}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Summary" htmlFor="title" error={errors.title}>
              <Input
                id="title"
                value={form.title}
                onChange={set("title")}
                placeholder="Card payments failing at checkout"
                maxLength={300}
                aria-invalid={!!errors.title}
              />
            </Field>
            <Field
              label="Details"
              htmlFor="description"
              error={errors.description}
              hint="Optional. What you saw, since when, error messages. Don't paste passwords or personal data."
            >
              <Textarea
                id="description"
                value={form.description}
                onChange={set("description")}
                maxLength={8000}
                aria-invalid={!!errors.description}
              />
            </Field>
            <Field label="How serious is it?" htmlFor="severity" hint="Your estimate. The triage makes its own rating too.">
              <Select id="severity" value={form.severity ?? ""} onChange={set("severity")}>
                {SEVERITIES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="submit" size="lg" disabled={submitting}>
                {submitting ? "Filing…" : "File ticket"}
              </Button>
            </div>
          </form>
        </CardBody>
      </Card>
    </div>
  );
}
