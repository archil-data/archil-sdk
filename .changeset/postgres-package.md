---
"@archildata/postgres": minor
---

Create [Postgres databases](https://docs.archil.com/apps/postgres) with `@archildata/postgres`. `createDatabase()` returns a database with a `connectionString` for any Postgres client, and `listDatabases()`, `getDatabase()` and `deleteDatabase()` manage the account's databases. The functions use the same API key and region as disk's top-level functions; for another `Archil` client, call `postgres(archil)` once and use its `create`, `list`, `get` and `delete`.
