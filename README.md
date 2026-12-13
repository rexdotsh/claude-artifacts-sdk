# claude-artifacts-sdk

Read, publish and manage Claude artifacts (claude.ai "frames") from TypeScript with a claude.ai OAuth access token. Zero runtime dependencies. Runs on Bun or, after compilation, Node ≥20.3.

> **Unofficial.** This speaks a private, undocumented API, reverse-engineered from Claude Code (checked against **Claude Code 2.1.337**, see `CLAUDE_CODE_VERSION`) and from [claude-artifact-cli](https://github.com/nikships/claude-artifact-cli). Anthropic can change or close it at any time.

## Install

Not on npm. Add it as a git dependency:

```sh
bun add github:rexdotsh/claude-artifacts-sdk
```

Bun imports `src/index.ts` directly. **Git installs do not build `dist/`.** For Node, clone the repo, run `bun install --frozen-lockfile` and `bun run dist`, then import the compiled `dist/index.js` from that checkout.

## Sharing

**Publishing cannot share with an organization.** New artifacts are private. A publish has no audience field, and OAuth can only narrow existing access. To share with your organization, add people or turn on a public link, use **Share** on claude.ai; the API refuses these (`403 oauth_widen`). Folders are browser-only (`403 folder_session_only`).

## API

Every call takes the token first and returns a result: `{ ok: true, … }` or a [`Failure`](#failures). Options on every call: `signal` (aborting rejects), `timeoutMs` (one deadline for the whole call, retries included), `maxApiResponseBytes` (largest metadata answer from api.anthropic.com accepted, default 8 MiB), `fetch` (inject for tests).

```ts
import { readArtifact } from "claude-artifacts-sdk";

const result = await readArtifact(token, "https://claude.ai/artifact/JurQthmHfbAfSsmedUmDCj");
if (!result.ok) {
  console.log(result.reason, result.message); // e.g. "link_only", "ask the owner to share it…"
} else {
  for (const file of result.artifact.files) {
    console.log(file.path, file.encoding === "utf8" ? file.text.length : file.bytes.length);
  }
}
```

| Function | Does |
|---|---|
| `readArtifact(token, id, { select?, maxFileBytes?, maxTotalBytes? })` | Live version, manifest, and selected files. Text types come back as `text`, others as `bytes`. `skipped` explains failed or oversized downloads, not files excluded by `select`. Defaults: 32 MiB per file, 64 MiB total. |
| `publishArtifact(token, { id?, files, remove?, title?, icon?, favicon?, description?, label?, note?, mode?, baseVersion?, force? })` | Create (no `id`) or update. `index.html` is the page. A new artifact is private; an update without a `title` keeps the live one (the server needs one on every publish) |
| `getSharing(token, id)` / `shareArtifact(token, id, change)` | Inspect access or narrow it with `{ audience: "private" }` or `{ remove: [accountUuid] }`. Removing named grants does not remove organization access. |
| `listVersions(token, id)` | Version history (owner only) |
| `listArtifacts(token, { scope?, limit?, pageToken? })` | One page of your gallery (`mine`, `shared`, `all`) |
| `deleteArtifact(token, id)` | Delete for everyone; no undo |
| `parseArtifactRef(input)`, `artifactUrl(ref)`, `shortIdFromUuid`, `uuidFromShortId` | Parse links and IDs, or build a canonical link |
| `contentTypeForPath(path)`, `isTextContentType(type)` | The content type Claude Code gives an extension, and whether a type reads as text |

Versions are the strings the server sends (e.g. `1795888823-0ad9`); a boot whose `ver` isn't one (a number, say) is `unexpected`.

An `id` is any of: `claude.ai/artifact/<short id>`, `claude.ai/code/artifact/<uuid>` (either id under either path, with an optional vanity prefix), `https://<uuid>.frame.claudeusercontent.com/…`, or a bare UUID or short id. The short id is the UUID's 128 bits in base58, 22 characters. A link's `?sk=` share key is sent with the read, as Claude Code does; anything after `#` is ignored.

## Failures

`result.reason` says why, `result.message` says what to do (and never holds a token).

| Reason | Meaning |
|---|---|
| `not_found` | 404: no such artifact, or not shared with this account. `neverPublished` when it exists but has no version yet |
| `link_only` | The account may open it, but the server issued no asset token, so its files can't be read (seen for a public-link artifact read from outside its organization; a reader in the same organization reads it normally). Ask the owner to share it with the organization |
| `refused` | The server refused (403, 400, 422…); `code` carries its machine-readable reason (e.g. `org_mismatch`, `not_owner`) |
| `unauthorized` | 401: the token was rejected (expired, revoked, or not a claude.ai OAuth token) |
| `rate_limited` | 429; `retryAfterSeconds`, and `planCap` (`daily_new`, `daily_pushes`) when a plan's daily limit is reached |
| `conflict` | The artifact changed under the call (a newer live version, a sharing change meanwhile, a version published mid-read); `liveVersion` when known |
| `server` | 5xx, or a publish cut off partway |
| `invalid` | Bad input, caught before sending (or a sharing change this artifact doesn't allow) |
| `network`, `timeout` | No answer; `timeout` when `timeoutMs` ran out |
| `unexpected` | An answer this library can't read |

## How the protocol works

1. **Boot.** `GET https://api.anthropic.com/api/frame/{uuid}?via=model_read&bk=probe` with `Authorization: Bearer <token>`, `anthropic-beta: oauth-2025-04-20`, `Accept: application/json, application/vnd.ant.frame-refusal+json`, and Claude Code's `X-Frame-CP` / `X-Frame-Surface` / `X-Frame-Platform` / `X-Frame-Client-Version` / `X-Frame-Session-Id` headers. Without the `X-Frame-*` headers the API answers 404. The boot carries the live version (`ver`), the file manifest, and a short-lived `assetToken`.
2. **Bytes.** `GET https://{uuid}.frame.claudeusercontent.com/_f/{ver}/_src/{path}?__frame_t={assetToken}` — the stored source, with the asset token only (the OAuth token never goes there), no redirects. When the source isn't offered (an artifact shared in from outside that the reader can't write to) or fails, the served copy at `/_f/{ver}/{path}` (`/` for `index.html`) is used, with the frame runtime and comments trailer stripped from the page; that gives back the exact source. A 401/403 boots once more for a fresh token. Files are checked against the manifest's sha256 when it has one, skipped by manifest size before fetching, and capped while streaming.
3. **Publish.** `POST /api/frame/deploy/direct?attempt_id=…` sends text as strings and binary data as base64. Each request carries up to 256 manifest entries; later requests patch the preceding version. `index.html` stays inline. Assets beyond the 12 MiB inline budget are staged by hash (`/deploy/prepare`, `/upload`). After a lost response, only a publish with an assigned UUID is retried, with `resend=1` and the same attempt ID. A 503 naming the artifact stops the publish. Check the live version before retrying a partial publish.
4. **Share.** `GET /api/frame/perm/{uuid}`, then `PATCH` the change with `If-Match: <settings version>`, so a change someone made meanwhile is refused (`conflict`) rather than overwritten. The server only lets an OAuth sign-in narrow access: anything that gives someone more access is `403 oauth_widen`.

## Development

```sh
bun install --frozen-lockfile
bun run check                              # format, lint, typecheck, tests
CLAUDE_ARTIFACTS_TOKEN=… bun run live      # read every live/fixtures.json entry
```
