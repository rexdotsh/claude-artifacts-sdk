import { expect, test } from "bun:test";

import { shareArtifact, type SharingChange } from "./share.ts";
import { fakeFetch, json, TOKEN, UUID } from "./testing.ts";

const OWNER = "00000000-0000-4000-8000-000000000001";
const FELIX = "f2ea0fa9-078b-4a0e-bcfb-0758c297cf8d";
const OTHER = "00000000-0000-4000-8000-000000000002";

const settings = (
  read: { mode: string; users?: string[] },
  extra: Record<string, unknown> = {},
) => ({
  read,
  viewers: [],
  commenters: [],
  commentersEnabled: true,
  viewersEnabled: true,
  owner_account: OWNER,
  version: "7",
  ...extra,
});

test.each<[string, ReturnType<typeof settings>, SharingChange, unknown]>([
  [
    "private from org",
    settings({ mode: "org" }),
    { audience: "private" },
    { read: { mode: "owner", users: [] }, viewers: [], commenters: [] },
  ],
  [
    "private from named people",
    settings({ mode: "users", users: [FELIX] }),
    { audience: "private" },
    { read: { mode: "owner", users: [] }, viewers: [], commenters: [] },
  ],
  [
    "remove the last person",
    settings({ mode: "users", users: [FELIX] }, { commenters: [FELIX] }),
    { remove: [FELIX.toUpperCase()] },
    { read: { mode: "owner", users: [] }, commenters: [] },
  ],
  [
    "remove one of two",
    settings({ mode: "users", users: [FELIX, OTHER] }, { viewers: [FELIX] }),
    { remove: [FELIX] },
    { read: { mode: "users", users: [OTHER] }, viewers: [] },
  ],
  [
    "remove from an org share keeps the org",
    settings({ mode: "org", users: [FELIX] }),
    { remove: [FELIX] },
    { read: { mode: "org", users: [] } },
  ],
  ["private when private", settings({ mode: "owner" }), { audience: "private" }, null],
  [
    "remove someone it isn't shared with",
    settings({ mode: "users", users: [OTHER] }),
    { remove: [FELIX] },
    null,
  ],
])("%s", async (_name, current, change, patch) => {
  const { fetch, calls } = fakeFetch((call) =>
    json(200, call.method === "PATCH" ? { ...current, version: "8" } : current),
  );
  const result = await shareArtifact(TOKEN, UUID, change, { fetch });
  expect(result).toMatchObject({ ok: true, changed: patch !== null });
  const write = calls.find((call) => call.method === "PATCH");
  expect(write === undefined ? null : JSON.parse(write.body ?? "")).toEqual(patch);
  expect(write === undefined ? null : write.headers.get("if-match")).toBe(
    patch === null ? null : "7",
  );
});

test.each<[string, ReturnType<typeof settings>, SharingChange]>([
  ["removing people from a public artifact", settings({ mode: "public" }), { remove: [FELIX] }],
  ["frozen audience", settings({ mode: "org" }, { readModeFrozen: true }), { audience: "private" }],
  [
    "not an account uuid",
    settings({ mode: "users", users: [FELIX] }),
    { remove: ["felix@example.com"] },
  ],
  ["no personal owner", settings({ mode: "org" }, { owner_account: "" }), { audience: "private" }],
])("refuses: %s", async (_name, current, change) => {
  const { fetch, calls } = fakeFetch(() => json(200, current));
  expect(await shareArtifact(TOKEN, UUID, change, { fetch })).toMatchObject({
    ok: false,
    reason: "invalid",
  });
  expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
});

test("a change made meanwhile is a conflict", async () => {
  const { fetch } = fakeFetch((call) =>
    call.method === "PATCH"
      ? json(412, { error: "precondition failed" })
      : json(200, settings({ mode: "org" })),
  );
  expect(await shareArtifact(TOKEN, UUID, { audience: "private" }, { fetch })).toMatchObject({
    ok: false,
    reason: "conflict",
  });
});
