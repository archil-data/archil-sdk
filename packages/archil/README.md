# archil

The `archil` command-line tool for [Archil](https://archil.com) disks and sandboxes, and an
alias for [`disk`](https://www.npmjs.com/package/disk), the TypeScript SDK.

The npm version of the CLI is deprecated and will be removed in the next major version. Use
the [Archil client](https://docs.archil.com/reference/archil-cli) instead, which you install
with `curl https://archil.com/install | sh`. Both are called `archil`; if you have both, the
one that comes first on your `PATH` runs.

Until then, the npm version still works:

```bash
npx archil login
npx archil sandbox create dev
npx archil sandbox ssh dev
npx archil disk list
```

See the [CLI reference](https://docs.archil.com/reference/archil-npm-cli) for every
command. As a library, `archil` re-exports `disk`: `import { Archil } from "archil"` is the
same as `import { Archil } from "disk"`. Depend on `disk` in new projects; its
[documentation](https://docs.archil.com/sdks/typescript) covers both.
