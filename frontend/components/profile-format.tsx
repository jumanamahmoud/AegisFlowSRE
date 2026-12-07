"use client";

import { Download } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { NOTES_EXAMPLE, PROFILE_FIELDS, PROFILE_JSON, PROFILE_YAML } from "@/lib/profile-example";

const EXAMPLES = {
  yaml: { label: "YAML", filename: "profile-example.yaml", text: PROFILE_YAML },
  json: { label: "JSON", filename: "profile-example.json", text: PROFILE_JSON },
  notes: { label: "Notes (Markdown)", filename: "notes-example.md", text: NOTES_EXAMPLE },
};

type Kind = keyof typeof EXAMPLES;

/** What the files must look like: an example of each kind and every field of the profile. */
export function ProfileFormat() {
  const [kind, setKind] = useState<Kind>("yaml");
  const example = EXAMPLES[kind];

  return (
    <Card>
      <CardHeader
        title="File format"
        description="Start from an example. YAML and JSON use the same fields; fields that aren't listed are rejected"
      />
      <CardBody className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Example file">
            {(Object.keys(EXAMPLES) as Kind[]).map((k) => (
              <Button
                key={k}
                size="sm"
                variant={k === kind ? "secondary" : "ghost"}
                aria-pressed={k === kind}
                onClick={() => setKind(k)}
              >
                {EXAMPLES[k].label}
              </Button>
            ))}
          </div>
          <a
            href={`data:text/plain;charset=utf-8,${encodeURIComponent(example.text)}`}
            download={example.filename}
            className="inline-flex items-center gap-1 text-sm underline underline-offset-4"
          >
            <Download className="size-4" aria-hidden />
            Download {example.filename}
          </a>
        </div>
        <pre
          aria-label="Example"
          tabIndex={0}
          className="max-h-64 overflow-auto rounded-lg border bg-muted/50 p-3 font-mono text-xs leading-relaxed"
        >
          {example.text}
        </pre>

        {kind === "notes" ? (
          <p className="text-sm text-muted-foreground">
            Notes are free text in a .md file, with no fixed headings: up to 64 KB and 40,000 characters. Leave out
            passwords, keys and personal data.
          </p>
        ) : (
          <details className="text-sm">
            <summary className="cursor-pointer font-medium">All profile fields</summary>
            <dl className="mt-2 divide-y">
              {PROFILE_FIELDS.map((f) => (
                <div key={f.name} className="grid gap-1 py-2 sm:grid-cols-[17rem_minmax(0,1fr)]">
                  <dt className="flex items-start gap-2">
                    <code className="text-xs break-all">{f.name}</code>
                    {f.required ? <Badge tone="info">Required</Badge> : null}
                  </dt>
                  <dd className="text-muted-foreground">{f.description}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </CardBody>
    </Card>
  );
}
