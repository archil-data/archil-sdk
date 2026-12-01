// archil.git end to end against a real account: enable, create a repo, push with a scoped token, read a
// file back. In your code, import from "archil".
//
//   ARCHIL_API_KEY=key-... ARCHIL_REGION=aws-us-west-2 [ARCHIL_GIT_VERSION=v0.1.0] npx tsx examples/git/quickstart.ts
//
// Needs git on PATH. Creates a repo named quickstart-<time>.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Archil } from "../../src/index.js";

const archil = new Archil(); // ARCHIL_API_KEY, ARCHIL_REGION

const install = await archil.git.enable({ version: process.env.ARCHIL_GIT_VERSION, onProgress: (line) => console.error(line) });
console.log(`archil-git ${install.version} ${install.changed ? "installed" : "already running"} at ${install.endpoint}`);

const repo = await archil.git.repos.create({ name: `quickstart-${Date.now()}` });
console.log(`created ${repo.name} (${repo.id}) on disk ${repo.diskId}`);

const { env } = await archil.git.tokens.credentials(repo, { scope: "write", ttlSeconds: 600 });
const dir = mkdtempSync(join(tmpdir(), "archil-git-"));
const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, ...env }, stdio: "inherit" });
run("init", "-q", "-b", "main");
writeFileSync(join(dir, "README.md"), "hello from archil-git\n");
run("add", "README.md");
run("-c", "user.name=Quickstart", "-c", "user.email=quickstart@example.com", "commit", "-q", "-m", "init");
run("push", "-q", repo.remoteUrl, "main");

const readme = await repo.blob("main", "README.md");
console.log(`README.md: ${new TextDecoder().decode(readme).trim()}`);
const { commits } = await repo.log({ ref: "main", limit: 1 });
console.log(`head: ${commits[0]?.oid} ${commits[0]?.subject}`);
