# claude-artifacts-sdk

Read, publish and share Claude artifacts (claude.ai "frames") from TypeScript, with a claude.ai OAuth access token. Zero runtime dependencies; runs on Bun and Node ≥20.

> **Unofficial.** This speaks a private, undocumented API, reverse-engineered from Claude Code (checked against **Claude Code 2.1.337**, see `CLAUDE_CODE_VERSION`) and from [claude-artifact-cli](https://github.com/nikships/claude-artifact-cli). Anthropic can change or close it at any time.

## Install

Not on npm. Add it as a git dependency:

```sh
bun add github:rexdotsh/claude-artifacts-sdk
```

Bun imports the TypeScript source directly; npm/pnpm build `dist/` on install (`prepare`).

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
| `readArtifact(token, id, { select?, maxFileBytes?, maxTotalBytes? })` | Live version, manifest, and file bytes (`select` picks which manifest entries to read; `isTextContentType` helps pick text only). Text types come back as `text`, others as `bytes`; files it didn't read are in `skipped` with a reason |
| `publishArtifact(token, { id?, files, remove?, title?, icon?, favicon?, description?, label?, note?, mode?, baseVersion?, force? })` | Create (no `id`) or update. `index.html` is the page. A new artifact is private; an update without a `title` keeps the live one (the server needs one on every publish) |
| `getSharing(token, id)` / `shareArtifact(token, id, change)` | Who it's shared with; narrow it with `{ audience: "private" }` or `{ remove: [accountUuid] }`. Widening (org, people, public link) is refused to OAuth sign-ins (`refused`, code `oauth_widen`), a publish can't set an audience (Claude Code 2.1.337's deploy body has no such field; new artifacts are private), and folders are browser-only (`/api/frame/folders` answers 403 `folder_session_only`): the owner does it in the Share menu on claude.ai |
| `listVersions(token, id)` | Version history (owner only) |
| `listArtifacts(token, { scope?, limit?, pageToken? })` | One page of your gallery (`mine`, `shared`, `all`) |
| `deleteArtifact(token, id)` | Delete for everyone; no undo |
| `parseArtifactRef(input)`, `shortIdFromUuid`, `uuidFromShortId` | Link and id parsing |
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
3. **Publish.** `POST /api/frame/deploy/direct?attempt_id=…` with `{ manifest, mode, slug?, baseVersion?, force?, title, … }`. Text types go as raw strings, everything else base64. At most 256 manifest entries per request: a bigger publish is split, each later request patching onto the version the previous one made. Files over a request's 12 MiB inline budget are staged by hash first (`/deploy/prepare`, `/upload`). A send with no answer, or a 503, is re-sent with `resend=1` under the same attempt id, so the server answers a publish it already stored instead of storing it twice; `409 publish_settling` is followed up to twice, and a 429 that isn't a plan cap is retried once.
4. **Share.** `GET /api/frame/perm/{uuid}`, then `PATCH` the change with `If-Match: <settings version>`, so a change someone made meanwhile is refused (`conflict`) rather than overwritten. The server only lets an OAuth sign-in narrow access: anything that gives someone more access is `403 oauth_widen`.

## Development

```sh
bun install
bun run check                              # format, lint, typecheck, tests
CLAUDE_ARTIFACTS_TOKEN=… bun run live      # read every live/fixtures.json entry
```
