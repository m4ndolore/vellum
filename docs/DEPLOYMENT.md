# Vellum deployment

Vellum is one web service: it serves the built browser app, the vault API, AI
routes, retrieval, Wingman proxy, and handwriting intake. Markdown remains the
system of record in a POSIX directory.

## Local desktop

```sh
npm install
cp .env.example .env.local
npm run dev
```

The default API bind is `127.0.0.1:8787`. Vite serves the development UI at
`http://127.0.0.1:5178`.

For the production-shaped local service:

```sh
npm run build
npm start
```

Open `http://127.0.0.1:8787`.

## LAN or tailnet

Set these values and put HTTPS or a trusted tailnet proxy in front of port 8787:

```dotenv
VELLUM_HOST=0.0.0.0
VELLUM_ACCESS_TOKEN=<random high-entropy token>
VELLUM_ALLOWED_ORIGINS=https://vellum.example.ts.net
```

Remote mode will refuse to start without `VELLUM_ACCESS_TOKEN`. The browser
keeps the token in session storage, so it must be entered again in a new browser
session. Do not expose port 8787 directly to the public internet.

## CSP container

Build `Dockerfile` or start from `compose.example.yaml`. The deployment needs:

- One replica. Filesystem conflict checks are process-safe, not distributed locks.
- A persistent disk mounted at `/data/vault`.
- HTTPS at the load balancer or reverse proxy.
- `VELLUM_ACCESS_TOKEN` and AI credentials from the CSP secret manager.
- Backups or Git synchronization for `/data/vault`.
- Network reachability to `WINGMAN_API` if the Wingman surface is enabled, and
  `WINGMAN_VELLUM_TOKEN` set to the value Wingman has under the same name.
  Vellum sends the token only to a loopback or https `WINGMAN_API`.

Stateless/serverless instances without a persistent POSIX mount are not a fit
for the current storage adapter. On those platforms, add an object-store or Git
vault adapter before deployment; do not rely on the container filesystem.

## Handwriting automation

Submit a PNG, JPEG, or WebP page to the same deployment:

```sh
VELLUM_URL=https://vellum.example.com \
VELLUM_ACCESS_TOKEN=... \
npm run ingest:handwriting -- page.png "rM2 notebook page 12"

# Multi-page reMarkable exports are rendered and ingested in page order.
# PDF intake requires Poppler's pdftoppm command.
npm run ingest:handwriting -- notebook.pdf "rM2 project notebook"

# For an annotated Wingman review PDF, extract only handwritten decisions.
npm run ingest:handwriting -- wingman-review.pdf "Wingman review" --review
```

The vision model writes reviewable Markdown under `VELLUM_HANDWRITING_DIR`
(default `raw/handwriting`, or `raw/remarkable-review` with `--review`) and
retains each source page image beside the notes in `<VELLUM_HANDWRITING_DIR>/images/`,
so the notes repo commits it. Notes made before that cite the hidden
`.vellum/handwriting-images` directory, which is left in place. Use a vision-capable OpenRouter or
Anthropic model; the Anymouse backend is text-only today.

## Security checklist

- Keep the access token and provider credentials out of images and source control.
- Restrict `VELLUM_ALLOWED_ORIGINS` to the deployed HTTPS origin.
- Mount only the intended vault directory.
- Retrieval reads only `wiki/` by default, so AI context comes from synthesis.
  `VELLUM_AI_INCLUDE` widens it (`all` for the whole vault) and
  `VELLUM_AI_EXCLUDE` skips folders inside it (default `raw`).
- `VELLUM_WRITABLE` lists the folders Vellum may write (default `raw`). Wiki
  saves become correction notes under `raw/corrections/`, which takes no plain
  writes; see the README. Device captures, handwriting and Wingman promotions
  pass the same check.
- Add `ai: off` to a note's YAML frontmatter to block browser AI actions for that note.
- Terminate TLS before Vellum and restrict direct access to the service port.
