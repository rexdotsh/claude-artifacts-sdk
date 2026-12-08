const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SHORT_ID = "[1-9A-HJ-NP-Za-km-z]{22}";
const UUID_RE = new RegExp(`^${UUID}$`);
const SHORT_ID_RE = new RegExp(`^${SHORT_ID}$`);
const SHORT_ID_LENGTH = 22;
const MAX_UUID = (1n << 128n) - 1n;

// The link forms Claude Code 2.1.337 accepts: an optional vanity prefix, then the
// artifact's UUID or its 22-character base58 short id.
const CLAUDE_LINK_RE = new RegExp(
  `^(?:https?://)?(?:[a-z0-9-]+\\.)?claude\\.ai/(?:artifact|code/(?:artifact|frame))/(?:([A-Za-z0-9_-]*)-)?(${UUID}|${SHORT_ID})(?:[/?#]|$)`,
);
const CONTENT_LINK_RE = new RegExp(
  `^https?://(${UUID})\\.frame\\.claudeusercontent\\.com(?:[/?#]|$)`,
);
const VERSION_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHARE_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VANITY_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

export type ArtifactRef = {
  uuid: string;
  shortId: string;
  /** The `?sk=` share key of a link, sent with the read as Claude Code does. */
  shareKey: string | null;
  vanity: string | null;
};

export const isUuid = (value: string): boolean => UUID_RE.test(value);

/** A version id as the server names them, e.g. `1795888823-0ad9`. */
export const isVersionId = (value: string): boolean => VERSION_RE.test(value);

export const shortIdFromUuid = (uuid: string): string | null => {
  if (!isUuid(uuid)) {
    return null;
  }
  let n = BigInt(`0x${uuid.replaceAll("-", "")}`);
  let out = "";
  for (let i = 0; i < SHORT_ID_LENGTH; i++) {
    out = BASE58.charAt(Number(n % 58n)) + out;
    n /= 58n;
  }
  return out;
};

export const uuidFromShortId = (shortId: string): string | null => {
  if (!SHORT_ID_RE.test(shortId)) {
    return null;
  }
  let n = 0n;
  for (const char of shortId) {
    n = n * 58n + BigInt(BASE58.indexOf(char));
  }
  if (n > MAX_UUID) {
    return null;
  }
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const refFromId = (
  id: string,
  shareKey: string | null,
  vanity: string | null,
): ArtifactRef | null => {
  const uuid = isUuid(id.toLowerCase()) ? id.toLowerCase() : uuidFromShortId(id);
  const shortId = uuid === null ? null : shortIdFromUuid(uuid);
  return uuid === null || shortId === null ? null : { uuid, shortId, shareKey, vanity };
};

const shareKeyOf = (link: string): string | null => {
  const withoutHash = link.split("#", 1)[0] ?? "";
  const query = withoutHash.indexOf("?");
  if (query === -1) {
    return null;
  }
  const key = withoutHash
    .slice(query + 1)
    .split("&")
    .find((param) => param.startsWith("sk="))
    ?.slice(3);
  return key !== undefined && SHARE_KEY_RE.test(key) ? key : null;
};

/** An artifact's UUID or short id, or a claude.ai / content-host link to it; null otherwise. */
export const parseArtifactRef = (input: string): ArtifactRef | null => {
  const value = input.trim();
  const link = CLAUDE_LINK_RE.exec(value);
  if (link?.[2] !== undefined) {
    const vanity = link[1] !== undefined && VANITY_RE.test(link[1]) ? link[1] : null;
    return refFromId(link[2], shareKeyOf(value), vanity);
  }
  const content = CONTENT_LINK_RE.exec(value);
  if (content?.[1] !== undefined) {
    return refFromId(content[1], null, null);
  }
  return refFromId(value, null, null);
};

export const artifactUrl = (ref: ArtifactRef): string =>
  `https://claude.ai/artifact/${ref.shortId}`;
