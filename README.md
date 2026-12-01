# archil-sdk

This repository contains SDKs for using Archil. It currently contains:

- [`disk`](./packages/disk/README.md) - A client for using Archil disks.
- [`archil`](./packages/archil/README.md) - The `archil` CLI, and the umbrella client: everything from `disk` plus app namespaces such as `archil.git`.
- [`@archildata/git`](./packages/git/README.md) - The implementation of `archil.git` (git hosting in your own account), and its guide. Install `archil`, not this.
- [`@archildata/core`](./packages/core/README.md) - Credentials, regions and errors shared by the app SDKs.
- [`@archildata/sqlite`](./packages/sqlite/README.md) - Run serverless SQLite databases on Archil disks.
- [`archil` (PyPI)](./python/README.md) - Pure-Python SDK for disks, serverless execution, object access, workspaces, and agent tools.
