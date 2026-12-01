# @archildata/just-bash

A [just-bash](https://www.npmjs.com/package/just-bash) filesystem backed by an
[Archil](https://archil.com) disk, so bash commands in Node.js read and write the disk.

For new projects, use serverless execution instead: `disk.exec()` from
[`disk`](https://www.npmjs.com/package/disk) runs commands in an Archil-managed container
with the disk mounted.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/just-bash).

## Install

```sh
npm install @archildata/just-bash @archildata/native just-bash
```

It runs on Linux (glibc, x64 and arm64) and macOS (arm64).

## Usage

```ts
import { ArchilClient } from "@archildata/native";
import { ArchilFs, createArchilCommand } from "@archildata/just-bash";
import { Bash } from "just-bash";

const client = await ArchilClient.connect({
  region: "aws-us-east-1",
  diskName: "myaccount/my-disk",
  authToken: process.env.ARCHIL_DISK_TOKEN!,
});

const fs = await ArchilFs.create(client);
const bash = new Bash({ fs, customCommands: [createArchilCommand(client, fs)] });

const result = await bash.exec("ls -la /");
console.log(result.stdout);
```

To open an interactive shell on a disk, run the `archil-shell` command:

```sh
ARCHIL_DISK_TOKEN=... npx @archildata/just-bash aws-us-east-1 myaccount/my-disk
```
