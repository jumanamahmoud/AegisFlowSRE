import Link from "next/link";

import { type ImpactLayers, ImpactMap } from "@/components/impact-map";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { humanize, type Tone } from "@/lib/format";
import type { ServiceDetail } from "@/lib/types";

const TIER_TONES: Record<string, Tone> = { critical: "danger", standard: "info", low: "neutral" };

export function TierBadge({ tier, suffix = "" }: { tier: string | null | undefined; suffix?: string }) {
  if (!tier) return <span className="text-sm text-muted-foreground">Not set</span>;
  return (
    <Badge tone={TIER_TONES[tier.toLowerCase()] ?? "neutral"}>
      {humanize(tier)}
      {suffix}
    </Badge>
  );
}

function Block({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function TextList({ items }: { items: string[] }) {
  if (!items.length) return <p className="text-muted-foreground">None recorded</p>;
  return (
    <ul className="space-y-0.5">
      {items.map((item) => (
        <li key={item} className="break-words">
          {item}
        </li>
      ))}
    </ul>
  );
}

/** Tier, purpose, known failure modes and dependencies: what triage is told about a service. */
export function ServiceFacts({ service, dependencies = true }: { service: ServiceDetail; dependencies?: boolean }) {
  return (
    <div className="space-y-4 text-sm">
      <Block label="Tier">
        <TierBadge tier={service.tier} />
      </Block>
      <Block label="Purpose">
        {service.purpose ? <p>{service.purpose}</p> : <p className="text-muted-foreground">Not set</p>}
      </Block>
      <Block label="Known failure modes">
        <TextList items={service.known_failure_modes ?? []} />
      </Block>
      {dependencies ? (
        <Block label="Depends on">
          <TextList items={service.dependencies.map((d) => `${d.name}${d.protocol ? ` (${d.protocol})` : ""}`)} />
        </Block>
      ) : null}
    </div>
  );
}

/** The affected service on an incident page: its facts, then the services around it. */
export function ServiceFactsCard({
  serviceId,
  service,
  error,
  layers,
}: {
  serviceId: string;
  service: ServiceDetail | undefined;
  error: string | null;
  /** The picture of the services around it, or null when there is nothing to draw. */
  layers?: ImpactLayers | null;
}) {
  return (
    <Card>
      <CardHeader
        title="Affected service"
        description="From the service map, as it is now"
        action={
          service ? (
            <Link
              href={`/services/${encodeURIComponent(serviceId)}`}
              className="shrink-0 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
            >
              Open
            </Link>
          ) : undefined
        }
      />
      <CardBody>
        {service ? (
          <ServiceFacts service={service} dependencies={!layers?.dependencies} />
        ) : error?.startsWith("Service not found") ? (
          <p className="text-sm text-muted-foreground">
            <span className="font-mono">{serviceId}</span> isn&apos;t in the service map.
          </p>
        ) : error ? (
          <p className="text-sm text-destructive">Couldn&apos;t load the service: {error}</p>
        ) : (
          <p className="text-sm text-muted-foreground">Loading…</p>
        )}
        {layers ? (
          <div className="mt-4 border-t pt-4">
            <h3 className="text-sm font-semibold">Services connected to it</h3>
            <p className="mt-0.5 mb-4 text-xs text-muted-foreground">
              From when the incident was analysed. Arrows show which way a failure spreads. “Also alerting” means it has an
              active incident now.
            </p>
            <ImpactMap layers={layers} />
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}
