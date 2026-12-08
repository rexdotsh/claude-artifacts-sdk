// Publishes the test artifacts with CLAUDE_ARTIFACTS_PUBLISH_TOKEN, checks the publisher
// reads every file back, and adds them to fixtures.json with the outcome the reader
// (CLAUDE_ARTIFACTS_TOKEN) should get. New artifacts are private, and the server refuses
// to widen access for an OAuth sign-in, so the shared cases carry a `setup` step the
// owner does in the artifact's Share menu on claude.ai. Review the diff before committing.
import { publishArtifact, readArtifact } from "../src/index.js";

const publisher = process.env["CLAUDE_ARTIFACTS_PUBLISH_TOKEN"];
const reader = process.env["CLAUDE_ARTIFACTS_TOKEN"];
if (!publisher || !reader) {
  console.error("set CLAUDE_ARTIFACTS_PUBLISH_TOKEN and CLAUDE_ARTIFACTS_TOKEN");
  process.exit(2);
}

const page = (title: string, body = ""): { path: string; content: string } => ({
  path: "index.html",
  content: `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`,
});

const ORG = "Share → General access → the organization";
const cases = [
  { name: "org single page", files: [page("org single page")], expect: "ok", setup: ORG },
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
    expect: "ok",
    setup: ORG,
  },
  {
    name: "org, 2.5 MiB text file",
    files: [
      page("big file"),
      { path: "big.txt", content: "lorem ipsum dolor sit amet\n".repeat(97_000) },
    ],
    expect: "ok",
    setup: ORG,
  },
  {
    name: "reader only",
    files: [page("reader only")],
    expect: "ok",
    setup: "Share → add the reader by name or email",
  },
  {
    // An org member reads a public-link artifact of their own org normally.
    name: "public link, same-org reader",
    files: [page("public link")],
    expect: "ok",
    setup: "Share → General access → Anyone with the link",
  },
  { name: "private", files: [page("private")], expect: "not_found", setup: null },
];

const fixturesUrl = new URL("fixtures.json", import.meta.url);
const existing: unknown = await Bun.file(fixturesUrl).json();
const fixtures: unknown[] = Array.isArray(existing) ? existing.map((item: unknown) => item) : [];
for (const item of cases) {
  const published = await publishArtifact(publisher, {
    title: `claude-artifacts-sdk test: ${item.name}`,
    icon: "flask",
    files: item.files,
  });
  if (!published.ok) {
    console.error(`${item.name}: publish failed: ${published.reason}: ${published.message}`);
    process.exit(1);
  }
  const { url } = published.published;
  const own = await readArtifact(publisher, url);
  if (!own.ok || own.artifact.files.length !== item.files.length) {
    console.error(`${item.name}: the publisher couldn't read every file back`, own);
    process.exit(1);
  }
  const read = await readArtifact(reader, url);
  const now = read.ok ? "ok" : read.reason;
  console.log(`${item.name.padEnd(24)} ${url}  reader now ${now}, after setup ${item.expect}`);
  fixtures.push({
    name: item.name,
    id: url,
    expect: item.expect,
    ...(item.setup && { setup: item.setup }),
  });
}
await Bun.write(fixturesUrl, `${JSON.stringify(fixtures, null, 2)}\n`);
