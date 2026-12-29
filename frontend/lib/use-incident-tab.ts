"use client";

import { useEffect, useSyncExternalStore } from "react";

export const INCIDENT_TABS = [
  { id: "overview", label: "Overview" },
  { id: "evidence", label: "Evidence" },
  { id: "runbooks", label: "Runbooks" },
  { id: "remediation", label: "Remediation" },
  { id: "postmortem", label: "Postmortem & updates" },
] as const;

export type IncidentTab = (typeof INCIDENT_TABS)[number]["id"];

/** The tab an address points at: "#evidence", or an item on one, like "#evidence-E1". */
export function tabForHash(hash: string): IncidentTab {
  const target = hash.replace(/^#/, "");
  if (target.startsWith("knowledge-")) return "runbooks";
  return INCIDENT_TABS.find((t) => target === t.id || target.startsWith(`${t.id}-`))?.id ?? "overview";
}

function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener("popstate", onChange);
  };
}

/**
 * The open tab, kept in the address so it can be shared and the back button
 * works. An item the address names (a citation in the AI analysis) is scrolled
 * to once it is on the page; `ready` changes when more of the page has loaded.
 */
export function useIncidentTab(ready: unknown): IncidentTab {
  const hash = useSyncExternalStore(
    subscribe,
    () => window.location.hash,
    () => "",
  );
  useEffect(() => {
    if (hash.length > 1) document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: "center" });
  }, [hash, ready]);
  return tabForHash(hash);
}
