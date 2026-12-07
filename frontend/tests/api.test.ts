import { describe, expect, it, vi } from "vitest";

import { ApiClient, ApiError, errorDetail } from "@/lib/api";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function urlOf(mock: { mock: { calls: unknown[][] } }, call: number): unknown {
  return mock.mock.calls[call][0];
}

function client(fetchImpl: typeof fetch, token: string | null = "tok-123") {
  return new ApiClient("http://api.test", async () => token, fetchImpl);
}

describe("ApiClient", () => {
  it("sends the access token with every authenticated call", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ user_id: "u1", email: "a@b.c", role: "responder" }));
    const me = await client(fetchMock).me();
    expect(me.role).toBe("responder");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://api.test/auth/me");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok-123");
  });

  it("checks health without a token", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ neo4j: { healthy: true }, supabase: { healthy: true } }));
    await client(fetchMock, null).health();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://api.test/health");
    expect(new Headers(init.headers).has("Authorization")).toBe(false);
  });

  it("refuses to call the API when signed out", async () => {
    const fetchMock = vi.fn();
    await expect(client(fetchMock as unknown as typeof fetch, null).listIncidents()).rejects.toMatchObject({
      status: 401,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("builds the incident list query from filters", async () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    await client(fetchMock).listIncidents({ status: "open", needs_review: true, limit: 100 });
    expect(urlOf(fetchMock, 0)).toBe("http://api.test/incidents/?status=open&needs_review=true&limit=100");
    await client(fetchMock).listIncidents();
    expect(urlOf(fetchMock, 1)).toBe("http://api.test/incidents/");
  });

  it("sends the new list filters", async () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    await client(fetchMock).listIncidents({
      severity: "High",
      service_id: "checkout-service",
      opened_from: "2026-11-25T00:00:00.000Z",
      opened_to: "2026-11-25T23:59:00.000Z",
    });
    expect(urlOf(fetchMock, 0)).toBe(
      "http://api.test/incidents/?service_id=checkout-service&severity=High" +
        "&opened_from=2026-11-25T00%3A00%3A00.000Z&opened_to=2026-11-25T23%3A59%3A00.000Z",
    );
  });

  it("assigns and unassigns", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    await client(fetchMock).assign("inc-1", "u1");
    await client(fetchMock).assign("inc-1", null);
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe("http://api.test/incidents/inc-1/assign");
    expect(calls[0][1].method).toBe("POST");
    expect(JSON.parse(calls[0][1].body as string)).toEqual({ user_id: "u1" });
    expect(JSON.parse(calls[1][1].body as string)).toEqual({ user_id: null });
  });

  it("reads the incident summary and the people list", async () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    await client(fetchMock).summary();
    await client(fetchMock).listPeople();
    expect(urlOf(fetchMock, 0)).toBe("http://api.test/incidents/summary");
    expect(urlOf(fetchMock, 1)).toBe("http://api.test/people");
  });

  it("encodes incident ids in paths", async () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    await client(fetchMock).getTimeline("a/b");
    expect(urlOf(fetchMock, 0)).toBe("http://api.test/incidents/a%2Fb/timeline");
  });

  it("submits a manual alert as trimmed JSON and leaves out an empty severity", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ alert_id: "al1", disposition: "created", incident_id: "i1" }, 202));
    const result = await client(fetchMock).submitAlert({
      service_id: " payment-service ",
      title: " Card payments failing ",
      description: "",
      severity: "",
    });
    expect(result.disposition).toBe("created");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://api.test/alerts");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({
      service_id: "payment-service",
      title: "Card payments failing",
      description: "",
    });
  });

  it("turns error responses into ApiError with the backend's message", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ detail: "Requires the 'responder' role (you are 'viewer')" }, 403));
    const err = await client(fetchMock).submitAlert({ service_id: "s", title: "t" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.detail).toContain("responder");
  });

  it("reports an unreachable backend in plain words", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const err = await client(fetchMock).getIncident("x").catch((e) => e);
    expect(err.status).toBe(0);
    expect(err.detail).toMatch(/can't reach/i);
  });
});

describe("errorDetail", () => {
  it("joins FastAPI validation errors with their field names", () => {
    const body = {
      detail: [
        { loc: ["body", "title"], msg: "String should have at least 1 character" },
        { loc: ["body", "service_id"], msg: "Field required" },
      ],
    };
    expect(errorDetail(body, 422)).toBe(
      "title: String should have at least 1 character; service_id: Field required",
    );
  });

  it("falls back to the status code", () => {
    expect(errorDetail("<html>", 502)).toBe("Request failed (502)");
  });
});
