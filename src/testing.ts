import type { FetchLike } from "./http.ts";

export type Call = { url: URL; method: string; headers: Headers; body: string | null };

/** A fetch that answers from `handler` and records every call. */
export const fakeFetch = (
  handler: (call: Call, index: number) => Response | Promise<Response>,
): { fetch: FetchLike; calls: Call[] } => {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = {
      url: new URL(url),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : null,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetch, calls };
};

export const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export const text = (
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): Response => new Response(body, { status, headers: { "content-type": contentType } });

export const TOKEN = "sk-ant-oat01-test-oauth-token";
export const ASSET_TOKEN = "eyJ.test-asset-token.sig";
export const UUID = "910c7c04-23f9-4619-a3e4-783082623ba8";
export const SHORT_ID = "JurQthmHfbAfSsmedUmDCj";

// Recorded from api.anthropic.com (Dec 2026), sanitized: tokens, keys and account ids replaced.
export const memberBoot = {
  viewerPath: `/artifact/${SHORT_ID}`,
  viewerOrigin: "https://claude.ai",
  kind: "authed",
  ver: "1795888823-0ad9",
  assetToken: ASSET_TOKEN,
  viewerBasis: "member",
  files: [{ path: "index.html", contentType: "text/html" }],
  title: "Model benchmark",
  favicon: "",
  icon: "Chart",
  perm: { role: "viewer", level: "view", mode: "org", levelNamesV2: true, mayWiden: false },
  author: { account_uuid: "00000000-0000-4000-8000-000000000001" },
  authoredByOthers: true,
  share_key: "test-share-key",
  typeInstance: false,
  sameOrg: true,
};

// The shape a public-link-only artifact boots with for an org member: a manifest with
// sizes and hashes, but no asset token.
export const linkOnlyBoot = {
  kind: "authed",
  mode: "public",
  ver: "1794000000-aaaa",
  viewerBasis: "link",
  filesNarrowed: true,
  files: [
    {
      path: "index.html",
      size: 120,
      contentType: "text/html",
      sha256: "1f1c4ea3b2b4f1d2ef3a1a2b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f",
    },
  ],
  title: "Shared by link",
  perm: { role: "viewer", level: "none" },
};

export const expiredTokenBody = {
  type: "error",
  error: {
    type: "authentication_error",
    message: "OAuth access token has expired. Re-authenticate to continue.",
  },
  request_id: "req_test",
};
