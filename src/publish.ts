import { boot } from "./boot.ts";
import { isRecord, stringField } from "./guards.ts";
import {
  type Answer,
  type CallOptions,
  callApi,
  errorCode,
  failureOf,
  isFailure,
  openSession,
  retryAfterSeconds,
  type Session,
  sleep,
} from "./http.ts";
import { type ArtifactRef, artifactUrl, isUuid, parseArtifactRef } from "./ids.ts";
import {
  batchByBytes,
  chunk,
  INLINE_BUDGET,
  MANIFEST_MAX,
  type ManifestValue,
  type PublishFile,
  UPLOAD_BATCH,
  type WireFile,
  wireFiles,
} from "./publish-wire.ts";
import { type Failure, invalid, type Result, unexpected } from "./result.ts";

const DEFAULT_TIMEOUT_MS = 300_000;
// Deploy retries, paced as Claude Code 2.1.337 paces them.
const SETTLE_RESENDS = 2;
const BUSY_ATTEMPTS = 3;
const WAIT_MAX_MS = 20_000;
const RATE_WAIT_MAX_MS = 30_000;

export type PublishInput = {
  /** The artifact to update; omit to create one. */
  id?: string;
  /** The files to publish; the page is `index.html`, which a new artifact needs. */
  files?: readonly PublishFile[];
  /** Published paths to delete (patch mode only). */
  remove?: readonly string[];
  /** Required for a new artifact. */
  title?: string;
  favicon?: string;
  /** One generic word for the tab icon, e.g. `chart`. */
  icon?: string;
  description?: string;
  label?: string;
  note?: string;
  /** `patch` keeps published files left out; `replace` makes `files` the whole artifact. Default: patch for an update, replace for a new one. */
  mode?: "patch" | "replace";
  /** The version this publish builds on; a newer live version is a `conflict`. A patch without one builds on the live version. */
  baseVersion?: string;
  /** Overwrite a newer live version instead of failing with `conflict`. */
  force?: boolean;
};

export type Published = {
  uuid: string;
  shortId: string;
  url: string;
  version: string | null;
  /** The server had already stored this publish from an earlier send and answered that one. */
  replayed: boolean;
};

type Deployed = { ref: ArtifactRef; version: string | null; replayed: boolean };

type Body = Record<string, unknown> & { slug?: string };

const parseDeployed = (answer: Answer): Deployed | Failure => {
  const { body } = answer;
  const slug = isRecord(body) ? stringField(body, "slug") : null;
  const ref = slug !== null && isUuid(slug) ? parseArtifactRef(slug) : null;
  if (!isRecord(body) || ref === null) {
    return unexpected("the publish answer was malformed", answer.status);
  }
  return { ref, version: stringField(body, "version"), replayed: body["replayed"] === true };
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
const deploy = async (session: Session, body: Body): Promise<Deployed | Failure> => {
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
      return parseDeployed(answer);
    }
    const code = errorCode(answer);
    const retryAfter = retryAfterSeconds(answer.headers);
    let waitMs: number | null = null;
    if (answer.status === 409 && code === "publish_settling") {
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
      return {
        ok: false,
        reason: "server",
        message: `the publish was cut off partway (HTTP 503): read artifact ${slug} before publishing to it again`,
        status: 503,
      };
    } else if (answer.status === 503 && code === "render_busy" && !retriedRender) {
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
const stage = async (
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

const resolveTarget = (input: PublishInput): ArtifactRef | null | Failure => {
  if (input.id === undefined) {
    return null;
  }
  return parseArtifactRef(input.id) ?? invalid("not a claude.ai artifact link or id");
};

const metaOf = (input: PublishInput): Record<string, string> => {
  const meta: Record<string, string> = {};
  for (const key of ["title", "favicon", "icon", "description", "label", "note"] as const) {
    const value = input[key];
    if (value !== undefined) {
      meta[key] = value;
    }
  }
  return meta;
};

/** Create or update an artifact. */
export const publishArtifact = async (
  token: string,
  input: PublishInput,
  options: CallOptions = {},
): Promise<Result<{ published: Published }>> => {
  const target = resolveTarget(input);
  if (target !== null && isFailure(target)) {
    return target;
  }
  const files = input.files ?? [];
  const removals = input.remove ?? [];
  const mode = input.mode ?? (target === null ? "replace" : "patch");
  if (
    target === null &&
    (input.title === undefined || !files.some((file) => file.path === "index.html"))
  ) {
    return invalid("a new artifact needs a title and an index.html");
  }
  if (removals.length > 0 && mode !== "patch") {
    return invalid("removing files needs patch mode on an existing artifact");
  }
  if (target === null && mode === "patch") {
    return invalid("patch mode needs an existing artifact");
  }
  const wired = wireFiles(files, removals);
  if (isFailure(wired)) {
    return wired;
  }

  const session = openSession(token, options, DEFAULT_TIMEOUT_MS);
  let baseVersion = input.baseVersion ?? null;
  if (target !== null && mode === "patch" && baseVersion === null) {
    const live = await boot(session, target);
    if (isFailure(live)) {
      return live;
    }
    baseVersion = live.version;
  }

  let slug = target?.uuid ?? null;
  let budget = INLINE_BUDGET;
  const inline = new Set<string>();
  for (const file of wired) {
    if (file.path === "index.html" || file.wireBytes <= budget) {
      budget -= file.wireBytes;
      inline.add(file.path);
    }
  }
  const staged = wired.filter((file) => !inline.has(file.path));
  let hashes = new Map<string, string>();
  if (staged.length > 0) {
    const result = await stage(session, staged, slug);
    if (isFailure(result)) {
      return result;
    }
    slug = result.slug;
    hashes = result.hashes;
  }

  const entries: [string, ManifestValue][] = [
    ...wired.map((file): [string, ManifestValue] => {
      const sha256 = hashes.get(file.path);
      return [
        file.path,
        sha256 === undefined
          ? { content: file.wire, contentType: file.contentType }
          : { sha256, contentType: file.contentType },
      ];
    }),
    ...removals.map((path): [string, ManifestValue] => [path, null]),
  ];
  const parts = chunk(entries, MANIFEST_MAX);
  const meta = metaOf(input);
  let deployed: Deployed | null = null;
  for (const [index, part] of parts.entries()) {
    // Later parts patch onto the version the previous part made.
    const body: Body = {
      ...meta,
      manifest: Object.fromEntries(part),
      mode: deployed === null ? mode : "patch",
      ...(deployed === null ? slug !== null && { slug } : { slug: deployed.ref.uuid }),
      ...(deployed === null
        ? baseVersion !== null && { baseVersion }
        : deployed.version !== null && { baseVersion: deployed.version }),
      ...(deployed === null && input.force === true && { force: true }),
    };
    const result = await deploy(session, body);
    if (isFailure(result)) {
      return deployed === null
        ? result
        : {
            ...result,
            message: `${result.message}; only ${index} of ${parts.length} requests went through: version ${deployed.version ?? "?"} of ${artifactUrl(deployed.ref)} has part of the files, so publish the rest to it`,
          };
    }
    deployed = result;
  }
  if (deployed === null) {
    return unexpected("nothing was sent", 0);
  }
  const { ref, version, replayed } = deployed;
  return {
    ok: true,
    published: { uuid: ref.uuid, shortId: ref.shortId, url: artifactUrl(ref), version, replayed },
  };
};
