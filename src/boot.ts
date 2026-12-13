import { failureOf } from "./failures.js";
import { isRecord, numberField, recordField, stringField } from "./guards.js";
import { callApi, isFailure, type Session } from "./http.js";
import { type ArtifactRef, isVersionId } from "./ids.js";
import { type Failure, unexpected } from "./result.js";

const SHA256_RE = /^[0-9a-f]{64}$/;

export type ManifestEntry = {
  path: string;
  contentType: string | null;
  size: number | null;
  sha256: string | null;
  /** Supplied by the artifact's type rather than published with it. */
  typeOwned: boolean;
};

export type Boot = {
  version: string;
  /** Short-lived credential for the content host. Never leaves this library. */
  assetToken: string | null;
  title: string | null;
  createdAt: string | null;
  role: string | null;
  audience: string | null;
  external: boolean;
  publicMode: boolean;
  manifest: ManifestEntry[];
};

const manifestEntry = (file: unknown): ManifestEntry | null => {
  if (!isRecord(file)) {
    return null;
  }
  const path = stringField(file, "path");
  const sha256 = stringField(file, "sha256");
  const size = numberField(file, "size");
  return path === null
    ? null
    : {
        path,
        contentType: stringField(file, "contentType"),
        size: size !== null && Number.isSafeInteger(size) && size >= 0 ? size : null,
        sha256: sha256 !== null && SHA256_RE.test(sha256) ? sha256 : null,
        typeOwned: isRecord(file["src"]),
      };
};

export const parseBoot = (body: unknown): Boot | null => {
  if (!isRecord(body)) {
    return null;
  }
  const version = stringField(body, "ver");
  if (version === null || !isVersionId(version)) {
    return null;
  }
  const perm = recordField(body, "perm");
  const token = stringField(body, "assetToken");
  if (token !== null && /[\uD800-\uDFFF]/u.test(token)) {
    return null;
  }
  const mode = stringField(body, "mode");
  const files = Array.isArray(body["files"]) ? body["files"] : [];
  return {
    version,
    assetToken: token === null || token === "" ? null : token,
    title: stringField(body, "title"),
    createdAt: stringField(body, "created_at"),
    role: perm === null ? null : stringField(perm, "role"),
    audience: perm === null ? null : stringField(perm, "mode"),
    external: mode === "external",
    publicMode: mode === "public" || stringField(body, "kind") === "public",
    manifest: files.map(manifestEntry).filter((entry) => entry !== null),
  };
};

/** GET /api/frame/{uuid}?via=model_read: the live version, its manifest and an asset token. */
export const boot = async (session: Session, ref: ArtifactRef): Promise<Boot | Failure> => {
  const query = new URLSearchParams({ via: "model_read", bk: "probe" });
  if (ref.shareKey !== null) {
    query.set("sk", ref.shareKey);
  }
  if (ref.vanity !== null) {
    query.set("vanity", ref.vanity);
  }
  const answer = await callApi(session, "GET", `/api/frame/${ref.uuid}?${query.toString()}`);
  if (isFailure(answer)) {
    return answer;
  }
  if (answer.status < 200 || answer.status >= 300) {
    return failureOf(answer, [session.token]);
  }
  return (
    parseBoot(answer.body) ??
    unexpected("the artifact's metadata came back malformed", answer.status)
  );
};
