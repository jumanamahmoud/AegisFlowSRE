import ReactMarkdown from "react-markdown";

// Renders the AI analysis. The text is derived from alert content, so it is
// untrusted: react-markdown never renders raw HTML, and links are made safe
// and open in a new tab without access to this page.

export function Markdown({ children }: { children: string }) {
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
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="underline underline-offset-2">
              {children}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
