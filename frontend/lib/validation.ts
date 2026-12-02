import type { ManualAlertInput, ServiceFactsInput } from "./types";

export type AlertErrors = Partial<Record<"service_id" | "title" | "description", string>>;

/** Checks the manual alert form before sending (limits match the backend). */
export function validateAlert(input: ManualAlertInput): AlertErrors {
  const errors: AlertErrors = {};
  const service = input.service_id.trim();
  if (!service) errors.service_id = "Choose the affected service.";
  else if (service.length > 200) errors.service_id = "Service id is too long.";
  const title = input.title.trim();
  if (!title) errors.title = "Describe the problem in a few words.";
  else if (title.length > 300) errors.title = "Keep the summary under 300 characters.";
  if ((input.description ?? "").length > 8000) errors.description = "Keep the details under 8,000 characters.";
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
