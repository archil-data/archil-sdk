# @archildata/core

The small shared layer under `disk` and `@archildata/git`: API key resolution and the `ArchilError` base class, which `disk` exports as its own. You rarely need it directly.

```ts
import { ArchilError, resolveCredentials } from "@archildata/core";

const { apiKey } = resolveCredentials(); // options, then ARCHIL_API_KEY / ARCHIL_REGION
```

It has no dependencies and runs in Node, browsers and edge runtimes.
