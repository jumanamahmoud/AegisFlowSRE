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

import { citationIds, EvidenceCard, evidenceForAnalysis } from "@/components/evidence";
import { linkCitations, Markdown } from "@/components/markdown";
import EvidenceSettingsPage from "@/app/(app)/settings/evidence/page";
import { eventDetail, eventLabel } from "@/lib/format";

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
    render(<EvidenceCard rows={[{ ...base, items }]} analysisId="an-1" error={null} incidentId="inc-1" canGather={false} onGathered={vi.fn()} />);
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

describe("Evidence card", () => {
  const props = { analysisId: "an-1", error: null, incidentId: "inc-1", onGathered: vi.fn() };

  it("groups deploys, metrics and log lines, each with its tag and an anchor", () => {
    render(<EvidenceCard {...props} rows={[row()]} canGather={false} />);
    const card = screen.getByRole("region", { name: "Evidence" });
    expect(card).toHaveTextContent("Gathered with the analysis on");
    const deploy = within(screen.getByRole("list", { name: "Deploys" })).getByRole("listitem", { name: "Evidence E1" });
    expect(deploy).toHaveAttribute("id", "evidence-E1");
    expect(deploy).toHaveTextContent("payment-service v2.4.1 deployed · 37 min before it opened");
    expect(within(deploy).getByRole("link", { name: "Open" })).toHaveAttribute("target", "_blank");
    const metric = within(screen.getByRole("list", { name: "Metrics" })).getByRole("listitem");
    expect(metric).toHaveTextContent("×30");
    expect(screen.getByRole("list", { name: "Logs" })).toHaveTextContent("ERROR pool exhausted");
    expect(screen.queryByRole("button", { name: "Gather again" })).toBeNull();
  });

  it("always shows Deploys, Metrics and Logs, and says why one is empty", () => {
    const headings = () => screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    const group = (name: string) => screen.getByRole("region", { name });
    const { rerender } = render(
      <EvidenceCard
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
    expect(headings()).toEqual(["Deploys", "Metrics", "Logs"]);
    expect(group("Deploys")).toHaveTextContent("No deploys were reported");
    expect(group("Metrics")).toHaveTextContent("Couldn't be checked: No answer within 5 s");
    expect(group("Logs")).toHaveTextContent("Not set up. Add LOKI_URL to backend/.env");
    rerender(<EvidenceCard {...props} rows={[row()]} canGather={false} />);
    expect(headings()).toEqual(["Deploys", "Metrics", "Logs"]);
    rerender(<EvidenceCard {...props} rows={[]} canGather={false} />);
    expect(headings()).toEqual(["Deploys", "Metrics", "Logs"]);
    expect(group("Logs")).toHaveTextContent("Not looked at yet.");
  });

  it("says when only deploys were looked at, and when nothing was gathered", () => {
    const { rerender } = render(
      <EvidenceCard {...props} rows={[row({ scope: "deploys", items: [], sources: [] })]} canGather />,
    );
    expect(screen.getByText(/Only deploys were looked at/)).toHaveTextContent("Gather again to look at metrics");
    rerender(<EvidenceCard {...props} rows={[]} canGather />);
    expect(screen.getByText(/Nothing gathered yet/)).toBeInTheDocument();
  });

  it("lets a responder gather again and switch between that and what the analysis saw", async () => {
    const onGathered = vi.fn();
    const { rerender } = render(<EvidenceCard {...props} onGathered={onGathered} rows={[row()]} canGather />);
    await userEvent.click(screen.getByRole("button", { name: "Gather again" }));
    expect(auth.api.gatherEvidence).toHaveBeenCalledWith("inc-1");
    expect(onGathered).toHaveBeenCalled();
    const newer = row({ id: "ev2", analysis_id: null, gathered_by: "sam@example.com", gathered_at: "2026-12-22T11:00:00Z" });
    rerender(<EvidenceCard {...props} onGathered={onGathered} rows={[newer, row()]} canGather />);
    expect(screen.getByRole("region", { name: "Evidence" })).toHaveTextContent("Gathered again by sam@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Show what the analysis saw" }));
    expect(screen.getByRole("region", { name: "Evidence" })).toHaveTextContent("Gathered with the analysis on");
    expect(screen.getByRole("button", { name: "Show the newest" })).toBeInTheDocument();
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
