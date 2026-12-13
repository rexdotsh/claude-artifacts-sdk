# claude-artifacts-sdk guidelines

A zero-dependency TypeScript SDK for Claude artifacts (claude.ai "frames"): read, publish, share, versions. It speaks a private API reverse-engineered from Claude Code; its first consumer is kleis.

## Layout

| Path | What |
|---|---|
| `src/` | The library. Web APIs only (`fetch`, `crypto.subtle`, `TextDecoder`, `AbortSignal`): it runs on Bun and Node ≥20 |
| `src/*.test.ts` | Unit tests against recorded, sanitized responses (`src/testing.ts`) |
| `live/` | `bun run live`: reads `live/fixtures.json` against the real API |

## Commands

- `bun install --frozen-lockfile`
- `bun run check`: oxfmt, type-aware oxlint, `tsc`, tests. Required before every push.
- `bun run fix`: lint fixes and formatting.
- `CLAUDE_ARTIFACTS_TOKEN=… bun run live`: the live check. Prints a pass/fail table, never a token.

## Protocol

- Port behaviour from Claude Code's own code, never from a README. `CLAUDE_CODE_VERSION` in `src/http.ts` names the release it was checked against; when you re-check against a newer one, bump it and note what changed in the commit.
- Comment a behaviour copied from Claude Code with the version it copies, e.g. `// Claude Code 2.1.337 …`. Never commit Claude Code source.
- The OAuth token goes only to `api.anthropic.com`; the content host gets only the boot's asset token. Neither ever appears in a result, a message, an error or a log, and nothing builds a host from an id that isn't a validated UUID.

## Code standards

- **Bun projects typecheck the source itself** (the `bun` export is `src/index.ts`): relative imports end in `.js`, and the code sticks to the ES2022 library, so a consumer needs no extra compiler flags.

- **Zero runtime dependencies.** No Zod: validate at the boundary with the small guards in `src/guards.ts`, once, into typed values.
- **Types are the contract.** No `any`, no casts (`as`), no non-null assertions. Optional fields only where absence is ordinary; `null` when absence means something.
- **Expected failures are typed results.** Every call returns `{ ok: true, … }` or a `Failure` with a distinct, actionable `reason`. Only a caller's own abort throws.
- **Comments are rare**: only a non-obvious why (a server quirk, a Claude Code constraint, a security reason).
- **Direct and boring.** No option or field before the code that needs it; no duplicate helpers; small files (300 lines is a prompt to split).
- File names are kebab-case; named exports only.

## Testing

Write a test only for a bug that would hurt someone and that types or lint wouldn't catch: misparsed ids (wrong artifact, or a host built from attacker input), a token leaking into a result, the wrong "can't read" reason, bytes that don't match their hash, a publish sent twice or not at all, a share that widens access. Prefer one table-driven test over many small ones. Never pin copy, defaults or formatting, and never talk to the live API from `bun test`.

## Git

- Conventional Commits: `feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`. Imperative, lowercase summary.
- Small logical commits straight to `main`; no AI attribution trailers.
- Check `git diff --cached --stat` before every commit. Never commit `node_modules`, `dist`, tokens or unsanitized responses.
- This repository is public and is never published to npm. Keep git installs script-free: `dist` runs only on explicit builds or via `prepublishOnly`.
