import { incidentTitle, STATUS_LABELS } from "./format";
import type { Report } from "./types";

/** Quoted; and text that a spreadsheet would run as a formula stays text (titles come from outside). */
function cell(value: string | number | boolean | null): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return String(value);
  const safe = /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

const minutes = (seconds: number | null) => (seconds === null ? null : Math.round(seconds / 6) / 10);

/** Every incident of the report, one per row, for a spreadsheet. Dates are in UTC. */
export function reportCsv(report: Report): string {
  const head = [
    "Incident", "Title", "Service", "Severity", "Category", "Status", "Opened (UTC)", "Picked up (UTC)",
    "Minutes to pick up", "Fixed (UTC)", "Minutes to fix", "Paged", "Escalated", "Left out of the report",
  ];
  const day = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(0, 19).replace("T", " ") : null);
  const rows = report.incidents.map((i) => [
    i.ref, incidentTitle(i), i.service_id, i.severity, i.category, STATUS_LABELS[i.status], day(i.opened_at), day(i.picked_up_at),
    minutes(i.pick_up_seconds), day(i.fixed_at), minutes(i.fix_seconds), i.paged, i.escalated, i.left_out,
  ]);
  // The mark at the start tells Excel it is UTF-8.
  return "\ufeff" + [head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
