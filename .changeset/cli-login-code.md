---
"disk": minor
---

`archil login` now works when the browser is on a different computer, such as over SSH or inside a sandbox or container. Open the printed link in a browser anywhere and approve. If the page can't reach the terminal, it shows a sign-in code: paste it into the waiting `archil login` and press Enter. The code is encrypted to a key that exists only in that `archil login` process, so no other process can use it.

- On the same computer, sign-in still finishes on its own.
- `archil login` doesn't try to open a browser over SSH or on Linux without a display. It prints the link instead.
- Ctrl-C cancels while it waits. If a pasted code is incomplete or belongs to another sign-in, the command says so and lets you paste it again.
- A sign-in that names an API endpoint other than an Archil region, or the `--base-url` you passed to `archil login`, is refused and nothing is saved.
- Sign-in still works with console versions that don't show a code.
