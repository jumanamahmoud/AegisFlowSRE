"use client";

// An in-page confirmation dialog. (Browser popups from window.confirm are
// blocked in some browsers and embedded views, so they can't be relied on.)

import { cn } from "cn";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";

export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = false,
  confirmDisabled = false,
  wide = false,
  initialFocus,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  children?: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** Keep the confirm button off, e.g. until the person types what they're confirming. */
  confirmDisabled?: boolean;
  /** More room, for a dialog with fields in it. */
  wide?: boolean;
  /** What gets the keyboard when it opens (default: the cancel button). */
  initialFocus?: React.RefObject<HTMLElement | null>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) (initialFocus ?? cancelRef).current?.focus();
  }, [open, initialFocus]); // only when it opens, so typing in a field keeps the cursor there

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-body"
        className={cn(
          "max-h-full w-full overflow-y-auto rounded-xl border bg-card p-5 text-left text-card-foreground shadow-lg",
          wide ? "max-w-lg" : "max-w-sm",
        )}
      >
        <h2 id="confirm-dialog-title" className="text-base font-semibold">
          {title}
        </h2>
        {children ? (
          <div id="confirm-dialog-body" className="mt-2 text-sm text-muted-foreground">
            {children}
          </div>
        ) : null}
        <div className="mt-5 flex justify-end gap-2">
          <Button ref={cancelRef} variant="outline" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            onClick={onConfirm}
            disabled={confirmDisabled}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
