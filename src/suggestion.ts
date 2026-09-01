// Inline AI suggestions — the "co-author on the same sheet" mechanism.
//
// A suggestion is a span of text the AI proposes, inserted into the document
// but visually marked as pending (attributed to AI) until you Accept (Tab,
// keep it as your own text) or Reject (Esc, remove it). This is track-changes
// for markdown: the AI writes ON the sheet, you stay in control of what stays.

import { EditorView, Decoration, DecorationSet, keymap } from "@codemirror/view";
import { StateField, StateEffect, EditorState, Range } from "@codemirror/state";
import { recordMetric } from "./metrics";

/** A pending AI insertion occupying [from, to) in the current doc. */
export interface Suggestion {
  from: number;
  to: number;
  original: string;
}

export const setSuggestion = StateEffect.define<Suggestion | null>();

// Mark the pending range so CSS can style it as an AI suggestion.
const suggestionMark = Decoration.mark({ class: "cm-ai-suggestion" });

export const suggestionField = StateField.define<{ deco: DecorationSet; range: Suggestion | null }>({
  create() {
    return { deco: Decoration.none, range: null };
  },
  update(value, tr) {
    let { range } = value;
    // Keep the marked range in sync with edits elsewhere in the doc.
    if (range) {
      range = {
        from: tr.changes.mapPos(range.from),
        to: tr.changes.mapPos(range.to),
        original: range.original,
      };
    }
    for (const e of tr.effects) {
      if (e.is(setSuggestion)) range = e.value;
    }
    const deco =
      range && range.to > range.from
        ? Decoration.set([suggestionMark.range(range.from, range.to) as Range<Decoration>])
        : Decoration.none;
    return { deco, range };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

export function pendingSuggestion(state: EditorState): Suggestion | null {
  return state.field(suggestionField).range;
}

/** Stream AI text into the doc as a growing pending suggestion at `at`. */
export function beginSuggestion(view: EditorView, from: number, to = from) {
  // Clear any previous pending suggestion first.
  clearSuggestion(view);
  const original = view.state.sliceDoc(from, to);
  view.dispatch({
    changes: to > from ? { from, to, insert: "" } : undefined,
    effects: setSuggestion.of({ from, to: from, original }),
  });
}

export function appendSuggestion(view: EditorView, text: string) {
  const range = pendingSuggestion(view.state);
  if (!range) return;
  view.dispatch({
    changes: { from: range.to, insert: text },
    effects: setSuggestion.of({ ...range, to: range.to + text.length }),
  });
}

/** Accept: keep the text, drop the pending mark. */
export function acceptSuggestion(view: EditorView): boolean {
  const range = pendingSuggestion(view.state);
  if (!range || range.to === range.from) return false;
  recordMetric("suggestion", "accepted");
  view.dispatch({
    selection: { anchor: range.to },
    effects: setSuggestion.of(null),
  });
  return true;
}

/** Reject: remove the inserted text entirely. */
export function rejectSuggestion(view: EditorView): boolean {
  const range = pendingSuggestion(view.state);
  if (!range) return false;
  if (range.to > range.from) recordMetric("suggestion", "rejected");
  view.dispatch({
    changes:
      range.to > range.from || range.original
        ? { from: range.from, to: range.to, insert: range.original }
        : undefined,
    effects: setSuggestion.of(null),
  });
  return true;
}

export function clearSuggestion(view: EditorView) {
  if (pendingSuggestion(view.state)) rejectSuggestion(view);
}

/** Serialize the accepted document, restoring the original passage while AI text is pending. */
export function acceptedDocument(state: EditorState): string {
  const range = pendingSuggestion(state);
  if (!range) return state.doc.toString();
  return state.sliceDoc(0, range.from) + range.original + state.sliceDoc(range.to);
}

// Tab accepts, Esc rejects — but only while a suggestion is pending, so normal
// Tab/Esc behavior is untouched otherwise.
export const suggestionKeymap = keymap.of([
  {
    key: "Tab",
    run: (v) => (pendingSuggestion(v.state) ? acceptSuggestion(v) : false),
  },
  {
    key: "Escape",
    run: (v) => (pendingSuggestion(v.state) ? rejectSuggestion(v) : false),
  },
]);
