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
namespaces that share the client's API key and region:

```ts
import { Archil } from "archil";

const archil = new Archil({ region: "aws-us-west-2" }); // key from ARCHIL_API_KEY
const disks = await archil.disks.list();                 // everything from disk
await archil.git.enable();                               // git hosting: @archildata/git
const repo = await archil.git.repos.create({ name: "my-app" });
```

If you only need disks and sandboxes, depend on `disk` directly; for git hosting alone,
`@archildata/git`. See [docs.archil.com](https://docs.archil.com) for documentation.
