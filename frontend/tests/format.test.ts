import { describe, expect, it } from "vitest";

import { shortName } from "@/components/assignee-control";
import { summarizeHealth, summarizeIncidents } from "@/components/health-indicator";
import {
  alertNameToSentence,
  canMoveTo,
  dispositionMessage,
  formatDateTime,
  localInputToIso,
  matchesSearch,
  eventDetail,
  eventLabel,
  humanize,
  incidentTitle,
  percent,
  reviewReasonLabel,
  severityTone,
  timeAgo,
} from "@/lib/format";
import { safeNext } from "@/lib/redirect";
import { validateAlert } from "@/lib/validation";

describe("alertNameToSentence", () => {
  it.each([
    ["InventoryDiskFull", "Inventory disk full"],
    ["orders-queue-backlog", "Orders queue backlog"],
    ["auth-service-high-cpu", "Auth service high CPU"],
    ["PaymentDBConnectionPoolExhausted", "Payment DB connection pool exhausted"],
    ["CheckoutHighErrorRate", "Checkout high error rate"],
    ["payment_db_down", "Payment DB down"],
    ["api-p99-latency", "API p99 latency"],
    ["KubePodCrashLooping", "Kube pod crash looping"],
  ])("%s -> %s", (name, expected) => {
    expect(alertNameToSentence(name)).toBe(expected);
  });

  it("keeps names that are already written as text", () => {
    expect(alertNameToSentence("Inventory API p99 latency above 2s")).toBe("Inventory API p99 latency above 2s");
    expect(alertNameToSentence("card payments failing at Stripe")).toBe("Card payments failing at Stripe");
  });
});

describe("incidentTitle", () => {
  it("uses the first line without the [source] prefix, as a sentence", () => {
    expect(incidentTitle({ alert: "[alertmanager] CheckoutErrors\nReported severity: high", service_id: "x" })).toBe(
      "Checkout errors",
    );
    expect(incidentTitle({ alert: "[cloudwatch] orders-queue-backlog", service_id: "x" })).toBe("Orders queue backlog");
  });

  it("falls back to the service when the alert text is empty", () => {
    expect(incidentTitle({ alert: "  \n", service_id: "payment-service" })).toBe("Alert on payment-service");
  });
});

describe("labels", () => {
  it("humanizes ids", () => {
    expect(humanize("low_category_confidence")).toBe("Low category confidence");
  });

  it("explains review reasons in plain words", () => {
    expect(reviewReasonLabel("category_unknown")).toBe("The type of problem couldn't be identified");
    expect(reviewReasonLabel("something_new")).toBe("Something new");
  });

  it("names timeline events and falls back for new ones", () => {
    expect(eventLabel("alert.grouped")).toBe("Related alert grouped in");
    expect(eventLabel("approval.granted")).toBe("Approval granted");
  });

  it("colours severities", () => {
    expect(severityTone("Critical")).toBe("danger");
    expect(severityTone("High")).toBe("warning");
    expect(severityTone("Moderate")).toBe("info");
    expect(severityTone("Low")).toBe("neutral");
    expect(severityTone(null)).toBe("neutral");
  });

  it("formats percentages", () => {
    expect(percent(0.874)).toBe("87%");
    expect(percent(null)).toBe("n/a");
  });
});

describe("eventDetail", () => {
  it("describes a triage correction and a requested AI analysis", () => {
    expect(
      eventDetail({
        event_type: "triage.corrected",
        payload: {
          from: { category: "unknown", severity: "Low" },
          to: { category: "dependency", severity: "Low" },
          note: "card provider outage",
        },
      }),
    ).toBe('Unknown → Dependency · "card provider outage"');
    expect(
      eventDetail({ event_type: "triage.corrected", payload: { from: { severity: null }, to: { severity: "High" } } }),
    ).toBe("Pending → High");
    expect(eventDetail({ event_type: "analysis.queued", payload: { force_ai: true } })).toBe(
      "A person asked for the AI analysis",
    );
    expect(eventDetail({ event_type: "analysis.queued", payload: {} })).toBeNull();
    expect(eventLabel("triage.corrected")).toBe("Triage corrected by a person");
  });

  it("shows status changes", () => {
    expect(eventDetail({ event_type: "incident.status_changed", payload: { from: "open", to: "mitigating" } })).toBe(
      "Open → Mitigating",
    );
  });

  it("shows what a grouped alert joined through", () => {
    expect(
      eventDetail({
        event_type: "alert.grouped",
        payload: { service_id: "order-service", shared_component: { id: "payment-service" } },
      }),
    ).toBe("order-service, via payment-service");
  });

  it("shows the triage result", () => {
    expect(eventDetail({ event_type: "triage.completed", payload: { category: "application", severity_score: 2 } })).toBe(
      "Application, severity 2",
    );
  });

  it("returns null when there is nothing to add", () => {
    expect(eventDetail({ event_type: "incident.created", payload: {} })).toBeNull();
  });
});

describe("timeAgo", () => {
  const now = new Date("2026-11-25T12:00:00Z");
  it.each([
    ["2026-11-25T11:59:50Z", "just now"],
    ["2026-11-25T11:55:00Z", "5 min ago"],
    ["2026-11-25T09:00:00Z", "3 h ago"],
    ["2026-11-23T12:00:00Z", "2 d ago"],
  ])("%s -> %s", (iso, expected) => {
    expect(timeAgo(iso, now)).toBe(expected);
  });
});

describe("dispositionMessage", () => {
  it("explains every outcome", () => {
    expect(dispositionMessage("created", "s")).toMatch(/new incident/);
    expect(dispositionMessage("grouped", "s")).toMatch(/related/);
    expect(dispositionMessage("deduplicated", "s")).toMatch(/repeats/);
    expect(dispositionMessage("suppressed", "payment-service")).toMatch(/payment-service is in a maintenance window/);
    expect(dispositionMessage("ignored", "s")).toMatch(/No incident/);
  });
});

describe("summarizeHealth", () => {
  const h = (db: boolean, map: boolean) => ({ supabase: { healthy: db }, neo4j: { healthy: map } });

  it("says Connected (not 'all systems OK') when both are reachable", () => {
    expect(summarizeHealth(h(true, true), null)).toMatchObject({ level: "ok", label: "Connected" });
    expect(summarizeHealth(h(true, true), null).detail).toMatch(/doesn't describe your services/);
  });

  it("is degraded when only the service map is down", () => {
    const s = summarizeHealth(h(true, false), null);
    expect(s.level).toBe("degraded");
    expect(s.label).toBe("Service map unreachable");
  });

  it("is down when the database is down", () => {
    expect(summarizeHealth(h(false, true), null)).toMatchObject({ level: "down", label: "Database unreachable" });
    expect(summarizeHealth(h(false, false), null).level).toBe("down");
  });

  it("is down when the backend can't be reached", () => {
    expect(summarizeHealth(undefined, "Can't reach").label).toBe("Backend unreachable");
  });

  it("is checking before the first answer", () => {
    expect(summarizeHealth(undefined, null).level).toBe("checking");
  });
});

describe("summarizeIncidents", () => {
  const s = (open: number, mitigating: number, resolved = 0) => ({
    open, mitigating, resolved, closed: 0, active: open + mitigating,
  });

  it("is red while any incident is open", () => {
    expect(summarizeIncidents(s(2, 1))).toMatchObject({ level: "down", label: "3 active incidents" });
    expect(summarizeIncidents(s(1, 0)).label).toBe("1 active incident");
  });

  it("is amber when everything open is being worked on", () => {
    expect(summarizeIncidents(s(0, 2))).toMatchObject({ level: "degraded", label: "2 being mitigated" });
  });

  it("is green with no active incidents", () => {
    expect(summarizeIncidents(s(0, 0, 3))).toMatchObject({ level: "ok", label: "No active incidents" });
    expect(summarizeIncidents(s(0, 0, 3)).detail).toMatch(/3 in review/);
  });
});

describe("status order", () => {
  it("only allows the next step", () => {
    expect(canMoveTo("open", "mitigating")).toBe(true);
    expect(canMoveTo("open", "resolved")).toBe(false);
    expect(canMoveTo("open", "closed")).toBe(false);
    expect(canMoveTo("mitigating", "resolved")).toBe(true);
    expect(canMoveTo("resolved", "closed")).toBe(true);
    expect(canMoveTo("resolved", "open")).toBe(true);
    expect(canMoveTo("closed", "open")).toBe(false);
  });

  it("calls the resolved step Review", () => {
    expect(eventDetail({ event_type: "incident.status_changed", payload: { from: "mitigating", to: "resolved" } })).toBe(
      "Mitigating → Review",
    );
  });
});

describe("dates and times", () => {
  it("formats in 24-hour time", () => {
    expect(formatDateTime("2026-11-25T16:18:09")).toBe("25 Nov 2026, 16:18");
    expect(formatDateTime("2026-11-25T04:05:09", { seconds: true })).toBe("25 Nov 2026, 04:05:09");
    expect(formatDateTime(null)).toBe("");
  });

  it("turns a date-time input into an ISO time", () => {
    expect(localInputToIso("2026-11-25T09:30")).toBe(new Date("2026-11-25T09:30").toISOString());
    expect(localInputToIso("")).toBeUndefined();
  });
});

describe("search", () => {
  const inc = (alert: string) => ({ alert, service_id: "s" });
  it("matches the readable name and the raw alert name", () => {
    expect(matchesSearch(inc("[alertmanager] InventoryDiskFull"), "disk full")).toBe(true);
    expect(matchesSearch(inc("[alertmanager] InventoryDiskFull"), "InventoryDisk")).toBe(true);
    expect(matchesSearch(inc("[cloudwatch] orders-queue-backlog"), "queue backlog")).toBe(true);
    expect(matchesSearch(inc("[cloudwatch] orders-queue-backlog"), "disk")).toBe(false);
    expect(matchesSearch(inc("anything"), "  ")).toBe(true);
  });

  it("does not match the alert body, only the name", () => {
    expect(matchesSearch(inc("[alertmanager] CheckoutErrors\nService: payment"), "payment")).toBe(false);
  });
});

describe("shortName", () => {
  it("shows the part before the @", () => {
    expect(shortName("alice.smith@example.com")).toBe("alice.smith");
    expect(shortName(null)).toBe("Unknown");
  });
});

describe("safeNext", () => {
  it.each([
    ["/incidents/abc", "/incidents/abc"],
    [null, "/alerts"],
    ["https://evil.example", "/alerts"],
    ["//evil.example", "/alerts"],
    ["/\\evil.example", "/alerts"],
    ["/login", "/alerts"],
  ])("%s -> %s", (next, expected) => {
    expect(safeNext(next)).toBe(expected);
  });
});

describe("validateAlert", () => {
  it("needs a service, a summary and some details", () => {
    expect(validateAlert({ service_id: " ", title: "", description: " short " })).toEqual({
      service_id: "Choose the affected service.",
      title: "Describe the problem in a few words.",
      description: "Describe what you saw in a few words.",
    });
  });

  it("takes only web links", () => {
    const base = { service_id: "s", title: "t", description: "Customers can't pay" };
    for (const url of ["javascript:alert(1)", "ftp://x/y", "grafana/d/pay", "https://", "https://a b.com"]) {
      expect(validateAlert({ ...base, url }).url, url).toBe("Use a web address starting with http:// or https://.");
    }
    expect(validateAlert({ ...base, url: " https://grafana.example.com/d/pay " })).toEqual({});
    expect(validateAlert({ ...base, url: "" })).toEqual({});
  });

  it("enforces the backend's length limits", () => {
    const errors = validateAlert({ service_id: "s", title: "x".repeat(301), description: "d".repeat(8001) });
    expect(Object.keys(errors).sort()).toEqual(["description", "title"]);
  });

  it("accepts a valid alert", () => {
    expect(
      validateAlert({ service_id: "payment-service", title: "Payments failing", description: "Card declines since 10:00" }),
    ).toEqual({});
  });
});
