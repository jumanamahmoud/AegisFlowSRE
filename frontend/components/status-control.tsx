"use client";

// Change an incident's status (FR-15) from its page. The order
// open → mitigating → review → closed is kept (a reviewed incident can also go
// back to Open); the list's own Pick up button is on the Alerts & tickets page.

import { Menu } from "@base-ui/react/menu";
import { cn } from "cn";
import { ChevronDown } from "lucide-react";
import { useCallback, useRef, useState } from "react";

import { ResolutionFields, resolutionOf, resolutionReady } from "@/components/resolution";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ApiError } from "@/lib/api";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import { CURRENT_STATUSES, STATUS_LABELS, canMoveTo } from "@/lib/format";
import type { Incident, IncidentStatus } from "@/lib/types";

/** The usual next step for each status, as the incident page's main button. */
const NEXT_STEP: Partial<Record<IncidentStatus, { to: IncidentStatus; label: string; title: string }>> = {
  open: { to: "mitigating", label: "Pick up incident", title: "Move to Mitigating: it becomes yours and paging stops" },
  acknowledged: { to: "mitigating", label: "Pick up incident", title: "Move to Mitigating: it becomes yours and paging stops" },
  mitigating: { to: "resolved", label: "Move to Review", title: "The fix is in: someone checks it before closing" },
  resolved: { to: "closed", label: "Close incident", title: "Mark it completely finished" },
};

/** Other moves people sometimes need, kept in a small menu beside the button. */
const OTHER_LABELS: Partial<Record<IncidentStatus, string>> = {
  open: "Reopen (back to Open)",
  mitigating: "Move to Mitigating",
  resolved: "Move to Review",
  closed: "Close incident",
};

/**
 * The incident page's status control (FR-15): one button for the usual next
 * step (Pick up → Move to Review → Close), plus a menu for the rarer moves,
 * such as reopening from Review. Closing asks what caused it and what fixed it (FR-12). Viewers, and closed
 * incidents, get nothing here (the status badge shows where it stands).
 */
export function NextStepControl({
  incident,
  onChanged,
}: {
  incident: Pick<Incident, "id" | "status" | "root_cause" | "fix">;
  onChanged?: (updated: Incident) => void;
}) {
  const { api } = useAuth();
  const me = useMe();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [resolution, setResolution] = useState(() => resolutionOf(incident));
  const causeRef = useRef<HTMLTextAreaElement>(null);
  const cancelClose = useCallback(() => setConfirmClose(false), []);

  const step = NEXT_STEP[incident.status];
  if (!worksIncidents(me) || !step) return null;
  const others = CURRENT_STATUSES.filter((s) => s !== step.to && canMoveTo(incident.status, s));

  async function change(target: IncidentStatus) {
    setSaving(true);
    setError(null);
    try {
      const updated =
        target === "closed"
          ? await api.changeStatus(incident.id, target, undefined, {
              root_cause: resolution.root_cause.trim(),
              fix: resolution.fix.trim(),
            })
          : await api.changeStatus(incident.id, target);
      onChanged?.(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't change the status.");
    } finally {
      setSaving(false);
    }
  }

  function choose(target: IncidentStatus) {
    if (target === "closed") {
      // Start from what is recorded, unless something was already typed here.
      if (!resolution.root_cause && !resolution.fix) setResolution(resolutionOf(incident));
      setConfirmClose(true);
    } else void change(target);
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex">
        <Button
          size="lg"
          disabled={saving}
          title={step.title}
          onClick={() => choose(step.to)}
          className={cn("rounded-lg px-4", others.length && "rounded-r-none")}
        >
          {saving ? "Saving…" : step.label}
        </Button>
        {others.length ? (
          <Menu.Root>
            <Menu.Trigger
              aria-label="Other status changes"
              disabled={saving}
              className="inline-flex h-9 items-center rounded-r-lg border-l border-primary-foreground/20 bg-primary px-2 text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              <ChevronDown className="size-4" aria-hidden />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner sideOffset={4} align="end" className="z-50">
                <Menu.Popup className="min-w-48 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none">
                  {others.map((s) => (
                    <Menu.Item
                      key={s}
                      onClick={() => choose(s)}
                      className="block cursor-pointer rounded-md px-2.5 py-1.5 outline-none data-[highlighted]:bg-muted"
                    >
                      {OTHER_LABELS[s] ?? STATUS_LABELS[s]}
                    </Menu.Item>
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        ) : null}
      </div>
      {error ? (
        <span role="alert" className="max-w-72 text-right text-xs text-destructive">
          {error}
        </span>
      ) : null}
      <ConfirmDialog
        open={confirmClose}
        title="Close this incident?"
        confirmLabel="Yes, close it"
        destructive
        wide
        initialFocus={causeRef}
        confirmDisabled={!resolutionReady(resolution)}
        onCancel={cancelClose}
        onConfirm={() => {
          setConfirmClose(false);
          void change("closed");
        }}
      >
        <p className="mb-4">
          A closed incident can&apos;t be reopened. Write down what happened, so the next person who meets this problem
          can fix it faster.
        </p>
        <ResolutionFields value={resolution} onChange={setResolution} idPrefix="close" firstRef={causeRef} />
      </ConfirmDialog>
    </div>
  );
}
