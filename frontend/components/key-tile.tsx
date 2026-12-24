import { cn } from "cn";

/** One key point: what it is, the answer in large type, and a line of context. */
export function KeyTile({
  label,
  value,
  note,
  tone,
  href,
  long = false,
}: {
  label: string;
  value: React.ReactNode;
  note?: React.ReactNode;
  tone?: "danger" | "warning";
  /** Opens the tab with the details. */
  href?: string;
  /** Words instead of a number: smaller type. */
  long?: boolean;
}) {
  const body = (
    <>
      <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{label}</p>
      <p
        className={cn(
          "font-heading font-bold tracking-tight break-words",
          long ? "text-lg leading-snug" : "text-3xl",
          tone === "danger" && "text-red-700 dark:text-red-300",
          tone === "warning" && "text-amber-700 dark:text-amber-300",
        )}
      >
        {value}
      </p>
      {note ? <p className="text-sm break-words text-muted-foreground">{note}</p> : null}
    </>
  );
  const box = "flex h-full flex-col gap-1 rounded-xl border bg-card p-5 shadow-xs";
  return href ? (
    <a href={href} aria-label={label} className={cn(box, "transition-colors hover:border-foreground/30 hover:bg-muted/40")}>
      {body}
    </a>
  ) : (
    <div role="group" aria-label={label} className={box}>
      {body}
    </div>
  );
}
