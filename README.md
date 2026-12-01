# archil-sdk

This repository contains SDKs for using Archil. It currently contains:

- [`disk`](./packages/disk/README.md) - A client for using Archil disks and sandboxes, with `archil.git` (git hosting in your own account).
- [`archil`](./packages/archil/README.md) - npm alias for `disk`, for anyone who runs `npm install archil`.
- [`@archildata/git`](./packages/git/README.md) - The implementation of `archil.git`, and its guide. Install `disk`, not this.
- [`@archildata/core`](./packages/core/README.md) - Credentials and errors shared by `disk` and `@archildata/git`.
- [`@archildata/sqlite`](./packages/sqlite/README.md) - Run serverless SQLite databases on Archil disks.
- [`archil` (PyPI)](./python/README.md) - Pure-Python SDK for disks, serverless execution, object access, workspaces, and agent tools.
