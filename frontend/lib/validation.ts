import type { ManualAlertInput } from "./types";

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
