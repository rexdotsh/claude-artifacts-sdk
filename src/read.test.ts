import { expect, test } from "bun:test";

import { readArtifact } from "./read.js";
import {
  ASSET_TOKEN,
  type Call,
  expiredTokenBody,
  fakeFetch,
  json,
  linkOnlyBoot,
  memberBoot,
  text,
  TOKEN,
  UUID,
} from "./testing.js";

const PAGE = "<!doctype html><title>t</title><p>hi</p>";
const isContentHost = (call: Call): boolean =>
  call.url.hostname.endsWith(".frame.claudeusercontent.com");
const sha256 = (data: string): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

test.each([
  ["a refusal code", json(403, { reason: TOKEN }), "refused"],
  ["a refusal header", json(403, {}, { "x-frame-refusal": TOKEN }), "refused"],
  ["the asset credential", json(200, { ...memberBoot, assetToken: TOKEN }), "unexpected"],
  ["the title", json(200, { ...memberBoot, title: `Bearer ${TOKEN}` }), "unexpected"],
  [
    "a malformed asset credential",
    json(200, { ...memberBoot, assetToken: "\ud800" }),
    "unexpected",
  ],
])("never forwards or returns a credential echoed in %s", async (_name, response, reason) => {
  const { fetch, calls } = fakeFetch(() => response.clone());
  const result = await readArtifact(TOKEN, UUID, { fetch });
  expect(result).toMatchObject({ ok: false, reason });
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(calls.some(isContentHost)).toBe(false);
});

test.each([
  ["404 not found", text(404, "not found\n"), { reason: "not_found", neverPublished: false }],
  ["404 never published", text(404, "no version"), { reason: "not_found", neverPublished: true }],
  ["401 expired token", json(401, expiredTokenBody), { reason: "unauthorized" }],
  [
    "429",
    json(429, { error: "rate_limited" }, { "retry-after": "12" }),
    { reason: "rate_limited", retryAfterSeconds: 12, planCap: null },
  ],
  ["503", text(503, "upstream unavailable"), { reason: "server", status: 503 }],
  [
    "403 refusal",
    json(
      403,
      { error: "this Artifact is in another organization", reason: "org_mismatch" },
      { "content-type": "application/vnd.ant.frame-refusal+json" },
    ),
    { reason: "refused", status: 403, code: "org_mismatch" },
  ],
  ["shared by link only", json(200, linkOnlyBoot), { reason: "link_only" }],
  [
    "boot without a version",
    json(200, { ...memberBoot, ver: undefined }),
    { reason: "unexpected" },
  ],
])("boot answer %s", async (_name, response, expected) => {
  const { fetch, calls } = fakeFetch(() => response.clone());
  const result = await readArtifact(TOKEN, UUID, { fetch });
  expect(result).toMatchObject({ ok: false, ...expected });
  expect(calls.filter(isContentHost)).toHaveLength(0);
  expect(JSON.stringify(result)).not.toContain(TOKEN);
});

test("reads the stored source with only the asset token, never the OAuth token", async () => {
  const { fetch, calls } = fakeFetch((call) =>
    isContentHost(call) ? text(200, PAGE, "text/html") : json(200, memberBoot),
  );
  const result = await readArtifact(TOKEN, UUID, { fetch });
  expect(result).toMatchObject({
    ok: true,
    artifact: {
      version: memberBoot.ver,
      files: [{ path: "index.html", from: "source", encoding: "utf8", text: PAGE }],
    },
  });
  const [bootCall, content] = calls;
  expect(bootCall?.url.toString()).toBe(
    `https://api.anthropic.com/api/frame/${UUID}?via=model_read&bk=probe`,
  );
  expect(bootCall?.headers.get("x-frame-surface")).toBe("code");
  expect(content?.url.toString()).toBe(
    `https://${UUID}.frame.claudeusercontent.com/_f/${memberBoot.ver}/_src/index.html?__frame_t=${encodeURIComponent(ASSET_TOKEN)}`,
  );
  expect(content?.headers.get("authorization")).toBeNull();
  expect(JSON.stringify(result)).not.toContain(ASSET_TOKEN);
});

test("falls back to the served copy and strips the frame runtime and comments trailer", async () => {
  const served = `${PAGE}<!-- frame-runtime --><script>runtime()</script><!-- /frame-runtime -->\n<script type="application/json" id="__frame_comments__">{"mac":"m","payload":[]}</script>\n`;
  const { fetch, calls } = fakeFetch((call) => {
    if (!isContentHost(call)) {
      return json(200, memberBoot);
    }
    return call.url.pathname.includes("/_src/")
      ? text(404, "not found")
      : text(200, served, "text/html");
  });
  const result = await readArtifact(TOKEN, UUID, { fetch });
  expect(result).toMatchObject({ ok: true, artifact: { files: [{ from: "served", text: PAGE }] } });
  expect(calls.at(-1)?.url.pathname).toBe(`/_f/${memberBoot.ver}/`);
});

test("boots again once for a fresh asset token when the content host refuses it", async () => {
  let boots = 0;
  const { fetch, calls } = fakeFetch((call) => {
    if (!isContentHost(call)) {
      boots += 1;
      return json(200, { ...memberBoot, assetToken: `token-${boots}` });
    }
    return call.url.searchParams.get("__frame_t") === "token-2"
      ? text(200, PAGE, "text/html")
      : text(403, "forbidden");
  });
  const result = await readArtifact(TOKEN, UUID, { fetch });
  expect(result).toMatchObject({ ok: true, artifact: { files: [{ text: PAGE }] } });
  expect(boots).toBe(2);
  expect(calls.filter(isContentHost)).toHaveLength(3);
});

test("a version published mid-read is a conflict, not a mix of versions", async () => {
  let boots = 0;
  const { fetch } = fakeFetch((call) => {
    if (!isContentHost(call)) {
      boots += 1;
      return json(200, { ...memberBoot, ver: boots === 1 ? "1-old" : "2-new" });
    }
    return text(403, "forbidden");
  });
  expect(await readArtifact(TOKEN, UUID, { fetch })).toMatchObject({
    ok: false,
    reason: "conflict",
    liveVersion: "2-new",
  });
});

test.each([
  [
    "sha256 mismatch",
    { path: "data.json", contentType: "application/json", sha256: sha256("other") },
    "{}",
    {},
    "sha256_mismatch",
    true,
  ],
  [
    "manifest size over the cap",
    { path: "big.txt", contentType: "text/plain", size: 2000 },
    "x",
    { maxFileBytes: 1000 },
    "too_large",
    false,
  ],
  [
    "streamed body over the cap",
    { path: "big.txt", contentType: "text/plain" },
    "x".repeat(2000),
    { maxFileBytes: 1000 },
    "too_large",
    true,
  ],
  [
    "total budget",
    { path: "big.txt", contentType: "text/plain" },
    "x".repeat(2000),
    { maxTotalBytes: 1000 },
    "over_budget",
    true,
  ],
  [
    "path escaping the artifact",
    { path: "../secret", contentType: "text/plain" },
    "x",
    {},
    "unsafe_path",
    false,
  ],
  [
    "control character in a path",
    { path: "a\u0000b", contentType: "text/plain" },
    "x",
    {},
    "unsafe_path",
    false,
  ],
  [
    "lone surrogate in a path",
    { path: "a\uD800.txt", contentType: "text/plain" },
    "x",
    {},
    "unsafe_path",
    false,
  ],
  [
    "path over 512 bytes",
    { path: "a".repeat(513), contentType: "text/plain" },
    "x",
    {},
    "unsafe_path",
    false,
  ],
])("skips a file: %s", async (_name, file, body, options, reason, fetched) => {
  const { fetch, calls } = fakeFetch((call) =>
    isContentHost(call) ? text(200, body) : json(200, { ...memberBoot, files: [file] }),
  );
  const result = await readArtifact(TOKEN, UUID, { fetch, ...options });
  expect(result).toMatchObject({
    ok: true,
    artifact: { files: [], skipped: [{ path: file.path, reason }] },
  });
  expect(calls.some(isContentHost)).toBe(fetched);
});

test("parallel downloads can't spend the same budget", async () => {
  const files = Array.from({ length: 6 }, (_, i) => ({
    path: `${i}.txt`,
    contentType: "text/plain",
    sha256: sha256("abc"),
  }));
  const { fetch } = fakeFetch((call) =>
    isContentHost(call) ? text(200, "abc") : json(200, { ...memberBoot, files }),
  );
  const result = await readArtifact(TOKEN, UUID, { fetch, maxTotalBytes: 3 });
  if (!result.ok) {
    throw new Error(result.message);
  }
  expect(result.artifact.files).toHaveLength(1);
  expect(result.artifact.skipped.map((file) => file.reason)).toEqual(
    Array.from({ length: 5 }, () => "over_budget"),
  );
});

test("keeps a leading BOM in text, so it matches its hash", async () => {
  const csv = "\uFEFFa,b\n";
  const { fetch } = fakeFetch((call) =>
    isContentHost(call)
      ? text(200, csv)
      : json(200, {
          ...memberBoot,
          files: [{ path: "a.csv", contentType: "text/csv", sha256: sha256(csv) }],
        }),
  );
  expect(await readArtifact(TOKEN, UUID, { fetch })).toMatchObject({
    ok: true,
    artifact: { files: [{ text: csv }], skipped: [] },
  });
});

test("quotes each path segment and keeps binary files as bytes", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const { fetch, calls } = fakeFetch((call) =>
    isContentHost(call)
      ? new Response(png, { headers: { "content-type": "image/png" } })
      : json(200, { ...memberBoot, files: [{ path: "img dir/a#1?.png" }] }),
  );
  const result = await readArtifact(TOKEN, UUID, { fetch });
  expect(calls[1]?.url.pathname).toBe(`/_f/${memberBoot.ver}/_src/img%20dir/a%231%3F.png`);
  expect(result).toMatchObject({
    ok: true,
    artifact: { files: [{ contentType: "image/png", encoding: "binary", bytes: png }] },
  });
});

test("an artifact shared in from outside is read from its served copy unless the reader can write", async () => {
  const { fetch, calls } = fakeFetch((call) =>
    isContentHost(call)
      ? text(200, PAGE, "text/html")
      : json(200, { ...memberBoot, mode: "external" }),
  );
  expect(await readArtifact(TOKEN, UUID, { fetch })).toMatchObject({
    ok: true,
    artifact: { files: [{ from: "served" }] },
  });
  expect(calls.filter(isContentHost).map((call) => call.url.pathname)).toEqual([
    `/_f/${memberBoot.ver}/`,
  ]);
});

test.each([
  { timeoutMs: -1 },
  { timeoutMs: 0 },
  { timeoutMs: 0.5 },
  { timeoutMs: 2 ** 31 },
  { maxApiResponseBytes: Number.NaN },
  { maxFileBytes: Number.NaN },
  { maxTotalBytes: Number.POSITIVE_INFINITY },
])("invalid limits fail before fetching: %p", async (options) => {
  const { fetch, calls } = fakeFetch(() => json(200, memberBoot));
  expect(await readArtifact(TOKEN, UUID, { fetch, ...options })).toMatchObject({
    reason: "invalid",
  });
  expect(calls).toHaveLength(0);
});

test("sends a link's share key with the read", async () => {
  const { fetch, calls } = fakeFetch(() => text(404, "not found"));
  await readArtifact(TOKEN, `https://claude.ai/code/artifact/${UUID}?sk=Key_1`, { fetch });
  expect(calls[0]?.url.searchParams.get("sk")).toBe("Key_1");
});
