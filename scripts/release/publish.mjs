#!/usr/bin/env node
/**
 * Publishes every workspace package whose current version is not on its
 * registry yet, in any language. Changesets sets the versions; this only
 * releases them.
 *
 *   node scripts/release/publish.mjs latest   # a release, after Version Packages merges
 *   node scripts/release/publish.mjs next     # prereleases, after `changeset version --snapshot next`
 *
 * A package takes part by defining a `release` script in its package.json,
 * which publishes the version in its manifest to its registry on RELEASE_CHANNEL
 * (latest or next), does nothing if the version is already there, and writes
 * the git tag for a version it published to RELEASE_TAG_FILE. The scripts for
 * each registry are next to this one: npm.sh, pypi.sh. A package whose own
 * manifest also carries the version defines `version:sync` to copy it there
 * from package.json; .github/scripts/version-packages.sh runs it after every
 * versioning. Adding a language means a package.json for it (private, if it is
 * not an npm package) and a script for its registry; nothing here changes.
 *
 * With RELEASE_DRY_RUN set, the registry scripts say what they would publish
 * instead of publishing.
 *
 * On latest, the tags go to CHANGESETS_OUTPUT, from which the Changesets action
 * creates the git tags and GitHub releases. Prereleases are not tagged.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const channel = process.argv[2];
if (channel !== "latest" && channel !== "next") {
  console.error("usage: publish.mjs latest|next");
  process.exit(2);
}

const projects = JSON.parse(execFileSync("pnpm", ["-r", "ls", "--json", "--depth", "-1"], { encoding: "utf8" }));
const tagDir = mkdtempSync(join(tmpdir(), "release-"));
const failed = [];

for (const project of projects) {
  if (project.path === process.cwd()) continue; // The workspace root is not a package.
  const manifest = JSON.parse(readFileSync(join(project.path, "package.json"), "utf8"));
  if (!manifest.scripts?.release) continue;
  const tagFile = join(tagDir, manifest.name.replace(/[^\w.-]/g, "_"));
  console.log(`\n=== ${manifest.name}@${manifest.version} (${channel})`);
  const result = spawnSync("pnpm", ["run", "release"], {
    cwd: project.path,
    stdio: "inherit",
    env: { ...process.env, RELEASE_CHANNEL: channel, RELEASE_TAG_FILE: tagFile },
  });
  if (result.status !== 0) {
    // Keep releasing the others; their tags are still reported.
    failed.push(manifest.name);
    continue;
  }
  let tag = "";
  try {
    tag = readFileSync(tagFile, "utf8").trim();
  } catch {}
  if (tag && channel === "latest" && process.env.CHANGESETS_OUTPUT) {
    appendFileSync(process.env.CHANGESETS_OUTPUT, `${JSON.stringify({ type: "git-tag", tag, packageName: manifest.name })}\n`);
  }
}

if (failed.length) {
  console.error(`\nFailed to release: ${failed.join(", ")}`);
  process.exit(1);
}
