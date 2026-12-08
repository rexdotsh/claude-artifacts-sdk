import { expect, test } from "bun:test";

import { parseArtifactRef, shortIdFromUuid, uuidFromShortId } from "./ids.ts";
import { SHORT_ID, UUID } from "./testing.ts";

test("short id and uuid round trip", () => {
  expect(uuidFromShortId(SHORT_ID)).toBe(UUID);
  expect(shortIdFromUuid(UUID)).toBe(SHORT_ID);
  const zero = "00000000-0000-4000-8000-000000000000";
  expect(uuidFromShortId(shortIdFromUuid(zero) ?? "")).toBe(zero);
});

test.each([
  [`https://claude.ai/artifact/${SHORT_ID}`, UUID, null, null],
  [`claude.ai/artifact/${SHORT_ID}?sk=AbC_-1#comments`, UUID, "AbC_-1", null],
  [`https://claude.ai/artifact/${SHORT_ID}?x=1&sk=bad!key`, UUID, null, null],
  [`https://claude.ai/code/artifact/${UUID}`, UUID, null, null],
  [`https://claude.ai/code/artifact/${SHORT_ID}/`, UUID, null, null],
  [`https://claude.ai/artifact/${UUID}?sk=k`, UUID, "k", null],
  [`https://claude.ai/code/frame/${UUID}`, UUID, null, null],
  [`https://claude.ai/artifact/q3-plan-${SHORT_ID}`, UUID, null, "q3-plan"],
  [`https://${UUID}.frame.claudeusercontent.com/_f/v1/`, UUID, null, null],
  [`  ${UUID.toUpperCase()} `, UUID, null, null],
  [SHORT_ID, UUID, null, null],
])("parses %s", (input, uuid, shareKey, vanity) => {
  expect(parseArtifactRef(input)).toEqual({ uuid, shortId: SHORT_ID, shareKey, vanity });
});

test.each([
  `https://evil.example/artifact/${SHORT_ID}`,
  `https://claude.ai.evil.example/artifact/${SHORT_ID}`,
  `https://claude.ai/chat/${UUID}`,
  `${UUID}.evil.example`,
  `https://${UUID}.frame.claudeusercontent.com.evil.example/`,
  `${UUID}/../x`,
  "../../etc/passwd",
  "zzzzzzzzzzzzzzzzzzzzzz",
  "JurQthmHfbAfSsmedUmDC0",
  "JurQthmHfbAfSsmedUmDC",
  "",
])("rejects %s", (input) => {
  expect(parseArtifactRef(input)).toBeNull();
});
