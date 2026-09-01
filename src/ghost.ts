// Inline ghost-text completions (Copilot-style). Unlike suggestion.ts (which
// inserts marked text into the doc and you accept/reject), ghost text is a
// display-only preview shown after the cursor. Tab inserts it; any edit or
// cursor move clears it.

import { EditorView, Decoration, DecorationSet, WidgetType, keymap } from "@codemirror/view";
import { StateField, StateEffect, EditorState, Prec } from "@codemirror/state";
import { recordMetric } from "./metrics";

/** The pending ghost: text to preview, anchored at doc offset `at`. */
interface Ghost {
  text: string;
  at: number;
}

export const setGhost = StateEffect.define<Ghost | null>();

class GhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: GhostWidget) {
    return other.text === this.text;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-ghost";
    span.textContent = this.text;
    return span;
  }
  get estimatedHeight() {
    return -1;
  }
}

const ghostField = StateField.define<{ deco: DecorationSet; ghost: Ghost | null }>({
  create() {
    return { deco: Decoration.none, ghost: null };
  },
  update(value, tr) {
    let ghost = value.ghost;
    // Any doc change or selection move invalidates the preview, unless it's the
    // effect setting a new ghost this transaction.
    const setting = tr.effects.find((e) => e.is(setGhost));
    if (setting) {
      ghost = setting.value;
    } else if (tr.docChanged || tr.selection) {
      ghost = null;
    }
    if (!ghost || !ghost.text) return { deco: Decoration.none, ghost: null };
    const widget = Decoration.widget({
      widget: new GhostWidget(ghost.text),
      side: 1,
    });
    return { deco: Decoration.set([widget.range(ghost.at)]), ghost };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

export function pendingGhost(state: EditorState): Ghost | null {
  return state.field(ghostField).ghost;
}

export function showGhost(view: EditorView, text: string, at: number) {
  if (text && !pendingGhost(view.state)) recordMetric("ghost", "shown");
  view.dispatch({ effects: setGhost.of(text ? { text, at } : null) });
}
export function clearGhost(view: EditorView) {
  if (pendingGhost(view.state)) {
    recordMetric("ghost", "rejected");
    view.dispatch({ effects: setGhost.of(null) });
  }
}

/** Tab accepts the ghost by inserting it at the cursor. */
export function acceptGhost(view: EditorView): boolean {
  const g = pendingGhost(view.state);
  if (!g || !g.text) return false;
  recordMetric("ghost", "accepted");
  view.dispatch({
    changes: { from: g.at, insert: g.text },
    selection: { anchor: g.at + g.text.length },
    effects: setGhost.of(null),
  });
  return true;
}

// Tab accepts a ghost (only when one is showing, so normal Tab is untouched).
// High precedence so it wins over indentation, but it yields when no ghost.
export const ghostKeymap = Prec.highest(
  keymap.of([{ key: "Tab", run: (v) => (pendingGhost(v.state) ? acceptGhost(v) : false) }]),
);

export const ghost = [ghostField, ghostKeymap];
