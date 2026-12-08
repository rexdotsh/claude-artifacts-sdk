import { isRecord, recordField, stringField } from "./guards.ts";
import type { Failure, PlanCap } from "./result.ts";

/** The Claude Code release whose artifact protocol this library follows. */
export const CLAUDE_CODE_VERSION = "2.1.337";
export const USER_AGENT = `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`;
const API_ORIGIN = "https://api.anthropic.com";
const API_BODY_MAX = 8 * 1024 * 1024;
const REFUSAL_TYPE = "application/vnd.ant.frame-refusal+json";
const CODE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const TRAILING_CODE_RE = / \[([a-z][a-z0-9_.-]{0,63})\]$/;
const PLAN_CAPS: Readonly<Record<string, PlanCap>> = {
  frame_daily_publish_cap_reached: "daily_new",
  frame_daily_push_cap_reached: "daily_pushes",
};

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type CallOptions = {
  /** Aborting it rejects the call with the signal's reason. */
  signal?: AbortSignal;
  /** One deadline for the whole call, retries included; running out is a `timeout` failure. */
  timeoutMs?: number;
  fetch?: FetchLike;
};

export type Session = {
  token: string;
  fetch: FetchLike;
  signal: AbortSignal;
  caller: AbortSignal | null;
  /** Claude Code sends its session id; one random id per call stands in for it. */
  sessionId: string;
};

export type Answer = { status: number; headers: Headers; body: unknown };

export const openSession = (
  token: string,
  options: CallOptions,
  defaultTimeoutMs: number,
): Session => {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs);
  return {
    token,
    fetch: options.fetch ?? ((url, init) => fetch(url, init)),
    signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
    caller: options.signal ?? null,
    sessionId: crypto.randomUUID(),
  };
};

export const isFailure = (value: object): value is Failure => "reason" in value;

/** A failed fetch as a typed failure; a caller's abort is rethrown as-is. */
export const transportFailure = (session: Session, host: string): Failure => {
  if (session.caller?.aborted === true) {
    throw session.caller.reason;
  }
  return session.signal.aborted
    ? { ok: false, reason: "timeout", message: `ran out of time talking to ${host}` }
    : { ok: false, reason: "network", message: `network error reaching ${host}` };
};

export const sleep = async (session: Session, ms: number): Promise<Failure | null> => {
  const { signal } = session;
  const aborted = await new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(true);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return aborted ? transportFailure(session, "api.anthropic.com") : null;
};

/** The body's bytes, or null once it passes `max` (the rest is never downloaded). */
export const readCapped = async (
  response: Response,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> => {
  if (response.body === null) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const apiHeaders = (session: Session): Record<string, string> => ({
  Authorization: `Bearer ${session.token}`,
  "anthropic-beta": "oauth-2025-04-20",
  "User-Agent": USER_AGENT,
  Accept: `application/json, ${REFUSAL_TYPE}`,
  "X-Frame-CP": "go",
  "X-Frame-Surface": "code",
  "X-Frame-Platform": "cli",
  "X-Frame-Client-Version": CLAUDE_CODE_VERSION,
  "X-Frame-Session-Id": session.sessionId,
  "X-Frame-Claude-Code-Session-Id": session.sessionId,
});

const parseBody = (bytes: Uint8Array): unknown => {
  const text = new TextDecoder().decode(bytes);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return text;
  }
};

export const callApi = async (
  session: Session,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  init: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Answer | Failure> => {
  try {
    const response = await session.fetch(`${API_ORIGIN}${path}`, {
      method,
      headers: {
        ...apiHeaders(session),
        ...(init.body !== undefined && { "Content-Type": "application/json" }),
        ...init.headers,
      },
      body: init.body === undefined ? null : JSON.stringify(init.body),
      redirect: "manual",
      signal: session.signal,
    });
    const bytes = await readCapped(response, API_BODY_MAX);
    if (bytes === null) {
      return {
        ok: false,
        reason: "unexpected",
        message: "api.anthropic.com answered with an oversized body",
        status: response.status,
      };
    }
    return { status: response.status, headers: response.headers, body: parseBody(bytes) };
  } catch {
    return transportFailure(session, "api.anthropic.com");
  }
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
    const live = isRecord(body) ? stringField(body, "live") : null;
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
