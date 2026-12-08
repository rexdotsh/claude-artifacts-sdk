import { failureOf } from "./failures.ts";
import { isRecord, recordField, stringField } from "./guards.ts";
import { type Answer, callApi, type CallOptions, isFailure, openSession } from "./http.ts";
import { artifactUrl, isVersionId, parseArtifactRef } from "./ids.ts";
import { type Failure, invalid, type Result, unexpected } from "./result.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

export type ArtifactVersion = {
  id: string;
  createdAt: string | null;
  title: string | null;
  note: string | null;
  live: boolean;
};

export type ListedArtifact = {
  uuid: string;
  shortId: string;
  url: string;
  title: string | null;
  kind: string;
  /** mine or shared. */
  rel: string | null;
  updatedAt: string | null;
  audience: string | null;
};

export type ListOptions = CallOptions & {
  scope?: "mine" | "shared" | "all";
  /** 1–200; default 200. */
  limit?: number;
  /** A `nextPageToken` from an earlier page of the same scope. */
  pageToken?: string;
};

const answered = async (
  token: string,
  options: CallOptions,
  method: "GET" | "DELETE",
  path: string,
): Promise<Answer | Failure> => {
  const session = openSession(token, options, DEFAULT_TIMEOUT_MS);
  if (isFailure(session)) {
    return session;
  }
  const answer = await callApi(session, method, path);
  return isFailure(answer) || (answer.status >= 200 && answer.status < 300)
    ? answer
    : failureOf(answer, [token]);
};

/** Version history, newest first. Only the artifact's owner may list it. */
export const listVersions = async (
  token: string,
  id: string,
  options: CallOptions = {},
): Promise<Result<{ versions: ArtifactVersion[] }>> => {
  const ref = parseArtifactRef(id);
  if (ref === null) {
    return invalid("not a claude.ai artifact link or id");
  }
  const answer = await answered(token, options, "GET", `/api/frame/versions/${ref.uuid}`);
  if (isFailure(answer)) {
    return answer;
  }
  const { body } = answer;
  if (!isRecord(body) || !Array.isArray(body["history"])) {
    return unexpected("the version history came back malformed", answer.status);
  }
  const live = stringField(body, "live");
  const meta = recordField(body, "versions");
  const versions = body["history"]
    .filter((ver): ver is string => typeof ver === "string" && isVersionId(ver))
    .map((ver) => {
      const info = meta === null ? null : recordField(meta, ver);
      return {
        id: ver,
        createdAt: info === null ? null : stringField(info, "created_at"),
        title: info === null ? null : stringField(info, "title"),
        note: info === null ? null : stringField(info, "note"),
        live: ver === live,
      };
    });
  return { ok: true, versions };
};

const listedArtifact = (row: unknown): ListedArtifact | null => {
  if (!isRecord(row)) {
    return null;
  }
  const kind = stringField(row, "kind");
  const ref = parseArtifactRef(stringField(row, "id") ?? "");
  if (ref === null || (kind !== "page" && kind !== "document")) {
    return null;
  }
  return {
    uuid: ref.uuid,
    shortId: ref.shortId,
    url: artifactUrl(ref),
    title: stringField(row, "title"),
    kind,
    rel: stringField(row, "rel"),
    updatedAt: stringField(row, "updated_at") ?? stringField(row, "created_at"),
    audience: stringField(row, "audience"),
  };
};

/** One page of the gallery: your artifacts, ones shared with you, or both. */
export const listArtifacts = async (
  token: string,
  options: ListOptions = {},
): Promise<Result<{ artifacts: ListedArtifact[]; nextPageToken: string | null }>> => {
  const limit = options.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return invalid("limit must be a whole number from 1 to 200");
  }
  const query = new URLSearchParams({
    rel: options.scope ?? "mine",
    kind: "page,document",
    sort: "last_viewed",
    limit: String(limit),
  });
  if (options.pageToken !== undefined) {
    query.set("page_token", options.pageToken);
  }
  const answer = await answered(token, options, "GET", `/api/frame/artifacts?${query.toString()}`);
  if (isFailure(answer)) {
    return answer;
  }
  const { body } = answer;
  if (!isRecord(body) || !Array.isArray(body["artifacts"])) {
    return unexpected("the artifact listing came back malformed", answer.status);
  }
  const next = stringField(body, "next_page_token");
  return {
    ok: true,
    artifacts: body["artifacts"].map(listedArtifact).filter((row) => row !== null),
    nextPageToken: next === null || next === "" ? null : next,
  };
};

/** Delete an artifact for everyone. There is no undo. */
export const deleteArtifact = async (
  token: string,
  id: string,
  options: CallOptions = {},
): Promise<Result<object>> => {
  const ref = parseArtifactRef(id);
  if (ref === null) {
    return invalid("not a claude.ai artifact link or id");
  }
  const answer = await answered(token, options, "DELETE", `/api/frame/${ref.uuid}`);
  return isFailure(answer) ? answer : { ok: true };
};
