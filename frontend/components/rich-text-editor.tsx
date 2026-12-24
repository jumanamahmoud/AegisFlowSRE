"use client";

// A small text editor with a formatting bar. It shows the formatting itself, never
// the Markdown symbols it is stored as (lib/rich-text.ts turns one into the other).
//
// Editing uses the browser's own commands (document.execCommand). They are marked as
// deprecated but every browser keeps them, and they give us undo and the usual
// keyboard shortcuts without another library.

import {
  Bold,
  Code,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  type LucideIcon,
  Redo2,
  RemoveFormatting,
  Strikethrough,
  Subscript,
  Superscript,
  Underline,
  Undo2,
} from "lucide-react";
import { cn } from "cn";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/field";
import { domToMarkdown, looksLikeMarkdown, markdownToFragment, safeLink } from "@/lib/rich-text";

const STYLES = [
  { value: "p", label: "Normal text" },
  { value: "h1", label: "Heading 1" },
  { value: "h2", label: "Heading 2" },
  { value: "h3", label: "Heading 3" },
  { value: "pre", label: "Code block" },
];

interface Tool {
  command: string;
  label: string;
  icon: LucideIcon;
}
const TEXT_TOOLS: Tool[] = [
  { command: "bold", label: "Bold", icon: Bold },
  { command: "italic", label: "Italic", icon: Italic },
  { command: "underline", label: "Underline", icon: Underline },
  { command: "strikeThrough", label: "Strikethrough", icon: Strikethrough },
  { command: "superscript", label: "Superscript", icon: Superscript },
  { command: "subscript", label: "Subscript", icon: Subscript },
];
const LIST_TOOLS: Tool[] = [
  { command: "insertUnorderedList", label: "Bulleted list", icon: List },
  { command: "insertOrderedList", label: "Numbered list", icon: ListOrdered },
];
const SHORTCUTS: Record<string, string> = { bold: "Ctrl+B", italic: "Ctrl+I", underline: "Ctrl+U" };
const OPPOSITE: Record<string, string> = { superscript: "subscript", subscript: "superscript" };

const CONTENT = [
  "px-4 py-3 text-sm leading-relaxed outline-none wrap-anywhere",
  // Not only direct children: browsers put lists inside the paragraph they were made from.
  "[&_:is(p,ul,ol,pre,h1,h2,h3,blockquote,hr)+:is(p,ul,ol,pre,h1,h2,h3,blockquote,hr)]:mt-3",
  "[&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold",
  "[&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li+li]:mt-1 [&_li>pre]:my-2",
  "[&_a]:underline [&_a]:underline-offset-2 [&_blockquote]:border-l-2 [&_blockquote]:pl-3",
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.8em]",
  "[&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:whitespace-pre-wrap",
  // The browser recognises these by their alignment, which the page's base style removes.
  "[&_sup]:static [&_sup]:align-super [&_sub]:static [&_sub]:align-sub",
].join(" ");

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function run(command: string, value?: string): void {
  document.execCommand(command, false, value);
}

function isOn(command: string): boolean {
  try {
    return document.queryCommandState(command);
  } catch {
    return false;
  }
}

export function RichTextEditor({
  id,
  initial,
  onChange,
  labelledBy,
  placeholder,
  invalid = false,
  small = false,
}: {
  id: string;
  /** Markdown to start from. Later changes to it are ignored. */
  initial: string;
  /** Called with the Markdown after every change. */
  onChange: (markdown: string) => void;
  labelledBy: string;
  placeholder?: string;
  invalid?: boolean;
  /** For a section that is usually a line or two. */
  small?: boolean;
}) {
  const editor = useRef<HTMLDivElement>(null);
  const start = useRef(initial);
  /** Where the cursor was, for controls that take the focus. */
  const range = useRef<Range | null>(null);
  const [empty, setEmpty] = useState(!initial.trim());
  const [active, setActive] = useState<ReadonlySet<string>>(new Set());
  const [style, setStyle] = useState("p");
  const [link, setLink] = useState<string | null>(null);
  const [linkError, setLinkError] = useState(false);

  useEffect(() => {
    const el = editor.current!;
    el.replaceChildren(markdownToFragment(start.current));
    if (!el.firstChild) el.innerHTML = "<p><br></p>";
  }, []);

  /** The nearest element of this kind around the cursor, inside the editor. */
  const around = useCallback((selector: string): HTMLElement | null => {
    const node = range.current?.startContainer;
    const from = node instanceof HTMLElement ? node : node?.parentElement;
    const found = from?.closest<HTMLElement>(selector) ?? null;
    return found && found !== editor.current && editor.current?.contains(found) ? found : null;
  }, []);

  const look = useCallback(() => {
    const selection = document.getSelection();
    if (!selection?.rangeCount || !editor.current?.contains(selection.anchorNode)) return;
    range.current = selection.getRangeAt(0).cloneRange();
    const on = [...TEXT_TOOLS, ...LIST_TOOLS].map((t) => t.command).filter(isOn);
    if (around("code")) on.push("code");
    if (around("a")) on.push("link");
    setActive(new Set(on));
    setStyle(around("h1,h2,h3,pre")?.tagName.toLowerCase() ?? "p");
  }, [around]);

  useEffect(() => {
    document.addEventListener("selectionchange", look);
    return () => document.removeEventListener("selectionchange", look);
  }, [look]);

  function changed() {
    const el = editor.current!;
    // Joining two lines makes the browser copy the look of one into the other.
    for (const styled of el.querySelectorAll("[style]")) styled.removeAttribute("style");
    if (!el.firstChild) {
      el.innerHTML = "<p><br></p>";
      document.getSelection()?.setPosition(el.firstChild, 0);
    }
    setEmpty(!el.textContent?.trim() && !el.querySelector("li,pre,hr"));
    onChange(domToMarkdown(el));
    look();
  }

  /** Puts the cursor back in the text, then changes something there. */
  function edit(change: () => void) {
    const el = editor.current!;
    el.focus();
    const selection = document.getSelection();
    if (range.current && el.contains(range.current.startContainer)) {
      selection?.removeAllRanges();
      selection?.addRange(range.current);
    } else {
      selection?.selectAllChildren(el);
      selection?.collapseToEnd();
      look();
    }
    run("defaultParagraphSeparator", "p");
    run("styleWithCSS", "false");
    change();
    changed();
  }

  function apply(command: string) {
    edit(() => {
      const other = OPPOSITE[command];
      if (other && isOn(other)) run(other);
      run(command);
    });
  }

  function select(node: globalThis.Node) {
    document.getSelection()?.selectAllChildren(node);
  }

  function toggleCode() {
    edit(() => {
      const code = around("code");
      const selection = document.getSelection();
      if (code && selection?.isCollapsed) {
        // Carry on in normal text after the code.
        const after = document.createTextNode(" ");
        code.after(after);
        selection.setPosition(after, 1);
      } else if (code) {
        const text = document.createTextNode(code.textContent ?? "");
        code.replaceWith(text);
        selection?.selectAllChildren(text.parentNode!);
        selection?.setBaseAndExtent(text, 0, text, text.length);
      } else if (selection && !around("pre")) {
        const text = selection.toString();
        if (text.includes("\n")) return;
        run("insertHTML", `<code>${escapeHtml(text || "code")}</code>`);
        // Keep it selected, as the other buttons do, so pressing again undoes it.
        const end = document.getSelection()?.anchorNode;
        const made = (end instanceof HTMLElement ? end : end?.parentElement)?.closest("code");
        if (made) select(made);
      }
    });
  }

  function changeStyle(next: string) {
    edit(() => {
      // Code keeps no formatting of its own.
      if (next === "pre") run("removeFormat");
      run("formatBlock", `<${next}>`);
    });
  }

  function toggleLink() {
    setLinkError(false);
    setLink(link === null ? (around("a")?.getAttribute("href") ?? "") : null);
  }

  function saveLink() {
    const typed = (link ?? "").trim();
    const url = safeLink(typed) ?? (/^[\w-]+(\.[\w-]+)+([/?#]\S*)?$/.test(typed) ? `https://${typed}` : null);
    if (!url) return setLinkError(true);
    edit(() => {
      const existing = around("a");
      if (existing) select(existing);
      if (document.getSelection()?.isCollapsed)
        run("insertHTML", `<a href="${escapeHtml(url)}">${escapeHtml(typed)}</a>`);
      else run("createLink", url);
    });
    setLink(null);
  }

  function removeLink() {
    edit(() => {
      const existing = around("a");
      if (existing) select(existing);
      run("unlink");
    });
    setLink(null);
  }

  /** "1. " or "- " typed at the start of a line begins a list. */
  function startList() {
    const line = around("p");
    if (!line || around("li") || !range.current?.collapsed) return;
    const typed = document.createRange();
    typed.selectNodeContents(line);
    typed.setEnd(range.current.endContainer, range.current.endOffset);
    const mark = typed.toString().match(/^(1\.|[-*])\s$/)?.[1];
    if (!mark) return;
    range.current = typed;
    edit(() => {
      run("delete");
      run(mark === "1." ? "insertOrderedList" : "insertUnorderedList");
    });
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey && around("pre")) {
      e.preventDefault();
      edit(() => {
        const pre = around("pre")!;
        const rest = document.createRange();
        rest.selectNodeContents(pre);
        rest.setStart(range.current!.endContainer, range.current!.endOffset);
        const atEnd = !rest.toString().trim();
        if (atEnd && /\n\s*$/.test(domText(pre))) {
          // Enter on an empty last line leaves the code block.
          while (pre.lastChild && /^\s*$/.test(domText(pre.lastChild))) pre.lastChild.remove();
          if (pre.lastChild?.nodeType === 3) pre.lastChild.nodeValue = pre.lastChild.nodeValue!.trimEnd();
          const p = document.createElement("p");
          p.append(document.createElement("br"));
          pre.after(p);
          document.getSelection()?.setPosition(p, 0);
        } else run("insertLineBreak");
      });
      return;
    }
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey) {
      // Only where it can move a list item; otherwise Tab leaves the editor as usual.
      const item = around("li");
      if (item && (e.shiftKey ? item.parentElement?.parentElement?.closest("ul,ol") : item.previousElementSibling)) {
        e.preventDefault();
        edit(() => run(e.shiftKey ? "outdent" : "indent"));
      }
    }
  }

  function onPaste(e: React.ClipboardEvent) {
    const text = e.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    const html = e.clipboardData.getData("text/html");
    if (!text && !html) return;
    e.preventDefault();
    look();
    edit(() => {
      if (around("pre,code")) return run("insertText", around("pre") ? text : text.replace(/\s+/g, " "));
      let markdown: string | null = null;
      if (looksLikeMarkdown(text)) markdown = text;
      else if (html) markdown = domToMarkdown(new DOMParser().parseFromString(html, "text/html").body);
      if (!markdown) return run("insertText", text);
      // Through Markdown and back, so only the formatting offered here comes in.
      const holder = document.createElement("div");
      holder.append(markdownToFragment(markdown));
      const only = holder.children.length === 1 && holder.firstElementChild?.tagName === "P";
      run("insertHTML", only ? holder.firstElementChild!.innerHTML : holder.innerHTML);
    });
  }

  const divider = <span aria-hidden className="mx-1 h-5 w-px bg-border" />;

  return (
    <div
      className={cn(
        "rounded-lg border border-input bg-background shadow-xs focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50",
        invalid && "border-destructive",
      )}
    >
      <div role="group" aria-labelledby={`${labelledBy} ${id}-tools`} id={`${id}-tools`} aria-label="Formatting" className="flex flex-wrap items-center gap-0.5 border-b p-1.5">
        <Select
          aria-label="Text style"
          className="mr-1 h-7 w-auto py-0 shadow-none"
          value={style}
          onChange={(e) => changeStyle(e.target.value)}
        >
          {STYLES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </Select>
        {TEXT_TOOLS.map((t) => (
          <ToolButton key={t.command} {...t} on={active.has(t.command)} onClick={() => apply(t.command)} />
        ))}
        {divider}
        {LIST_TOOLS.map((t) => (
          <ToolButton key={t.command} {...t} on={active.has(t.command)} onClick={() => apply(t.command)} />
        ))}
        {divider}
        <ToolButton command="code" label="Code" icon={Code} on={active.has("code")} onClick={toggleCode} />
        <ToolButton command="link" label="Link" icon={LinkIcon} on={active.has("link")} onClick={toggleLink} />
        <ToolButton
          command="removeFormat"
          label="Clear formatting"
          icon={RemoveFormatting}
          onClick={() => apply("removeFormat")}
        />
        {divider}
        <ToolButton command="undo" label="Undo" icon={Undo2} onClick={() => apply("undo")} />
        <ToolButton command="redo" label="Redo" icon={Redo2} onClick={() => apply("redo")} />
      </div>
      {link !== null ? (
        <div className="flex flex-wrap items-center gap-2 border-b p-1.5">
          <Input
            autoFocus
            aria-label="Link address"
            className="h-8 min-w-0 flex-1"
            placeholder="https://"
            value={link}
            aria-invalid={linkError}
            onChange={(e) => {
              setLink(e.target.value);
              setLinkError(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault(); // not the whole form
                saveLink();
              } else if (e.key === "Escape") setLink(null);
            }}
          />
          <Button type="button" size="sm" onClick={saveLink}>
            Add link
          </Button>
          {active.has("link") ? (
            <Button type="button" size="sm" variant="outline" onClick={removeLink}>
              Remove link
            </Button>
          ) : null}
          {linkError ? (
            <p role="alert" className="w-full text-xs text-destructive">
              Enter a full web address, such as https://example.com
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="relative max-h-[60vh] overflow-y-auto">
        {empty && placeholder ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-4 top-3 text-sm leading-relaxed whitespace-pre-line text-muted-foreground"
          >
            {placeholder}
          </div>
        ) : null}
        <div
          ref={editor}
          id={id}
          role="textbox"
          aria-multiline="true"
          aria-labelledby={labelledBy}
          aria-invalid={invalid}
          tabIndex={0}
          contentEditable
          suppressContentEditableWarning
          className={cn("relative", small ? "min-h-20" : "min-h-56", CONTENT)}
          onFocus={() => {
            run("defaultParagraphSeparator", "p");
            run("styleWithCSS", "false");
          }}
          onInput={(e) => {
            changed();
            const { inputType, data } = e.nativeEvent as InputEvent;
            if (inputType === "insertText" && data === " ") startList();
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onDrop={(e) => e.preventDefault()}
        />
      </div>
    </div>
  );
}

function ToolButton({
  command,
  label,
  icon: Icon,
  on,
  onClick,
}: Tool & {
  /** Whether it applies at the cursor; left out for buttons that aren't on or off. */
  on?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      aria-label={label}
      title={SHORTCUTS[command] ? `${label} (${SHORTCUTS[command]})` : label}
      aria-pressed={on}
      className={cn(on && "bg-accent text-accent-foreground")}
      onMouseDown={(e) => e.preventDefault()} // keeps the text selected
      onClick={onClick}
    >
      <Icon aria-hidden />
    </Button>
  );
}

function domText(node: globalThis.Node): string {
  if (node.nodeName === "BR") return "\n";
  return node.nodeType === 3 ? (node.nodeValue ?? "") : [...node.childNodes].map(domText).join("");
}
