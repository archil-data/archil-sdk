# archil

The `archil` command-line tool for [Archil](https://archil.com) disks and sandboxes, and an
alias for [`disk`](https://www.npmjs.com/package/disk), the TypeScript SDK.

```bash
npx archil sandbox create my-desk --desktop
npx archil sandbox desktop my-desk
npx archil disk list
```

See the [`disk` README](https://www.npmjs.com/package/disk#cli) for the full CLI. As a
library, `archil` re-exports everything from `disk`, and its `Archil` client adds app
namespaces that share the client's API key, region and sandboxes:

```ts
import { Archil } from "archil";

const archil = new Archil({ region: "aws-us-west-2" }); // key from ARCHIL_API_KEY
const disks = await archil.disks.list();                 // everything from disk
await archil.git.enable();                               // git hosting in your account
const repo = await archil.git.repos.create({ name: "my-app" });
```

`archil.git` is git hosting where every repo is a disk in your own account: repos, scoped
tokens for `git`, push webhooks (`archil/webhooks`) and a read API. See the
[archil.git guide](https://github.com/archil-data/archil-sdk/tree/main/packages/git#readme)
and [examples/git](./examples/git). If you only need disks and sandboxes, you can depend on
`disk` directly. See [docs.archil.com](https://docs.archil.com) for documentation.
