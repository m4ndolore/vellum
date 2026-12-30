# Vellum on reMarkable: Device Interaction Design

Status: proposed

## Product boundary

Riddle is the native pen-and-e-ink client. Vellum is the network service and
durable workspace. Wingman remains the source of Signal-derived insights and
digests.

The normal interaction uses tablet Wi-Fi and HTTPS. It does not depend on USB,
manual PDF export, or reMarkable Cloud.

```text
reMarkable 2 / riddle-vellum
        | page image + command, streamed response
        v
Vellum device API
        |-- vault capture and retrieval
        |-- Wingman review proxy
        `-- configured vision model
```

Stock reMarkable notebook synchronization is a separate, optional adapter. It
is not required for the live Vellum experience.

## Design principles

1. Writing must remain writing. Commands are recognized only in reserved
   locations or when the whole page is a known command glyph.
2. Submission is deliberate. Vellum mode sets `RIDDLE_IDLE_MS=0`; the existing
   long underline is the universal submit gesture.
3. Pen commands work in windowed and takeover modes. Touch gestures are
   accelerators, not required controls.
4. Every upload has an immediate visible receipt and an idempotency key.
5. Wingman provenance remains explicit. Vellum may shorten text for display but
   does not silently regenerate or reinterpret Wingman summaries.
6. Device credentials are scoped. A stolen tablet token cannot arbitrarily read
   or overwrite the vault.

## Modes

### Home

Riddle opens a handwritten mode sheet:

```text
Vellum

Capture
Ask the vault
Review Wingman                         12
```

Touching a row with the pen enters that mode. A large standalone `?` opens this
sheet from any blank page. This extends riddle's existing local `?` recognizer;
it does not require a network round trip.

### Capture

The writer fills the page normally and draws a long underline to submit.
Vellum stores:

- the source PNG;
- a faithful transcription;
- capture time and device ID;
- a content hash for deduplication;
- `status: inbox` and `source: remarkable-riddle`.

The tablet receives a short receipt such as:

```text
Saved to inbox.
Related: project-vellum, knowledge-base-pipeline
```

The receipt confirms persistence. Related notes are informational and do not
alter the captured text.

### Ask the vault

The writer asks a question and underlines it. Vellum transcribes the question,
retrieves relevant vault chunks, and streams a short cited answer. A follow-up
can be written on the same page and submitted with another underline.

Answers should fit on one screen. Citations use short note titles on the tablet;
the server retains exact vault paths in the turn record.

### Review Wingman

Vellum returns one high-signal pending insight at a time:

```text
ACTION · HIGH · 91%
Sam Rivers · 3h

Review the DLA proposal in the GUI.

"Can you review the proposal..."

                         command rail
                         [check] keep
                         [x]     dismiss
                         [star]  note
                         [>]     next
                         [circle] later
                         [?]     home
```

The rightmost 15% of the page is a command rail. A stroke is interpreted as an
action only when its complete bounding box is inside that rail. Recognized pen
glyphs:

| Glyph | Meaning | Durable effect |
| --- | --- | --- |
| check mark | acknowledge | Wingman acknowledge |
| `X` | dismiss | Wingman dismiss |
| star | promote | sourced Vellum note + acknowledge |
| right arrow | next | advance cursor, no Wingman mutation |
| circle | later | Vellum-local 24-hour snooze |
| `?` | home/help | return to the local mode sheet |

After an action, riddle briefly writes the result (`kept`, `dismissed`, `saved
as note`, or `later`) and advances. Failed mutations leave the item in place and
show `not saved`.

The writer may instead add freehand notes outside the rail and underline them.
Vellum attaches the transcription to the insight review record and promotes the
item to a sourced note; the original Wingman text is never replaced.

## Optional touch accelerators

These apply only where riddle owns multitouch:

- one-finger swipe up/down: previous/next Wingman item;
- two-finger tap: undo the most recent local ink stroke, unchanged from riddle;
- three-finger tap: redo, unchanged from riddle;
- five-finger tap: exit, unchanged from riddle.

Touch gestures never acknowledge or dismiss an item. Durable decisions require
a pen glyph or an underlined written instruction.

## Device API

All endpoints live under `/api/device/v1`. Requests use
`Authorization: Bearer <device-token>` and HTTPS.

### Session and status

```http
GET /api/device/v1/status
```

Returns Vellum health, Wingman health, pending high-signal count, and supported
protocol features. Riddle uses this to paint the Home count and degradation
notice.

### Capture

```http
POST /api/device/v1/captures
Content-Type: application/json

{
  "requestId": "device-uuid:monotonic-turn-id",
  "deviceId": "rm2-paul",
  "capturedAt": "ISO-8601",
  "image": { "mediaType": "image/png", "base64": "..." }
}
```

Returns the vault path, transcription, and related-note labels. Repeating a
`requestId` returns the original result without creating another note.

### Vault question

```http
POST /api/device/v1/ask
```

Accepts the same page envelope plus a `sessionId`. The response is SSE with
`text`, `citation`, `receipt`, `error`, and `done` event types.

### Wingman queue

```http
GET  /api/device/v1/wingman/next?after=<cursor>
POST /api/device/v1/wingman/:id/decision
```

Decision values are `acknowledge`, `dismiss`, `promote`, and `snooze`. The body
includes `requestId` and may include a handwritten annotation image. Mutations
are idempotent.

### Compatibility endpoint

The first vertical slice may expose `/v1/chat/completions` so unmodified
riddle's HTTP oracle can reach Vellum. It must accept Riddle's existing Bearer
token, data-URI PNG, and streaming OpenAI delta format.

This adapter is for Capture/Ask only. Structured Wingman navigation and
decisions should use the versioned device API rather than control tokens hidden
inside model prose.

## Authentication and exposure

- Add `VELLUM_DEVICE_TOKEN`, separate from the browser access token.
- Accept Bearer authentication only on the device API and compatibility route.
- Device scope permits capture, retrieval-backed questions, and enumerated
  Wingman decisions. It does not permit arbitrary vault file reads or writes.
- Require HTTPS outside loopback. A CSP deployment or an authenticated HTTPS
  tunnel to the local Vellum server both satisfy the transport requirement.
- Limit image size, request rate, and stored source-image retention.
- Never put AI-provider credentials on the tablet. Riddle knows only Vellum's
  scoped device token.

## Server-side records

Capture notes default to:

```text
raw/remarkable/YYYY/MM/<timestamp>-<short-id>.md
```

Each note includes:

```yaml
type: remarkable-capture
source: remarkable-riddle
device_id: rm2-paul
request_id: <idempotency-key>
captured_at: <timestamp>
source_image: raw/remarkable/images/<hash>.png
status: inbox
```

Images live under `raw/` with the notes so the notes repo commits them. Older
captures cite `.vellum/remarkable/<hash>.png`, which is left in place.

Wingman promotions go to `raw/inbox/wingman/` and retain `wingman_id`, source
sender, source snippet, decision, and the handwritten annotation image.

Every capture, handwriting note, image and promotion passes the Vellum write
policy before anything is created: it must sit under `VELLUM_WRITABLE`, and a
symlink inside `raw/` cannot carry it into `wiki/` or out of the vault. A
refusal is a 403 to the pad.

A tick on markup over a wiki page files a correction instead of editing the
page. The decision response then has `result: "correction"` and the note's
path in `correction`, and the pad should show "Saved as a correction" rather
than treating `applied: false` as a discard.

## Riddle changes

1. Add a `vellum` persona/mode instead of the Tom persona.
2. Add Home, Capture, Ask, and Wingman states to the existing state machine.
3. Reuse the send-rule and question-mark recognizers.
4. Add command-rail geometry recognizers for check, X, star, arrow, and circle.
5. Add a small typed Vellum SSE client while retaining the OpenAI oracle for
   compatibility.
6. Store only device URL, device token, device ID, session cursor, and pending
   retry envelopes locally.
7. Queue failed uploads and retry after connectivity returns; never eat ink
   until the request is durably accepted or locally queued.

## Delivery sequence

### Slice 1: live capture

- Bearer-authenticated OpenAI compatibility endpoint in Vellum.
- Riddle points at Vellum instead of OpenRouter.
- Underline sends; Vellum transcribes and stores; tablet receives the path.
- Verify on the physical rM2 over Wi-Fi.

### Slice 2: ask the vault

- Vellum retrieval and citations in the device response.
- Short answer layout and follow-up session handling in riddle.

### Slice 3: Wingman review

- Typed queue and decision endpoints.
- Home sheet and command rail.
- Acknowledge, dismiss, promote, snooze, and handwritten annotation.
- Explicit stale/unhealthy Wingman state on the tablet.

### Slice 4: resilience

- Offline queue, retries, request deduplication, token rotation, telemetry-free
  health diagnostics, and recovery tests.

## Acceptance criteria

- From a cold tablet launch, a handwritten capture becomes a visible Vellum
  vault note without USB, PDF export, or another computer interaction.
- The tablet displays confirmation only after Vellum accepts or locally queues
  the page.
- A Wingman decision made with one pen glyph updates Wingman exactly once and
  advances to the next item.
- Normal handwriting outside the command rail never triggers a review action.
- A failed or stale Wingman pipeline is visible before review begins.
- Network loss does not destroy ink or create duplicate notes after retry.
- Provider credentials and unrestricted vault credentials never reside on the
  tablet.

## Explicit non-goals for the first release

- Mirroring the complete Obsidian vault into the stock reMarkable notebook UI.
- General handwriting recognition implemented locally on the rM2.
- Free-form gesture recognition across the whole page.
- Vellum independently re-summarizing Signal to hide Wingman failures.
- Requiring reMarkable Cloud or a permanently connected USB cable.
