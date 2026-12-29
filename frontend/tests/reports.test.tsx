import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { AuditEvent, Incident, Me, Report, ReportIncident, ReportSummary, ReportTimes } from "@/lib/types";

const auth = vi.hoisted(() => ({ state: { status: "signed_in" } as Record<string, unknown>, api: {} as Record<string, ReturnType<typeof vi.fn>> }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import ReportsPage from "@/app/(app)/reports/page";
import { ColumnChart } from "@/components/column-chart";
import { pickedUpAt } from "@/components/postmortem";
import { IncidentInReports } from "@/components/report-leave-out";
import { secondsText } from "@/lib/format";
import { setPreferences } from "@/lib/preferences";
import { reportCsv } from "@/lib/report-csv";

const me = (role: string) => ({ user_id: "u1", email: "sam@example.com", role }) as Me;
const times = (median: number | null, count = median === null ? 0 : 3): ReportTimes => ({
  count, median_seconds: median, slowest_seconds: median === null ? null : 7200,
  slowest_id: median === null ? null : "i1", slowest_ref: median === null ? null : "INC-1",
});
const totals = (o: Partial<ReportSummary> = {}): ReportSummary => ({
  opened: 5, pick_up: times(120), fix: times(2400), not_picked_up: 1, not_fixed: 1, paged: 4, escalated: 1,
  triaged: 5, ai_ran: 4, corrected: 2, rated_low: 1, rated_low_without_ai: 1, ...o,
});
const none = totals({ opened: 0, pick_up: times(null), fix: times(null), not_picked_up: 0, not_fixed: 0, paged: 0, escalated: 0 });
const row = (o: Partial<ReportIncident> = {}): ReportIncident => ({
  id: "i1", ref: "INC-1", alert: "Payments failing", service_id: "payment-service", severity: "High", category: "database",
  status: "resolved", opened_at: "2026-12-08T09:00:00Z", picked_up_at: "2026-12-08T09:02:00Z", pick_up_seconds: 120,
  fixed_at: "2026-12-08T09:40:00Z", fix_seconds: 2400, paged: true, escalated: true, left_out: false, ...o,
});
const report = (o: Partial<Report> = {}): Report => ({
  from: "2026-11-30", to: "2026-12-13", days: 14, time_zone: "UTC", left_out: 0, totals: totals(), before: none, by: "week",
  buckets: [
    { from: "2026-11-30", to: "2026-12-06", opened: 0, pick_up: times(null), fix: times(null) },
    { from: "2026-12-07", to: "2026-12-13", opened: 5, pick_up: times(120), fix: times(2400) },
  ],
  services: [{ name: "payment-service", ...totals() }], severities: [{ name: "High", ...totals({ paged: 0 }) }],
  incidents: [row(), row({ id: "i2", ref: "INC-2", status: "open", pick_up_seconds: null, fix_seconds: null, paged: false, escalated: false })],
  ...o,
});

beforeEach(() => {
  vi.clearAllMocks();
  auth.state.me = me("responder");
  setPreferences({ timeZone: "Asia/Riyadh" });
  auth.api = { report: vi.fn(async () => report()), leaveOutOfReports: vi.fn(async () => ({ left_out: true })) };
});

const tile = (name: string) => screen.getByRole("group", { name });

describe("The Reports page", () => {
  it("shows the last 30 days in the reader's time zone, with the days before", async () => {
    render(<ReportsPage />);
    expect(await screen.findByText(/Incidents opened 30 Nov – 13 Dec 2026, compared with the 14 days before/)).toBeInTheDocument();
    expect(auth.api.report).toHaveBeenCalledWith({ days: 30 }, "Asia/Riyadh");
    expect(tile("Time to pick up")).toHaveTextContent("2 minMedian of 3 incidents. Slowest: 2 h (INC-1)None in the 14 days before");
    expect(within(tile("Time to pick up")).getByRole("link", { name: "INC-1" })).toHaveAttribute("href", "/incidents/i1");
    expect(tile("Escalated")).toHaveTextContent("1 of 4");
    expect(screen.getByText(/1 incident not picked up yet, and 1 incident picked up but not fixed yet/)).toBeInTheDocument();
    const triage = screen.getByRole("region", { name: "Triage and AI" });
    expect(triage).toHaveTextContent("4 of 5 (80%)");
    expect(triage).toHaveTextContent("1 of them went without an AI analysis");
    expect(within(screen.getByRole("region", { name: "By severity" })).getByRole("row", { name: "High 5 2 min 40 min –" })).toBeInTheDocument();
  });

  it("changes the period, and asks nothing until both days are chosen", async () => {
    render(<ReportsPage />);
    await screen.findByText(/Incidents opened/, { selector: "p.text-sm" });
    await userEvent.selectOptions(screen.getByLabelText("Period"), "Last 7 days");
    await waitFor(() => expect(auth.api.report).toHaveBeenLastCalledWith({ days: 7 }, "Asia/Riyadh"));
    const asked = auth.api.report.mock.calls.length;
    await userEvent.selectOptions(screen.getByLabelText("Period"), "Choose dates");
    expect(await screen.findByText("Choose the first day.")).toBeInTheDocument();
    expect(auth.api.report).toHaveBeenCalledTimes(asked);
    fireEvent.change(screen.getByLabelText("Last day"), { target: { value: "2026-12-13" } });
    fireEvent.change(screen.getByLabelText("First day"), { target: { value: "2026-12-01" } });
    await waitFor(() => expect(auth.api.report).toHaveBeenLastCalledWith({ from: "2026-12-01", to: "2026-12-13" }, "Asia/Riyadh"));
  });

  it("lets a responder leave an incident out, and count it again", async () => {
    auth.api.report.mockResolvedValueOnce(report());
    auth.api.report.mockResolvedValue(report({ left_out: 1, incidents: [row({ left_out: true })] }));
    render(<ReportsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Leave out: INC-1" }));
    expect(auth.api.leaveOutOfReports).toHaveBeenCalledWith("i1", true);
    expect(await screen.findByText(/1 incident left out/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Count it again: INC-1" }));
    expect(auth.api.leaveOutOfReports).toHaveBeenLastCalledWith("i1", false);
  });

  it("says what is missing when the database isn't ready for it", async () => {
    auth.api.leaveOutOfReports.mockRejectedValue(new ApiError(503, "apply the migration"));
    render(<ReportsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Leave out: INC-1" }));
    expect(await screen.findByRole("alert", { name: "" })).toBeInTheDocument();
    expect(screen.getByText("apply the migration")).toBeInTheDocument();
  });

  it.each(["viewer", "admin"])("a %s reads it and changes nothing", async (role) => {
    auth.state.me = me(role);
    render(<ReportsPage />);
    await screen.findByRole("region", { name: "Incidents in this report" });
    expect(screen.queryByRole("button", { name: /Leave out/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeEnabled();
  });

  it("has no numbers to show without incidents", async () => {
    auth.api.report.mockResolvedValue(report({ totals: none, incidents: [], services: [], severities: [] }));
    render(<ReportsPage />);
    expect(await screen.findByText("No incidents were opened in these days.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeDisabled();
  });

  it("shows why it couldn't be loaded", async () => {
    auth.api.report.mockRejectedValue(new ApiError(422, "Choose fewer days"));
    render(<ReportsPage />);
    expect(await screen.findByText("Choose fewer days")).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("shows 20 incidents first", async () => {
    auth.api.report.mockResolvedValue(report({ incidents: Array.from({ length: 25 }, (_, n) => row({ id: `i${n}`, ref: `INC-${n}` })) }));
    render(<ReportsPage />);
    const list = within(await screen.findByRole("region", { name: "Incidents in this report" }));
    expect(list.getAllByRole("row")).toHaveLength(21);
    await userEvent.click(list.getByRole("button", { name: "Show all 25" }));
    expect(list.getAllByRole("row")).toHaveLength(26);
  });
});

it("the columns can be read with the arrow keys, and an empty week isn't a zero", async () => {
  render(<ColumnChart name="Time to fix" format={secondsText} columns={[{ label: "Week 1", value: null, note: "0 incidents" }, { label: "Week 2", value: 90, note: "2 incidents" }]} />);
  screen.getByRole("img", { name: "Time to fix, Week 1 to Week 2: highest 2 min" }).focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByRole("status")).toHaveTextContent("None Week 1 · 0 incidents");
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByRole("status")).toHaveTextContent("2 min Week 2 · 2 incidents");
});

it("the spreadsheet has every incident and runs nothing that came from an alert", () => {
  const csv = reportCsv(report({ incidents: [row({ alert: '=HYPERLINK("http://bad")', left_out: true }), row({ alert: 'Say "hi", now', fix_seconds: null, fixed_at: null })] }));
  const [head, first, second] = csv.split("\r\n");
  expect(head).toContain('"Minutes to pick up"');
  expect(first).toMatch(/,"'=hyperlink\(/);
  expect(first).toContain('"2026-12-08 09:00:00","2026-12-08 09:02:00",2,"2026-12-08 09:40:00",40,Yes,Yes,Yes');
  expect(second).toContain('"Say ""hi"", now"');
  expect(second).toContain(",2,,,Yes");
});

it("an incident says whether it counts", async () => {
  const changed = vi.fn();
  const { container, rerender } = render(<IncidentInReports incident={{ id: "i1" }} canChange={false} onChanged={changed} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<IncidentInReports incident={{ id: "i1", left_out_of_reports: true }} canChange={false} onChanged={changed} />);
  expect(screen.getByText("This incident is left out of the reports.")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
  rerender(<IncidentInReports incident={{ id: "i1" }} canChange onChanged={changed} />);
  await userEvent.click(screen.getByRole("button", { name: "Leave out" }));
  expect(changed).toHaveBeenCalled();
});

it("a postmortem takes the pick-up from the timeline, like the reports", () => {
  const moved = (to: string, occurred_at: string, actor = "user:u1") => ({ event_type: "incident.status_changed", payload: { to }, occurred_at, actor }) as unknown as AuditEvent;
  const incident = { acknowledged_at: "2026-12-24T18:27:00Z" } as Incident;
  expect(pickedUpAt(incident, [moved("acknowledged", "2026-11-22T10:00:00Z"), moved("mitigating", "2026-12-24T18:27:00Z", "system:migration")])).toBe("2026-11-22T10:00:00Z");
  expect(pickedUpAt(incident, undefined)).toBe("2026-12-24T18:27:00Z");
});

it("says lengths plainly", () => {
  expect([null, 0, 59, 90, 3600, 100_000].map(secondsText)).toEqual(["–", "0 sec", "59 sec", "2 min", "1 h", "1 d 3 h"]);
});
