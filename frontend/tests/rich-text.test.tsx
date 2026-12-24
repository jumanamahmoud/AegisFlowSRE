import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Markdown } from "@/components/markdown";
import { RichTextEditor } from "@/components/rich-text-editor";
import { domToMarkdown, looksLikeMarkdown, markdownToFragment } from "@/lib/rich-text";

function dom(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
}
const save = (html: string) => domToMarkdown(dom(html));
function load(markdown: string): string {
  const el = document.createElement("div");
  el.append(markdownToFragment(markdown));
  return el.innerHTML;
}

describe("saving what was written", () => {
  it.each([
    ["<h1>One</h1><h2>Two</h2><h3>Three</h3><p>Text</p>", "# One\n\n## Two\n\n### Three\n\nText"],
    ["<p><b>b</b> <i>i</i> <u>u</u> <s>s</s></p>", "**b** *i* <u>u</u> <s>s</s>"],
    ["<p>10<sup>3</sup> H<sub>2</sub>O</p>", "10<sup>3</sup> H<sub>2</sub>O"],
    ["<ol><li>One</li><li>Two<ul><li>Sub</li></ul></li></ol>", "1. One\n2. Two\n   - Sub"],
    // Chrome puts an indented list beside its step.
    ["<ol><li>One</li><ol><li>Sub</li></ol></ol>", "1. One\n   1. Sub"],
    ["<pre>a<br>b</pre><pre>c</pre>", "```\na\nb\nc\n```"],
    ["<p>Run <code>a_b *c*</code></p>", "Run `a_b *c*`"],
    ['<p><a href="https://x.test/a">x</a> <a href="javascript:alert(1)">y</a></p>', "[x](https://x.test/a) y"],
    ["<p><b>bold </b>next</p>", "**bold** next"],
    ["<p>a&nbsp;&nbsp;b<br></p><p><br></p>", "a b"],
    ["<div>one</div><div>two</div>", "one\n\ntwo"],
    ["", ""],
  ])("%s", (html, markdown) => expect(save(html)).toBe(markdown));

  it("keeps symbols people type as symbols", () => {
    const text = "2 * 3 * 4, #1, a_b_c, <u>, `x`, [R1], 1. x";
    const el = document.createElement("p");
    el.textContent = text;
    const again = document.createElement("div");
    again.append(markdownToFragment(domToMarkdown(dom(el.outerHTML))));
    expect(again.innerHTML).toBe(el.outerHTML);
  });

  it("gives back the same formatting, whatever the mix", () => {
    let seed = 7;
    const pick = <T,>(list: readonly T[]): T => list[(seed = (seed * 48271) % 2147483647) % list.length];
    const words = ["a", "pool", "(x)", "50%", "x_y", "*", "end.", "1", "\"q\"", "<b>", "`"];
    const tags = ["", "", "strong", "em", "u", "s", "sup", "sub"];
    /** Each letter with its formatting. */
    const letters = (root: Node) => {
      const out: string[] = [];
      const walk = (n: Node, on: string[]) => {
        if (n.nodeType === 3)
          for (const c of n.nodeValue!) if (c.trim()) out.push(c + [...new Set(on)].sort().join());
          else out.push(" ");
        n.childNodes.forEach((c) => walk(c, c.nodeType === 1 ? [...on, c.nodeName] : on));
      };
      walk(root, []);
      return out.join("|");
    };
    for (let i = 0; i < 300; i++) {
      const p = document.createElement("p");
      p.append("s");
      for (let n = 0; n < 5; n++) {
        let node: Node = document.createTextNode(pick(words) + pick(["", "", " "]) + pick(words));
        for (const tag of [pick(tags), pick(tags)]) {
          if (!tag) continue;
          const el = document.createElement(tag);
          el.append(node);
          node = el;
        }
        p.append(node, pick(["", "", " "]));
      }
      p.append("e");
      const markdown = domToMarkdown(dom(p.outerHTML));
      const again = markdownToFragment(markdown);
      expect(letters(again.firstChild!), `${p.innerHTML}\n${markdown}`).toBe(letters(p));
      expect(domToMarkdown(again)).toBe(markdown);
    }
  }, 20_000);

  it("takes only this formatting from another page", () => {
    expect(
      save('<style>p{}</style><b style="font-weight:normal"><p><span style="font-weight:700">Bold</span> plain</p></b><script>x</script><table><tr><td>cell</td></tr></table>'),
    ).toBe("**Bold** plain\n\ncell");
  });
});

describe("loading", () => {
  it("shows steps with code inside them, and keeps them when saved again", () => {
    const markdown = "## Fix it\n\n1. Roll back.\n2. Look:\n   ```sql\n   SELECT 1;\n   ```\n3. Done.";
    expect(load(markdown)).toBe(
      '<h2>Fix it</h2><ol><li>Roll back.</li><li>Look:<pre data-lang="sql">SELECT 1;</pre></li><li>Done.</li></ol>',
    );
    expect(save(load(markdown))).toBe(markdown);
  });

  it("never lets HTML or unsafe links in", () => {
    const el = dom(load('<img src=x onerror=alert(1)>\n\n<u onclick="x">a</u> [l](javascript:alert(1))'));
    expect(el.querySelector("img,u,[href],[onclick]")).toBeNull();
    expect(el).toHaveTextContent("<img src=x onerror=alert(1)>");
  });

  it("recognises Markdown when it is pasted", () => {
    expect(looksLikeMarkdown("## Check\n1. x")).toBe(true);
    expect(looksLikeMarkdown("**Use this when** x")).toBe(true);
    expect(looksLikeMarkdown("# a shell comment\n2 ** 3 ** 4")).toBe(false);
  });
});

describe("reading", () => {
  it("shows underline, superscript and subscript, but no other tag", () => {
    const { container } = render(<Markdown>{"<u>**a**</u> x<sup>2</sup> y<sub>3</sub> <s>z</s> <b>n</b> <u>open"}</Markdown>);
    expect(container.querySelector("u strong")).toHaveTextContent("a");
    expect(container.querySelector("sup")).toHaveTextContent("2");
    expect(container.querySelector("sub")).toHaveTextContent("3");
    expect(container.querySelector("s")).toHaveTextContent("z");
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelectorAll("u")).toHaveLength(1);
  });
});

describe("the editor", () => {
  const exec = vi.fn(() => true);
  const change = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    // jsdom has no editing commands; the browser check covers what they do.
    Object.assign(document, { execCommand: exec, queryCommandState: () => false });
  });
  const show = (initial = "") =>
    render(
      <>
        <p id="l">Steps</p>
        <RichTextEditor id="e" labelledBy="l" initial={initial} onChange={change} placeholder="Write here" />
      </>,
    );

  it("shows formatting instead of symbols, and saves Markdown", async () => {
    show("**Stop** first");
    const box = screen.getByRole("textbox", { name: "Steps" });
    expect(box.innerHTML).toBe("<p><strong>Stop</strong> first</p>");
    expect(screen.queryByText("Write here")).toBeNull();
    box.querySelector("p")!.append(" now");
    fireEvent.input(box);
    expect(change).toHaveBeenLastCalledWith("**Stop** first now");
  });

  it("has a button or style for each kind of formatting", async () => {
    show();
    expect(screen.getByText("Write here")).toBeInTheDocument();
    for (const [name, command] of [
      ["Bold", "bold"], ["Italic", "italic"], ["Underline", "underline"], ["Strikethrough", "strikeThrough"],
      ["Superscript", "superscript"], ["Subscript", "subscript"], ["Bulleted list", "insertUnorderedList"],
      ["Numbered list", "insertOrderedList"], ["Clear formatting", "removeFormat"], ["Undo", "undo"], ["Redo", "redo"],
    ]) {
      await userEvent.click(screen.getByRole("button", { name }));
      expect(exec).toHaveBeenLastCalledWith(command, false, undefined);
    }
    await userEvent.selectOptions(screen.getByLabelText("Text style"), "Heading 2");
    expect(exec).toHaveBeenLastCalledWith("formatBlock", false, "<h2>");
  });

  it("checks a link's address", async () => {
    show("text");
    await userEvent.click(screen.getByRole("button", { name: "Link" }));
    await userEvent.type(screen.getByLabelText("Link address"), "javascript:alert(1){Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("full web address");
    await userEvent.clear(screen.getByLabelText("Link address"));
    await userEvent.type(screen.getByLabelText("Link address"), "wiki.example.com/db{Enter}");
    expect(exec).toHaveBeenLastCalledWith("insertHTML", false, expect.stringContaining('href="https://wiki.example.com/db"'));
    expect(screen.queryByLabelText("Link address")).toBeNull();
  });

  it("turns pasted Markdown into formatting", () => {
    show();
    const data = { getData: (type: string) => (type === "text/plain" ? "## Check\n\n1. **Look**" : "") };
    fireEvent.paste(screen.getByRole("textbox", { name: "Steps" }), { clipboardData: data });
    expect(exec).toHaveBeenLastCalledWith("insertHTML", false, "<h2>Check</h2><ol><li><strong>Look</strong></li></ol>");
  });
});
