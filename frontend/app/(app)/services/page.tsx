"use client";

import Link from "next/link";

import { TierBadge } from "@/components/service-facts";
import { Card, CardBody } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { useQuery } from "@/lib/use-query";

export default function ServicesPage() {
  const { api } = useAuth();
  const me = useMe();
  const services = useQuery("services", () => api.listServices());

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Services</h1>
        <p className="text-sm text-muted-foreground">What triage is told about each service when an alert comes in.</p>
      </div>

      {services.error ? (
        <Alert tone="danger" title="Couldn't load the service map">
          {services.error}
        </Alert>
      ) : services.loading || !services.data ? (
        <p className="py-10 text-center text-sm text-muted-foreground" role="status">
          Loading services…
        </p>
      ) : services.data.length === 0 ? (
        <Alert tone="info" title="The service map is empty">
          {hasRole(me, "admin") ? (
            <>
              <Link href="/triage/profiles" className="underline underline-offset-4">
                Upload a system profile
              </Link>{" "}
              to fill it.
            </>
          ) : (
            "An administrator can fill it by uploading a system profile."
          )}
        </Alert>
      ) : (
        <Card>
          <CardBody className="overflow-x-auto">
            <table className="w-full min-w-2xl text-left text-sm">
              <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <tr className="border-b">
                  <th className="py-2 pr-4 font-medium">Service</th>
                  <th className="py-2 pr-4 font-medium">Tier</th>
                  <th className="py-2 pr-4 font-medium">Purpose</th>
                  <th className="py-2 font-medium">Known failure modes</th>
                </tr>
              </thead>
              <tbody className="divide-y align-top">
                {services.data.map((s) => (
                  <tr key={s.id}>
                    <td className="py-2.5 pr-4">
                      <Link
                        href={`/services/${encodeURIComponent(s.id)}`}
                        className="font-medium underline-offset-4 hover:underline"
                      >
                        {s.name}
                      </Link>
                      <span className="block font-mono text-xs text-muted-foreground">{s.id}</span>
                    </td>
                    <td className="py-2.5 pr-4">
                      <TierBadge tier={s.tier} />
                    </td>
                    <td className="max-w-80 py-2.5 pr-4">
                      {s.purpose ?? <span className="text-muted-foreground">Not set</span>}
                    </td>
                    <td className="py-2.5">
                      {s.known_failure_modes?.length ? (
                        <ul>
                          {s.known_failure_modes.map((m) => (
                            <li key={m}>{m}</li>
                          ))}
                        </ul>
                      ) : (
                        <span className="text-muted-foreground">None recorded</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardBody>
        </Card>
      )}
    </div>
  );
}
