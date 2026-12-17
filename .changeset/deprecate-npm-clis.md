---
"disk": minor
"archil": minor
---

Deprecate the `archil`, `disk`, and `sandbox` CLIs installed from npm. They still work, but print a warning to stderr, and will be removed in the next major version. Use the [Archil client](https://docs.archil.com/reference/archil-cli) instead: `curl https://archil.com/install | sh`. The SDK isn't deprecated.
