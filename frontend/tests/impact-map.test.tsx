import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ImpactMap, ROW_LIMIT, alertingByService, impactLayers } from "@/components/impact-map";

const base = { service_id: "checkout-service", probable_cause: null, grouped_services: [] as string[] };

describe("impactLayers", () => {
  it("returns nothing when there is nothing to draw", () => {
    expect(impactLayers(base, undefined)).toBeNull();
    expect(impactLayers(base, { service_context: [], blast_radius: [] })).toBeNull();
  });

  it("puts dependencies above and affected services in rows by steps away", () => {
    const layers = impactLayers(base, {
      service_context: [{ name: "payment-db", type: "database", protocol: "TCP" }],
      blast_radius: [
        { id: "storefront", name: "Storefront", hops: 2 },
        { id: "api-gateway", name: "API Gateway", hops: 1 },
        { id: "mobile-bff", hops: 2 },
      ],
    })!;
    expect(layers.dependencies?.nodes).toEqual([
      { key: "dep:payment-db", label: "payment-db", detail: "database · TCP", cause: false },
    ]);
    expect(layers.service.label).toBe("checkout-service");
    expect(layers.affected.map((r) => [r.title, r.nodes.map((n) => n.label)])).toEqual([
      ["Depend on it directly", ["API Gateway"]],
      ["2 steps away", ["Storefront", "mobile-bff"]],
    ]);
    expect(layers.affected[1].nodes[0].detail).toBe("storefront");
    expect(layers.alsoAlerting).toBeNull();
  });

  it("marks the probable cause, adding it when it isn't a direct dependency", () => {
    const direct = impactLayers(
      { ...base, probable_cause: { id: "payment-service", name: "Payment Service" } },
      { service_context: [{ id: "payment-service", name: "Payment Service" }], blast_radius: [] },
    )!;
    expect(direct.dependencies?.nodes.map((n) => [n.label, n.cause])).toEqual([["Payment Service", true]]);

    const further = impactLayers(
      { ...base, probable_cause: { id: "redis", name: "redis-cache" } },
      { service_context: [{ name: "payment-db" }], blast_radius: [] },
    )!;
    expect(further.dependencies?.nodes.map((n) => [n.label, n.detail, n.cause])).toEqual([
      ["redis-cache", "shared dependency", true],
      ["payment-db", undefined, false],
    ]);
  });

  it("shows grouped-in services: downstream ones in place, the rest in their own row", () => {
    const layers = impactLayers(
      { ...base, grouped_services: ["api-gateway", "order-service", "checkout-service"] },
      { service_context: [], blast_radius: [{ id: "api-gateway", name: "API Gateway", hops: 1 }] },
    )!;
    expect(layers.affected[0].nodes[0].alerting).toBe(true);
    expect(layers.alsoAlerting?.nodes.map((n) => n.label)).toEqual(["order-service"]);
  });

  it("marks any service with an active incident of its own, dependencies included", () => {
    // Older analyses saved dependencies by name only: the service map gives the id.
    const layers = impactLayers(
      { ...base, service_id: "order-service" },
      {
        service_context: [
          { name: "Payment Service", type: "service", protocol: "gRPC" },
          { name: "Notification Service", type: "service", protocol: "AMQP" },
        ],
        blast_radius: [{ id: "api-gateway", name: "API Gateway", hops: 1 }],
      },
      {
        services: [
          { id: "payment-service", name: "Payment Service" },
          { id: "notification-service", name: "Notification Service" },
        ],
        alertingElsewhere: { "payment-service": { incidentId: "inc-pay", count: 3 }, "api-gateway": { incidentId: "inc-gw", count: 1 } },
      },
    )!;
    const [payment, notification] = layers.dependencies!.nodes;
    expect(payment).toMatchObject({ label: "Payment Service", alerting: true, incidentId: "inc-pay", incidentCount: 3 });
    expect(notification.alerting).toBeUndefined();
    expect(layers.affected[0].nodes[0]).toMatchObject({ alerting: true, incidentId: "inc-gw", incidentCount: 1 });
  });

  it("prefers 'grouped into this incident' and doesn't repeat a grouped dependency below", () => {
    const layers = impactLayers(
      { ...base, grouped_services: ["payment-service"] },
      { service_context: [{ id: "payment-service", name: "Payment Service" }], blast_radius: [] },
      { alertingElsewhere: { "payment-service": { incidentId: "inc-pay", count: 2 } } },
    )!;
    // Grouped here, and it also has its own incident: the tag links to that one.
    expect(layers.dependencies!.nodes[0]).toMatchObject({ alerting: true, incidentId: "inc-pay" });
    expect(layers.alsoAlerting).toBeNull();
  });

  it("keeps long rows short", () => {
    const many = Array.from({ length: ROW_LIMIT + 3 }, (_, i) => ({ id: `svc-${i}`, hops: 1 }));
    const layers = impactLayers(base, { service_context: [], blast_radius: many })!;
    expect(layers.affected[0].nodes).toHaveLength(ROW_LIMIT);
    expect(layers.affected[0].hidden).toBe(3);
  });
});

describe("links", () => {
  it("links every box with a known service id, and grouped-in services' tags", () => {
    const layers = impactLayers(
      { ...base, grouped_services: ["order-service", "inventory-service"] },
      {
        service_context: [{ name: "Payment Service" }, { name: "stripe-api" }],
        blast_radius: [{ id: "api-gateway", name: "API Gateway", hops: 1 }],
      },
      {
        services: [{ id: "payment-service", name: "Payment Service" }],
        alertingElsewhere: { "inventory-service": { incidentId: "inc-inv", count: 1 } },
      },
    )!;
    render(<ImpactMap layers={layers} />);
    expect(screen.getByRole("link", { name: "Payment Service" })).toHaveAttribute("href", "/services/payment-service");
    expect(screen.queryByRole("link", { name: "stripe-api" })).toBeNull(); // not in the service map
    expect(screen.getByRole("link", { name: "API Gateway" })).toHaveAttribute("href", "/services/api-gateway");
    expect(screen.getByRole("link", { name: "checkout-service" })).toHaveAttribute("href", "/services/checkout-service");
    const shared = within(screen.getByRole("region", { name: "Also alerting, through a shared dependency" }));
    expect(shared.getByRole("link", { name: "order-service" })).toHaveAttribute("href", "/services/order-service");
    expect(shared.getByRole("link", { name: /its alert is part of this incident. Open order-service/ })).toHaveAttribute(
      "href",
      "/services/order-service",
    );
    expect(shared.getByRole("link", { name: /open inventory-service's active incident/ })).toHaveAttribute(
      "href",
      "/incidents/inc-inv",
    );
  });
});

describe("alertingByService", () => {
  it("links the newest active incident per service, leaving out this one", () => {
    expect(
      alertingByService(
        [
          { id: "a", service_id: "payment-service", created_at: "2026-12-01T10:00:00Z" },
          { id: "b", service_id: "payment-service", created_at: "2026-12-03T10:00:00Z" },
          { id: "self", service_id: "order-service", created_at: "2026-12-04T10:00:00Z" },
        ],
        "self",
      ),
    ).toEqual({ "payment-service": { incidentId: "b", count: 2 } });
  });
});

describe("ImpactMap", () => {
  it("links 'Also alerting' to the other incident", () => {
    const layers = impactLayers(
      base,
      { service_context: [{ id: "payment-service", name: "Payment Service" }], blast_radius: [] },
      { alertingElsewhere: { "payment-service": { incidentId: "inc-pay", count: 4 } } },
    )!;
    render(<ImpactMap layers={layers} />);
    const link = screen.getByRole("link", { name: /Also alerting: open Payment Service's newest of 4 active incidents/ });
    expect(link).toHaveAttribute("href", "/incidents/inc-pay");
    expect(link).toHaveTextContent("Also alerting · 4");
  });

  it("draws the rows with arrows and labels", () => {
    const layers = impactLayers(
      { ...base, probable_cause: { id: "payment-db" }, grouped_services: ["order-service"] },
      {
        service_context: [{ id: "payment-db", name: "payment-db" }],
        blast_radius: Array.from({ length: ROW_LIMIT + 1 }, (_, i) => ({ id: `svc-${i}`, hops: 1 })),
      },
    )!;
    render(<ImpactMap layers={layers} />);
    const picture = screen.getByRole("group", { name: "Services around this incident" });
    expect(within(picture).getByText("a failure here hits")).toBeInTheDocument();
    expect(within(picture).getByText("and can spread to")).toBeInTheDocument();
    expect(within(picture).getByText("Probable cause")).toBeInTheDocument();
    expect(within(picture).getByText("Also alerting")).toBeInTheDocument();
    expect(within(picture).getByText("+1 more")).toBeInTheDocument();
    expect(within(picture).getByRole("region", { name: "Alerting" })).toHaveTextContent("checkout-service");
  });
});
