import Link from "next/link";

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
export function ServiceFacts({ service }: { service: ServiceDetail }) {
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
      <Block label="Depends on">
        <TextList items={service.dependencies.map((d) => `${d.name}${d.protocol ? ` (${d.protocol})` : ""}`)} />
      </Block>
    </div>
  );
}

/** The affected service on an incident page. */
export function ServiceFactsCard({
  serviceId,
  service,
  error,
}: {
  serviceId: string;
  service: ServiceDetail | undefined;
  error: string | null;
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
          <ServiceFacts service={service} />
        ) : error?.startsWith("Service not found") ? (
          <p className="text-sm text-muted-foreground">
            <span className="font-mono">{serviceId}</span> isn&apos;t in the service map.
          </p>
        ) : error ? (
          <p className="text-sm text-destructive">Couldn&apos;t load the service: {error}</p>
        ) : (
          <p className="text-sm text-muted-foreground">Loading…</p>
        )}
      </CardBody>
    </Card>
  );
}
