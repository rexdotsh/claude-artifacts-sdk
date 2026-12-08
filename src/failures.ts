import { isRecord, recordField, stringField } from "./guards.ts";
import type { Answer } from "./http.ts";
import { isVersionId } from "./ids.ts";
import type { Failure, PlanCap } from "./result.ts";

const CODE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const TRAILING_CODE_RE = / \[([a-z][a-z0-9_.-]{0,63})\]$/;
const PLAN_CAPS: Readonly<Record<string, PlanCap>> = {
  frame_daily_publish_cap_reached: "daily_new",
  frame_daily_push_cap_reached: "daily_pushes",
};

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

/** The machine-readable code of an error answer: its refusal header, `reason`, or `error`. */
export const errorCode = (answer: Answer): string | null => {
  const header = answer.headers.get("x-frame-refusal");
  if (header !== null && CODE_RE.test(header)) {
    return header;
  }
  const { body } = answer;
  if (typeof body === "string") {
    return TRAILING_CODE_RE.exec(body.trimEnd())?.[1] ?? null;
  }
  if (!isRecord(body)) {
    return null;
  }
  const nested = recordField(body, "error");
  const candidates = [
    stringField(body, "reason"),
    stringField(body, "error"),
    stringField(body, "code"),
    nested === null ? null : stringField(nested, "code"),
  ];
  return candidates.find((code) => code !== null && CODE_RE.test(code)) ?? null;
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
export const serverText = (answer: Answer, secrets: readonly string[]): string => {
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
  const code = errorCode(answer);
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
    const planCap = code === null ? null : (PLAN_CAPS[code] ?? null);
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
    code,
  };
};
