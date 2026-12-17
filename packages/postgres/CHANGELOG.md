# @archildata/postgres

## 0.1.1

### Patch Changes

- Updated dependencies [c148d4a]
  - disk@1.22.0

## 0.1.0

### Minor Changes

- a63adbb: Create [Postgres databases](https://docs.archil.com/apps/postgres) with `@archildata/postgres`. `createDatabase()` returns a database with a `connectionString` for any Postgres client, and `listDatabases()`, `getDatabase()` and `deleteDatabase()` manage the account's databases. The functions use the same API key and region as disk's top-level functions; for another `Archil` client, call `postgres(archil)` once and use its `create`, `list`, `get` and `delete`.

### Patch Changes

- Updated dependencies [a63adbb]
  - disk@1.21.1
