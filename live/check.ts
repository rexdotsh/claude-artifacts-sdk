import { isRecord, stringField } from "../src/guards.ts";
import { readArtifact } from "../src/index.ts";

type Fixture = { name: string; id: string; expect: string };

const parseFixtures = (value: unknown): Fixture[] => {
  if (!Array.isArray(value)) {
    throw new Error("live/fixtures.json must be a list");
  }
  return value.map((item) => {
    const name = isRecord(item) ? stringField(item, "name") : null;
    const id = isRecord(item) ? stringField(item, "id") : null;
    const expect = isRecord(item) ? stringField(item, "expect") : null;
    if (name === null || id === null || expect === null) {
      throw new Error(`bad fixture: ${JSON.stringify(item)}`);
    }
    return { name, id, expect };
  });
};

const token = process.env["CLAUDE_ARTIFACTS_TOKEN"];
if (token === undefined || token === "") {
  console.error("set CLAUDE_ARTIFACTS_TOKEN to a claude.ai OAuth access token");
  process.exit(2);
}

const fixtures = parseFixtures(await Bun.file(new URL("fixtures.json", import.meta.url)).json());
const rows = await Promise.all(
  fixtures.map(async (fixture) => {
    const started = performance.now();
    const result = await readArtifact(token, fixture.id);
    const ms = Math.round(performance.now() - started);
    const got = result.ok ? "ok" : result.reason;
    const detail = result.ok
      ? `${result.artifact.files.length} read, ${result.artifact.skipped.length} skipped`
      : result.message;
    return {
      name: fixture.name,
      expect: fixture.expect,
      got,
      detail,
      ms,
      pass: got === fixture.expect,
    };
  }),
);

const pad = (text: string, width: number): string => text.padEnd(width).slice(0, width);
console.log(`${pad("fixture", 28)} ${pad("expect", 13)} ${pad("got", 13)} ${pad("ms", 6)} result`);
for (const row of rows) {
  console.log(
    `${pad(row.name, 28)} ${pad(row.expect, 13)} ${pad(row.got, 13)} ${pad(String(row.ms), 6)} ${row.pass ? "pass" : "FAIL"}  ${row.detail}`,
  );
}
const failed = rows.filter((row) => !row.pass).length;
console.log(failed === 0 ? `all ${rows.length} passed` : `${failed} of ${rows.length} failed`);
process.exit(failed === 0 ? 0 : 1);
