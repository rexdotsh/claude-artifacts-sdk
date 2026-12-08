import { type Boot, boot, type ManifestEntry } from "./boot.ts";
import { fetchFile, type Got, linkOnly, type Reader, refreshToken } from "./content-host.ts";
import { isTextual, mediaType, quotePath, stripServedPage } from "./content.ts";
import { type CallOptions, isFailure, openSession, type Session } from "./http.ts";
import { type ArtifactRef, artifactUrl, parseArtifactRef } from "./ids.ts";
import { type Failure, invalid, type Result } from "./result.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
// Claude Code 2.1.337 caps one file read at 32 MiB (plus slack for the served copy).
const DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const PARALLEL_FETCHES = 6;

export type ReadOptions = CallOptions & {
  /** Read only these published paths; by default every file in the manifest. */
  paths?: readonly string[];
  maxFileBytes?: number;
  maxTotalBytes?: number;
};

export type ArtifactFile = {
  path: string;
  contentType: string | null;
  /** `served` when the stored source wasn't offered or failed: the served copy, a page's frame runtime stripped. */
  from: "source" | "served";
} & ({ encoding: "utf8"; text: string } | { encoding: "binary"; bytes: Uint8Array });

export type SkippedFile = {
  path: string;
  reason:
    | "not_in_manifest"
    | "unsafe_path"
    | "too_large"
    | "over_budget"
    | "sha256_mismatch"
    | "http_error";
  size: number | null;
  status: number | null;
};

export type Artifact = {
  uuid: string;
  shortId: string;
  url: string;
  version: string;
  title: string | null;
  /** The reader's role: owner, writer, viewer, … */
  role: string | null;
  /** Who it's shared with: owner, users, org, public. */
  audience: string | null;
  manifest: ManifestEntry[];
  files: ArtifactFile[];
  skipped: SkippedFile[];
};

// Mirrors Claude Code: the stored source is offered unless the artifact is shared in
// from outside and the reader can't write to it; then only the served copy is.
const readerFrom = (
  session: Session,
  ref: ArtifactRef,
  booted: Boot,
  options: ReadOptions,
): Reader | Failure =>
  booted.assetToken === null
    ? linkOnly(booted.publicMode)
    : {
        session,
        ref,
        version: booted.version,
        token: booted.assetToken,
        sourceOffered: !booted.external || booted.role === "writer",
        reboot: null,
        remaining: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
        maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
        fatal: null,
      };

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const decode = (entry: ManifestEntry, got: Extract<Got, { kind: "ok" }>): ArtifactFile => {
  const header = got.headers.get("content-type");
  const contentType = entry.contentType ?? (header === null ? null : mediaType(header));
  const base = { path: entry.path, contentType, from: got.from };
  if (contentType === null || !isTextual(mediaType(contentType))) {
    return { ...base, encoding: "binary", bytes: got.bytes };
  }
  return { ...base, encoding: "utf8", text: new TextDecoder().decode(got.bytes) };
};

type Outcome = { file: ArtifactFile } | { skipped: SkippedFile };

const skip = (
  entry: ManifestEntry,
  reason: SkippedFile["reason"],
  status: number | null = null,
): Outcome => ({
  skipped: { path: entry.path, reason, size: entry.size, status },
});

const readFile = async (reader: Reader, entry: ManifestEntry): Promise<Outcome | Failure> => {
  const quoted = quotePath(entry.path);
  if (quoted === null) {
    return skip(entry, "unsafe_path");
  }
  if (entry.size !== null && entry.size > reader.maxFileBytes) {
    return skip(entry, "too_large");
  }
  const reserved = entry.size ?? 0;
  if (reserved > reader.remaining) {
    return skip(entry, "over_budget");
  }
  reader.remaining -= reserved;
  const cap = Math.min(reader.maxFileBytes, reader.remaining + reserved);
  let got = await fetchFile(reader, entry.path, quoted, cap);
  if (!isFailure(got) && got.kind === "status" && got.denied) {
    got = (await refreshToken(reader)) ?? (await fetchFile(reader, entry.path, quoted, cap));
  }
  reader.remaining += reserved;
  if (isFailure(got)) {
    return got;
  }
  if (got.kind === "too_big") {
    return skip(entry, cap === reader.maxFileBytes ? "too_large" : "over_budget");
  }
  if (got.kind === "status") {
    return skip(entry, "http_error", got.status);
  }
  if (got.from === "served" && entry.path === "index.html") {
    got = {
      ...got,
      bytes: new TextEncoder().encode(stripServedPage(new TextDecoder().decode(got.bytes))),
    };
  }
  if (got.bytes.byteLength > reader.remaining) {
    return skip(entry, "over_budget");
  }
  if (entry.sha256 !== null && (await sha256Hex(got.bytes)) !== entry.sha256) {
    return skip(entry, "sha256_mismatch");
  }
  reader.remaining -= got.bytes.byteLength;
  return { file: decode(entry, got) };
};

const readAll = async (
  reader: Reader,
  entries: readonly ManifestEntry[],
): Promise<Outcome[] | Failure> => {
  const outcomes: Outcome[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (reader.fatal === null && next < entries.length) {
      const index = next++;
      const entry = entries[index];
      if (entry === undefined) {
        return;
      }
      const outcome = await readFile(reader, entry);
      if (isFailure(outcome)) {
        reader.fatal ??= outcome;
      } else {
        outcomes[index] = outcome;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_FETCHES, entries.length) }, worker));
  return reader.fatal ?? outcomes;
};

/** An artifact's live version, its manifest, and the bytes of its files. */
export const readArtifact = async (
  token: string,
  id: string,
  options: ReadOptions = {},
): Promise<Result<{ artifact: Artifact }>> => {
  const ref = parseArtifactRef(id);
  if (ref === null) {
    return invalid("not a claude.ai artifact link or id");
  }
  const session = openSession(token, options, DEFAULT_TIMEOUT_MS);
  const booted = await boot(session, ref);
  if (isFailure(booted)) {
    return booted;
  }
  const reader = readerFrom(session, ref, booted, options);
  if (isFailure(reader)) {
    return reader;
  }
  const unknown: Outcome[] = [];
  const entries =
    options.paths === undefined
      ? booted.manifest
      : options.paths.flatMap((path) => {
          const entry = booted.manifest.find((candidate) => candidate.path === path);
          if (entry === undefined) {
            unknown.push(
              skip(
                { path, contentType: null, size: null, sha256: null, typeOwned: false },
                "not_in_manifest",
              ),
            );
          }
          return entry === undefined ? [] : [entry];
        });
  const outcomes = await readAll(reader, entries);
  if (isFailure(outcomes)) {
    return outcomes;
  }
  const all = [...outcomes, ...unknown];
  return {
    ok: true,
    artifact: {
      uuid: ref.uuid,
      shortId: ref.shortId,
      url: artifactUrl(ref),
      version: booted.version,
      title: booted.title,
      role: booted.role,
      audience: booted.audience,
      manifest: booted.manifest,
      files: all.flatMap((outcome) => ("file" in outcome ? [outcome.file] : [])),
      skipped: all.flatMap((outcome) => ("skipped" in outcome ? [outcome.skipped] : [])),
    },
  };
};
