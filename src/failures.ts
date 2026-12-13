import { isRecord, recordField, stringField } from "./guards.js";
import type { Answer } from "./http.js";
import { isVersionId } from "./ids.js";
import type { Failure, PlanCap } from "./result.js";

const CODE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const TRAILING_CODE_RE = / \[([a-z][a-z0-9_.-]{0,63})\]$/;
// Claude Code 2.1.337's cap codes, and the older ones the CLI knows.
const PLAN_CAPS = new Map<string, PlanCap>([
  ["frame_daily_publish_cap_reached", "daily_new"],
  ["frame_daily_push_cap_reached", "daily_pushes"],
  ["daily_new", "daily_new"],
  ["daily_pushes", "daily_pushes"],
]);

export const retryAfterSeconds = (headers: Headers): number | null => {
  const value = headers.get("retry-after")?.trim();
  if (value === undefined || value === "") {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(value)) {
    return Number(value);
  }
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
};

/** Every machine-readable code an error answer carries: its refusal header, `reason`, `error`, `code`. */
export const errorCodes = (answer: Answer): string[] => {
  const { body } = answer;
  const nested = isRecord(body) ? recordField(body, "error") : null;
  const candidates = [
    answer.headers.get("x-frame-refusal"),
    typeof body === "string" ? (TRAILING_CODE_RE.exec(body.trimEnd())?.[1] ?? null) : null,
    ...(isRecord(body)
      ? [stringField(body, "reason"), stringField(body, "error"), stringField(body, "code")]
      : []),
    nested === null ? null : stringField(nested, "code"),
  ];
  return candidates.filter((code): code is string => code !== null && CODE_RE.test(code));
};

const redact = (text: string, secrets: readonly string[]): string => {
  let out = text.replaceAll(/(__frame_t=)[^\s&"'<>]*/gi, "$1[redacted]");
  for (const secret of secrets) {
    if (secret !== "") {
      out = out.replaceAll(secret, "[redacted]");
    }
  }
  return out;
};

/** A version id the server sent, or null if it isn't one (or holds a secret). */
export const versionIdIn = (value: string | null, secrets: readonly string[]): string | null =>
  value !== null &&
  isVersionId(value) &&
  !secrets.some((secret) => secret !== "" && value.includes(secret))
    ? value
    : null;

/** What the server said, redacted and cut to one short line. */
const serverText = (answer: Answer, secrets: readonly string[]): string => {
  const { body } = answer;
  let text = "";
  if (typeof body === "string") {
    text = body;
  } else if (isRecord(body)) {
    const nested = recordField(body, "error");
    text =
      stringField(body, "error") ??
      (nested === null ? null : stringField(nested, "message")) ??
      stringField(body, "message") ??
      "";
  }
  const line = redact(text.replaceAll(/\s+/g, " ").trim(), secrets);
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
};

const said = (answer: Answer, secrets: readonly string[]): string => {
  const text = serverText(answer, secrets);
  return text === "" ? `HTTP ${answer.status}` : `HTTP ${answer.status}: ${text}`;
};

/** A non-2xx answer as a typed failure. */
export const failureOf = (answer: Answer, secrets: readonly string[]): Failure => {
  const { status, body } = answer;
  const codes = errorCodes(answer).filter((code) => redact(code, secrets) === code);
  if (status < 400) {
    return { ok: false, reason: "unexpected", message: `unexpected HTTP ${status}`, status };
  }
  if (status === 401) {
    return {
      ok: false,
      reason: "unauthorized",
      message:
        "the token was rejected: it must be a current claude.ai OAuth access token, not an API key",
    };
  }
  if (status === 404) {
    const neverPublished = typeof body === "string" && body.trim() === "no version";
    return {
      ok: false,
      reason: "not_found",
      message: neverPublished
        ? "the artifact exists but nothing has been published to it yet"
        : "no such artifact, or it isn't shared with this account",
      neverPublished,
    };
  }
  if (status === 409 || status === 412) {
    const live = versionIdIn(isRecord(body) ? stringField(body, "live") : null, secrets);
    return {
      ok: false,
      reason: "conflict",
      message: `it changed since the version this call was made against${live === null ? "" : ` (live version ${live})`}: read it again and retry`,
      liveVersion: live,
    };
  }
  if (status === 429) {
    const planCap =
      codes.map((code) => PLAN_CAPS.get(code)).find((cap) => cap !== undefined) ?? null;
    return {
      ok: false,
      reason: "rate_limited",
      message:
        planCap === null
          ? `rate limited (${said(answer, secrets)})`
          : `the plan's daily ${planCap === "daily_new" ? "new-artifact" : "publish"} limit is reached; it resets at UTC midnight`,
      retryAfterSeconds: retryAfterSeconds(answer.headers),
      planCap,
    };
  }
  if (status >= 500) {
    return {
      ok: false,
      reason: "server",
      message: `server error (${said(answer, secrets)})`,
      status,
    };
  }
  return {
    ok: false,
    reason: "refused",
    message: `refused (${said(answer, secrets)})`,
    status,
    code: codes[0] ?? null,
  };
};
