# Vellum

A markdown editor where AI collaborates with you **on the same sheet** — not a
chatbot in a separate window. You write in plain markdown (Obsidian-style); the
AI joins you two ways, and you choose which fits the moment:

1. **Inline, on the sheet.** Put your cursor on a line (or select a passage),
   press **⌘⏎**, and say what you want ("continue this", "steelman it",
   "answer: what's the counter-argument?"). The AI writes its suggestion *into
   the document*, marked as pending. **Tab** keeps it, **Esc** drops it —
   track-changes for markdown.
2. **In a drawer, alongside.** A right-side panel (**⌘J**) reads the sheet and
   talks about it — a thinking partner that never edits your text.

Vellum is local-first but web-accessible. The same Node service can run on a
laptop, behind a tailnet proxy, or in a CSP container with a persistent vault
mount. Editor is CodeMirror 6; provider keys stay server-side.

## Run it

```sh
npm install
cp .env.example .env      # set OPENROUTER_API_KEY (default backend)
npm run dev               # starts Vite (:5178) + the AI proxy (:8787)
```

Open http://localhost:5178. Documents are real Markdown files under
`VELLUM_VAULT`; accepted edits autosave with content-revision conflict checks.

## What Vellum writes

The vault has two kinds of Markdown. `raw/` is the notes source: your notes,
captures and inboxes, committed with the notes repo. `wiki/` is synthesis: the
ingest pipeline writes it from `raw/`, so an edit made there by hand is lost on
the next ingest. Vellum follows that split.

- **Writable folders.** Vellum writes only under `VELLUM_WRITABLE`, a comma list
  of vault-relative folders (default `raw`). New notes, the daily note and
  Wingman digest notes go under the first one (`raw/daily/…`). Any other write
  is refused with 403, and the editor shows those pages as read-only. Paths are
  normalized before the check and resolved through symlinks after it, so `../`,
  absolute paths, a symlink planted inside `raw/`, and `RAW/` or `WIKI/`
  spellings are all refused. `wiki/` is never writable, even if listed.
  Device output (reMarkable captures, handwriting intake, Wingman promotions)
  goes through the same check for the note and its image, so a capture folder
  outside `VELLUM_WRITABLE` or a symlink inside `raw/` is refused with 403
  before anything is created. `raw/corrections/` takes no plain writes: only a
  wiki save creates files there.
- **Wiki pages save as corrections.** Saving a page under `wiki/` leaves the
  page alone and writes a correction note for ingest to apply. The bar under
  the page says so, and saving (button or **⌘S**) reports "Saved as a
  correction for the next ingest" with the note's path. Saving with no
  changes writes nothing. Wiki pages do not autosave; leaving one with unsaved
  edits asks whether to save them (Cancel puts the page text back), a failed
  save keeps you on the page, and closing or reloading the tab asks first.
  The server needs `mode: suggest` or `mode: direct` on a wiki save. A save
  without a mode, from a tab still running an older autosaving client, gets
  428 `wiki_read_only` and writes nothing.
- **Unlock publishing, then Publish.** A per-page button, behind a confirm that
  names the consequence, switches that page to direct mode. **Publish** (⌘S)
  then writes the correction with `mode: direct` (the wiki file is still not
  touched) and runs `VELLUM_INGEST_TRIGGER` so ingest applies it within
  minutes. Ingest's push reaches gbrain and Anymouse through the knowledge
  base's post-receive hook (dotfiles `kb-propagate`). The unlock resets when
  another page opens.
- **Rename.** Renames the open wiki page and rewrites every link and mention of
  it across the wiki (`server/rename.mjs`). It asks for a title and a file
  name, shows the pages a dry run would change, then runs
  `VELLUM_RENAME_CMD` (dotfiles `kb-rename`, which runs the knowledge base's
  `scripts/rename_page.py`, commits and pushes). The button appears only when
  that variable is set; without it `POST /api/wiki/rename` answers 501.

A correction note:

```text
raw/corrections/YYYY/MM/DD/<HHMMSS>-<slug>.md
```

```markdown
---
type: wiki-correction
target: wiki/concepts/example.md
mode: suggest            # or direct
base_hash: <sha256 hex of the page the edit started from>
disk_hash: <sha256 hex of the page on disk>   # only when it differs from base_hash
proposed_trailing_newline: false              # only when the page had no final newline
created: 2026-10-01T12:34:56.000Z
source: vellum
---

## Proposed page

~~~~markdown
…the full proposed page…
~~~~

## Note

…optional comment from the writer…
```

The fence is tildes, one longer than the longest run of tildes in the page, so
nothing inside the page can close it. The block always ends with a newline
before the closing fence; when the page had none, `proposed_trailing_newline:
false` is set and ingest strips exactly one. `target` is written bare for a
plain path and JSON-quoted only when YAML would misread it (spaces, `#`, `: `).
`base_hash` is the base the client sent (the hash of the page it loaded, or
that text); when the page on disk has moved on since, the note also carries
`disk_hash`. Times and the date folders are UTC.

`mode: direct` is a scheduling hint, not an authorization: it asks for a run
soon rather than at the next scheduled ingest. Ingest should still check
`source: vellum` and the file name shape before applying a note.

`VELLUM_INGEST_TRIGGER` is split into argv like a shell would split words
(quotes and backslashes), then run without a shell, detached, with
`VELLUM_CORRECTION` and `VELLUM_CORRECTION_TARGET` set. The save waits only
for the process to start, then answers with `ingest: started`, `queued` or
`failed` (and `ingestTriggered`); its exit is logged, and a failure does not
fail the save. One trigger runs at a time: direct saves made while it runs
coalesce into a single rerun, carrying the latest correction, when it exits.

AI context comes from synthesis. The chat drawer, inline suggestions,
`GET /api/context` and the device ask route share one index. By default it
reads only `wiki/`: not `raw/`, not root files such as `log.md` or `index.md`,
not folders such as `daily/` or `inbox/`. `VELLUM_AI_INCLUDE` (comma list of
folders, `all` for the whole vault) widens it. `VELLUM_AI_EXCLUDE` (comma list,
default `raw`) skips folders inside that. An empty value keeps either default,
and `VELLUM_AI_EXCLUDE=none` with no include set indexes everything.

For the production-shaped single service, run `npm run build && npm start` and
open http://127.0.0.1:8787. See [deployment](docs/DEPLOYMENT.md) for LAN,
tailnet, container, and CSP requirements.

## Backends (`VELLUM_PROVIDER`)

The proxy fronts three interchangeable backends:

- **`openrouter`** (default) — cheap, OpenAI-compatible, streams token-by-token.
  `VELLUM_MODEL` is any OpenRouter slug (default `anthropic/claude-haiku-4.5`
  — good writing judgment at low cost). Two transports:
  - **Cloudflare AI Gateway** (recommended) — set `CF_AIG_URL` + `CF_AIG_TOKEN`
    (a `cfut_` gateway token). CF holds the OpenRouter key as a BYOK stored key;
    the proxy authenticates with `cf-aig-authorization`, selects the key via
    `cf-aig-byok-alias` (`CF_AIG_BYOK_ALIAS`, default `anymouse`), and
    provider-prefixes the model as `openrouter/<slug>`. **Verified live.**
  - **OpenRouter direct** — set `OPENROUTER_API_KEY` (no CF vars).
- **`anthropic`** — Claude direct via the SDK. Set `ANTHROPIC_API_KEY`;
  `VELLUM_MODEL` e.g. `claude-opus-4-8`.
- **`anymouse`** — routes generation through Anymouse's shared `AiGatewayClient`
  (the "one brain": Anymouse is a broader context-capture-and-answer tool, and
  reusing its gateway keeps model/provider/audit config in one place). Set
  `AI_GATEWAY_URL` + `AI_GATEWAY_TOKEN`. Requires the sibling `../anymouse` repo;
  the proxy runs under `tsx` so it can import the gateway's TypeScript directly.
  The adapter passes `skipRedaction: true` (vellum is an attributed personal
  workspace — the writer's own notes are the context), so identity is not
  scrubbed; set `VELLUM_REDACT=1` to opt back in. One caveat: the gateway's
  `generate()` is **non-streaming**, so this path emits the reply as one chunk.

Other config: `VELLUM_AI_PORT` (default `8787`).

Vault config:

| Variable | Default | Meaning |
|---|---|---|
| `VELLUM_VAULT` | `~/notes` | the vault root |
| `VELLUM_WRITABLE` | `raw` | folders Vellum may write; everything else is read-only |
| `VELLUM_INGEST_TRIGGER` | unset | command run after a direct wiki correction |
| `VELLUM_AI_INCLUDE` | `wiki` | folders the AI context index reads; `all` for the whole vault |
| `VELLUM_AI_EXCLUDE` | `raw` | folders the AI context index skips; `none` with no include indexes everything |
| `VELLUM_DEVICE_CAPTURE_DIR` | `raw/remarkable` | reMarkable capture notes and their `images/` |
| `VELLUM_HANDWRITING_DIR` | `raw/handwriting` | handwriting intake notes and their `images/` |

## Layout

- `src/main.ts` — editor wiring, the ⌘⏎ inline flow, the drawer.
- `src/suggestion.ts` — the on-the-sheet suggestion mechanism (CodeMirror
  StateField + accept/reject keymap).
- `src/ai.ts` — SSE client over the proxy.
- `src/page-mode.ts`: which pages autosave, save as corrections, or are read-only.
- `server/write-policy.mjs`: writable folders, path checks, wiki correction
  notes, and the ingest trigger.
- `server/retrieval.mjs` — heading-aware vault retrieval with cited source paths.
- `server/ai.mjs` — the proxy: `/api/suggest` (writes on the sheet) and
  `/api/chat` (drawer), production static serving, and handwriting intake.
- `server/anymouse.ts` — the Anymouse `AiGatewayClient` adapter (dynamic-imported
  only when `VELLUM_PROVIDER=anymouse`).

## Status

Working local-first application. It includes a Today/capture surface, real-vault
navigation, inline and drawer collaboration, cited vault retrieval, actionable
Wingman review, content-safe pending suggestions, local AI usefulness metrics,
remote access controls, and a reMarkable-friendly handwriting ingest API.

`npm test` covers security configuration, pending-edit serialization, retrieval
and its raw/ exclusion, content revisions, the write policy (writable folders,
path escapes, wiki corrections, the ingest trigger), device output paths, and
handwriting intake. `npm run build` typechecks and creates
the production UI.

## Live reMarkable bridge

Vellum exposes a token-scoped device API for Riddle over Wi-Fi. The tablet
never receives the browser token or the upstream AI-provider credential.

```dotenv
# Vellum server (.env.local)
VELLUM_DEVICE_TOKEN=<a-long-random-token>
VELLUM_DEVICE_CAPTURE_DIR=raw/remarkable
```

```dotenv
# Riddle oracle.env on the tablet
RIDDLE_OPENAI_BASE=https://your-vellum-host/v1
RIDDLE_OPENAI_KEY=<the-same-device-token>
RIDDLE_OPENAI_MODEL=vellum-capture
RIDDLE_OPENAI_ASK_MODEL=vellum-ask
RIDDLE_IDLE_MS=0
RIDDLE_MEMORY=off
```

Write normally, then draw a long underline to transcribe and save the page.
Finish that underline as a right-pointing arrow to ask the Vellum vault a
question instead. Vellum returns the saved path or the answer as handwriting
through Riddle's existing streamed response renderer.

Device endpoints use `Authorization: Bearer <VELLUM_DEVICE_TOKEN>`:

- `GET /api/device/v1/status`
- `POST /api/device/v1/captures`
- `POST /api/device/v1/ask`
- `GET /api/device/v1/wingman/next?cursor=<id>`
- `POST /api/device/v1/wingman/<id>/decision`
- `POST /v1/chat/completions` for Riddle compatibility (`vellum-capture` or
  `vellum-ask` model)

Capture requests are idempotent by `requestId`, falling back to the image
SHA-256. Vellum writes a provenance-rich note under `raw/remarkable/YYYY/MM/DD/`
and keeps its source image beside the notes in `raw/remarkable/images/<sha256>.<ext>`,
so both are committed with the notes repo. The note's `source_image:` is that
vault-relative `raw/` path. A durable request receipt stays under
`.vellum/device-requests/`; it is service state, not a note.

Captures made before this change cite `.vellum/remarkable/<hash>.png`. Those
images stay where they are and still resolve; nothing is moved automatically.
Handwriting intake (`/api/handwriting`) follows the same rule: images go to
`<VELLUM_HANDWRITING_DIR>/images/`, and older notes cite
`.vellum/handwriting-images/`.

Promoting a Wingman insight from the pad writes `raw/inbox/wingman/<date>-<id>.md`.
Earlier promotions in `inbox/wingman/` at the vault root are left in place and
are read-only in the editor.

Ink on a printed note (`/api/device/v1/annotate`) is a proposal until the tick.
On a note under a writable folder the tick applies it. On a wiki page the tick
files a correction note (`mode: suggest`, the markup summary as its note) and
the page is unchanged. The proposed page keeps the frontmatter the markup was
read against, even if ingest rewrote the page before the tick. The decision
answers with `result`: `applied`, `discarded` or `correction`. Any other note is refused with 403 before the vision
call.

## Wingman and Vellum responsibilities

- **Wingman** reads Signal-derived conversations, extracts atomic questions,
  actions, and activity, assigns priority/confidence, and generates the daily
  operations digest. Its local Ollama process also attempts short briefings for
  conversations with at least 20 messages.
- **Vellum** does not summarize that feed again. It filters and presents the
  Wingman records, proxies acknowledge/dismiss actions, keeps local snoozes, and
  materializes selected insights or digests as sourced Markdown notes.
- Live Wingman records are not vault files and therefore do not appear in the
  vault outline. **Promote** or **Save digest note** creates the corresponding
  file. **Paper review** provides a print-to-PDF layout for reMarkable review;
  annotated exports return through `ingest:handwriting -- --review`.

## Next

- Exercise the live riddle device protocol in
  [`docs/REMARKABLE_DEVICE_DESIGN.md`](docs/REMARKABLE_DEVICE_DESIGN.md) on the
  physical tablet and tune gesture thresholds from real pen traces.
- Dogfood the Today → capture → retrieve → decide → Wingman review loop.
- Connect the reMarkable export job to `ingest:handwriting`; PNG/JPEG/WebP pages
  and multi-page PDF notebook exports are supported.
- Add a non-filesystem vault adapter before deploying to a stateless CSP runtime.
