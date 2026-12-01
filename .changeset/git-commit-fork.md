---
"archil": minor
"@archildata/python": minor
---

`archil.git` adds commits without git and instant forks (archil-git v0.1.3, the new default). `repo.commit({ branch, message, author, files, expectedHead? })` (Python: `repo.commit(branch=..., ...)`) commits a list of file changes, with strings sent as UTF-8 and bytes as base64, and maps the contract's errors: `head_mismatch` carries `currentHead` (`current_head`), plus `path_conflict`, `path_not_found`, `branch_not_found` and `base_ref_not_found`. `repo.fork({ name, ref? })` returns a new `Repo` on a copy-on-write branch of the source's disk, with `forkOf` (`fork_of`). `delete({ cascade: true })` (`delete(cascade=True)`) deletes a repo together with its forks; without it, deleting a repo that has live forks fails with 409 `has_forks` and lists them in `forks`.
