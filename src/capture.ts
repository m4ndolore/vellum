// Quick capture on the home screen. The capture box is a draft until the
// writer adds it to today's note or saves it as its own note; these helpers
// shape the text for either destination.

// Today's note with one capture appended as a timestamped bullet. Later lines
// of a multi-line capture are indented so they stay inside the bullet.
export function appendCapture(note: string, text: string, time: string): string {
  return `${note.replace(/\s*$/, "")}\n- ${time} — ${text.replace(/\n/g, "\n  ")}\n`;
}

// Path for a capture saved as its own note: inbox/<day>-<hhmm>-<slug>.md,
// the slug taken from the first words of the text.
export function separateCapturePath(text: string, day: string, now: Date): string {
  const hhmm = `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 6)
    .join("-")
    .replace(/-+/g, "-")
    .slice(0, 48)
    .replace(/-$/, "");
  return `inbox/${day}-${hhmm}${slug ? `-${slug}` : ""}.md`;
}

// A capture saved as its own note: frontmatter marks where it came from.
export function separateCaptureNote(text: string, day: string): string {
  return `---\ntype: capture\ndate: ${day}\n---\n\n${text}\n`;
}

// ⌘Enter on macOS, Ctrl-Enter elsewhere.
export function isSubmitKey(event: { key: string; metaKey: boolean; ctrlKey: boolean }): boolean {
  return event.key === "Enter" && (event.metaKey || event.ctrlKey);
}
