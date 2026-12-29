"use client";

import { cn } from "cn";
import { useState } from "react";

export interface Column {
  /** The day or week, e.g. "7 – 13 Dec". */
  label: string;
  /** Null: nothing to show, which isn't the same as 0. */
  value: number | null;
  /** Said with the value, e.g. "8 incidents". */
  note?: string;
}

/** One number per day or week, as columns. Point at one, or use the arrow keys, to read it. */
export function ColumnChart({ name, columns, format }: { name: string; columns: Column[]; format: (value: number) => string }) {
  const [at, setAt] = useState<number | null>(null);
  const known = columns.flatMap((c) => (c.value === null ? [] : [c.value]));
  if (!known.length) return <p className="py-8 text-center text-sm text-muted-foreground">Nothing to show for these days.</p>;
  const high = Math.max(...known);
  const shown = at === null ? null : columns[Math.min(at, columns.length - 1)];
  const middle = at === null ? 0 : ((at + 0.5) / columns.length) * 100;

  function key(e: React.KeyboardEvent) {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!by) return;
    e.preventDefault();
    setAt((i) => Math.max(0, Math.min(columns.length - 1, i === null ? (by > 0 ? 0 : columns.length - 1) : i + by)));
  }

  return (
    <div>
      <p className="mb-1 text-right text-xs text-muted-foreground tabular-nums">Highest {format(high)}</p>
      <div
        role="img"
        tabIndex={0}
        aria-label={`${name}, ${columns[0].label} to ${columns[columns.length - 1].label}: highest ${format(high)}`}
        className="relative flex h-32 items-stretch border-t border-b outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerLeave={() => setAt(null)}
        onKeyDown={key}
        onBlur={() => setAt(null)}
      >
        {columns.map((c, i) => (
          <div key={c.label} data-column className={cn("flex min-w-0 flex-1 items-end justify-center px-px", i === at && "bg-muted/60")} onPointerEnter={() => setAt(i)}>
            {c.value ? (
              <span
                className="block min-h-0.5 w-full max-w-6 rounded-t bg-[#257de0] dark:bg-[#338ced]"
                style={{ height: `${(c.value / high) * 100}%` }}
              />
            ) : null}
          </div>
        ))}
        {shown ? (
          <span
            role="status"
            className="pointer-events-none absolute -top-9 z-10 rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap shadow-sm"
            style={middle > 50 ? { right: `${100 - middle}%` } : { left: `${middle}%` }}
          >
            <strong>{shown.value === null ? "None" : format(shown.value)}</strong>{" "}
            <span className="text-muted-foreground">
              {shown.label}
              {shown.note ? ` · ${shown.note}` : ""}
            </span>
          </span>
        ) : null}
      </div>
      <p className="mt-1 flex justify-between text-xs text-muted-foreground">
        <span>{columns[0].label}</span>
        {columns.length > 1 ? <span>{columns[columns.length - 1].label}</span> : null}
      </p>
    </div>
  );
}
