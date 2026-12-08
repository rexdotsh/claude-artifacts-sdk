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
    "org from private",
    settings({ mode: "owner" }),
    { audience: "org" },
    { read: { mode: "org", users: [] } },
  ],
  [
    "org keeps named people",
    settings({ mode: "users", users: [FELIX] }),
    { audience: "org" },
    { read: { mode: "org", users: [FELIX] } },
  ],
  [
    "add a person",
    settings({ mode: "owner" }),
    { add: [FELIX.toUpperCase()] },
    { read: { mode: "users", users: [FELIX] }, commenters: [FELIX] },
  ],
  [
    "add a person view-only",
    settings({ mode: "owner" }),
    { add: [FELIX], access: "view" },
    { read: { mode: "users", users: [FELIX] }, viewers: [FELIX] },
  ],
  [
    "add to an org share",
    settings({ mode: "org", users: [OTHER] }),
    { add: [FELIX] },
    { read: { mode: "org", users: [OTHER, FELIX] }, commenters: [FELIX] },
  ],
  [
    "remove the last person",
    settings({ mode: "users", users: [FELIX] }, { commenters: [FELIX] }),
    { remove: [FELIX] },
    { read: { mode: "owner", users: [] }, commenters: [] },
  ],
  ["private when private", settings({ mode: "owner" }), { audience: "private" }, null],
  ["add the owner", settings({ mode: "owner" }), { add: [OWNER] }, null],
  [
    "add an editor",
    settings({ mode: "owner" }, { write: { mode: "users", users: [FELIX] } }),
    { add: [FELIX] },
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
  ["org on a public artifact", settings({ mode: "public" }), { audience: "org" }],
  ["people on a public artifact", settings({ mode: "public" }), { add: [FELIX] }],
  ["frozen audience", settings({ mode: "owner" }, { readModeFrozen: true }), { audience: "org" }],
  [
    "org not assignable",
    settings({ mode: "owner" }, { assignableReadModes: ["owner", "users"] }),
    { audience: "org" },
  ],
  [
    "view-only unavailable",
    settings({ mode: "owner" }, { viewersEnabled: false }),
    { add: [FELIX], access: "view" },
  ],
  ["not an account uuid", settings({ mode: "owner" }), { add: ["felix@example.com"] }],
  ["no personal owner", settings({ mode: "owner" }, { owner_account: "" }), { audience: "org" }],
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
      : json(200, settings({ mode: "owner" })),
  );
  expect(await shareArtifact(TOKEN, UUID, { audience: "org" }, { fetch })).toMatchObject({
    ok: false,
    reason: "conflict",
  });
});
