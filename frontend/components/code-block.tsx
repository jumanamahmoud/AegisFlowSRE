"use client";

import { Check, Copy } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";

/** A block of code with a button that copies it, so nobody retypes a command. */
export function CodeBlock({ children }: { children?: React.ReactNode }) {
  const code = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");

  async function copy() {
    try {
      await navigator.clipboard.writeText((code.current?.textContent ?? "").replace(/\n$/, ""));
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
    setTimeout(() => setCopied("no"), 2000);
  }

  return (
    <div className="rounded-lg bg-muted">
      <div className="flex justify-end px-1.5 pt-1.5">
        <Button type="button" size="xs" variant="ghost" onClick={() => void copy()}>
          {copied === "yes" ? <Check aria-hidden /> : <Copy aria-hidden />}
          <span role="status">
            {copied === "yes" ? "Copied" : copied === "failed" ? "Couldn't copy: select it instead" : "Copy"}
          </span>
        </Button>
      </div>
      <pre ref={code} className="overflow-x-auto px-3 pb-3 text-xs [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-[1em]">
        {children}
      </pre>
    </div>
  );
}
