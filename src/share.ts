import { isRecord, type JsonRecord, recordField, stringField } from "./guards.js";
import { callApi, type CallOptions, isFailure, openArtifact, type Session } from "./http.js";
import { isUuid } from "./ids.js";
import { type Failure, invalid, type Result, unexpected } from "./result.js";

export type Sharing = {
  /** owner (private), users (named people), org, or public. */
  audience: string;
  /** Account UUIDs it's shared with by name. */
  people: string[];
  /** Of those, the ones who may only view (not comment). */
  viewers: string[];
  commenters: string[];
  owner: string | null;
  /** Settings version; a change is applied only on top of it. */
  version: string;
};

/**
 * Only narrowing changes: the server refuses any change that gives someone more access
 * to a claude.ai OAuth sign-in (403 `oauth_widen`); that's done in the Share menu on claude.ai.
 */
export type SharingChange = { audience: "private" } | { remove: readonly string[] };

type Settings = { frozen: boolean; sharing: Sharing };

const accounts = (value: unknown): string[] | null => {
  if (value == null) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    !value.every((id): id is string => typeof id === "string" && isUuid(id.toLowerCase()))
  ) {
    return null;
  }
  return value.map((id) => id.toLowerCase());
};

const parseSettings = (body: unknown): Settings | null => {
  if (!isRecord(body)) {
    return null;
  }
  const read = recordField(body, "read");
  const version = stringField(body, "version");
  if (read === null || !version?.trim() || version.trim() === "*") {
    return null;
  }
  const audience = stringField(read, "mode");
  const people = accounts(read["users"]);
  const viewers = accounts(body["viewers"]);
  const commenters = accounts(body["commenters"]);
  if (
    !audience ||
    people === null ||
    viewers === null ||
    commenters === null ||
    (audience === "users" && people.length === 0)
  ) {
    return null;
  }
  return {
    frozen: body["readModeFrozen"] === true,
    sharing: {
      audience,
      people,
      viewers,
      commenters,
      owner: stringField(body, "owner_account")?.toLowerCase() ?? null,
      version,
    },
  };
};

const patch = (body: JsonRecord | null): Result<{ body: JsonRecord | null }> => ({
  ok: true,
  body,
});

const fetchSettings = async (
  token: string,
  id: string,
  options: CallOptions,
): Promise<{ session: Session; path: string; settings: Settings } | Failure> => {
  const target = openArtifact(token, id, options);
  if (isFailure(target)) {
    return target;
  }
  const { session, ref } = target;
  const path = `/api/frame/perm/${ref.uuid}`;
  const answer = await callApi(session, "GET", path);
  if (isFailure(answer)) {
    return answer;
  }
  const settings = parseSettings(answer.body);
  return settings === null
    ? unexpected("the sharing settings came back malformed", answer.status)
    : { session, path, settings };
};

/**
 * The PATCH body for a change, null when nothing would change. Mirrors the CLI's
 * read-modify-write, with Claude Code 2.1.337's refusals.
 */
const planSharingChange = (
  settings: Settings,
  change: SharingChange,
): Result<{ body: JsonRecord | null }> => {
  const { sharing } = settings;
  const mode = sharing.audience;
  if (settings.frozen) {
    return invalid(
      "this artifact's audience can't be changed through the API; use the Share menu on claude.ai",
    );
  }
  if (sharing.owner === null || sharing.owner === "") {
    return invalid("this artifact has no personal owner, so its sharing isn't managed this way");
  }
  if (!["owner", "users", "org", "public"].includes(mode)) {
    return invalid(`unrecognised audience ${JSON.stringify(mode)}; nothing was changed`);
  }
  if ("audience" in change) {
    return patch(
      mode === "owner" ? null : { read: { mode: "owner", users: [] }, viewers: [], commenters: [] },
    );
  }
  const remove = change.remove.map((id) => id.trim().toLowerCase());
  const bad = remove.find((id) => !isUuid(id));
  if (bad !== undefined) {
    return invalid(`${JSON.stringify(bad)} is not an account UUID`);
  }
  if (mode === "public") {
    return invalid("it is public: anyone with the link can open it; make it private first");
  }
  const people = mode === "users" || mode === "org" ? sharing.people : [];
  const kept = (list: readonly string[]): string[] => list.filter((id) => !remove.includes(id));
  const newPeople = kept(people);
  const newMode = mode === "org" ? "org" : newPeople.length > 0 ? "users" : "owner";
  const viewers = kept(sharing.viewers);
  const commenters = kept(sharing.commenters);
  const changedViewers = viewers.length !== sharing.viewers.length;
  const changedCommenters = commenters.length !== sharing.commenters.length;
  if (newPeople.length === people.length && !changedViewers && !changedCommenters) {
    return patch(null);
  }
  return patch({
    read: { mode: newMode, users: newPeople },
    ...(changedViewers && { viewers }),
    ...(changedCommenters && { commenters }),
  });
};

/** Who an artifact is shared with. Only its owner (or an editor) may read this. */
export const getSharing = async (
  token: string,
  id: string,
  options: CallOptions = {},
): Promise<Result<{ sharing: Sharing }>> => {
  const current = await fetchSettings(token, id, options);
  return isFailure(current) ? current : { ok: true, sharing: current.settings.sharing };
};

/** Narrow who an artifact is shared with: read, change, write back only if nobody changed it meanwhile. */
export const shareArtifact = async (
  token: string,
  id: string,
  change: SharingChange,
  options: CallOptions = {},
): Promise<Result<{ sharing: Sharing; changed: boolean }>> => {
  const current = await fetchSettings(token, id, options);
  if (isFailure(current)) {
    return current;
  }
  const { session, path, settings } = current;
  const plan = planSharingChange(settings, change);
  if (!plan.ok) {
    return plan;
  }
  if (plan.body === null) {
    return { ok: true, sharing: settings.sharing, changed: false };
  }
  const answer = await callApi(session, "PATCH", path, {
    body: plan.body,
    headers: { "If-Match": settings.sharing.version },
  });
  if (isFailure(answer)) {
    return answer;
  }
  const updated = parseSettings(answer.body);
  return updated === null
    ? unexpected("the updated sharing settings came back malformed", answer.status)
    : { ok: true, sharing: updated.sharing, changed: true };
};
