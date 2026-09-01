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

## Layout

- `src/main.ts` — editor wiring, the ⌘⏎ inline flow, the drawer.
- `src/suggestion.ts` — the on-the-sheet suggestion mechanism (CodeMirror
  StateField + accept/reject keymap).
- `src/ai.ts` — SSE client over the proxy.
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

`npm test` covers security configuration, pending-edit serialization, retrieval,
content revisions, and handwriting intake. `npm run build` typechecks and creates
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
SHA-256. Vellum keeps the source image under `.vellum/remarkable/`, a durable
request receipt under `.vellum/device-requests/`, and a provenance-rich note
under `raw/remarkable/YYYY/MM/DD/`.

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
