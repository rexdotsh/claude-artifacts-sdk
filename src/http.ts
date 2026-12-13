import { failureOf } from "./failures.js";
import { type ArtifactRef, parseArtifactRef } from "./ids.js";
import { type Failure, invalid, unexpected } from "./result.js";

/** The Claude Code release whose artifact protocol this library follows. */
export const CLAUDE_CODE_VERSION = "2.1.337";
export const USER_AGENT = `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`;
const API_ORIGIN = "https://api.anthropic.com";
const API_BODY_MAX = 8 * 1024 * 1024;
const REFUSAL_TYPE = "application/vnd.ant.frame-refusal+json";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type CallOptions = {
  /** Aborting it rejects the call with the signal's reason. */
  signal?: AbortSignal;
  /** One deadline for the whole call, retries included; running out is a `timeout` failure. */
  timeoutMs?: number;
  /** Largest answer accepted from api.anthropic.com (metadata, not file bytes); default 8 MiB. */
  maxApiResponseBytes?: number;
  fetch?: FetchLike;
};

export type Session = {
  token: string;
  fetch: FetchLike;
  signal: AbortSignal;
  caller: AbortSignal | null;
  maxApiResponseBytes: number;
  /** Claude Code sends its session id; one random id per call stands in for it. */
  sessionId: string;
};

export type Answer = { status: number; headers: Headers; body: unknown };

// AbortSignal.timeout throws on a negative or non-finite delay, and Node fires
// anything over 2^31-1 ms after 1 ms.
const TIMEOUT_MAX_MS = 2_147_483_647;

export const openSession = (
  token: string,
  options: CallOptions,
  defaultTimeoutMs = 30_000,
): Session | Failure => {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > TIMEOUT_MAX_MS) {
    return invalid(`timeoutMs must be a whole number from 1 to ${TIMEOUT_MAX_MS}`);
  }
  const maxApiResponseBytes = options.maxApiResponseBytes ?? API_BODY_MAX;
  if (!Number.isSafeInteger(maxApiResponseBytes) || maxApiResponseBytes <= 0) {
    return invalid("maxApiResponseBytes must be a positive whole number");
  }
  const deadline = AbortSignal.timeout(timeoutMs);
  return {
    token,
    fetch: options.fetch ?? ((url, init) => fetch(url, init)),
    signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
    caller: options.signal ?? null,
    maxApiResponseBytes,
    sessionId: crypto.randomUUID(),
  };
};

export const isFailure = (value: object): value is Failure => "reason" in value;

export const openArtifact = (
  token: string,
  id: string,
  options: CallOptions,
  defaultTimeoutMs?: number,
): { session: Session; ref: ArtifactRef } | Failure => {
  const ref = parseArtifactRef(id);
  if (ref === null) {
    return invalid("not a claude.ai artifact link or id");
  }
  const session = openSession(token, options, defaultTimeoutMs);
  return isFailure(session) ? session : { session, ref };
};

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

/**
 * The body's bytes, or null once it passes `max` or `take` refuses a chunk (the rest is
 * never downloaded). `take` is charged each chunk as it arrives.
 */
export const readCapped = async (
  response: Response,
  max: number,
  take: (bytes: number) => boolean = () => true,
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
    if (total > max || !take(value.byteLength)) {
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

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Init = { body?: unknown; headers?: Record<string, string> };

// Deploy alone needs the raw status, headers and refusal codes to decide whether to resend.
export const sendApi = async (
  session: Session,
  method: Method,
  path: string,
  init: Init,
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
    const bytes = await readCapped(response, session.maxApiResponseBytes);
    if (bytes === null) {
      return unexpected("api.anthropic.com answered with an oversized body", response.status);
    }
    const body = parseBody(bytes);
    // Unlike failure messages, successful metadata flows straight to callers and the content host.
    if (response.ok && session.token !== "" && JSON.stringify(body).includes(session.token)) {
      return unexpected("api.anthropic.com echoed the access token", response.status);
    }
    return { status: response.status, headers: response.headers, body };
  } catch {
    return transportFailure(session, "api.anthropic.com");
  }
};

export const callApi = async (
  session: Session,
  method: Method,
  path: string,
  init: Init = {},
): Promise<Answer | Failure> => {
  const answer = await sendApi(session, method, path, init);
  return isFailure(answer) || (answer.status >= 200 && answer.status < 300)
    ? answer
    : failureOf(answer, [session.token]);
};
