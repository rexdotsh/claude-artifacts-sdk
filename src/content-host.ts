import { type Boot, boot } from "./boot.ts";
import { isFailure, readCapped, type Session, transportFailure, USER_AGENT } from "./http.ts";
import type { ArtifactRef } from "./ids.ts";
import type { Failure } from "./result.ts";

export type Reader = {
  session: Session;
  ref: ArtifactRef;
  version: string;
  token: string;
  sourceOffered: boolean;
  reboot: Promise<Boot | Failure> | null;
  remaining: number;
  maxFileBytes: number;
  fatal: Failure | null;
};

export type Got =
  | { kind: "ok"; from: "source" | "served"; headers: Headers; bytes: Uint8Array<ArrayBuffer> }
  | { kind: "too_big" }
  | { kind: "status"; status: number; denied: boolean };

/** How much one file may download: at most `max` bytes, each chunk charged to `take`. */
export type Allowance = { max: number; take: (bytes: number) => boolean };

export const linkOnly = (publicMode: boolean): Failure => ({
  ok: false,
  reason: "link_only",
  message: `this account may open the artifact${publicMode ? " by its public link" : ""} but not read its files: it isn't shared with this account or its organization. Ask the owner to share it with the organization.`,
});

const getContent = async (
  reader: Reader,
  urlPath: string,
  from: "source" | "served",
  allowance: Allowance,
): Promise<Got | Failure> => {
  const host = `${reader.ref.uuid}.frame.claudeusercontent.com`;
  const url = `https://${host}${urlPath}?__frame_t=${encodeURIComponent(reader.token)}`;
  try {
    // The content host gets only the asset token: the OAuth token never leaves api.anthropic.com.
    const response = await reader.session.fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "manual",
      signal: reader.session.signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return {
        kind: "status",
        status: response.status,
        denied: response.status === 401 || response.status === 403,
      };
    }
    const bytes = await readCapped(response, allowance.max, allowance.take);
    return bytes === null
      ? { kind: "too_big" }
      : { kind: "ok", from, headers: response.headers, bytes };
  } catch {
    return transportFailure(reader.session, "frame.claudeusercontent.com");
  }
};

export const fetchFile = async (
  reader: Reader,
  path: string,
  quoted: string,
  allowance: Allowance,
): Promise<Got | Failure> => {
  const base = `/_f/${reader.version}`;
  let denied = false;
  if (reader.sourceOffered) {
    const source = await getContent(reader, `${base}/_src/${quoted}`, "source", allowance);
    if (isFailure(source) || source.kind !== "status") {
      return source;
    }
    denied = source.denied;
  }
  const served = await getContent(
    reader,
    `${base}/${path === "index.html" ? "" : quoted}`,
    "served",
    allowance,
  );
  return !isFailure(served) && served.kind === "status"
    ? { ...served, denied: denied || served.denied }
    : served;
};

// Asset tokens are short-lived: a refused fetch boots once more for a fresh one.
export const refreshToken = async (reader: Reader): Promise<Failure | null> => {
  reader.reboot ??= boot(reader.session, reader.ref);
  const fresh = await reader.reboot;
  if (isFailure(fresh)) {
    return fresh;
  }
  if (fresh.version !== reader.version) {
    return {
      ok: false,
      reason: "conflict",
      message: `version ${fresh.version} was published while version ${reader.version} was being read: read it again`,
      liveVersion: fresh.version,
    };
  }
  if (fresh.assetToken === null) {
    return linkOnly(fresh.publicMode);
  }
  reader.token = fresh.assetToken;
  return null;
};
