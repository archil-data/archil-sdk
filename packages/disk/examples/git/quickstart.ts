// archil.git end to end against a real account: create a repo, push with a scoped token, read a file
// back. Enable git hosting in the Archil console first and copy its endpoint. In your code, import from
// "disk".
//
//   ARCHIL_API_KEY=key-... ARCHIL_REGION=aws-us-west-2 ARCHIL_GIT_URL=https://... npx tsx examples/git/quickstart.ts
//
// Needs git on PATH. Creates a repo named quickstart-<time>.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Archil } from "../../src/index.js";

const archil = new Archil(); // ARCHIL_API_KEY, ARCHIL_REGION, ARCHIL_GIT_URL

const repo = await archil.git.repos.create({ name: `quickstart-${Date.now()}` });
console.log(`created ${repo.name} (${repo.id}) on disk ${repo.diskId}`);

const { env } = await archil.git.tokens.credentials(repo, { scope: "write", ttlSeconds: 600 });
const dir = mkdtempSync(join(tmpdir(), "archil-git-quickstart-"));
const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, ...env }, stdio: "inherit" });
run("init", "-q", "-b", "main");
writeFileSync(join(dir, "README.md"), "hello from archil.git\n");
run("add", "README.md");
run("-c", "user.name=Quickstart", "-c", "user.email=quickstart@example.com", "commit", "-q", "-m", "init");
run("push", "-q", repo.remoteUrl, "main");

const readme = await repo.blob("main", "README.md");
console.log(`README.md: ${new TextDecoder().decode(readme).trim()}`);
const { commits } = await repo.log({ ref: "main", limit: 1 });
console.log(`head: ${commits[0]?.oid} ${commits[0]?.subject}`);
