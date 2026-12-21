# Design Proposals — P2 Attachment Upload, Slot Isolation & Async Media Jobs

> Status: **DESIGN ONLY** (no breaking wire-protocol changes shipped in this patch).
> Requires Owner & cloud Muse contract confirmation before implementation.

## 1. P2 — Attachment Upload Parameter Contract (Issue 4)

Current codebase audit confirmed there is no inbound upload handler or `input[type="file"]` hook in `src/` or `bridge/` (existing `src/content/gemini/attachments.ts` and `bridge/attachment-store.mjs` only handle *outbound* Gemini-generated attachments).

### Recommended Safe Intake Mode

Use **authenticated staging upload** as primary (works cleanly for cloud Muse over Tailscale Serve), with optional allowlisted local staging dir for local MCP callers:

1. **Primary (HTTP callers & cloud Muse): `POST /v1/uploads`**
   - Auth: same `Authorization: Bearer <token>` as `/v1/chat/completions`.
   - Content-Type: `multipart/form-data` (preferred) or `application/octet-stream` with `X-Filename` + `X-SHA256` headers.
   - Response (`201 Created`):
     ```json
     {
       "upload_id": "upl_9f3c2a1b4d5e",
       "filename": "character-ref.png",
       "mime_type": "image/png",
       "size": 245760,
       "sha256": "<hex>",
       "expires_at": "2026-12-21T10:30:00Z"
     }
     ```
   - `upload_id` is opaque, TTL-scoped (e.g., 30 minutes), single-owner, stored under the daemon's private staging directory (`0700`/`0600`).
2. **Optional (local MCP only): `input_files` referencing allowlisted staging dir**
   - Only files inside a configured allowlist directory (e.g. `<bridge-home>/upload-staging`), resolved via `realpathSync` + `lstatSync` to reject symlinks and path traversal (`..`).
   - Arbitrary filesystem paths are strictly rejected.
3. **Request reference (additive & backward-compatible)**:
   - `/bridge/ask`: optional `file_ids?: string[]`
   - `/v1/chat/completions` & `/muse/*`: optional top-level `file_ids?: string[]` (keep existing `messages` text-only contract untouched).
   - Over WebSocket (`ASK_GEMINI`): pass metadata descriptors (`uploadId`, `filename`, `mimeType`, `size`, `sha256`) and chunked/base64 transfer only after extension declares `supportsFileUpload: true` in `HELLO`.

### Strict Validation Limits

Reuse `bridge/attachment-store.mjs` allowlist and magic-byte validators:
- **Allowed MIME/extensions**: images (`png`, `jpg`, `jpeg`, `webp`, `gif`), documents (`pdf`, `txt`, `md`, `csv`, `json`), optionally short video refs (`mp4`, `webm`). Strictly reject all executables (`EXECUTABLE_EXTENSIONS`, `EXECUTABLE_MIME_RE`, `detectExecutableMagic`).
- **Size & count caps**: max 4 files per request, max 10 MiB per image / 20 MiB per file, max 30 MiB total per request.
- **Integrity**: require or compute SHA-256 on upload and verify before injecting into the Gemini web tab. Reject MIME/extension/magic mismatches with `400 INVALID_UPLOAD_FILE`.

### Extension Injection, Readiness & Failure Cleanup

1. Locate unique file input (`input[type="file"]`) inside the Gemini composer area (or trigger attach menu fallback only if explicitly allowed and verified unique).
2. Assign files via `DataTransfer` + `change` event (or `paste` fallback if composer swallows `input.files`).
3. **Wait-for-upload-ready**: poll until all expected attachment preview chips are visible in the input area, upload progress bars/spinners are gone, and send button is enabled (bounded timeout, e.g., 30s).
4. **Failure / timeout cleanup (prevents `409 DRAFT_PRESENT`)**:
   - On upload failure, validation error, abort, or timeout strictly *before* submit click: remove every bridge-attached preview chip (click chip dismiss button if unique, verify chip count returns to baseline) and clear bridge-owned text draft.
   - Track attached file count/names fingerprint alongside `lastUnsubmittedInject` so cleanup never deletes human-attached files.
   - Return explicit error code (`UPLOAD_FAILED`, `UPLOAD_TIMEOUT`, or `UPLOAD_NOT_SUPPORTED`) with safe metadata (`fileCount`, `readyCount`, `cleanupOk` — never raw local paths or content).

### Compatibility & Approval Points

- Existing text-only callers (`/v1/chat/completions`, `/muse/*`, `/bridge/ask`, MCP `ask_gemini_web`) see zero breaking changes.
- **Owner approval required for**:
  1. Staging directory retention/cleanup policy (e.g., auto-delete after 30 min or after successful submit).
  2. Max file size / count / MIME whitelist confirmation.
  3. Whether cloud Muse connector can send `POST /v1/uploads` first, or needs an inline base64 fallback capped at e.g. 2 MiB.
  4. Whether Tailscale Serve body-size limits allow 10–30 MiB uploads cleanly.

---

## 2. P1 — Critical Scheduled-Task Slot Isolation Recommendation (Issue 1)

On `2026-12-21T00:39:11.765Z` (08:39 CST), `Muse-X选题参谋` (`9acb5a00c90ff7f3`) failed with `409 DRAFT_PRESENT` (`inputLength: 15` vs `promptLength: 2078`, `draftMatches: false`).

### Recommendation

1. **Keep fixed conversations for scheduled tasks** (`Muse-X选题参谋`, `Muse-AI工具雷达`, `Muse-深度研究`) so context continuity is preserved, AND **never blindly overwrite human drafts** (`isBridgeOwned: false`).
2. **Separate recovery behavior by ownership metadata** (now returned in `409` diagnostics):
   - `isBridgeOwned: true` (exact hash/length match to a failed bridge inject on the same route): auto-cleaned on retry of the same prompt; safe for controlled retry.
   - `isBridgeOwned: false` (unknown/human draft, as in the 08:39 CST incident): fail fast with `409 DRAFT_PRESENT` + safe metadata (`draftLength`, `draftHash`, `isBridgeOwned: false`) and notify Owner to inspect/clear the composer — do **not** silently fall back to `Muse 通用`.
3. **Operational isolation**: reserve a dedicated browser window/profile tab for Muse scheduled conversations and avoid typing manual scratch notes directly into those three pinned conversation URLs.

---

## 3. P0 — Async Submit + Poll Contract Proposal for Long Media Jobs (Issue 2)

This patch aligns the full synchronous timeout chain up to `300_000`–`600_000` ms (`VIDEO_TIMEOUT_MS = 300_000`, `server.requestTimeout = 660_000`, extension TTL synced) without breaking synchronous `/v1/chat/completions` or `/muse/*`.

For future Veo video jobs exceeding proxy/client HTTP timeouts:

- `POST /v1/jobs` (Bearer auth): accepts same body as `/bridge/ask` (plus optional `idempotency_key`), returns `202 Accepted` with `{ job_id, status: "queued" | "running", created_at, expires_at }`.
- `GET /v1/jobs/:job_id` (Bearer auth): non-blocking read returning `{ job_id, status: "queued" | "running" | "completed" | "failed" | "cancelled", text?, attachments?, attachmentStatus?, attachmentError?, conversationId?, error? }`.
- `POST /v1/jobs/:job_id/cancel` (Bearer auth): cancels pending/running job and triggers `CANCEL_REQUEST`.
- Keep synchronous `/v1/chat/completions`, `/muse/*`, and `/bridge/ask` unchanged as the default contract until cloud Muse opts in to `/v1/jobs`.
