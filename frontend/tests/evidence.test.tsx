import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EvidenceSourcesSetup, IncidentEvidence, Me } from "@/lib/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/settings/evidence",
}));

const auth = vi.hoisted(() => ({
  state: { status: "signed_in" } as Record<string, unknown>,
  api: {} as Record<string, ReturnType<typeof vi.fn>>,
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, useAuth: () => auth, useMe: () => auth.state.me as Me };
});

import { citationIds, changedMetrics, evidenceForAnalysis, EvidencePanel, lastDeployBefore } from "@/components/evidence";
import { linkCitations, Markdown, tagsIn } from "@/components/markdown";
import { MetricChart, segments } from "@/components/metric-chart";
import EvidenceSettingsPage from "@/app/(app)/settings/evidence/page";
import { eventDetail, eventLabel } from "@/lib/format";

const OPENED = "2026-12-22T10:42:00Z";
const admin: Me = { user_id: "u1", email: "ana@example.com", role: "admin" };

function row(overrides: Partial<IncidentEvidence> = {}): IncidentEvidence {
  return {
    id: "ev1",
    incident_id: "inc-1",
    analysis_id: "an-1",
    gathered_at: "2026-12-22T10:42:05Z",
    gathered_by: null,
    scope: "full",
    window_start: "2026-12-22T04:42:00Z",
    window_end: "2026-12-22T10:42:05Z",
    items: [
      {
        id: "E1", kind: "deploy", service_id: "payment-service", title: "payment-service v2.4.1 deployed",
        detail: "commit abc1234 · by ci-bot", at: "2026-12-22T10:05:00Z", url: "https://ci.example.com/1",
        source: "deployments", data: { minutes_before: 37 },
      },
      {
        id: "E2", kind: "metric", service_id: "payment-service",
        title: "Error rate: 0.4% an hour before → 12.0% when it opened", detail: null, at: null, url: null,
        source: "prometheus", data: { name: "Error rate", unit: "ratio", before: 0.004, at_open: 0.12, now: null, change: 30 },
      },
      {
        id: "E3", kind: "log", service_id: "payment-service", title: "ERROR pool exhausted", detail: null,
        at: "2026-12-22T10:41:03Z", url: null, source: "loki", data: {},
      },
    ],
    sources: [
      { source: "deploys", label: "Deploys", status: "ok", detail: "1 found", count: 1 },
      { source: "metrics", label: "Metrics (Prometheus)", status: "ok", detail: "1 from Prometheus", count: 1 },
      { source: "logs", label: "Logs (Loki)", status: "ok", detail: "1 newest", count: 1 },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.state = { status: "signed_in", me: admin };
  auth.api = { gatherEvidence: vi.fn(async () => row({ id: "ev2", analysis_id: null })) };
});

describe("metric numbers", () => {
  function show(now: number | null) {
    const base = row();
    const items = base.items.map((i) => (i.kind === "metric" ? { ...i, data: { ...i.data, now } } : i));
    render(<EvidencePanel rows={[{ ...base, items }]} analysisId="an-1" error={null} incidentId="inc-1" openedAt={OPENED} citedTags={new Set()} canGather={false} onGathered={vi.fn()} />);
    return screen.getByLabelText("Evidence E2");
  }

  it("highlights the current number and puts the older ones under it", () => {
    const metric = show(0.34);
    expect(metric.querySelector("mark")).toHaveTextContent("34.0%");
    expect(metric).toHaveTextContent("Error rate: 34.0%");
    expect(metric).not.toHaveTextContent("now");
    expect(metric).toHaveTextContent("Previously 12.0% when it opened, originally 0.4%");
    expect(metric).toHaveTextContent("×85");
  });

  it("highlights the number when it opened if there is no later one", () => {
    const metric = show(null);
    expect(metric.querySelector("mark")).toHaveTextContent("12.0%");
    expect(metric).toHaveTextContent("Originally 0.4%");
    expect(metric).toHaveTextContent("×30");
  });
});

describe("citations", () => {
  it("links only the tags that exist, single or in a list", () => {
    const ids = new Set(["E1", "E2"]);
    expect(linkCitations("Deploy [E1] then errors [E1, E2]. Made up [E9]. Link [E2](x)", ids)).toBe(
      "Deploy [E1](#evidence-E1) then errors [E1](#evidence-E1) [E2](#evidence-E2). Made up [E9]. Link [E2](x)",
    );
  });

  it("renders them as in-page links in the analysis", () => {
    render(<Markdown citations={new Set(["E1"])}>{"Likely the deploy [E1] or [E7]."}</Markdown>);
    const link = screen.getByRole("link", { name: "Evidence E1" });
    expect(link).toHaveAttribute("href", "#evidence-E1");
    expect(link).not.toHaveAttribute("target");
    expect(screen.getByText(/or \[E7\]\./)).toBeInTheDocument();
  });

  it("uses the gathering of the analysis it belongs to", () => {
    const rows = [row({ id: "new", analysis_id: null }), row()];
    expect(evidenceForAnalysis(rows, "an-1")?.id).toBe("ev1");
    expect(evidenceForAnalysis(rows, "other")).toBeUndefined();
    expect([...citationIds(rows[1])]).toEqual(["E1", "E2", "E3"]);
  });
});

describe("Evidence tab", () => {
  const props = { analysisId: "an-1", error: null, incidentId: "inc-1", openedAt: OPENED, citedTags: new Set<string>(), onGathered: vi.fn() };

  it("groups deploys, metrics and log lines, each with its tag and an anchor", () => {
    render(<EvidencePanel {...props} rows={[row()]} canGather={false} />);
    const card = screen.getByRole("region", { name: "Evidence" });
    expect(card).toHaveTextContent("Gathered with the analysis on");
    const deploy = within(screen.getByRole("table", { name: "Deploys" })).getByRole("row", { name: "Evidence E1" });
    expect(deploy).toHaveAttribute("id", "evidence-E1");
    expect(deploy).toHaveTextContent("payment-service v2.4.1");
    expect(deploy).toHaveTextContent("37 min before it opened");
    expect(within(deploy).getByRole("link", { name: "Open" })).toHaveAttribute("target", "_blank");
    const metric = within(screen.getByRole("list", { name: "Metric values" })).getByRole("listitem");
    expect(metric).toHaveTextContent("×30");
    expect(screen.getByRole("list", { name: "Log lines" })).toHaveTextContent("ERROR pool exhausted");
    expect(screen.queryByRole("button", { name: "Gather again" })).toBeNull();
  });

  it("always shows Deploys, Metrics and Logs, and says why one is empty", () => {
    const headings = () =>
      screen.getAllByRole("heading").map((h) => h.textContent).filter((h) => ["Deploys", "Metrics", "Logs"].includes(h!)).sort();
    const group = (name: string) => screen.getByRole("region", { name });
    const { rerender } = render(
      <EvidencePanel
        {...props}
        canGather={false}
        rows={[row({
          items: [],
          sources: [
            { source: "deploys", label: "Deploys", status: "none", detail: "No deploys were reported", count: 0 },
            { source: "metrics", label: "Metrics (Prometheus)", status: "timed_out", detail: "No answer within 5 s", count: 0 },
            { source: "logs", label: "Logs (Loki)", status: "not_set_up", detail: "Add LOKI_URL to backend/.env", count: 0 },
          ],
        })]}
      />,
    );
    expect(headings()).toEqual(["Deploys", "Logs", "Metrics"]);
    expect(group("Deploys")).toHaveTextContent("No deploys were reported");
    expect(group("Metrics")).toHaveTextContent("Couldn't be checked: No answer within 5 s");
    expect(group("Logs")).toHaveTextContent("Not set up. Add LOKI_URL to backend/.env");
    rerender(<EvidencePanel {...props} rows={[row()]} canGather={false} />);
    expect(headings()).toEqual(["Deploys", "Logs", "Metrics"]);
    rerender(<EvidencePanel {...props} rows={[]} canGather={false} />);
    expect(headings()).toEqual(["Deploys", "Logs", "Metrics"]);
    expect(group("Logs")).toHaveTextContent("Not looked at yet.");
  });

  it("says when only deploys were looked at, and when nothing was gathered", () => {
    const { rerender } = render(
      <EvidencePanel {...props} rows={[row({ scope: "deploys", items: [], sources: [] })]} canGather />,
    );
    expect(screen.getByText(/Only deploys were looked at/)).toHaveTextContent("Gather again to look at metrics");
    rerender(<EvidencePanel {...props} rows={[]} canGather />);
    expect(screen.getByText(/Nothing gathered yet/)).toBeInTheDocument();
  });

  it("lets a responder gather again and switch between that and what the analysis saw", async () => {
    const onGathered = vi.fn();
    const { rerender } = render(<EvidencePanel {...props} onGathered={onGathered} rows={[row()]} canGather />);
    await userEvent.click(screen.getByRole("button", { name: "Gather again" }));
    expect(auth.api.gatherEvidence).toHaveBeenCalledWith("inc-1");
    expect(onGathered).toHaveBeenCalled();
    const newer = row({ id: "ev2", analysis_id: null, gathered_by: "sam@example.com", gathered_at: "2026-12-22T11:00:00Z" });
    rerender(<EvidencePanel {...props} onGathered={onGathered} rows={[newer, row()]} canGather />);
    expect(screen.getByRole("region", { name: "Evidence" })).toHaveTextContent("Gathered again by sam@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Show what the analysis saw" }));
    expect(screen.getByRole("region", { name: "Evidence" })).toHaveTextContent("Gathered with the analysis on");
    expect(screen.getByRole("button", { name: "Show the newest" })).toBeInTheDocument();
  });
});

describe("key points of the evidence", () => {
  const props = { analysisId: "an-1", error: null, incidentId: "inc-1", openedAt: OPENED, onGathered: vi.fn(), canGather: false };
  const deploy = (id: string, at: string, minutes: number) => ({ ...row().items[0], id, at, data: { minutes_before: minutes } });

  it("counts deploys, changed metrics and log lines, similar lines together", () => {
    const base = row();
    const items = base.items.map((i) =>
      i.kind === "log" ? { ...i, data: { count: 412, first_at: "2026-12-22T10:41:00Z" } } : i,
    );
    const sources = base.sources.map((s) => (s.source === "logs" ? { ...s, lines: 500, kinds: 9, more: true } : s));
    render(<EvidencePanel {...props} citedTags={new Set()} rows={[{ ...base, items, sources }]} />);
    expect(screen.getByRole("group", { name: "Recent deploys" })).toHaveTextContent("1payment-service v2.4.1, 37 min before it opened");
    expect(screen.getByRole("group", { name: "Metrics that changed" })).toHaveTextContent("1 of 1Most: Error rate, 12.0% (was 0.4%)");
    expect(screen.getByRole("group", { name: "Matching log lines" })).toHaveTextContent("500+9 different messages");
    expect(screen.getByRole("listitem", { name: "Evidence E3" })).toHaveTextContent("412 or more lines");
  });

  it("lines the charts up, and says when the numbers were read after they end", () => {
    const base = row({ gathered_at: "2026-12-24T17:52:00Z" });
    const opened = new Date(OPENED).getTime() / 1000;
    const metric = (id: string, until: number) =>
      ({ ...base.items[1], id, data: { ...base.items[1].data, now: 0.002, series: [[opened - 600, 0.1], [opened, 0.2], [until, 0.3]] as [number, number][] } });
    render(<EvidencePanel {...props} citedTags={new Set()} rows={[{ ...base, items: [metric("E2", opened + 600), metric("E3", opened + 1200)] }]} />);
    const ends = screen.getAllByRole("img").map((c) => c.getAttribute("aria-label")!.match(/to (.+?):\d\d: from/)![1]);
    expect(new Set(ends).size).toBe(1);
    expect(screen.getByText(/The lines stop at .* were read later/)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "On the charts" })).toHaveTextContent("Incident opened");
  });

  it("says unknown, not zero, when a source couldn't be read", () => {
    render(<EvidencePanel {...props} citedTags={new Set()} rows={[row({ items: [], sources: [
      { source: "logs", label: "Logs (Loki)", status: "failed", detail: "Couldn't be reached", count: 0 },
      { source: "deploys", label: "Deploys", status: "none", detail: "No deploys", count: 0 },
    ] })]} />);
    expect(screen.getByRole("group", { name: "Matching log lines" })).toHaveTextContent("Unknown");
    expect(screen.getByRole("group", { name: "Recent deploys" })).toHaveTextContent("0");
  });

  it("labels deploys with facts: the last one before it opened, and what the AI cited", () => {
    const items = [deploy("E1", "2026-12-22T10:50:00Z", -8), deploy("E2", "2026-12-22T10:40:00Z", 2), deploy("E3", "2026-12-22T09:00:00Z", 102)];
    expect(lastDeployBefore(items, OPENED)?.id).toBe("E2");
    const analysed = row({ items });
    const again = row({ id: "ev2", analysis_id: null, items });
    const { rerender } = render(<EvidencePanel {...props} citedTags={tagsIn("It was [E1, E3].")} rows={[analysed]} />);
    const line = (id: string) => screen.getByRole("row", { name: `Evidence ${id}` });
    expect(line("E2")).toHaveTextContent("Last deploy before it opened");
    expect(line("E1")).not.toHaveTextContent("Last deploy");
    expect(line("E1")).toHaveTextContent("Cited by the AI");
    expect(line("E2")).not.toHaveTextContent("Cited by the AI");
    // The same tags in a gathering the analysis never saw say nothing about it.
    rerender(<EvidencePanel {...props} analysisId={undefined} citedTags={new Set(["E1"])} rows={[again]} />);
    expect(screen.queryByText("Cited by the AI")).toBeNull();
  });

  it("finds the biggest change, up or down", () => {
    const metric = (id: string, before: number, at_open: number) =>
      ({ ...row().items[1], id, data: { name: id, unit: "count", before, at_open, now: null, change: at_open / before } });
    const found = changedMetrics([metric("steady", 10, 11), metric("double", 10, 20), metric("gone", 50, 5), metric("empty", 9, 0)]);
    expect(found.map((m) => m.id)).toEqual(["empty", "gone", "double"]);
  });
});

describe("metric chart", () => {
  const points: [number, number][] = [[0, 1], [30, 2], [60, 3], [300, 9], [330, 8]];

  it("leaves a gap where there is no data", () => {
    expect(segments(points).map((s) => s.length)).toEqual([3, 2]);
    expect(segments([])).toEqual([]);
  });

  it("says what it shows, and reads values with the keyboard", async () => {
    const { container } = render(<MetricChart name="Latency" points={points} marks={[]} format={(v) => `${v} ms`} />);
    const chart = screen.getByRole("img", { name: /^Latency from .* from 1 ms to 8 ms, highest 9 ms$/ });
    chart.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(screen.getByRole("status")).toHaveTextContent("9 ms");
    expect(container.querySelectorAll("polyline")).toHaveLength(2);
  });

  it("draws nothing for evidence that has no line", () => {
    const { container } = render(<MetricChart name="x" points={[]} marks={[]} format={String} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("timeline", () => {
  it("says what was gathered", () => {
    expect(eventLabel("evidence.gathered")).toBe("Evidence gathered");
    expect(eventDetail({ event_type: "evidence.gathered", payload: { deploys: 1, metrics: 2, logs: 5 } }))
      .toBe("1 deploy, 2 metrics, 5 log lines");
    expect(eventDetail({ event_type: "evidence.gathered", payload: { scope: "deploys", deploys: 0 } }))
      .toBe("No recent deploys");
  });
});

describe("Settings › Evidence sources", () => {
  const setup: EvidenceSourcesSetup = {
    timeout_s: 5, deploy_hours: 6,
    deploys: { received_7d: 3, github_webhook: false },
    metrics: { mode: "real", token: true },
    logs: { mode: "off", token: false },
    services: [{ service_id: "payment-service", repo: "shopfast/payment-service", metrics: ["Error rate"], logs: true }],
  };

  it("shows each source and tests a connected one", async () => {
    auth.api.evidenceSources = vi.fn(async () => setup);
    auth.api.testEvidenceSource = vi.fn(async () => ({ ok: false, detail: "Answered with HTTP 401" }));
    render(<EvidenceSettingsPage />);
    const sources = await screen.findByRole("region", { name: "Sources" });
    expect(sources).toHaveTextContent("3 in the last 7 days");
    expect(sources).toHaveTextContent("Set GITHUB_WEBHOOK_SECRET in backend/.env first.");
    expect(sources).toHaveTextContent(/Metrics \(Prometheus\).*Connected/);
    expect(sources).toHaveTextContent(/Logs \(Loki\).*Not set up/);
    await userEvent.click(within(sources).getByRole("button", { name: "Test" }));
    await waitFor(() => expect(auth.api.testEvidenceSource).toHaveBeenCalledWith("metrics"));
    expect(await screen.findByText("Answered with HTTP 401")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Services" })).toHaveTextContent(
      "payment-serviceshopfast/payment-serviceError rateYes");
  });

  it("is for administrators only", () => {
    auth.state.me = { ...admin, role: "responder" };
    auth.api.evidenceSources = vi.fn();
    render(<EvidenceSettingsPage />);
    expect(screen.getByText("Only administrators can use this page")).toBeInTheDocument();
    expect(auth.api.evidenceSources).not.toHaveBeenCalled();
  });
});
