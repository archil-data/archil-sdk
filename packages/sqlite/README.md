# @archildata/sqlite

Serverless SQLite databases on [Archil](https://archil.com) disks. Each query runs where
the database file lives, through Archil's serverless execution.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/sqlite).

## Install

```sh
npm install disk @archildata/sqlite
```

Queries run through `disk`'s default client, so set `ARCHIL_API_KEY` and `ARCHIL_REGION`,
or call `configure` from `disk` first.

## Usage

```ts
import * as archil from "disk";
import { createDatabase, getDatabase } from "@archildata/sqlite";

const disk = await archil.getDisk(process.env.ARCHIL_DISK_ID!);
const db = await createDatabase(disk, "apps/app-1/main.sqlite");

await db.write`CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT)`.run();

const name = "archil";
const user = await db.write<{ id: number; name: string }>`
  INSERT INTO users(name) VALUES (${name}) RETURNING id, name
`.get();
const users = await db.read`SELECT * FROM users`.all();

// Open a database that already exists
const existing = await getDatabase(disk, "apps/app-1/main.sqlite");
```

A database is a file path on the disk. `createDatabase` creates the file and its parent
directories, and `getDatabase` opens a file that already exists.

Use `read` for queries and `write` for statements that change data, including ones with
`RETURNING`. Each query ends with `get()` for one row, `all()` for every row, or `run()` for
the write result (`changes` and `lastInsertRowid`). `db.transaction([...])` runs several
queries in one transaction.
