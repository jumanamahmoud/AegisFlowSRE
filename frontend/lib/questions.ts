// The wording of the triage questions: field names, limits and differences.
// The shape is fixed by the backend (backend/engine/question_sets.py); only
// the text of each field can change.

import type { QuestionName, QuestionSetSummary, QuestionSpec, WordingChange, WordingSource } from "./types";

export const CATEGORY_IDS = ["infrastructure", "application", "database", "dependency", "security", "unknown"] as const;
export const LEVEL_NAMES = ["Low", "Moderate", "High", "Critical"] as const;
export const MAX_INSTRUCTIONS = 600;
export const MAX_CRITERION = 300;
export const MAX_RATIONALE = 1000;

export interface FieldInfo {
  /** Same names as the backend's differences and validation errors. */
  field: string;
  label: string;
  limit: number;
}

export interface FieldGroup {
  question: QuestionName;
  title: string;
  description: string;
  fields: FieldInfo[];
}

export const FIELD_GROUPS: FieldGroup[] = [
  {
    question: "incident_category",
    title: "Category",
    description: "What kind of problem is it? The six categories are fixed; their descriptions can change.",
    fields: [
      { field: "incident_category.instructions", label: "Question", limit: MAX_INSTRUCTIONS },
      ...CATEGORY_IDS.map((id) => ({
        field: `incident_category.criteria.${id}`,
        label: id[0].toUpperCase() + id.slice(1),
        limit: MAX_CRITERION,
      })),
    ],
  },
  {
    question: "severity",
    title: "Severity",
    description: "How serious is it? Four levels, always Low to Critical.",
    fields: [
      { field: "severity.instructions", label: "Question", limit: MAX_INSTRUCTIONS },
      ...LEVEL_NAMES.map((name, i) => ({ field: `severity.levels[${i}]`, label: name, limit: MAX_CRITERION })),
    ],
  },
  {
    question: "needs_escalation",
    title: "Escalation",
    description: "Does it need people right now?",
    fields: [{ field: "needs_escalation.instructions", label: "Question", limit: MAX_INSTRUCTIONS }],
  },
];

export const ALL_FIELDS: FieldInfo[] = FIELD_GROUPS.flatMap((g) => g.fields);

export function fieldLabel(field: string): string {
  for (const group of FIELD_GROUPS) {
    const found = group.fields.find((f) => f.field === field);
    if (found) return `${group.title}: ${found.label}`;
  }
  return field;
}

/** One text per field. */
export type Wording = Record<string, string>;

export function toWording(spec: QuestionSpec): Wording {
  const out: Wording = {
    "incident_category.instructions": spec.incident_category.instructions,
    "severity.instructions": spec.severity.instructions,
    "needs_escalation.instructions": spec.needs_escalation.instructions,
  };
  for (const id of CATEGORY_IDS) out[`incident_category.criteria.${id}`] = spec.incident_category.criteria[id] ?? "";
  LEVEL_NAMES.forEach((_, i) => {
    out[`severity.levels[${i}]`] = spec.severity.levels[i] ?? "";
  });
  return out;
}

export function toSpec(wording: Wording): QuestionSpec {
  const text = (field: string) => (wording[field] ?? "").trim();
  return {
    incident_category: {
      instructions: text("incident_category.instructions"),
      criteria: Object.fromEntries(CATEGORY_IDS.map((id) => [id, text(`incident_category.criteria.${id}`)])),
    },
    severity: {
      instructions: text("severity.instructions"),
      levels: LEVEL_NAMES.map((_, i) => text(`severity.levels[${i}]`)),
    },
    needs_escalation: { instructions: text("needs_escalation.instructions") },
  };
}

export function wordingChanges(before: Wording, after: Wording): WordingChange[] {
  return ALL_FIELDS.filter(({ field }) => (before[field] ?? "").trim() !== (after[field] ?? "").trim()).map(
    ({ field }) => ({ field, before: before[field] ?? "", after: after[field] ?? "" }),
  );
}

/** Checks that don't need the backend, which checks everything again when saving. */
export function validateWording(wording: Wording): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const { field, limit } of ALL_FIELDS) {
    const value = (wording[field] ?? "").trim();
    if (!value) errors[field] = "Write something here.";
    else if (value.length > limit) errors[field] = `Keep this under ${limit} characters (now ${value.length}).`;
  }
  LEVEL_NAMES.forEach((name, i) => {
    const field = `severity.levels[${i}]`;
    if (!errors[field] && !wording[field].trim().toLowerCase().startsWith(name.toLowerCase())) {
      errors[field] = `Start this level with "${name}".`;
    }
  });
  return errors;
}

/** Splits backend errors ("severity.levels[2]: must ...") into per-field ones and the rest. */
export function splitErrors(errors: string[]): {
  fields: Record<string, string>;
  other: string[];
} {
  const fields: Record<string, string> = {};
  const other: string[] = [];
  for (const error of errors) {
    const info = ALL_FIELDS.find(({ field }) => error.startsWith(`${field}: `));
    if (!info) {
      other.push(error);
      continue;
    }
    const text = error.slice(info.field.length + 2);
    fields[info.field] = fields[info.field] ? `${fields[info.field]}; ${text}` : text;
  }
  return { fields, other };
}

export function versionLabel(version: number): string {
  return version === 0 ? "Built-in (version 0)" : `Version ${version}`;
}

const STALE_AFTER_MS = 15 * 60_000; // same as the backend's CALIBRATION_STALE_AFTER

/** A run that never finished (e.g. the backend restarted) counts as stopped after 15 minutes. */
export function calibrationRunning(set: Pick<QuestionSetSummary, "calibration">, now: Date = new Date()): boolean {
  const cal = set.calibration;
  if (cal?.status !== "running" || !cal.started_at) return false;
  return now.getTime() - new Date(cal.started_at).getTime() < STALE_AFTER_MS;
}

/** Did it pass the gate against the version that is active now? */
/** Whether a version passed its calibration gate. The gate judges it on its own results, so it
 * stays valid whichever version is active (``_activeVersion`` is kept for older callers). */
export function gatePassed(set: Pick<QuestionSetSummary, "calibration">, _activeVersion?: number): boolean {
  void _activeVersion;
  const cal = set.calibration;
  return cal?.status === "completed" && !!cal.gate?.passed;
}

/** The version a new calibration compares with: the newest earlier version of the same system
 * profile (or, without one, the newest earlier one without a profile) that was approved at some
 * point. Null when there is none: then there is nothing to compare with. */
export function comparisonVersion(
  set: Pick<QuestionSetSummary, "version" | "profile_id">,
  versions: Pick<QuestionSetSummary, "version" | "profile_id" | "status">[],
): number | null {
  const earlier = versions
    .filter(
      (v) =>
        v.version > 0 &&
        v.version < set.version &&
        (v.profile_id ?? null) === (set.profile_id ?? null) &&
        ["active", "approved", "retired"].includes(v.status),
    )
    .map((v) => v.version);
  return earlier.length ? Math.max(...earlier) : null;
}

export const ACCURACY_FLOOR = 0.8;

/** How many of ``total`` test alerts must get the right category. */
export function accuracyNeeded(total: number, floor = ACCURACY_FLOOR): number {
  return Math.ceil(floor * total - 1e-9);
}

/** One line on where a version's calibration stands. */
export function calibrationText(v: QuestionSetSummary): string {
  if (v.version === 0) return "Reference version";
  const cal = v.calibration;
  if (!cal?.status) return "Not calibrated";
  if (cal.status === "running") return calibrationRunning(v) ? "Calibrating…" : "Calibration stopped";
  if (cal.status === "failed") return "Calibration failed";
  return cal.gate?.passed ? "Passed the gate" : "Didn't pass the gate";
}

/** How a version came to be, in a few words ("AI draft from the ShopFast profile"). */
export function originText(
  v: Pick<QuestionSetSummary, "version" | "drafted_by_model" | "profile_id" | "profile_name" | "edited_by"> & {
    profile_label?: string | null;
  },
) {
  if (v.version === 0) return "shipped with AegisFlow";
  const how = v.drafted_by_model ? (v.edited_by ? "AI draft, edited by hand" : "AI draft") : "written by hand";
  if (!v.profile_id) return how;
  return `${how} from the ${v.profile_name ?? "system"} profile${v.profile_label ? ` “${v.profile_label}”` : ""}`;
}

/** What one question's origin badge says. */
export function wordingSourceText(source: WordingSource, basedOn: number | null): string {
  switch (source) {
    case "ai":
      return "Written by the AI for this system";
    case "ai_edited":
      return "Written by the AI, edited by hand";
    case "hand":
      return "Written by hand";
    case "rubric":
      return "Standard severity rubric";
    default:
      return `Unchanged from ${basedOn ? `version ${basedOn}` : "the built-in"}`;
  }
}
