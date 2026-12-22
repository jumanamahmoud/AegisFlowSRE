import ReactMarkdown from "react-markdown";

// Renders the AI analysis. The text is derived from alert content, so it is
// untrusted: react-markdown never renders raw HTML, and links are made safe
// and open in a new tab without access to this page.

/** "[E2]" or "[E1, E3]" in the AI analysis, not already a Markdown link. */
const CITATION = /\[(E\d+(?:\s*,\s*E\d+)*)\](?!\()/g;

/** Turns the evidence tags the AI cites into links to the Evidence card.
 * Only tags that exist become links, so a made-up tag stays plain text. */
export function linkCitations(text: string, ids: ReadonlySet<string>): string {
  return text.replace(CITATION, (whole, list: string) => {
    const tags = list.split(/\s*,\s*/);
    if (!tags.every((t) => ids.has(t))) return whole;
    return tags.map((t) => `[${t}](#evidence-${t})`).join(" ");
  });
}

export function Markdown({ children, citations }: { children: string; citations?: ReadonlySet<string> }) {
  const text = citations && citations.size ? linkCitations(children, citations) : children;
  return (
    <div className="space-y-3 text-sm leading-relaxed">
      <ReactMarkdown
        components={{
          h1: (props) => <h3 className="pt-1 text-base font-semibold" {...props} />,
          h2: (props) => <h3 className="pt-1 text-base font-semibold" {...props} />,
          h3: (props) => <h4 className="pt-1 font-semibold" {...props} />,
          p: (props) => <p {...props} />,
          ul: (props) => <ul className="list-disc space-y-1 pl-5" {...props} />,
          ol: (props) => <ol className="list-decimal space-y-1 pl-5" {...props} />,
          strong: (props) => <strong className="font-semibold" {...props} />,
          code: (props) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.8em]" {...props} />,
          pre: (props) => <pre className="overflow-x-auto rounded-lg bg-muted p-3 text-xs" {...props} />,
          a: ({ href, children }) =>
            href?.startsWith("#evidence-") ? (
              <a
                href={href}
                aria-label={`Evidence ${href.slice("#evidence-".length)}`}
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
