import { errorCodes, failureOf, retryAfterSeconds, versionIdIn } from "./failures.js";
import { isRecord, stringField } from "./guards.js";
import { type Answer, callApi, isFailure, type Session, sleep } from "./http.js";
import { type ArtifactRef, isUuid, parseArtifactRef } from "./ids.js";
import { batchByBytes, UPLOAD_BATCH, type WireFile } from "./publish-wire.js";
import { type Failure, unexpected } from "./result.js";

// Deploy retries, paced as Claude Code 2.1.337 paces them.
const SETTLE_RESENDS = 2;
const BUSY_ATTEMPTS = 3;
const WAIT_MAX_MS = 20_000;
const RATE_WAIT_MAX_MS = 30_000;

export type Deployed = {
  ref: ArtifactRef;
  version: string | null;
  replayed: boolean;
  status: number;
};

export type Body = Record<string, unknown> & { slug?: string };

const parseDeployed = (
  answer: Answer,
  slug: string | undefined,
  secrets: readonly string[],
): Deployed | Failure => {
  const { body } = answer;
  const id = isRecord(body) ? stringField(body, "slug") : null;
  const ref = id !== null && isUuid(id) ? parseArtifactRef(id) : null;
  if (!isRecord(body) || ref === null || (slug !== undefined && id !== slug)) {
    return unexpected("the publish answer was malformed", answer.status);
  }
  return {
    ref,
    status: answer.status,
    version: versionIdIn(stringField(body, "version"), secrets),
    replayed: body["replayed"] === true,
  };
};

const busyWaitMs = (attempt: number, retryAfter: number | null): number => {
  const backoff = 5000 * 2 ** (attempt - 2) * (0.75 + Math.random() * 0.5);
  return Math.min(Math.max((retryAfter ?? 0) * 1000, backoff), WAIT_MAX_MS);
};

const unknownOutcome = (failure: Failure, named: boolean): Failure => ({
  ...failure,
  message: `${failure.message}; the publish may or may not have landed: ${named ? "read the artifact" : "list your artifacts"} to see`,
});

/**
 * POST /deploy/direct, retried as Claude Code retries it. Every send carries one
 * attempt id; a send that got no answer, or a 503 that may have landed, is sent
 * again marked as a re-send, so the server answers a publish it already stored
 * (`replayed`) instead of storing it twice. It takes re-sends only for a named artifact.
 */
export const deploy = async (session: Session, body: Body): Promise<Deployed | Failure> => {
  const attempt = crypto.randomUUID();
  const named = body.slug !== undefined;
  let resend = false;
  let resentAfterSilence = false;
  let settles = 0;
  let busy = 1;
  let retriedRate = false;
  let retriedRender = false;
  for (;;) {
    const path = `/api/frame/deploy/direct?attempt_id=${attempt}${resend ? "&resend=1" : ""}`;
    const answer = await callApi(session, "POST", path, { body });
    if (isFailure(answer)) {
      if (answer.reason !== "network" || !named || resentAfterSilence) {
        return unknownOutcome(answer, named);
      }
      resend = resentAfterSilence = true;
      continue;
    }
    if (answer.status >= 200 && answer.status < 300) {
      return parseDeployed(answer, body.slug, [session.token]);
    }
    const codes = errorCodes(answer);
    const retryAfter = retryAfterSeconds(answer.headers);
    let waitMs: number | null = null;
    if (answer.status === 409 && codes.includes("publish_settling")) {
      if (!resend || settles >= SETTLE_RESENDS) {
        return {
          ok: false,
          reason: "server",
          message:
            "an earlier send of this publish reached the server and is still being stored: read the artifact in a moment before publishing again",
          status: 409,
        };
      }
      settles += 1;
      waitMs = Math.min((retryAfter ?? 2) * 1000, WAIT_MAX_MS);
    } else if (answer.status === 429) {
      const failure = failureOf(answer, [session.token]);
      const wait = (retryAfter ?? 2) * 1000;
      if (
        retriedRate ||
        failure.reason !== "rate_limited" ||
        failure.planCap !== null ||
        wait > RATE_WAIT_MAX_MS
      ) {
        return failure;
      }
      retriedRate = true;
      waitMs = wait;
    } else if (
      answer.status === 503 &&
      isRecord(answer.body) &&
      stringField(answer.body, "slug") !== null
    ) {
      // The server names the artifact: the publish was cut off after it started storing.
      const slug = stringField(answer.body, "slug");
      const which = slug !== null && isUuid(slug) ? `artifact ${slug}` : "the artifact";
      return {
        ok: false,
        reason: "server",
        message: `the publish was cut off partway (HTTP 503): read ${which} before publishing to it again`,
        status: 503,
      };
    } else if (answer.status === 503 && codes.includes("render_busy") && !retriedRender) {
      retriedRender = true;
      waitMs = Math.min((retryAfter ?? 1) * 1000, WAIT_MAX_MS);
    } else if (answer.status === 503 && busy < BUSY_ATTEMPTS) {
      busy += 1;
      resend ||= named;
      waitMs = busyWaitMs(busy, retryAfter);
    }
    if (waitMs === null) {
      return failureOf(answer, [session.token]);
    }
    const stopped = await sleep(session, waitMs);
    if (stopped !== null) {
      return stopped;
    }
  }
};

const uploadAnswer = async (
  session: Session,
  path: string,
  body: unknown,
): Promise<Answer | Failure> => {
  const answer = await callApi(session, "POST", path, { body });
  return isFailure(answer) || (answer.status >= 200 && answer.status < 300)
    ? answer
    : failureOf(answer, [session.token]);
};

/** prepare → upload: stages files by hash, for publishes over one request's inline budget. */
export const stage = async (
  session: Session,
  files: readonly WireFile[],
  slug: string | null,
): Promise<{ slug: string; hashes: Map<string, string> } | Failure> => {
  const hashes = new Map<string, string>();
  for (const file of files) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", file.bytes));
    hashes.set(
      file.path,
      Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    );
  }
  const prepared = await uploadAnswer(session, "/api/frame/deploy/prepare", {
    ...(slug !== null && { slug }),
    shas: [...new Set(hashes.values())],
  });
  if (isFailure(prepared)) {
    return prepared;
  }
  const reserved = isRecord(prepared.body) ? stringField(prepared.body, "slug") : null;
  const missing = isRecord(prepared.body) ? prepared.body["missing"] : null;
  if (
    reserved === null ||
    !isUuid(reserved) ||
    (slug !== null && reserved !== slug) ||
    !Array.isArray(missing)
  ) {
    return unexpected("the upload preflight answer was malformed", prepared.status);
  }
  const wanted = files.filter((file) => missing.includes(hashes.get(file.path)));
  for (const batch of batchByBytes(wanted, UPLOAD_BATCH)) {
    const uploaded = await uploadAnswer(session, "/api/frame/upload", {
      slug: reserved,
      files: batch.map((file) => ({
        path: file.path,
        content: file.wire,
        contentType: file.contentType,
      })),
    });
    if (isFailure(uploaded)) {
      return uploaded;
    }
  }
  return { slug: reserved, hashes };
};
