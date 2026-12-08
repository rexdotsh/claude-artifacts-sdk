// Publishes the test artifacts with CLAUDE_ARTIFACTS_PUBLISH_TOKEN, reads each with
// CLAUDE_ARTIFACTS_TOKEN (the reader the live check runs as), and adds them to
// fixtures.json with the outcome that reader got. Review the diff before committing.
import { publishArtifact, readArtifact, shareArtifact, type SharingChange } from "../src/index.ts";

const publisher = process.env["CLAUDE_ARTIFACTS_PUBLISH_TOKEN"];
const reader = process.env["CLAUDE_ARTIFACTS_TOKEN"];
const readerAccount = process.env["CLAUDE_ARTIFACTS_READER_ACCOUNT"];
if (!publisher || !reader || !readerAccount) {
  console.error(
    "set CLAUDE_ARTIFACTS_PUBLISH_TOKEN, CLAUDE_ARTIFACTS_TOKEN and CLAUDE_ARTIFACTS_READER_ACCOUNT (the reader's account UUID)",
  );
  process.exit(2);
}

const page = (title: string, body = ""): { path: string; content: string } => ({
  path: "index.html",
  content: `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`,
});

type Case = {
  name: string;
  files: { path: string; content: string }[];
  share: SharingChange | null;
};

const cases: Case[] = [
  { name: "org single page", files: [page("org single page")], share: { audience: "org" } },
  {
    name: "org multi-file",
    files: [
      page(
        "org multi-file",
        '<link rel="stylesheet" href="style.css"><script src="app.js"></script>',
      ),
      { path: "data.json", content: '{"items":[1,2,3]}' },
      { path: "app.js", content: "fetch('data.json').then((r) => r.json()).then(console.log);" },
      { path: "style.css", content: "h1 { color: teal; }" },
    ],
    share: { audience: "org" },
  },
  { name: "private", files: [page("private")], share: null },
  { name: "reader only", files: [page("reader only")], share: { add: [readerAccount] } },
  {
    name: "org, 2.5 MiB text file",
    files: [
      page("big file"),
      { path: "big.txt", content: "lorem ipsum dolor sit amet\n".repeat(97_000) },
    ],
    share: { audience: "org" },
  },
];

const fixturesUrl = new URL("fixtures.json", import.meta.url);
const existing: unknown = await Bun.file(fixturesUrl).json();
const fixtures: unknown[] = Array.isArray(existing) ? existing.map((item: unknown) => item) : [];
for (const item of cases) {
  const title = `claude-artifacts-sdk test: ${item.name}`;
  const published = await publishArtifact(publisher, { title, files: item.files });
  if (!published.ok) {
    console.error(`${item.name}: publish failed: ${published.reason}: ${published.message}`);
    process.exit(1);
  }
  const { url } = published.published;
  if (item.share !== null) {
    const shared = await shareArtifact(publisher, url, item.share);
    if (!shared.ok) {
      console.error(`${item.name}: share failed: ${shared.reason}: ${shared.message}`);
      process.exit(1);
    }
  }
  const read = await readArtifact(reader, url);
  const expect = read.ok ? "ok" : read.reason;
  console.log(`${item.name.padEnd(28)} ${url}  reader got ${expect}`);
  fixtures.push({ name: item.name, id: url, expect });
}
await Bun.write(fixturesUrl, `${JSON.stringify(fixtures, null, 2)}\n`);
console.log(
  "Publish the link-only case by hand: an artifact shared by public link only, then add it to fixtures.json expecting link_only.",
);
