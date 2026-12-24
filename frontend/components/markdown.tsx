import ReactMarkdown from "react-markdown";

import { CodeBlock } from "@/components/code-block";
import { remarkInlineTags } from "@/lib/rich-text";

// Renders the AI analysis and runbooks. The text can come from alert content, so it
// is untrusted: react-markdown never renders raw HTML (only the bare <u>, <sup>,
// <sub> and <s> are understood, see lib/rich-text.ts), and links are made safe
// and open in a new tab without access to this page.

/** "[E2]", "[R1]" or "[E1, P3]" in the AI analysis, not already a Markdown link. */
const CITATION = /\[([ERP]\d+(?:\s*,\s*[ERP]\d+)*)\](?!\()/g;

/** What a tag points at: evidence (E), a runbook (R) or a past incident (P). */
const TAG_NAMES: Record<string, string> = { E: "Evidence", R: "Runbook", P: "Past incident" };

function tagHref(tag: string): string {
  return `#${tag.startsWith("E") ? "evidence" : "knowledge"}-${tag}`;
}

/** The tag in a citation link, or null for an ordinary link. */
function citedTag(href: string | undefined): string | null {
  return href?.match(/^#(?:evidence|knowledge)-([ERP]\d+)$/)?.[1] ?? null;
}

/** Every tag a text cites. */
export function tagsIn(text: string | null | undefined): Set<string> {
  return new Set([...(text ?? "").matchAll(CITATION)].flatMap((m) => m[1].split(/\s*,\s*/)));
}

/** Turns the tags the AI cites into links to the card that shows them.
 * Only tags that exist become links, so a made-up tag stays plain text. */
export function linkCitations(text: string, ids: ReadonlySet<string>): string {
  return text.replace(CITATION, (whole, list: string) => {
    const tags = list.split(/\s*,\s*/);
    if (!tags.every((t) => ids.has(t))) return whole;
    return tags.map((t) => `[${t}](${tagHref(t)})`).join(" ");
  });
}

export function Markdown({ children, citations }: { children: string; citations?: ReadonlySet<string> }) {
  const text = citations && citations.size ? linkCitations(children, citations) : children;
  return (
    <div className="space-y-3 text-sm leading-relaxed">
      <ReactMarkdown
        remarkPlugins={[remarkInlineTags]}
        components={{
          h1: (props) => <h3 className="pt-1 text-lg font-semibold" {...props} />,
          h2: (props) => <h3 className="pt-1 text-base font-semibold" {...props} />,
          h3: (props) => <h4 className="pt-1 font-semibold" {...props} />,
          p: (props) => <p {...props} />,
          ul: (props) => <ul className="list-disc space-y-1 pl-5" {...props} />,
          ol: (props) => <ol className="list-decimal space-y-1 pl-5" {...props} />,
          blockquote: (props) => <blockquote className="border-l-2 pl-3" {...props} />,
          strong: (props) => <strong className="font-semibold" {...props} />,
          code: (props) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.8em]" {...props} />,
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ href, children }) =>
            citedTag(href) ? (
              <a
                href={href}
                aria-label={`${TAG_NAMES[citedTag(href)![0]]} ${citedTag(href)}`}
                className="rounded bg-sky-100 px-1 py-px font-mono text-[0.75em] font-semibold text-sky-800 no-underline hover:bg-sky-200 dark:bg-sky-950 dark:text-sky-200"
              >
                {children}
              </a>
            ) : (
              <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="underline underline-offset-2">
                {children}
              </a>
            ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
