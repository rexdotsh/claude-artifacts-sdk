import { boot } from "./boot.js";
import { type Body, type Deployed, deploy, stage } from "./deploy.js";
import { type CallOptions, isFailure, openSession } from "./http.js";
import { type ArtifactRef, artifactUrl, parseArtifactRef } from "./ids.js";
import {
  chunk,
  INLINE_BUDGET,
  MANIFEST_MAX,
  type ManifestValue,
  type PublishFile,
  wireFiles,
} from "./publish-wire.js";
import { type Failure, invalid, type Result, unexpected } from "./result.js";

const DEFAULT_TIMEOUT_MS = 300_000;

export type PublishInput = {
  /** The artifact to update; omit to create one. */
  id?: string;
  /** The files to publish; the page is `index.html`, which a new artifact needs. */
  files?: readonly PublishFile[];
  /** Published paths to delete (patch mode only). */
  remove?: readonly string[];
  /** Required for a new artifact; an update without one keeps the live title. */
  title?: string;
  favicon?: string;
  /** One generic word for the tab icon, e.g. `chart`. */
  icon?: string;
  description?: string;
  label?: string;
  note?: string;
  /** `patch` keeps published files left out; `replace` makes `files` the whole artifact. Default: patch for an update, replace for a new one. */
  mode?: "patch" | "replace";
  /** The version this publish builds on; a newer live version is a `conflict`. An update without one builds on the live version. */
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
  if (isFailure(session)) {
    return session;
  }
  // The server wants a title on every publish, and a base version (or force) on every
  // update: an update without them builds on the live version and keeps its title.
  let baseVersion = input.baseVersion ?? null;
  let title = input.title ?? null;
  if (target !== null && (baseVersion === null || title === null)) {
    const live = await boot(session, target);
    if (isFailure(live)) {
      return live;
    }
    baseVersion ??= live.version;
    title ??= live.title;
  }
  if (title === null) {
    return invalid("pass a title: the artifact has none to keep");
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
  const meta = { ...metaOf(input), title };
  let deployed: Deployed | null = null;
  for (const [index, part] of parts.entries()) {
    // Later parts patch onto the version the previous part made.
    const body: Body = {
      ...meta,
      manifest: Object.fromEntries(part),
      mode: index === 0 ? mode : "patch",
      ...(slug !== null && { slug }),
      ...(baseVersion !== null && { baseVersion }),
      ...(index === 0 && input.force === true && { force: true }),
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
    slug = deployed.ref.uuid;
    baseVersion = deployed.version;
    if (baseVersion === null && index + 1 < parts.length) {
      return unexpected(
        `the publish returned no version; read ${artifactUrl(deployed.ref)} before publishing the remaining files`,
        deployed.status,
      );
    }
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
