"use client";

import { ArrowLeft, CircleCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Alert, Field, Input, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import { dispositionMessage, incidentRef } from "@/lib/format";
import type { IntakeResult, ManualAlertInput } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { type AlertErrors, validateAlert } from "@/lib/validation";

/** The fixed severity rubric, as the reporter sees it. */
const SEVERITIES = [
  { value: "", label: "Not sure: let triage decide" },
  { value: "critical", label: "Critical: complete outage or data loss risk (pages on-call)" },
  { value: "high", label: "High: major feature degraded or customer-facing errors" },
  { value: "moderate", label: "Moderate: partial impact with a workaround available" },
  { value: "low", label: "Low: minor issue, no immediate user impact" },
];

const EMPTY: ManualAlertInput = { service_id: "", title: "", description: "", severity: "", url: "" };

type Filed = { result: IntakeResult; ref: string | null };

export default function NewTicketPage() {
  const me = useMe();
  if (!worksIncidents(me)) {
    return (
      <Alert tone="warning" title="You can't file tickets">
        Your role is <strong>{me.role}</strong>. Tickets are filed and worked on by responders. Ask an administrator
        if you need the responder role.
      </Alert>
    );
  }
  return <NewTicketForm />;
}

function NewTicketForm() {
  const { api } = useAuth();
  const services = useQuery("services", () => api.listServices());
  const [form, setForm] = useState<ManualAlertInput>(EMPTY);
  const [errors, setErrors] = useState<AlertErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [filed, setFiled] = useState<Filed | null>(null);
  // The outcome shows above the form: bring it into view once it's there.
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (filed || problem) outcome.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [filed, problem]);

  const set =
    (field: keyof ManualAlertInput) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
      setForm((f) => ({ ...f, [field]: e.target.value }));

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    const found = validateAlert(form);
    setErrors(found);
    if (Object.keys(found).length) return;
    setSubmitting(true);
    setProblem(null);
    setFiled(null);
    try {
      const result = await api.submitAlert(form);
      let ref: string | null = null;
      if (result.incident_id) {
        try {
          ref = incidentRef(await api.getIncident(result.incident_id));
        } catch {
          ref = null; // the banner still links to it
        }
      }
      setFiled({ result, ref });
      setForm(EMPTY);
      setErrors({});
    } catch (err) {
      setProblem(err instanceof ApiError ? err.detail : "Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  // If the service map can't be read, let people type the service id instead.
  const serviceOptions = services.data?.filter((s) => !s.retired_at) ?? [];
  const typeService = !!services.error || (!services.loading && serviceOptions.length === 0);

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6">
      <Link
        href="/alerts?type=ticket"
        className="inline-flex items-center gap-1 self-start text-sm font-semibold text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Back to Alerts &amp; tickets
      </Link>
      <div>
        <h1 className="text-3xl font-bold tracking-tight">File a ticket</h1>
        <p className="mt-1 text-sm text-pretty text-muted-foreground">
          Report a problem by hand, such as a customer report no monitoring tool caught. Tickets are stored alongside
          monitoring alerts, marked as coming from a person, and triaged by Jev. Repeats join the open incident, and
          maintenance windows are respected.
        </p>
      </div>

      <div ref={outcome} className="scroll-mt-24 empty:hidden">
        {problem ? (
          <Alert tone="danger" title="The ticket wasn't filed">
            {problem}
          </Alert>
        ) : null}
        {filed ? <FiledBanner filed={filed} /> : null}
      </div>

      <form
        onSubmit={onSubmit}
        noValidate
        aria-label="File a ticket"
        className="flex flex-col gap-5 rounded-xl border bg-card p-6 shadow-xs sm:p-8"
      >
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
              className="font-mono"
              aria-invalid={!!errors.service_id}
            />
          ) : (
            <Select
              id="service_id"
              value={form.service_id}
              onChange={set("service_id")}
              disabled={services.loading}
              className="font-mono"
              aria-invalid={!!errors.service_id}
            >
              <option value="">{services.loading ? "Loading services…" : "Choose a service"}</option>
              {serviceOptions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id}
                  {s.tier ? ` (${s.tier.toLowerCase()} tier)` : ""}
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
            placeholder="e.g. Card payments failing at checkout for EU customers"
            maxLength={300}
            aria-invalid={!!errors.title}
          />
        </Field>
        <Field
          label="Symptoms & context"
          htmlFor="description"
          error={errors.description}
          hint="Passwords and personal data are scrubbed before AI analysis, but don't paste them anyway."
        >
          <Textarea
            id="description"
            rows={4}
            value={form.description}
            onChange={set("description")}
            placeholder="What you observed, affected customers or regions, since when, and any recent changes…"
            maxLength={8000}
            aria-invalid={!!errors.description}
          />
        </Field>
        <Field
          label="Reported severity (fixed rubric)"
          htmlFor="severity"
          hint="Your estimate. Triage makes its own rating too."
        >
          <Select id="severity" value={form.severity ?? ""} onChange={set("severity")}>
            {SEVERITIES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Dashboard or runbook link (optional)" htmlFor="url" error={errors.url}>
          <Input
            id="url"
            type="url"
            inputMode="url"
            value={form.url ?? ""}
            onChange={set("url")}
            placeholder="https://grafana.example.com/d/payments"
            className="font-mono"
            maxLength={2000}
            aria-invalid={!!errors.url}
          />
        </Field>
        <div className="flex items-center justify-end gap-2 border-t pt-4">
          <Link href="/alerts?type=ticket" className={buttonVariants({ variant: "outline", size: "lg" })}>
            Cancel
          </Link>
          <Button type="submit" size="lg" disabled={submitting}>
            {submitting ? "Submitting…" : "Submit ticket"}
          </Button>
        </div>
      </form>
    </div>
  );
}

function FiledBanner({ filed: { result, ref } }: { filed: Filed }) {
  const incident = result.incident_id ? `/incidents/${result.incident_id}` : null;
  if (result.disposition === "created" && incident) {
    return (
      <div
        role="status"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-50 px-4 py-3 text-emerald-900 ring-1 ring-emerald-200 ring-inset dark:bg-emerald-950/60 dark:text-emerald-100 dark:ring-emerald-800"
      >
        <span className="flex items-center gap-2 text-sm font-semibold">
          <CircleCheck className="size-5 shrink-0" aria-hidden />
          <span>
            Ticket filed:{" "}
            <Link href={incident} className="underline underline-offset-4">
              {ref ?? "an incident"}
            </Link>{" "}
            opened{result.analysis_queued ? " and queued for triage" : ""}.
          </span>
        </span>
        <Link href="/alerts" className="text-sm font-semibold underline underline-offset-4">
          View queue
        </Link>
      </div>
    );
  }
  return (
    <Alert tone="info" title="Ticket recorded">
      {dispositionMessage(result.disposition, result.service_id, "ticket")}{" "}
      {incident ? (
        <Link href={incident} className="font-medium underline">
          Open {ref ?? "the incident"}
        </Link>
      ) : (
        <Link href="/alerts?type=ticket" className="font-medium underline">
          All tickets
        </Link>
      )}
    </Alert>
  );
}
