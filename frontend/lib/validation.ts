import type { ManualAlertInput, ServiceFactsInput } from "./types";
import { localInputToIso } from "./format";

export type AlertErrors = Partial<Record<"service_id" | "title" | "description" | "url", string>>;

/** At least this much in "Symptoms & context", so triage has something to go on. */
export const MIN_DETAILS = 10;

/** Checks the manual alert form before sending (limits match the backend). */
export function validateAlert(input: ManualAlertInput): AlertErrors {
  const errors: AlertErrors = {};
  const service = input.service_id.trim();
  if (!service) errors.service_id = "Choose the affected service.";
  else if (service.length > 200) errors.service_id = "Service id is too long.";
  const title = input.title.trim();
  if (!title) errors.title = "Describe the problem in a few words.";
  else if (title.length > 300) errors.title = "Keep the summary under 300 characters.";
  const details = (input.description ?? "").trim();
  if (details.length < MIN_DETAILS) errors.description = "Describe what you saw in a few words.";
  else if (details.length > 8000) errors.description = "Keep the details under 8,000 characters.";
  const url = (input.url ?? "").trim();
  if (url) {
    let ok = false;
    try {
      const parsed = new URL(url);
      ok = (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.host && !/\s/.test(url);
    } catch {
      ok = false;
    }
    if (!ok) errors.url = "Use a web address starting with http:// or https://.";
    else if (url.length > 2000) errors.url = "Keep the link under 2,000 characters.";
  }
  return errors;
}

export type FactsErrors = Partial<Record<"purpose" | "known_failure_modes", string>>;

/** One failure mode per line; blank lines and repeats are dropped. */
export function factsFromForm(form: { tier: string; purpose: string; modes: string }): ServiceFactsInput {
  const modes = form.modes
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { tier: form.tier || null, purpose: form.purpose.trim() || null, known_failure_modes: [...new Set(modes)] };
}

/** Limits match ServiceUpdateRequest in backend/routers/services.py. */
export function validateFacts(facts: ServiceFactsInput): FactsErrors {
  const errors: FactsErrors = {};
  if ((facts.purpose ?? "").length > 500) errors.purpose = "Keep the purpose under 500 characters.";
  if (facts.known_failure_modes.length > 20) errors.known_failure_modes = "List at most 20 failure modes.";
  else if (facts.known_failure_modes.some((m) => m.length > 200)) {
    errors.known_failure_modes = "Keep each failure mode under 200 characters.";
  }
  return errors;
}

export type WindowErrors = Partial<Record<"service_id" | "starts_at" | "ends_at" | "reason", string>>;

const MAX_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** Checks the maintenance window form (rules match WindowCreateRequest in
 * backend/routers/maintenance.py). Times are datetime-local values; an empty
 * start means "now". */
export function validateWindow(
  form: { service_id: string; starts_at: string; ends_at: string; reason: string },
  now: Date = new Date(),
): WindowErrors {
  const errors: WindowErrors = {};
  if (!form.service_id.trim()) errors.service_id = "Choose the service.";
  const startIso = localInputToIso(form.starts_at);
  const endIso = localInputToIso(form.ends_at);
  if (form.starts_at && !startIso) errors.starts_at = "Enter a valid start time.";
  const start = startIso ? new Date(startIso) : now;
  if (!endIso) errors.ends_at = "Choose when it ends.";
  else {
    const end = new Date(endIso);
    if (end <= now) errors.ends_at = "The end time has already passed.";
    else if (end <= start) errors.ends_at = "It must end after it starts.";
    else if (end.getTime() - start.getTime() > MAX_WINDOW_MS) errors.ends_at = "A window can last at most 14 days.";
  }
  if (form.reason.length > 500) errors.reason = "Keep the reason under 500 characters.";
  return errors;
}
