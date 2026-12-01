# @archildata/core

The small shared layer under the Archil app SDKs (`@archildata/git`, and later others): API key and region resolution, the region table, and the `ArchilError` base class. You rarely need it directly; app packages re-export what you need.

```ts
import { ArchilError, controlPlaneUrl, resolveRegionalCredentials } from "@archildata/core";

const { apiKey, region } = resolveRegionalCredentials(); // options, then ARCHIL_API_KEY / ARCHIL_REGION
controlPlaneUrl(region); // https://control.green.us-west-2.aws.prod.archil.com
```

It has no dependencies and runs in Node, browsers and edge runtimes.
