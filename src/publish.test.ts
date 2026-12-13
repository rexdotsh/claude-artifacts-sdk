import { expect, test } from "bun:test";

import { isRecord } from "./guards.js";
import { publishArtifact } from "./publish.js";
import { type Call, fakeFetch, json, memberBoot, text, TOKEN, UUID } from "./testing.js";

const NEW_UUID = "00000000-0000-4000-8000-0000000000aa";
const PAGE = { path: "index.html", content: "<title>t</title>" };
const CHUNK_14_MIB = new Uint8Array(14 * 1024 * 1024);

const sent = (call: Call | undefined): Record<string, unknown> => {
  const body: unknown = JSON.parse(call?.body ?? "null");
  if (!isRecord(body)) {
    throw new Error("no JSON body");
  }
  return { ...body };
};

const deploys = (calls: Call[]): Call[] =>
  calls.filter((call) => call.url.pathname === "/api/frame/deploy/direct");

test("sends text types as raw text and everything else as base64", async () => {
  const { fetch, calls } = fakeFetch(() => json(200, { slug: NEW_UUID, version: "v1" }));
  const result = await publishArtifact(
    TOKEN,
    {
      title: "t",
      files: [
        { path: "app.js", content: "let a = 1;" },
        { path: "logo.png", content: new Uint8Array([1, 2, 3]) },
        { path: "data.json", content: new TextEncoder().encode('{"a":1}') },
        PAGE,
      ],
    },
    { fetch },
  );
  expect(result).toMatchObject({
    ok: true,
    published: { uuid: NEW_UUID, version: "v1", replayed: false },
  });
  const body = sent(calls[0]);
  expect(body).toMatchObject({ title: "t", mode: "replace" });
  expect(body["slug"]).toBeUndefined();
  expect(body["manifest"]).toEqual({
    "index.html": { content: PAGE.content, contentType: "text/html" },
    "app.js": { content: "let a = 1;", contentType: "text/javascript" },
    "logo.png": { content: "AQID", contentType: "image/png" },
    "data.json": { content: '{"a":1}', contentType: "application/json" },
  });
  expect(Object.keys(body["manifest"] ?? {})[0]).toBe("index.html");
});

test("publishes UTF-8 bytes exactly, a leading BOM included", async () => {
  const { fetch, calls } = fakeFetch(() => json(200, { slug: NEW_UUID, version: "v1" }));
  const csv = new TextEncoder().encode("\uFEFFa,b\n");
  await publishArtifact(
    TOKEN,
    { title: "t", files: [PAGE, { path: "a.csv", content: csv }] },
    { fetch },
  );
  expect(sent(calls[0])["manifest"]).toMatchObject({ "a.csv": { content: "\uFEFFa,b\n" } });
});

test.each([
  ["binary type given as a string", [PAGE, { path: "a.png", content: "x" }]],
  ["text type that isn't UTF-8", [PAGE, { path: "a.txt", content: new Uint8Array([0xff, 0xfe]) }]],
  ["unknown extension", [PAGE, { path: "a.bin", content: new Uint8Array([1]) }]],
  ["inherited extension", [PAGE, { path: "a.constructor", content: new Uint8Array([1]) }]],
  ["duplicate path", [PAGE, PAGE]],
  ["path escaping the artifact", [PAGE, { path: "../a.txt", content: "x" }]],
  ["reserved path", [PAGE, { path: "_f/a.txt", content: "x" }]],
  ["new artifact without a page", [{ path: "a.txt", content: "x" }]],
  [
    "over 64 MiB in all",
    [PAGE, ...Array.from({ length: 5 }, (_, i) => ({ path: `${i}.png`, content: CHUNK_14_MIB }))],
  ],
])("refuses before sending anything: %s", async (_name, files) => {
  const { fetch, calls } = fakeFetch(() => json(200, {}));
  expect(await publishArtifact(TOKEN, { title: "t", files }, { fetch })).toMatchObject({
    ok: false,
    reason: "invalid",
  });
  expect(calls).toHaveLength(0);
});

test("splits a big manifest so each request stays within 256 entries, each part patching onto the last", async () => {
  const files = [
    ...Array.from({ length: 299 }, (_, i) => ({ path: `f/${i}.txt`, content: `${i}` })),
    PAGE,
  ];
  const { fetch, calls } = fakeFetch((_call, index) =>
    json(200, { slug: NEW_UUID, version: `v${index + 1}` }),
  );
  const result = await publishArtifact(TOKEN, { title: "t", files }, { fetch });
  expect(result).toMatchObject({ ok: true, published: { uuid: NEW_UUID, version: "v2" } });
  const [first, second] = calls.map(sent);
  expect(calls).toHaveLength(2);
  expect(Object.keys(first?.["manifest"] ?? {})).toHaveLength(256);
  expect(Object.keys(first?.["manifest"] ?? {})[0]).toBe("index.html");
  expect(first).toMatchObject({ mode: "replace" });
  expect(second).toMatchObject({ mode: "patch", slug: NEW_UUID, baseVersion: "v1", title: "t" });
  expect(Object.keys(second?.["manifest"] ?? {})).toHaveLength(44);
});

test.each([
  ["a different artifact", { slug: NEW_UUID, version: "v2" }],
  ["no usable version", { slug: UUID }],
])("stops a multipart update when the server returns %s", async (_name, answer) => {
  const files = Array.from({ length: 257 }, (_, i) => ({ path: `${i}.txt`, content: "x" }));
  const { fetch, calls } = fakeFetch(() => json(200, answer));
  const result = await publishArtifact(
    TOKEN,
    { id: UUID, baseVersion: "v1", title: "t", files },
    { fetch },
  );
  expect(result).toMatchObject({ reason: "unexpected" });
  expect(deploys(calls)).toHaveLength(1);
});

test("an update patches onto the live version and keeps its title when neither is given", async () => {
  const { fetch, calls } = fakeFetch((call) =>
    call.method === "GET" ? json(200, memberBoot) : json(200, { slug: UUID, version: "v2" }),
  );
  await publishArtifact(
    TOKEN,
    { id: UUID, files: [{ path: "a.css", content: "a{}" }], remove: ["old.css"] },
    { fetch },
  );
  expect(sent(calls[1])).toEqual({
    title: memberBoot.title,
    manifest: { "a.css": { content: "a{}", contentType: "text/css" }, "old.css": null },
    mode: "patch",
    slug: UUID,
    baseVersion: memberBoot.ver,
  });
});

test("a replacing update also builds on the live version", async () => {
  const { fetch, calls } = fakeFetch((call) =>
    call.method === "GET" ? json(200, memberBoot) : json(200, { slug: UUID, version: "v2" }),
  );
  await publishArtifact(TOKEN, { id: UUID, mode: "replace", files: [PAGE] }, { fetch });
  expect(sent(calls[1])).toMatchObject({
    mode: "replace",
    slug: UUID,
    baseVersion: memberBoot.ver,
  });
});

test("stages a file over the inline budget by hash before deploying", async () => {
  const big = "x".repeat(13 * 1024 * 1024);
  const { fetch, calls } = fakeFetch((call) => {
    if (call.url.pathname === "/api/frame/deploy/prepare") {
      return json(200, { slug: NEW_UUID, missing: sent(call)["shas"] });
    }
    return json(
      200,
      call.url.pathname === "/api/frame/upload" ? {} : { slug: NEW_UUID, version: "v1" },
    );
  });
  const result = await publishArtifact(
    TOKEN,
    { title: "t", files: [PAGE, { path: "big.txt", content: big }] },
    { fetch },
  );
  expect(result).toMatchObject({ ok: true });
  expect(calls.map((call) => call.url.pathname)).toEqual([
    "/api/frame/deploy/prepare",
    "/api/frame/upload",
    "/api/frame/deploy/direct",
  ]);
  const sha = new Bun.CryptoHasher("sha256").update(big).digest("hex");
  expect(sent(calls[1])).toMatchObject({
    slug: NEW_UUID,
    files: [{ path: "big.txt", contentType: "text/plain" }],
  });
  expect(sent(calls[2])).toMatchObject({
    slug: NEW_UUID,
    manifest: { "big.txt": { sha256: sha, contentType: "text/plain" } },
  });
});

test("re-sends a named publish that got no answer under the same attempt id, then follows publish_settling", async () => {
  const { fetch, calls } = fakeFetch((call, index) => {
    if (call.method === "GET") {
      return json(200, memberBoot);
    }
    if (index === 1) {
      throw new TypeError("socket hang up");
    }
    return index === 2
      ? json(
          409,
          { error: "the first attempt is being stored", reason: "publish_settling" },
          { "retry-after": "0" },
        )
      : json(200, { slug: UUID, version: "v2", replayed: true });
  });
  const result = await publishArtifact(TOKEN, { id: UUID, files: [PAGE] }, { fetch });
  expect(result).toMatchObject({ ok: true, published: { replayed: true } });
  const sends = deploys(calls);
  expect(sends).toHaveLength(3);
  const attempt = sends[0]?.url.searchParams.get("attempt_id");
  expect(sends.every((call) => call.url.searchParams.get("attempt_id") === attempt)).toBe(true);
  expect(sends.map((call) => call.url.searchParams.get("resend"))).toEqual([null, "1", "1"]);
});

test.each([
  [
    "a new artifact that got no answer is not re-sent",
    () => {
      throw new TypeError("socket hang up");
    },
    { reason: "network" },
    1,
  ],
  [
    "a plan cap is not retried",
    () => json(429, { error: "frame_daily_push_cap_reached", message: "" }, { "retry-after": "0" }),
    { reason: "rate_limited", planCap: "daily_pushes" },
    1,
  ],
  [
    "the CLI's older plan cap code is not retried",
    () => json(429, { error: "daily_new" }, { "retry-after": "0" }),
    { reason: "rate_limited", planCap: "daily_new" },
    1,
  ],
  [
    "a plan cap behind another code is not retried",
    () =>
      json(429, { reason: "quota", error: "frame_daily_push_cap_reached" }, { "retry-after": "0" }),
    { reason: "rate_limited", planCap: "daily_pushes" },
    1,
  ],
  [
    "a rate limit is retried once",
    () => json(429, { error: "constructor" }, { "retry-after": "0" }),
    { reason: "rate_limited", planCap: null },
    2,
  ],
  [
    "a newer live version is a conflict",
    () => json(409, { live: "v9" }),
    { reason: "conflict", liveVersion: "v9" },
    1,
  ],
  [
    "a 503 naming the artifact is not re-sent blindly",
    () => json(503, { slug: NEW_UUID }),
    { reason: "server" },
    1,
  ],
])("%s", async (_name, answer, expected, sends) => {
  const { fetch, calls } = fakeFetch(answer);
  expect(await publishArtifact(TOKEN, { title: "t", files: [PAGE] }, { fetch })).toMatchObject({
    ok: false,
    ...expected,
  });
  expect(deploys(calls)).toHaveLength(sends);
});

test.each([
  ["an error body", () => text(400, `bad request for Bearer ${TOKEN}`), { reason: "refused" }],
  [
    "a conflict's live version",
    () => json(409, { live: TOKEN }),
    { reason: "conflict", liveVersion: null },
  ],
  ["a cut-off publish's slug", () => json(503, { slug: TOKEN }), { reason: "server" }],
])("never echoes the token from %s", async (_name, answer, expected) => {
  const { fetch } = fakeFetch(answer);
  const result = await publishArtifact(TOKEN, { title: "t", files: [PAGE] }, { fetch });
  expect(result).toMatchObject({ ok: false, ...expected });
  expect(JSON.stringify(result)).not.toContain(TOKEN);
});
