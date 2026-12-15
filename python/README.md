# archil

The Python SDK for [Archil](https://archil.com) disks and sandboxes. Create disks, read and
write their files, run commands against them, and start persistent sandboxes, from
scripts, services, CI, or notebooks.

Every method runs synchronously, and `.aio(...)` runs it asynchronously:
`disk.put_object(...)` blocks, and `await disk.put_object.aio(...)` doesn't.

Full documentation is at [docs.archil.com](https://docs.archil.com/sdks/python).

## Install

```bash
pip install archil
```

`archil` runs on Python 3.10 or later. Install `archil[openai-agents]` or
`archil[langchain]` to use the agent tools with those frameworks.

## Credentials

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` (for example `aws-us-east-1`), or pass them to
`configure`:

```python
import archil

archil.configure(api_key="key-...", region="aws-us-east-1")
```

To work with several accounts or regions in one process, create clients with
`archil.Archil(api_key=..., region=...)`.

## Quickstart

```python
import sys

import archil

# Create a disk, or open an existing one with archil.get_disk("dsk-...")
disk = archil.create_disk(name="my-disk").disk

# Read and write files through the object API
disk.put_object("notes/hello.txt", "hello from python")
text = disk.get_object("notes/hello.txt").decode()

# Run a command with the disk mounted at /mnt/archil
proc = disk.exec("cat notes/hello.txt && ls -la", stream=True)
for chunk in proc.output():
    sys.stdout.buffer.write(chunk.data)
exit_code = proc.wait().exit_code

# Start a persistent sandbox and run a command in it
sandbox = archil.create_sandbox(name="dev")
print(sandbox.exec("uname -a").stdout)
sandbox.delete()
```

## Git hosting

Every private repo is a Git app instance in the client's region. Set
`ARCHIL_API_KEY` and `ARCHIL_REGION` to create a repo, commit a file, and clone
it with a short-lived token.

```python
import os
import subprocess

from archil import Archil

with Archil() as archil:
    repo = archil.git.repos.create(name="my-app")
    root = repo.commit(
        branch="main",
        expected_head="0" * 40,
        message="Initial commit",
        author={"name": "Agent", "email": "agent@example.com"},
        files=[{"path": "README.md", "content": "Hello\n"}],
    )
    print(repo.id, repo.tree(root.commit))
    creds = archil.git.tokens.credentials(repo, scope="read", ttl_seconds=600)
    subprocess.run(["git", "clone", repo.remote_url, "my-app"], env={**os.environ, **creds.env}, check=True)
```

Use `await archil.git.repos.get.aio(repo.id)` to open the repo asynchronously.
See the [Git SDK reference](https://docs.archil.com/git/sdk) for permissions,
supported operations and how to move existing repositories.

## Agent tools

`disk.agent_tools()` gives an agent a filesystem toolset over a disk:

```python
from agents import Agent

agent = Agent(name="analyst", tools=archil.get_disk("dsk-...").agent_tools().for_openai_agents())
```

Use `.for_langchain()` for LangChain.

## Documentation

- [SDK overview](https://docs.archil.com/sdks/overview): packages, credentials, and regions
- [Python SDK](https://docs.archil.com/sdks/python): clients, async, and errors
- [Disks and data sources](https://docs.archil.com/data-sources/s3-object-storage): create disks backed by S3, GCS, R2, and more
- [Serverless execution](https://docs.archil.com/compute/serverless-execution): run commands against one or more disks
- [Search files](https://docs.archil.com/compute/search-files): grep a disk on the server
- [Sandboxes](https://docs.archil.com/compute/sandboxes/introduction): persistent microVMs, processes, ports, and files
- [Sandbox images](https://docs.archil.com/compute/sandboxes/images) and [firewall](https://docs.archil.com/compute/sandboxes/firewall)
- [Branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints) and [sharing disks](https://docs.archil.com/concepts/sharing-disks)

## Support

Questions, feature requests, or issues? Reach us at **support@archil.com**.
