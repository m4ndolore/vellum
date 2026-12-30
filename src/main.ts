import { EditorView, keymap } from "@codemirror/view";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { basicSetup } from "codemirror";
import {
  suggest,
  chat,
  complete,
  ambient,
  retrieveContext,
  type ChatMsg,
  type VaultContext,
} from "./ai";
import {
  listFiles,
  readFile,
  saveFile,
  createFile,
  saveWikiCorrection,
  renameWikiPage,
  ChangedOnDiskError,
  type TreeNode,
} from "./vault";
import { fileStem, folderOf, renamePlanText, slugForTitle, wikiTitle } from "./rename";
import { isWikiPath, pageModeFor, writablePath, type PageMode } from "./page-mode";
import {
  suggestionField,
  suggestionKeymap,
  beginSuggestion,
  appendSuggestion,
  acceptSuggestion,
  rejectSuggestion,
  pendingSuggestion,
  acceptedDocument,
} from "./suggestion";
import { ghost, showGhost, clearGhost, pendingGhost } from "./ghost";
import { renderWingman, getWingmanSummary } from "./wingman";
import { setAccessToken } from "./http";
import { markdownView, noteTitleFromPath, setNoteTitle, vellumMarkdown } from "./markdown-view";
import { clearMetrics, metricSummary, recordMetric } from "./metrics";
import { appendCapture, isSubmitKey, separateCaptureNote, separateCapturePath } from "./capture";

const LAST_OPEN = "vellum.lastOpen";
const RECENT = "vellum.recent";

// Ambient feature toggles, persisted. Ghost defaults on (unobtrusive, expected);
// ambient drawer questions default off (opt in — they speak unprompted).
let ghostOn = localStorage.getItem("vellum.ghost") !== "0";
let ambientOn = localStorage.getItem("vellum.ambient") === "1";
let contextOn = localStorage.getItem("vellum.context") !== "0";
let aiOn = localStorage.getItem("vellum.ai") !== "0";

const status = document.getElementById("status")!;
function setStatus(msg: string, spin = false) {
  status.textContent = msg;
  status.classList.toggle("spin", spin);
}

function noteAllowsAI(): boolean {
  const frontmatter = view.state.doc.toString().match(/^---\n([\s\S]*?)\n---/);
  return !frontmatter || !/^ai:\s*(off|false|disabled)\s*$/im.test(frontmatter[1]);
}

function canUseAI(): boolean {
  return aiOn && noteAllowsAI();
}

// ---- editor ----
const editorParent = document.getElementById("editor")!;
let currentPath: string | null = null;
let currentRevision = ""; // content revision when this file was loaded/saved
let loading = false; // suppress autosave while we load a file into the editor
let editVersion = 0;
let savedVersion = 0;

// Write rules for the open page, from /api/files. A wiki page holds its edits
// until the writer saves them as a correction; directUnlocked is the per-page
// "Edit wiki directly" choice and resets whenever another page opens.
let writableRoots: string[] = ["raw"];
let wikiDir = "wiki";
let currentMode: PageMode = "writable";
let wikiDirty = false;
let wikiBaseText = ""; // the wiki page as loaded, to put back after leaving it
let directUnlocked = false;
let canRename = false; // the server has VELLUM_RENAME_CMD
const readOnlyConf = new Compartment();

const askInline = Prec.high(
  keymap.of([
    { key: "Mod-Enter", run: (v) => (triggerInlineSuggestion(v), true) },
    {
      key: "Mod-s",
      run: () => {
        if (currentMode === "wiki") saveCorrection(directUnlocked);
        else if (currentMode === "writable") flushCurrentSave();
        return true;
      },
    },
  ]),
);

const view = new EditorView({
  parent: editorParent,
  state: EditorState.create({
    doc: "",
    extensions: [
      basicSetup,
      vellumMarkdown(),
      markdownView(),
      EditorView.lineWrapping,
      suggestionField,
      suggestionKeymap,
      ghost,
      askInline,
      readOnlyConf.of(EditorState.readOnly.of(false)),
      EditorView.updateListener.of((u) => {
        if (loading || !currentPath) return;
        const beforeSuggestion = pendingSuggestion(u.startState);
        const afterSuggestion = pendingSuggestion(u.state);
        if ((u.docChanged && !afterSuggestion) || (beforeSuggestion && !afterSuggestion)) {
          if (currentMode === "writable") scheduleSave();
          else if (currentMode === "wiki") markWikiDirty();
        }
        if (u.docChanged) {
          cancelGhost(); // typing invalidates any in-flight/shown ghost
          if (ghostOn && !afterSuggestion) scheduleGhost();
        }
      }),
      EditorView.theme({
        "&": { height: "100%", fontSize: "15px" },
        ".cm-content": {
          fontFamily: "'iA Writer Duo', ui-monospace, 'SF Mono', Menlo, monospace",
          maxWidth: "80ch",
          margin: "0 auto",
          padding: "2.5rem 1.5rem 40vh",
          lineHeight: "1.7",
        },
        ".cm-scroller": { overflow: "auto" },
      }),
    ],
  }),
});

let saveTimer: number | undefined;
let savePromise: Promise<void> | null = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  editVersion += 1;
  setStatus("saving…", true);
  const path = currentPath;
  saveTimer = window.setTimeout(() => doSave(path), 400);
}

async function doSave(path: string | null) {
  if (!path || path !== currentPath) return;
  if (savePromise) {
    await savePromise;
    if (path === currentPath && savedVersion < editVersion) await doSave(path);
    return;
  }
  clearTimeout(saveTimer);
  const version = editVersion;
  const content = acceptedDocument(view.state);
  const work = persistSnapshot(path, content, version);
  savePromise = work;
  try {
    await work;
  } finally {
    if (savePromise === work) savePromise = null;
  }
}

async function persistSnapshot(path: string, content: string, version: number) {
  try {
    const { revision } = await saveFile(path, content, currentRevision);
    if (path !== currentPath) return;
    currentRevision = revision;
    savedVersion = Math.max(savedVersion, version);
    if (editVersion === version) setStatus("saved");
    else scheduleSaveWithoutEdit();
  } catch (e) {
    if (e instanceof ChangedOnDiskError) {
      // Something else (Obsidian, sync, another device) changed this note since
      // we opened it. Don't clobber — let the user decide.
      const keepMine = confirm(
        `"${path}" changed on disk since you opened it (e.g. Obsidian or sync).\n\n` +
          `OK = overwrite with your Vellum version.\nCancel = reload the on-disk version (your unsaved edits here are lost).`,
      );
      if (keepMine) {
        const result = await saveFile(path, content, e.revision);
        currentRevision = result.revision;
        savedVersion = Math.max(savedVersion, version);
        if (editVersion === version) setStatus("saved");
        else scheduleSaveWithoutEdit();
      } else {
        // Mark this snapshot handled so navigation can reload without trying to
        // save the rejected local version again from inside the active save.
        savedVersion = editVersion;
        window.setTimeout(() => openFile(path), 0);
      }
    } else {
      setStatus(`save failed: ${(e as Error).message}`);
    }
  }
}

function scheduleSaveWithoutEdit() {
  clearTimeout(saveTimer);
  const path = currentPath;
  saveTimer = window.setTimeout(() => doSave(path), 100);
}

// Returns false when the page must stay open: a wiki correction the writer
// chose to keep failed to save, so leaving would lose it.
async function flushCurrentSave(): Promise<boolean> {
  clearTimeout(saveTimer);
  if (currentPath && currentMode === "wiki") {
    // Leaving a wiki page with unsaved edits: offer the correction, never a
    // direct one. Direct needs the button press on the page itself.
    if (wikiDirty) {
      const keep = confirm(
        `Save your edits to "${currentPath}" as a correction for the next ingest?\n\n` +
          `OK = save the correction (the wiki page itself is not changed).\nCancel = discard these edits.`,
      );
      if (keep && !(await saveCorrection(false))) {
        alert(`The correction for "${currentPath}" did not save. Your edits are still on the page; try Save correction again.`);
        return false;
      }
      wikiDirty = false;
    }
    // Saved or discarded, the edits are no longer this page: put the wiki
    // text back, so reopening it shows the page as it is.
    revertWikiText();
    return true;
  }
  if (currentPath && currentMode === "writable" && savedVersion < editVersion) await doSave(currentPath);
  return true;
}

function revertWikiText() {
  if (acceptedDocument(view.state) === wikiBaseText) return;
  loading = true;
  try {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: wikiBaseText } });
  } finally {
    loading = false;
  }
}

// Closing or reloading the tab skips the in-app prompts, so the browser asks:
// for an unsaved wiki correction, and for text left in the capture box.
window.addEventListener("beforeunload", (event) => {
  if ((currentMode === "wiki" && wikiDirty) || captureInput.value.trim()) event.preventDefault();
});

// ---- wiki pages: corrections instead of writes ----
const pageBar = document.getElementById("page-bar")!;
const pageBarText = document.getElementById("page-bar-text")!;
const correctionNote = document.getElementById("correction-note") as HTMLInputElement;
const saveCorrectionBtn = document.getElementById("save-correction") as HTMLButtonElement;
const unlockWikiBtn = document.getElementById("unlock-wiki") as HTMLButtonElement;
const renameWikiBtn = document.getElementById("rename-wiki") as HTMLButtonElement;

function markWikiDirty() {
  wikiDirty = true;
  setStatus(directUnlocked ? "unsaved · ⌘S publishes" : "unsaved correction · ⌘S to save");
}

function renderPageBar(message?: string) {
  docPathEl.dataset.mode = currentMode;
  const show = !!currentPath && currentMode !== "writable" && editorParent.style.display !== "none";
  pageBar.hidden = !show;
  pageBar.classList.toggle("direct", currentMode === "wiki" && directUnlocked);
  const wikiControls = currentMode === "wiki";
  correctionNote.hidden = !wikiControls;
  saveCorrectionBtn.hidden = !wikiControls;
  unlockWikiBtn.hidden = !wikiControls;
  renameWikiBtn.hidden = !wikiControls || !canRename;
  if (currentMode === "readonly") {
    pageBarText.textContent = `Read-only. Vellum writes notes only under ${writableRoots.map((r) => `${r}/`).join(", ")}.`;
    return;
  }
  saveCorrectionBtn.textContent = directUnlocked ? "Publish" : "Save correction";
  saveCorrectionBtn.title = directUnlocked ? "Publish this page (⌘S)" : "Save as a correction (⌘S)";
  unlockWikiBtn.textContent = directUnlocked ? "Back to correction" : "Unlock publishing";
  pageBarText.textContent = message || (directUnlocked
    ? "Publishing is unlocked for this page. Publish sends your text to ingest, which rewrites the page within minutes; gbrain and Anymouse update after."
    : "Wiki page, written by ingest. Saving files a correction for the next ingest; the page is not changed here.");
}

// Returns true when the edits are safe (saved, or nothing to save).
async function saveCorrection(direct: boolean): Promise<boolean> {
  if (!currentPath || currentMode !== "wiki") return true;
  if (!wikiDirty && acceptedDocument(view.state) === wikiBaseText) {
    setStatus("No changes to save");
    return true;
  }
  // Direct only when this page was explicitly unlocked.
  const mode = direct && directUnlocked ? "direct" : "suggest";
  const path = currentPath;
  const content = acceptedDocument(view.state);
  setStatus("saving correction…", true);
  try {
    const result = await saveWikiCorrection(path, content, currentRevision, mode, correctionNote.value.trim());
    if (path !== currentPath) return true;
    wikiDirty = false;
    if (result.saved === "unchanged") {
      setStatus("No changes to save");
      return true;
    }
    correctionNote.value = "";
    const stale = result.baseMatches ? "" : " The page changed on disk since you opened it; the correction records both versions.";
    if (mode === "direct") {
      setStatus(result.ingestTriggered
        ? "Published: ingest is applying it now; gbrain and Anymouse update after"
        : "Published: the next ingest applies it");
    } else {
      setStatus("Saved as a correction for the next ingest");
    }
    renderPageBar(`Saved to ${result.correction}.${stale}`);
    return true;
  } catch (e) {
    setStatus(`correction failed: ${(e as Error).message}`);
    return false;
  }
}

saveCorrectionBtn.addEventListener("click", () => saveCorrection(directUnlocked));
unlockWikiBtn.addEventListener("click", () => {
  if (directUnlocked) {
    directUnlocked = false;
    renderPageBar();
    return;
  }
  const ok = confirm(
    `Unlock publishing for "${currentPath}"?\n\n` +
      `Publish sends your text to ingest as a direct correction. Ingest rewrites this wiki page from it within minutes, ` +
      `and gbrain and Anymouse update after that. This applies to this page only.`,
  );
  if (!ok) return;
  directUnlocked = true;
  renderPageBar();
});

// Rename the open wiki page: ask for a title and file name, show the server's
// dry run, then rename. The knowledge base commits it right away; the vault's
// wiki/ is the hub checkout, already current when the call returns.
async function renamePage() {
  if (!currentPath || currentMode !== "wiki") return;
  if (wikiDirty) {
    alert("Save or discard your edits to this page before renaming it.");
    return;
  }
  const from = currentPath;
  const oldTitle = wikiTitle(wikiBaseText) || fileStem(from);
  const title = prompt(`New title for "${oldTitle}":`, oldTitle);
  if (title === null) return;
  const newTitle = title.trim() || oldTitle;
  const suggested = newTitle === oldTitle ? fileStem(from) : slugForTitle(newTitle) || fileStem(from);
  const to = prompt(`File name (in ${folderOf(from)}/, or a path under ${wikiDir}/):`, suggested);
  if (to === null || !to.trim()) return;
  const request = { path: from, to: to.trim(), title: newTitle !== oldTitle ? newTitle : undefined };
  setStatus("checking the rename…", true);
  let plan;
  try {
    plan = await renameWikiPage({ ...request, dryRun: true });
  } catch (e) {
    setStatus(`rename refused: ${(e as Error).message}`);
    alert(`Rename refused: ${(e as Error).message}`);
    return;
  }
  if (!confirm(renamePlanText(plan, oldTitle, newTitle))) {
    setStatus("Rename cancelled");
    return;
  }
  setStatus("renaming…", true);
  try {
    const result = await renameWikiPage(request);
    await refreshTree();
    await openFile(result.to);
    const commit = result.commit ? ` (${result.commit})` : "";
    setStatus(result.pushed
      ? `Renamed to ${result.to}${commit}; gbrain and Anymouse update in a few minutes`
      : `Renamed to ${result.to}${commit}; the push is pending and retries on the next knowledge-base commit`);
  } catch (e) {
    setStatus(`rename failed: ${(e as Error).message}`);
    alert(`Rename failed: ${(e as Error).message}`);
  }
}
renameWikiBtn.addEventListener("click", () => renamePage());

function applyPageMode(path: string) {
  currentMode = pageModeFor(path, writableRoots, wikiDir);
  directUnlocked = false;
  wikiDirty = false;
  wikiBaseText = currentMode === "wiki" ? acceptedDocument(view.state) : "";
  correctionNote.value = "";
  view.dispatch({ effects: readOnlyConf.reconfigure(EditorState.readOnly.of(currentMode === "readonly")) });
  renderPageBar();
}

// False when the open page must stay (a wiki correction failed to save).
async function settleEditor(): Promise<boolean> {
  suggestionAbort?.abort();
  suggestionAbort = null;
  if (pendingSuggestion(view.state)) rejectSuggestion(view);
  cancelGhost();
  return flushCurrentSave();
}

// ---- ghost text (inline auto-suggestion as you pause) ----
let ghostTimer: number | undefined;
let ghostAbort: AbortController | null = null;
let suggestionAbort: AbortController | null = null;

function cancelGhost() {
  clearTimeout(ghostTimer);
  ghostAbort?.abort();
  ghostAbort = null;
  clearGhost(view);
}

function scheduleGhost() {
  clearTimeout(ghostTimer);
  ghostTimer = window.setTimeout(fetchGhost, 650);
}

async function fetchGhost() {
  if (!ghostOn || !canUseAI() || busy || !currentPath || !view.hasFocus || currentMode === "readonly") return;
  const sel = view.state.selection.main;
  if (!sel.empty || pendingSuggestion(view.state) || pendingGhost(view.state)) return;
  const at = sel.head;
  const before = view.state.sliceDoc(0, at);
  const after = view.state.sliceDoc(at);
  // Don't autocomplete an empty page or immediately after whitespace-only edits.
  if (before.trim().length < 3) return;

  ghostAbort = new AbortController();
  const signal = ghostAbort.signal;
  let acc = "";
  try {
    await complete(before, after, (t) => {
      acc += t;
      // Only show if the cursor is still where we asked and nothing new was typed.
      if (view.state.selection.main.head === at && !signal.aborted) {
        showGhost(view, acc.replace(/\n{2,}[\s\S]*$/, ""), at); // one paragraph max
      }
    }, signal);
  } catch {
    /* aborted or failed — no ghost */
  }
}

// ---- ambient drawer questions (opt-in) ----
let ambientTimer: number | undefined;
let lastAmbientLen = 0;

function startAmbient() {
  stopAmbient();
  ambientTimer = window.setInterval(async () => {
    if (!ambientOn || !canUseAI() || busy || !currentPath || !view.hasFocus) return;
    const doc = view.state.doc.toString();
    // Only speak when there's meaningfully new material since last time.
    if (doc.length < 40 || Math.abs(doc.length - lastAmbientLen) < 120) return;
    lastAmbientLen = doc.length;
    const el = bubble("assistant");
    el.classList.add("ambient");
    let acc = "";
    const started = performance.now();
    try {
      await ambient(doc, (t) => {
        acc += t;
        el.textContent = acc;
        chatLog.scrollTop = chatLog.scrollHeight;
      });
      if (!acc.trim() || acc.trim() === "(nothing)") el.remove();
      else recordMetric("ambient", "completed", performance.now() - started);
    } catch {
      el.remove();
      recordMetric("ambient", "error", performance.now() - started);
    }
  }, 45000);
}
function stopAmbient() {
  clearInterval(ambientTimer);
}

// Toggle wiring
const ghostCheck = document.getElementById("ghost-check") as HTMLInputElement;
const ambientCheck = document.getElementById("ambient-check") as HTMLInputElement;
const contextCheck = document.getElementById("context-check") as HTMLInputElement;
const aiCheck = document.getElementById("ai-check") as HTMLInputElement;
ghostCheck.checked = ghostOn;
ambientCheck.checked = ambientOn;
contextCheck.checked = contextOn;
aiCheck.checked = aiOn;
ghostCheck.addEventListener("change", () => {
  ghostOn = ghostCheck.checked;
  localStorage.setItem("vellum.ghost", ghostOn ? "1" : "0");
  if (!ghostOn) cancelGhost();
});
ambientCheck.addEventListener("change", () => {
  ambientOn = ambientCheck.checked;
  localStorage.setItem("vellum.ambient", ambientOn ? "1" : "0");
  if (ambientOn) startAmbient();
  else stopAmbient();
});
contextCheck.addEventListener("change", () => {
  contextOn = contextCheck.checked;
  localStorage.setItem("vellum.context", contextOn ? "1" : "0");
});
aiCheck.addEventListener("change", () => {
  aiOn = aiCheck.checked;
  localStorage.setItem("vellum.ai", aiOn ? "1" : "0");
  if (!aiOn) {
    cancelGhost();
    suggestionAbort?.abort();
    if (pendingSuggestion(view.state)) rejectSuggestion(view);
    setStatus("AI paused");
  } else setStatus("");
});

// ---- vault: dashboard, tree, open/new ----
const split = document.getElementById("split")!;
const dashboard = document.getElementById("dashboard")!;
const wingmanPanel = document.getElementById("wingman-panel")!;
const treeEl = document.getElementById("tree")!;
const vaultRootEl = document.getElementById("vault-root")!;
const docPathEl = document.getElementById("doc-path")!;
const recentList = document.getElementById("recent-list")!;

// One editor-pane view is visible at a time: the editor, the home dashboard,
// or the Wingman review panel.
type View = "editor" | "dashboard" | "wingman";
function showView(v: View) {
  editorParent.style.display = v === "editor" ? "block" : "none";
  dashboard.style.display = v === "dashboard" ? "block" : "none";
  wingmanPanel.style.display = v === "wingman" ? "block" : "none";
  renderPageBar();
}
function showDashboard(show: boolean) {
  showView(show ? "dashboard" : "editor");
  if (show) refreshHome();
}

// Wingman panel: review Signal insights; pull the digest onto a real note.
async function openDigestAsNote(wantedPath: string, markdown: string) {
  const path = writablePath(wantedPath, writableRoots);
  try {
    await createFile(path).catch((e) => {
      if (!String(e).includes("exists")) throw e;
    });
    await saveFile(path, markdown);
    await refreshTree();
    await openFile(path); // switches to editor view
  } catch (e) {
    setStatus(`digest→note failed: ${(e as Error).message}`);
  }
}
async function openWingman() {
  if (!(await settleEditor())) return;
  showView("wingman");
  renderWingman(wingmanPanel, { openAsNote: openDigestAsNote });
}
document.getElementById("toggle-wingman")!.addEventListener("click", openWingman);
document.getElementById("dash-review")!.addEventListener("click", openWingman);
async function openHome() {
  if (!(await settleEditor())) return;
  showDashboard(true);
}
document.getElementById("show-home")!.addEventListener("click", openHome);

async function openFile(path: string) {
  if (path === currentPath) {
    showView("editor");
    view.focus();
    return;
  }
  const request = ++openRequest;
  if (!(await settleEditor())) return;
  if (request !== openRequest) return;
  loading = true;
  try {
    const { content, revision } = await readFile(path);
    if (request !== openRequest) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: content },
      effects: setNoteTitle.of(noteTitleFromPath(path)),
    });
    currentPath = path;
    currentRevision = revision;
    editVersion = 0;
    savedVersion = 0;
    docPathEl.textContent = path;
    applyPageMode(path);
    localStorage.setItem(LAST_OPEN, path);
    pushRecent(path);
    showDashboard(false);
    renderVault(); // expand folders to the active file + highlight it
    setStatus("");
    view.focus();
  } catch (e) {
    setStatus(`open failed: ${(e as Error).message}`);
  } finally {
    loading = false;
  }
}

let openRequest = 0;

function pushRecent(path: string) {
  const list = getRecent().filter((p) => p !== path);
  list.unshift(path);
  localStorage.setItem(RECENT, JSON.stringify(list.slice(0, 8)));
  renderRecent();
}
function getRecent(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT) || "[]");
  } catch {
    return [];
  }
}
function renderRecent() {
  const list = getRecent();
  recentList.innerHTML = "";
  if (!list.length) {
    recentList.innerHTML = `<li class="muted">nothing yet</li>`;
    return;
  }
  for (const p of list) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.textContent = p;
    a.href = "#";
    a.addEventListener("click", (e) => (e.preventDefault(), openFile(p)));
    li.appendChild(a);
    recentList.appendChild(li);
  }
}

// The full tree, kept in memory; the sidebar re-renders from it on load,
// filter change, and file open (so folders collapse by default but expand to
// show the active file, and filtering shows only matching notes).
let treeData: TreeNode[] = [];
const treeFilter = document.getElementById("tree-filter") as HTMLInputElement;

function dirContains(node: TreeNode, pred: (f: TreeNode) => boolean): boolean {
  return (node.children || []).some((c) =>
    c.type === "file" ? pred(c) : dirContains(c, pred),
  );
}
function isAncestorOfActive(node: TreeNode): boolean {
  return !!currentPath && (currentPath === node.path || currentPath.startsWith(node.path + "/"));
}

function renderVault() {
  const q = treeFilter.value.trim().toLowerCase();
  const match = (f: TreeNode) => !q || f.path.toLowerCase().includes(q);
  treeEl.innerHTML = "";
  paint(treeData, treeEl, 0, q, match);
  if (q && !treeEl.children.length) {
    treeEl.innerHTML = `<div class="muted" style="padding:.5rem">no matches</div>`;
  }
}

function paint(
  nodes: TreeNode[],
  parent: HTMLElement,
  depth: number,
  q: string,
  match: (f: TreeNode) => boolean,
) {
  for (const n of nodes) {
    if (n.type === "dir") {
      if (q && !dirContains(n, match)) continue; // hide folders with no matches
      // Open when filtering (to reveal matches) or when it holds the active file.
      const open = !!q || isAncestorOfActive(n);
      const d = document.createElement("div");
      d.className = "tree-dir";
      d.style.paddingLeft = `${depth * 12}px`;
      const kids = document.createElement("div");
      const setLabel = () => (d.textContent = `${kids.style.display === "none" ? "▸" : "▾"} ${n.name}`);
      kids.style.display = open ? "block" : "none";
      setLabel();
      d.addEventListener("click", () => {
        kids.style.display = kids.style.display === "none" ? "block" : "none";
        setLabel();
      });
      parent.appendChild(d);
      parent.appendChild(kids);
      paint(n.children || [], kids, depth + 1, q, match);
    } else {
      if (!match(n)) continue;
      const a = document.createElement("a");
      a.className = "file";
      a.dataset.path = n.path;
      a.textContent = n.name;
      a.href = "#";
      a.style.paddingLeft = `${depth * 12 + 4}px`;
      if (n.path === currentPath) a.classList.add("active");
      a.addEventListener("click", (e) => (e.preventDefault(), openFile(n.path)));
      parent.appendChild(a);
    }
  }
}

treeFilter.addEventListener("input", renderVault);

async function refreshTree() {
  try {
    const { root, tree, writable, wiki, canRename: rename } = await listFiles();
    treeData = tree;
    if (Array.isArray(writable) && writable.length) writableRoots = writable;
    if (wiki) wikiDir = wiki;
    if (canRename !== !!rename) {
      canRename = !!rename;
      renderPageBar();
    }
    vaultRootEl.textContent = root;
    renderVault();
    return tree;
  } catch (e) {
    treeEl.innerHTML = `<div class="muted" style="padding:.6rem">vault error: ${(e as Error).message}</div>`;
    return [];
  }
}

async function newNote() {
  const root = writableRoots[0] || "raw";
  let name = prompt(`New note path (e.g. ${root}/merge-combinator/idea.md):`, `${root}/untitled.md`);
  if (!name) return;
  if (!name.toLowerCase().endsWith(".md")) name += ".md";
  if (isWikiPath(name, wikiDir)) {
    setStatus(`Wiki pages are created by ingest. Write a note under ${root}/ instead.`);
    return;
  }
  name = writablePath(name, writableRoots, wikiDir);
  try {
    await createFile(name);
    await refreshTree();
    await openFile(name);
  } catch (e) {
    setStatus(`new note failed: ${(e as Error).message}`);
  }
}
document.getElementById("new-note")!.addEventListener("click", newNote);
document.getElementById("dash-new")!.addEventListener("click", newNote);

// ---- daily home + quick capture ----
const dashDay = document.getElementById("dash-day")!;
const dashSignalCount = document.getElementById("dash-signal-count")!;
const captureForm = document.getElementById("quick-capture") as HTMLFormElement;
const captureInput = document.getElementById("capture-input") as HTMLTextAreaElement;
const captureResult = document.getElementById("capture-result")!;
const draftDialog = document.getElementById("draft-dialog") as HTMLDialogElement;

function localDay(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
function todayPath(): string {
  return writablePath(`daily/${localDay()}.md`, writableRoots);
}
function todayTemplate(): string {
  return `---\ntype: daily\ndate: ${localDay()}\n---\n\n# ${new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}\n\n## Captures\n\n`;
}
async function ensureToday() {
  const path = todayPath();
  await createFile(path, todayTemplate()).catch((error) => {
    if (!String(error).includes("exists")) throw error;
  });
  return path;
}
async function openToday() {
  if (!(await settleCaptureDraft())) return;
  const path = await ensureToday();
  await refreshTree();
  await openFile(path);
}
function captureTime(): string {
  return new Date().toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
async function addCapture(text: string): Promise<string> {
  const path = await ensureToday();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const note = await readFile(path);
    const content = appendCapture(note.content, text, captureTime());
    try {
      const saved = await saveFile(path, content, note.revision);
      if (currentPath === path) {
        loading = true;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
        loading = false;
        currentRevision = saved.revision;
        editVersion = 0;
        savedVersion = 0;
      }
      await refreshTree();
      return path;
    } catch (error) {
      if (!(error instanceof ChangedOnDiskError) || attempt === 1) throw error;
    }
  }
  throw new Error(`could not add to ${path}`);
}
// Saves a capture as its own note under inbox/. A name already taken gets a
// numeric suffix rather than overwriting the earlier note.
async function saveCaptureSeparately(text: string): Promise<string> {
  const base = writablePath(separateCapturePath(text, localDay(), new Date()), writableRoots);
  const content = separateCaptureNote(text, localDay());
  for (let n = 1; n <= 20; n += 1) {
    const path = n === 1 ? base : base.replace(/\.md$/, `-${n}.md`);
    try {
      await createFile(path, content);
      await refreshTree();
      return path;
    } catch (error) {
      if (!String(error).includes("exists")) throw error;
    }
  }
  throw new Error(`${base} and its numbered names are all taken`);
}
// Says where the capture went, next to the box, with a link to the note.
function showCaptureResult(message: string, path?: string) {
  captureResult.replaceChildren(message);
  if (path) {
    const link = document.createElement("a");
    link.href = "#";
    link.textContent = path;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      openFile(path);
    });
    captureResult.append(" ", link);
  }
  captureResult.hidden = false;
}
async function submitCapture(text: string) {
  const path = await addCapture(text);
  captureInput.value = "";
  setStatus("captured");
  showCaptureResult(`Added at ${captureTime()} to`, path);
}
// Text left in the capture box is not in any note yet. Before opening today's
// note, ask what to do with it. Returns false when the writer chose to stay.
async function settleCaptureDraft(): Promise<boolean> {
  const text = captureInput.value.trim();
  if (!text) return true;
  draftDialog.returnValue = "";
  draftDialog.showModal();
  const choice = await new Promise<string>((resolve) =>
    draftDialog.addEventListener("close", () => resolve(draftDialog.returnValue), { once: true }),
  );
  try {
    if (choice === "today") {
      await submitCapture(text);
    } else if (choice === "separate") {
      const path = await saveCaptureSeparately(text);
      captureInput.value = "";
      setStatus("saved");
      showCaptureResult("Saved as", path);
    } else if (choice === "discard") {
      captureInput.value = "";
      captureResult.hidden = true;
    } else {
      captureInput.focus();
      return false;
    }
    return true;
  } catch (error) {
    setStatus(`capture failed: ${(error as Error).message}`);
    showCaptureResult(`Not saved: ${(error as Error).message}. Your text is still in the box.`);
    return false;
  }
}
async function refreshHome() {
  dashDay.textContent = new Date().toLocaleDateString(undefined, {
    weekday: "long", month: "long", day: "numeric",
  });
  dashSignalCount.textContent = "—";
  try {
    const summary = await getWingmanSummary();
    dashSignalCount.textContent = `${summary.highSignal} high signal`;
  } catch {
    dashSignalCount.textContent = "offline";
  }
}
document.getElementById("open-today")!.addEventListener("click", () => openToday());
captureForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = captureInput.value.trim();
  if (!text) return;
  captureInput.disabled = true;
  try {
    await submitCapture(text);
  } catch (error) {
    setStatus(`capture failed: ${(error as Error).message}`);
    showCaptureResult(`Not saved: ${(error as Error).message}. Your text is still in the box.`);
  } finally {
    captureInput.disabled = false;
    captureInput.focus();
  }
});

captureInput.addEventListener("keydown", (event) => {
  if (!isSubmitKey(event)) return;
  event.preventDefault();
  captureForm.requestSubmit();
});

// Command menu (⌘K / Ctrl-K) keeps frequent actions keyboard-reachable.
const commandMenu = document.getElementById("command-menu") as HTMLDialogElement;
function runCommand(command: string) {
  commandMenu.close();
  if (command === "capture") {
    openHome().then(() => captureInput.focus());
  } else if (command === "today") openToday();
  else if (command === "find") {
    split.classList.remove("sidebar-closed");
    treeFilter.focus();
    treeFilter.select();
  } else if (command === "review") openWingman();
  else if (command === "metrics") openMetrics();
  else if (command === "new") newNote();
}
commandMenu.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-command]");
  if (button) runCommand(button.dataset.command || "");
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (commandMenu.open) commandMenu.close();
    else commandMenu.showModal();
  }
});

const metricsDialog = document.getElementById("metrics-dialog") as HTMLDialogElement;
const metricsContent = document.getElementById("metrics-content")!;
function renderMetrics() {
  const metrics = metricSummary();
  metricsContent.innerHTML = Object.entries(metrics).map(([kind, value]) => {
    const decisions = value.accepted + value.rejected;
    const acceptance = decisions ? `${Math.round((value.accepted / decisions) * 100)}%` : "—";
    const latency = value.latencyCount ? `${Math.round(value.latencyTotalMs / value.latencyCount)} ms` : "—";
    return `<div class="metric-row"><strong>${kind}</strong><span>${value.shown || value.completed} uses</span><span>${acceptance} kept</span><span>${latency}</span></div>`;
  }).join("");
}
function openMetrics() {
  renderMetrics();
  metricsDialog.showModal();
}
document.getElementById("close-metrics")!.addEventListener("click", () => metricsDialog.close());
document.getElementById("clear-metrics")!.addEventListener("click", () => {
  clearMetrics();
  renderMetrics();
});

// Sidebar toggle (⌘B). Below 760px the stylesheet turns the sidebar into a
// fixed overlay drawer, so starting it open would bury the note on a phone.
const NARROW = "(max-width: 760px)";
if (window.matchMedia(NARROW).matches) split.classList.add("sidebar-closed");
document.getElementById("toggle-sidebar")!.addEventListener("click", () =>
  split.classList.toggle("sidebar-closed"),
);
// Opening a note from the drawer should hand the screen back to the note.
treeEl.addEventListener("click", (event) => {
  if (!(event.target as HTMLElement).closest("[data-path]")) return;
  if (window.matchMedia(NARROW).matches) split.classList.add("sidebar-closed");
});
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
    e.preventDefault();
    split.classList.toggle("sidebar-closed");
  }
});

// ---- inline suggestion + auto mode ----
const autoCheck = document.getElementById("auto-check") as HTMLInputElement;
let busy = false;

async function triggerInlineSuggestion(v: EditorView) {
  if (busy) return;
  if (!currentPath) {
    setStatus("open or create a note first");
    return;
  }
  if (currentMode === "readonly") {
    setStatus("read-only note");
    return;
  }
  if (!canUseAI()) {
    setStatus(aiOn ? "AI disabled for this note" : "AI paused");
    return;
  }
  if (pendingSuggestion(v.state)) {
    acceptSuggestion(v); // ⌘⏎ again = keep-and-continue
    return;
  }
  const sel = v.state.selection.main;
  const selection = v.state.sliceDoc(sel.from, sel.to);
  const instruction = await askInstruction(selection.trim().length > 0);
  if (instruction === null) return; // Esc

  // No instruction + auto mode → the AI reads the passage and opens a question
  // in the drawer, instead of writing on the sheet.
  if (instruction === "" && autoCheck.checked) {
    const passage = selection.trim() || v.state.doc.lineAt(sel.head).text || v.state.doc.toString();
    return autoAsk(passage);
  }

  const at = sel.empty ? v.state.doc.lineAt(sel.head).to : sel.to;
  const from = sel.empty ? at : sel.from;
  const doc = v.state.doc.toString();
  const requestPath = currentPath;
  busy = true;
  setStatus(contextOn ? "finding context…" : "thinking…", true);
  const related = contextOn
    ? await retrieveContext(`${instruction} ${selection}`, currentPath).catch(() => [])
    : [];
  if (currentPath !== requestPath) {
    busy = false;
    return;
  }
  setStatus(related.length ? `thinking with ${related.length} notes…` : "thinking…", true);
  beginSuggestion(v, from, sel.empty ? from : sel.to);
  if (sel.empty && v.state.doc.sliceString(from - 1, from) !== "\n") appendSuggestion(v, "\n\n");
  suggestionAbort = new AbortController();
  const started = performance.now();
  try {
    await suggest(
      doc,
      selection,
      instruction || "Continue writing from here.",
      (t) => {
        if (currentPath === requestPath) appendSuggestion(v, t);
      },
      suggestionAbort.signal,
      related,
    );
    const pending = pendingSuggestion(v.state);
    if (currentPath === requestPath && pending && pending.to > pending.from) {
      recordMetric("suggestion", "shown", performance.now() - started);
      setStatus("Tab to keep · Esc to drop");
    }
  } catch (e) {
    if ((e as Error).name !== "AbortError") {
      recordMetric("suggestion", "error", performance.now() - started);
      setStatus(String((e as Error).message));
    }
  } finally {
    suggestionAbort = null;
    busy = false;
  }
}

function askInstruction(hasSelection: boolean): Promise<string | null> {
  return new Promise((resolve) => {
    const bar = document.createElement("div");
    bar.className = "ask-bar";
    const hint = autoCheck.checked ? " · empty = AI opens a question" : "";
    bar.innerHTML = `<input type="text" placeholder="${
      hasSelection ? "what should AI do with the selection?" : "what should AI write here?"
    }${hint} (Esc cancels)" />`;
    document.body.appendChild(bar);
    const input = bar.querySelector("input")!;
    input.focus();
    // Settle before teardown, and only once. bar.remove() blurs the focused
    // input, which re-enters done(null) via the blur handler below — doing the
    // removal first meant Enter resolved as a cancel and the suggestion never
    // ran at all.
    let settled = false;
    const done = (val: string | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
      bar.remove();
      view.focus();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") (e.preventDefault(), done(input.value.trim() || ""));
      else if (e.key === "Escape") (e.preventDefault(), done(null));
    });
    input.addEventListener("blur", () => done(null));
  });
}

// ---- drawer (thinking partner) ----
const chatLog = document.getElementById("chat-log")!;
const chatForm = document.getElementById("chat-form") as HTMLFormElement;
const chatInput = document.getElementById("chat-input") as HTMLTextAreaElement;
let history: ChatMsg[] = [];

function toggleDrawer(force?: boolean) {
  const open = force ?? !split.classList.contains("drawer-open");
  split.classList.toggle("drawer-open", open);
  if (open) chatInput.focus();
}
document.getElementById("toggle-drawer")!.addEventListener("click", () => toggleDrawer());
document.getElementById("new-convo")!.addEventListener("click", () => {
  history = [];
  chatLog.innerHTML = "";
  chatInput.focus();
});
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
    e.preventDefault();
    toggleDrawer();
  }
});

function bubble(role: "user" | "assistant" | "context"): HTMLElement {
  const el = document.createElement("div");
  el.className = `bubble ${role}`;
  chatLog.appendChild(el);
  chatLog.scrollTop = chatLog.scrollHeight;
  return el;
}

// Stream a chat turn (given the already-updated `history`) into a fresh
// assistant bubble; record the reply back into history.
async function runChatTurn(context: VaultContext[] = []) {
  if (!canUseAI()) {
    setStatus(aiOn ? "AI disabled for this note" : "AI paused");
    return;
  }
  if (context.length) {
    bubble("context").textContent = `sources · ${context.map((item) => item.path).join(" · ")}`;
  }
  const out = bubble("assistant");
  out.textContent = "";
  busy = true;
  setStatus("thinking…", true);
  let acc = "";
  const started = performance.now();
  try {
    await chat(view.state.doc.toString(), history, (t) => {
      acc += t;
      out.textContent = acc;
      chatLog.scrollTop = chatLog.scrollHeight;
    }, context);
    history.push({ role: "assistant", content: acc });
    recordMetric("chat", "completed", performance.now() - started);
    setStatus("");
  } catch (err) {
    recordMetric("chat", "error", performance.now() - started);
    out.textContent = `⚠ ${(err as Error).message}`;
    setStatus("");
  } finally {
    busy = false;
  }
}

// Auto mode: the AI reads the focused passage and opens the conversation with
// one question/prompt. The synthetic user turn stays in history (for follow-up
// coherence); the log shows a faint context chip + the AI's opening question.
async function autoAsk(passage: string) {
  if (busy) return;
  if (!canUseAI()) {
    setStatus(aiOn ? "AI disabled for this note" : "AI paused");
    return;
  }
  toggleDrawer(true);
  const firstLine = passage.split("\n").find((l) => l.trim()) || "(this page)";
  bubble("context").textContent = `▸ ${firstLine.slice(0, 80)}`;
  history.push({
    role: "user",
    content:
      "Read the passage I'm focused on and open our conversation with ONE incisive question or prompt that would most help me think — no preamble, no restating the passage.\n\nPASSAGE:\n\"\"\"\n" +
      passage +
      "\n\"\"\"",
  });
  const context = contextOn
    ? await retrieveContext(passage, currentPath || "").catch(() => [])
    : [];
  await runChatTurn(context);
}

chatForm.addEventListener("submit", (e) => e.preventDefault());
chatInput.addEventListener("keydown", async (e) => {
  if (e.key !== "Enter" || e.shiftKey) return;
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text || busy) return;
  if (!canUseAI()) {
    setStatus(aiOn ? "AI disabled for this note" : "AI paused");
    return;
  }
  chatInput.value = "";
  bubble("user").textContent = text;
  history.push({ role: "user", content: text });
  const context = contextOn
    ? await retrieveContext(text, currentPath || "").catch(() => [])
    : [];
  await runChatTurn(context);
});

// ---- boot ----
async function boot() {
  renderRecent();
  const tree = await refreshTree();
  const last = localStorage.getItem(LAST_OPEN);
  const firstFile = firstFileIn(tree);
  if (last) await openFile(last).catch(() => {});
  if (!currentPath && firstFile) await openFile(firstFile);
  showDashboard(true);
  lastAmbientLen = view.state.doc.length;
  if (ambientOn) startAmbient();
}

// Remote deployments require a per-session token. Local loopback mode never
// emits a 401, so this surface stays hidden during normal local use.
const authGate = document.getElementById("auth-gate")!;
const authForm = document.getElementById("auth-form") as HTMLFormElement;
const authInput = document.getElementById("auth-token") as HTMLInputElement;
window.addEventListener("vellum:auth-required", () => {
  authGate.hidden = false;
  authInput.focus();
});
authForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const token = authInput.value.trim();
  if (!token) return;
  setAccessToken(token);
  window.location.reload();
});
function firstFileIn(nodes: TreeNode[]): string | null {
  for (const n of nodes) {
    if (n.type === "file") return n.path;
    if (n.type === "dir") {
      const f = firstFileIn(n.children || []);
      if (f) return f;
    }
  }
  return null;
}
boot();

// Register the app-shell service worker so Vellum installs as a PWA (iOS home
// screen, macOS Dock). Only over a secure context — plain http:// on the tailnet
// is not one, so this is a no-op there and the app simply runs uncached.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* non-fatal: the app works fine without offline shell caching */
    });
  });
}
