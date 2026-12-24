// Turns the steps of a runbook from Markdown (how they are stored, searched and
// given to the AI) into what the editor shows, and back.
//
// Markdown has no underline, superscript, subscript or strikethrough, so those are
// stored as the bare tags <u>, <sup>, <sub> and <s>. Nothing else in angle brackets
// means anything: other tags, and these with attributes, stay plain text.

import { fromMarkdown } from "mdast-util-from-markdown";
import { toMarkdown } from "mdast-util-to-markdown";

/** A Markdown syntax tree node, as loosely as this file needs it. */
interface Node {
  type: string;
  value?: string;
  children?: Node[];
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  spread?: boolean | null;
  url?: string;
  alt?: string | null;
  lang?: string | null;
  data?: { hName: string };
}

const TAG = /^<(\/?)(u|sup|sub|s)>$/;

/** Pairs `<u>`…`</u>` and the like among the children of each node. */
function pairTags(node: Node): void {
  if (!node.children) return;
  const out: Node[] = [];
  for (const child of node.children) {
    pairTags(child);
    const tag = child.type === "html" ? child.value?.match(TAG) : null;
    if (tag?.[1]) {
      const open = out.findLastIndex((n) => n.type === "html" && n.value === `<${tag[2]}>`);
      if (open >= 0) {
        const inside = out.splice(open).slice(1);
        out.push({ type: "inlineTag", data: { hName: tag[2] }, children: inside });
        continue;
      }
    }
    out.push(child);
  }
  node.children = out;
}

/** For react-markdown: shows the four tags above as formatting. */
export function remarkInlineTags() {
  return (tree: unknown) => pairTags(tree as Node);
}

// --- Markdown to what the editor shows ------------------------------------------

export function safeLink(url: string | null | undefined): string | null {
  return url && /^(https?:\/\/|mailto:)/i.test(url.trim()) ? url.trim() : null;
}

const SIMPLE: Record<string, string> = {
  paragraph: "p",
  strong: "strong",
  emphasis: "em",
  listItem: "li",
  blockquote: "blockquote",
  thematicBreak: "hr",
  break: "br",
};

function toDom(node: Node, doc: Document): globalThis.Node {
  const make = (tag: string, text?: string) => {
    const el = doc.createElement(tag);
    if (text !== undefined) el.textContent = text;
    for (const child of node.children ?? []) el.append(toDom(child, doc));
    return el;
  };
  switch (node.type) {
    case "text":
      return doc.createTextNode((node.value ?? "").replace(/\n/g, " "));
    case "heading":
      return make(`h${Math.min(node.depth ?? 1, 3)}`);
    case "list": {
      const el = make(node.ordered ? "ol" : "ul");
      if (node.ordered && node.start && node.start !== 1) el.setAttribute("start", String(node.start));
      return el;
    }
    case "listItem": {
      const el = make("li");
      // One paragraph in a list item is just its text.
      const only = [...el.children].filter((c) => c.tagName === "P");
      if (only.length === 1 && el.firstChild === only[0]) only[0].replaceWith(...only[0].childNodes);
      return el;
    }
    case "inlineCode":
      return make("code", node.value ?? "");
    case "code": {
      const el = make("pre", node.value ?? "");
      if (node.lang) el.dataset.lang = node.lang;
      return el;
    }
    case "link": {
      const el = make("a");
      const url = safeLink(node.url);
      if (url) el.setAttribute("href", url);
      return el;
    }
    case "image":
      return doc.createTextNode(node.alt || node.url || "");
    case "inlineTag":
      return make(node.data!.hName);
    default:
      return SIMPLE[node.type] ? make(SIMPLE[node.type]) : doc.createTextNode(node.value ?? "");
  }
}

export function markdownToFragment(markdown: string, doc: Document = document): DocumentFragment {
  const tree = fromMarkdown(markdown) as Node;
  pairTags(tree);
  const fragment = doc.createDocumentFragment();
  for (const child of tree.children ?? []) fragment.append(toDom(child, doc));
  return fragment;
}

// --- What the editor shows to Markdown ------------------------------------------

/** From the outside in, when several apply to the same words. */
const MARKS = ["strong", "emphasis", "u", "s", "sup", "sub", "code"] as const;
type Mark = (typeof MARKS)[number];

const MARK_TAGS: Record<string, Mark> = {
  B: "strong", STRONG: "strong", I: "emphasis", EM: "emphasis", U: "u", INS: "u",
  S: "s", STRIKE: "s", DEL: "s", SUP: "sup", SUB: "sub", CODE: "code", KBD: "code", TT: "code",
};

const BLOCKS = new Set([
  "P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "PRE", "BLOCKQUOTE", "HR",
  "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FIGURE", "TABLE", "THEAD", "TBODY", "TFOOT",
  "TR", "DL", "DT", "DD", "FORM",
]);
const SKIPPED = new Set(["STYLE", "SCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK", "NOSCRIPT"]);

interface Run {
  text: string;
  marks: ReadonlySet<Mark>;
  href: string | null;
}
const LINE_BREAK = "\n";

function isElement(node: globalThis.Node): node is HTMLElement {
  return node.nodeType === 1;
}

/** Formatting that pasted text carries in its style instead of a tag. */
function styledMarks(el: HTMLElement, marks: Set<Mark>): void {
  const { fontWeight, fontStyle, textDecoration, textDecorationLine, verticalAlign } = el.style ?? {};
  if (fontWeight) {
    if (fontWeight === "bold" || Number(fontWeight) >= 600) marks.add("strong");
    else marks.delete("strong");
  }
  if (fontStyle) {
    if (fontStyle === "italic") marks.add("emphasis");
    else marks.delete("emphasis");
  }
  const line = `${textDecoration ?? ""} ${textDecorationLine ?? ""}`;
  if (line.includes("underline") && el.tagName !== "A") marks.add("u");
  if (line.includes("line-through")) marks.add("s");
  if (verticalAlign === "super") marks.add("sup");
  if (verticalAlign === "sub") marks.add("sub");
}

function collectRuns(node: globalThis.Node, marks: ReadonlySet<Mark>, href: string | null, runs: Run[]): void {
  if (node.nodeType === 3) {
    const text = (node.nodeValue ?? "").replace(/\u200b/g, "").replace(/[\s\u00a0]+/g, " ");
    if (text) runs.push({ text, marks, href });
    return;
  }
  if (!isElement(node) || SKIPPED.has(node.tagName)) return;
  if (node.tagName === "BR") {
    runs.push({ text: LINE_BREAK, marks: new Set(), href: null });
    return;
  }
  const inner = new Set(marks);
  if (MARK_TAGS[node.tagName]) inner.add(MARK_TAGS[node.tagName]);
  styledMarks(node, inner);
  const link = node.tagName === "A" ? safeLink(node.getAttribute("href")) : null;
  for (const child of node.childNodes) collectRuns(child, inner, link ?? href, runs);
}

const same = (a: Run, b: Run) =>
  a.href === b.href && a.marks.size === b.marks.size && [...a.marks].every((m) => b.marks.has(m));

/** Markdown can't mark a space at the edge of bold or italic words, so a space
 * keeps only the formatting that the words on both sides of it share. */
function tidyRuns(runs: Run[]): Run[] {
  const parts: Run[] = [];
  for (const run of runs) {
    if (run.text === LINE_BREAK) parts.push(run);
    else for (const text of run.text.match(/ +|[^ ]+/g) ?? []) parts.push({ ...run, text });
  }
  const none: Run = { text: "", marks: new Set(), href: null };
  const spaced: Run[] = [];
  parts.forEach((part, i) => {
    if (part.text.trim() || part.text === LINE_BREAK) return void spaced.push(part);
    const before = spaced.at(-1) ?? none;
    const after = parts.slice(i + 1).find((p) => p.text === LINE_BREAK || p.text.trim()) ?? none;
    // No spaces at either end of a line, and never two in a row.
    if (!before.text || before.text === LINE_BREAK || before.text.endsWith(" ")) return;
    if (!after.text || after.text === LINE_BREAK) return;
    spaced.push({
      text: " ",
      marks: new Set([...before.marks].filter((m) => after.marks.has(m))),
      href: before.href === after.href ? before.href : null,
    });
  });
  while (spaced[0]?.text === LINE_BREAK) spaced.shift();
  while (spaced.at(-1)?.text === LINE_BREAK) spaced.pop();
  const merged: Run[] = [];
  for (const run of spaced) {
    const last = merged.at(-1);
    if (last && last.text !== LINE_BREAK && run.text !== LINE_BREAK && same(last, run)) last.text += run.text;
    else merged.push({ ...run });
  }
  return merged;
}

/** Splits into the longest stretches for which `key` stays the same. */
function stretches<K>(runs: Run[], key: (run: Run) => K): [K, Run[]][] {
  const out: [K, Run[]][] = [];
  for (const run of runs) {
    const k = key(run);
    const last = out.at(-1);
    if (last && last[0] === k) last[1].push(run);
    else out.push([k, [run]]);
  }
  return out;
}

function nest(runs: Run[], level = 0): Node[] {
  if (level === MARKS.length)
    return runs.map((r) => (r.text === LINE_BREAK ? { type: "break" } : { type: "text", value: r.text }));
  const mark = MARKS[level];
  return stretches(runs, (r) => r.marks.has(mark)).flatMap(([on, part]): Node[] => {
    if (!on) return nest(part, level + 1);
    if (mark === "code") return [{ type: "inlineCode", value: part.map((r) => r.text).join("") }];
    const children = nest(part, level + 1);
    if (mark === "strong" || mark === "emphasis") return [{ type: mark, children }];
    return [{ type: "html", value: `<${mark}>` }, ...children, { type: "html", value: `</${mark}>` }];
  });
}

function phrasing(nodes: globalThis.Node[]): Node[] {
  const runs: Run[] = [];
  for (const node of nodes) collectRuns(node, new Set(), null, runs);
  return stretches(tidyRuns(runs), (r) => r.href).flatMap(([href, part]) =>
    href ? [{ type: "link", url: href, children: nest(part) }] : nest(part),
  );
}

function codeText(node: globalThis.Node): string {
  if (node.nodeType === 3) return (node.nodeValue ?? "").replace(/\u00a0/g, " ").replace(/\u200b/g, "");
  if (!isElement(node)) return "";
  if (node.tagName === "BR") return "\n";
  const text = [...node.childNodes].map(codeText).join("");
  return BLOCKS.has(node.tagName) && node.tagName !== "PRE" && node.nextSibling && !text.endsWith("\n") ? `${text}\n` : text;
}

function blocks(parent: globalThis.Node): Node[] {
  const out: Node[] = [];
  let inline: globalThis.Node[] = [];
  const flush = () => {
    const children = phrasing(inline);
    inline = [];
    if (children.length) out.push({ type: "paragraph", children });
  };
  for (const child of parent.childNodes) {
    if (!isElement(child)) {
      inline.push(child);
      continue;
    }
    if (SKIPPED.has(child.tagName)) continue;
    if (!BLOCKS.has(child.tagName)) {
      // Pasted pages can wrap whole paragraphs in an inline element.
      if ([...child.querySelectorAll("*")].some((el) => BLOCKS.has(el.tagName))) {
        flush();
        out.push(...blocks(child));
      } else inline.push(child);
      continue;
    }
    flush();
    out.push(...block(child, out));
  }
  flush();
  return out;
}

function block(el: HTMLElement, before: Node[]): Node[] {
  const heading = el.tagName.match(/^H([1-6])$/);
  if (heading) {
    const children = phrasing([el]).filter((n) => n.type !== "break");
    return children.length ? [{ type: "heading", depth: Math.min(Number(heading[1]), 3), children }] : [];
  }
  switch (el.tagName) {
    case "HR":
      return [{ type: "thematicBreak" }];
    case "PRE": {
      const value = codeText(el).replace(/\n$/, "");
      if (!value.trim()) return [];
      // The browser can split one code block into several: put them back together.
      const last = before.at(-1);
      if (last?.type === "code" && el.previousElementSibling?.tagName === "PRE") {
        last.value += `\n${value}`;
        return [];
      }
      return [{ type: "code", lang: el.dataset.lang || null, value }];
    }
    case "BLOCKQUOTE": {
      const children = blocks(el);
      return children.length ? [{ type: "blockquote", children }] : [];
    }
    case "UL":
    case "OL":
      return list(el);
    default:
      return blocks(el);
  }
}

function list(el: HTMLElement): Node[] {
  const items: Node[] = [];
  for (const child of el.children) {
    const nested = child.tagName === "UL" || child.tagName === "OL";
    const content = nested ? list(child as HTMLElement) : blocks(child);
    // Browsers put a nested list beside its step instead of inside it.
    if (nested && items.length) items.at(-1)!.children!.push(...content);
    else if (content.length) items.push({ type: "listItem", spread: false, children: content });
  }
  if (!items.length) return [];
  for (const item of items) item.spread = item.children!.filter((c) => c.type === "paragraph").length > 1;
  const ordered = el.tagName === "OL";
  const start = Number(el.getAttribute("start")) || 1;
  return [{ type: "list", ordered, start: ordered ? start : null, spread: false, children: items }];
}

export function domToMarkdown(root: globalThis.Node): string {
  const tree = { type: "root", children: blocks(root) };
  return toMarkdown(tree as Parameters<typeof toMarkdown>[0], {
    bullet: "-",
    fences: true,
    listItemIndent: "one",
    rule: "-",
  }).trim();
}

/** Pasted text that was clearly written in Markdown, such as a runbook from elsewhere. */
export function looksLikeMarkdown(text: string): boolean {
  return /\*\*\S[^*\n]*\*\*|^```|^#{2,6} \S/m.test(text);
}
