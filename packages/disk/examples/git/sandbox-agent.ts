// Give an agent sandbox a repo: clone it with a short-lived write token passed in the environment, so
// the token never lands in .git/config, then push the agent's work back.
//
// In your code, import from "disk".
//
//   ARCHIL_API_KEY=key-... ARCHIL_REGION=aws-us-west-2 ARCHIL_GIT_URL=https://... REPO_ID=repo_... npx tsx examples/git/sandbox-agent.ts
import { Archil } from "../../src/index.js";

const repoId = process.env.REPO_ID;
if (!repoId) throw new Error("set REPO_ID");

const archil = new Archil();
const repo = await archil.git.repos.get(repoId);
const { env } = await archil.git.tokens.credentials(repo, { scope: "write", ttlSeconds: 15 * 60 });

const sandbox = await archil.sandboxes.create({ baseImage: "alpine/git" });
try {
  const result = await sandbox.exec(
    [
      `git clone -q ${repo.remoteUrl} /work`,
      "cd /work",
      "date > agent-was-here.txt",
      "git add -A",
      "git -c user.name=agent -c user.email=agent@example.com commit -qm 'agent run'",
      `git push -q origin HEAD:${repo.defaultBranch}`,
    ].join(" && "),
    { env },
  );
  console.log(`exit ${result.exitCode}`, result.stderr);
} finally {
  await sandbox.stop();
  await sandbox.delete();
}
