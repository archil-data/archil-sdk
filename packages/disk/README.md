# disk

The TypeScript SDK for [Archil](https://archil.com) disks and sandboxes. Create
disks, read and write their files, run commands against them, and start persistent
sandboxes, from scripts, servers, CI, or a terminal.

Full documentation is at [docs.archil.com](https://docs.archil.com/sdks/typescript).

## Install

```bash
npm install disk
```

`disk` runs on Node.js 22.19 or later, Bun, and in browsers.

## Credentials

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` (for example `aws-us-east-1`), or pass them to
`configure`:

```ts
import * as archil from "disk";

archil.configure({ apiKey: process.env.ARCHIL_API_KEY, region: "aws-us-east-1" });
```

To work with several accounts or regions in one process, create clients with
`new Archil({ apiKey, region })`.

## Quickstart

```ts
import * as archil from "disk";

// Create a disk, or open an existing one with archil.getDisk("dsk-...")
const { disk } = await archil.createDisk({ name: "my-disk" });

// Read and write files through the object API
await disk.putObject("notes/hello.txt", "hello from disk");
const text = new TextDecoder().decode(await disk.getObject("notes/hello.txt"));

// Run a command with the disk mounted at /mnt/archil
const proc = await disk.exec("cat notes/hello.txt && ls -la", { stream: true });
for await (const { data } of proc.output) process.stdout.write(data);
const { exitCode } = await proc.wait();

// Start a persistent sandbox and run a command in it
const sandbox = await archil.createSandbox({ name: "dev" });
const run = await sandbox.exec("uname -a");
console.log(run.stdout);
await sandbox.delete();
```

## Git hosting

`archil.git` is git hosting where every repo is a disk in your own account: repos, commits
without git, instant forks, scoped tokens for `git`, push webhooks (`disk/webhooks`) and a
read API. It is a preview. Enable it in the [Archil console](https://console.archil.com)
(Git hosting) and pass the endpoint it shows:

```ts
import { Archil } from "disk";

const archil = new Archil({ region: "aws-us-west-2", git: { endpoint: process.env.ARCHIL_GIT_URL } });
const repo = await archil.git.repos.create({ name: "my-app" });
```

See the [archil.git guide](https://github.com/archil-data/archil-sdk/tree/main/packages/git#readme)
and [examples/git](./examples/git).

## CLI

The `archil`, `disk`, and `sandbox` commands from npm are deprecated and will be removed in
the next major version. Use the [Archil client](https://docs.archil.com/reference/archil-cli)
instead, which you install with `curl https://archil.com/install | sh`. The SDK isn't
deprecated.

Until then, `npx archil` still works:

```bash
npx archil login                       # sign in through your browser
npx archil disk list
npx archil sandbox create dev
npx archil sandbox ssh dev
npx archil sandbox forward dev 3000    # http://localhost:3000, privately
```

See the [CLI reference](https://docs.archil.com/reference/archil-npm-cli) for every
command.

## Documentation

- [SDK overview](https://docs.archil.com/sdks/overview): packages, credentials, and regions
- [TypeScript SDK](https://docs.archil.com/sdks/typescript): clients, errors, and Node.js options
- [Disks and data sources](https://docs.archil.com/data-sources/s3-object-storage): create disks backed by S3, GCS, R2, and more
- [Serverless execution](https://docs.archil.com/compute/serverless-execution): run commands against one or more disks
- [Search files](https://docs.archil.com/compute/search-files): grep a disk on the server
- [Sandboxes](https://docs.archil.com/compute/sandboxes/introduction): persistent microVMs, processes, ports, and files
- [Sandbox images](https://docs.archil.com/compute/sandboxes/images), [firewall](https://docs.archil.com/compute/sandboxes/firewall), [desktops](https://docs.archil.com/compute/sandboxes/desktops), and [SSH and port forwarding](https://docs.archil.com/compute/sandboxes/ssh-and-ports)
- [Branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints) and [sharing disks](https://docs.archil.com/concepts/sharing-disks)
- [Integrations](https://docs.archil.com/integrations/ai-sdk): tools for AI SDK, Mastra, LangChain, and eve

## Support

Questions, feature requests, or issues? Reach us at **support@archil.com**.
