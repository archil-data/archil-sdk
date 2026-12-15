# archil.git

Use `archil.git` through the [disk](https://www.npmjs.com/package/disk) package.
Each private repository is a Git app instance in the client's region. Its instance
ID is the repo ID. Git hosting is in preview.

## Create a repository

Set `ARCHIL_API_KEY` and `ARCHIL_REGION`, then run the following with `disk` installed.

```ts
import { Archil } from "disk";

const archil = new Archil();
const repo = await archil.git.repos.create({ name: "my-app" });
const root = await repo.commit({
  branch: "main",
  expectedHead: "0".repeat(40),
  message: "Initial commit",
  author: { name: "Agent", email: "agent@example.com" },
  files: [{ path: "README.md", content: "Hello\n" }],
});
console.log(repo.id, await repo.tree(root.commit));
```

## Clone with a token

Pass the environment to Git so the token stays out of the clone URL and local configuration.
Use `write` for pushes. Each token works with one repository for up to 24 hours.

```ts
import { execFileSync } from "node:child_process";

const { env } = await archil.git.tokens.credentials(repo, { scope: "read", ttlSeconds: 600 });
execFileSync("git", ["clone", repo.remoteUrl, "my-app"], { env: { ...process.env, ...env } });
```

See the [Git SDK reference](https://docs.archil.com/git/sdk) for repository operations,
permissions and how to move existing repositories.
