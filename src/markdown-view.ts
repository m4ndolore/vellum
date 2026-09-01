import { markdown } from "@codemirror/lang-markdown";
import { syntaxTree, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { tags } from "@lezer/highlight";

/**
 * The markdown dialect Vellum edits. GFM is what an Obsidian vault actually
 * contains — task lists, tables, strikethrough — and without it the parser
 * never emits StrikethroughMark, so `~~text~~` renders as literal tildes.
 * Exported so tests parse documents exactly the way the editor does.
 */
export function vellumMarkdown() {
  return markdown({ extensions: GFM });
}

export type ChromeLine = { from: number; class: string };
export type ChromeMark = { from: number; to: number; class: string };

/** Obsidian's inline title: the filename without `.md`. */
export function noteTitleFromPath(path: string): string {
  const base = path.split("/").pop() || path;
  return base.replace(/\.md$/i, "");
}

/** Byte range of leading YAML frontmatter, or null. */
export function frontmatterRange(doc: string): { from: number; to: number } | null {
  if (!/^---[ \t]*\r?\n/.test(doc)) return null;
  const afterOpen = doc.search(/\r?\n/) + 1;
  const closeRel = doc.slice(afterOpen).search(/^---[ \t]*(?:\r?\n|$)/m);
  if (closeRel < 0) return null;
  let to = afterOpen + closeRel + 3;
  while (to < doc.length && doc[to] !== "\n" && doc[to] !== "\r") to += 1;
  return { from: 0, to };
}

/** Line/mark classes the canvas uses to look like rendered markdown. */
export function markdownDecorations(state: EditorState): { lines: ChromeLine[]; marks: ChromeMark[] } {
  const lines: ChromeLine[] = [];
  const marks: ChromeMark[] = [];
  const fm = frontmatterRange(state.doc.toString());
  if (fm && state.doc.length) {
    let line = state.doc.lineAt(0);
    while (line.from < fm.to) {
      lines.push({ from: line.from, class: "cm-md-frontmatter" });
      if (line.number >= state.doc.lines) break;
      const next = state.doc.line(line.number + 1);
      if (next.from >= fm.to) break;
      line = next;
    }
  }

  syntaxTree(state).iterate({
    enter(node) {
      if (fm && node.from < fm.to && node.to <= fm.to) {
        if (
          node.name.startsWith("ATXHeading") ||
          node.name.startsWith("SetextHeading") ||
          node.name === "HeaderMark"
        ) {
          return false;
        }
      }
      const atx = /^ATXHeading([1-6])$/.exec(node.name);
      if (atx) {
        lines.push({ from: state.doc.lineAt(node.from).from, class: `cm-md-h${atx[1]}` });
      }
      const setext = /^SetextHeading([12])$/.exec(node.name);
      if (setext) {
        lines.push({ from: state.doc.lineAt(node.from).from, class: `cm-md-h${setext[1]}` });
      }
      if (node.name === "HeaderMark" && node.to > node.from) {
        marks.push({ from: node.from, to: node.to, class: "cm-md-heading-mark" });
      }
      if (
        (node.name === "EmphasisMark" || node.name === "StrongMark" || node.name === "StrikethroughMark") &&
        node.to > node.from
      ) {
        marks.push({ from: node.from, to: node.to, class: "cm-md-inline-mark" });
      }
    },
  });

  lines.sort((a, b) => a.from - b.from || a.class.localeCompare(b.class));
  marks.sort((a, b) => a.from - b.from || a.to - b.to);
  return { lines, marks };
}

class NoteTitleWidget extends WidgetType {
  constructor(readonly title: string) {
    super();
  }
  toDOM() {
    const el = document.createElement("h1");
    el.className = "cm-note-title";
    el.textContent = this.title;
    return el;
  }
  eq(other: WidgetType) {
    return other instanceof NoteTitleWidget && other.title === this.title;
  }
  ignoreEvent() {
    return true;
  }
}

export const setNoteTitle = StateEffect.define<string | null>();

const titleField = StateField.define<{ title: string | null; deco: DecorationSet }>({
  create() {
    return { title: null, deco: Decoration.none };
  },
  update(value, tr) {
    let title = value.title;
    for (const e of tr.effects) if (e.is(setNoteTitle)) title = e.value;
    if (!title) return { title: null, deco: Decoration.none };
    return {
      title,
      deco: Decoration.set([
        Decoration.widget({ widget: new NoteTitleWidget(title), block: true, side: -1 }).range(0),
      ]),
    };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

function decorationsFrom(state: EditorState): DecorationSet {
  const chrome = markdownDecorations(state);
  const items: { from: number; to: number; deco: Decoration }[] = [];
  for (const line of chrome.lines) {
    items.push({ from: line.from, to: line.from, deco: Decoration.line({ class: line.class }) });
  }
  for (const mark of chrome.marks) {
    items.push({ from: mark.from, to: mark.to, deco: Decoration.mark({ class: mark.class }) });
  }
  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const item of items) builder.add(item.from, item.to, item.deco);
  return builder.finish();
}

const formattingPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorationsFrom(view.state);
    }
    update(update: { docChanged: boolean; viewportChanged: boolean; state: EditorState }) {
      if (update.docChanged || update.viewportChanged) this.decorations = decorationsFrom(update.state);
    }
  },
  { decorations: (v) => v.decorations },
);

const mdHighlight = HighlightStyle.define([
  { tag: tags.heading1, fontWeight: "700" },
  { tag: tags.heading2, fontWeight: "700" },
  { tag: tags.heading3, fontWeight: "650" },
  { tag: tags.heading4, fontWeight: "600" },
  { tag: tags.heading5, fontWeight: "600" },
  { tag: tags.heading6, fontWeight: "600" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  // Without this the hidden ~~ markers would leave struck text looking normal.
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.quote, color: "#6b7280", fontStyle: "italic" },
  { tag: tags.processingInstruction, color: "#b0aaa4" },
  { tag: tags.monospace, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
]);

export function markdownView(): Extension {
  return [titleField, formattingPlugin, syntaxHighlighting(mdHighlight)];
}
