"""Type-checking smoke file — exercised by mypy and pyright in CI, not by pytest.

Imports the public API the way the README does and calls the headline operations,
so a regression in the type stubs (e.g. a generated __init__.pyi re-declaring
models, or a list/Sequence variance change) fails CI instead of shipping broken
types to users. Runtime is never executed; only static analysis matters here.
"""

import asyncio
import io
from typing import Optional
import archil
from archil import (
    AgentToolset,
    Archil,
    ArchilS3Error,
    Branch,
    Delegation,
    FileSystem,
    Image,
    ImageBuildError,
    RegistryAuth,
    S3CompatibleMount,
    S3Mount,
    Sandbox,
    SandboxDirectoryEntry,
    SandboxEndpoint,
    SandboxFileStat,
    SandboxFileStream,
    SandboxPortToken,
    CreatedSandboxPortToken,
    SandboxPortTokenPage,
    SandboxEgressPolicy,
    SandboxEgressRule,
    SandboxEgressTransform,
    SandboxMount,
    SandboxMountSpec,
    SandboxNetwork,
    SandboxProcess,
    SandboxProcesses,
    SandboxProcessOutput,
    SandboxProcessResult,
    SandboxTerminal,
    SandboxTimeoutAction,
    TokenUser,
    Workspace,
)


def sync_usage() -> None:
    archil.configure(api_key="key-x", region="aws-us-east-1")
    result = archil.create_disk(name="d", mounts=[S3Mount(bucket_name="b")])
    disk = result.disk
    _id: str = disk.id

    client = Archil(api_key="key-x", region="aws-us-east-1")
    sandbox: Sandbox = client.sandboxes.create(
        name="trial",
        ports=[3000],
        vcpu_count=2,
        mem_size_mib=4096,
        idle_ttl_seconds=300,
        on_timeout="delete",
        base_image="docker:29.7.1-dind",
        network=SandboxNetwork(
            egress=SandboxEgressPolicy(
                default="deny",
                allow=[
                    "github.com",
                    "*.github.com",
                    SandboxEgressRule(
                        target="api.openai.com",
                        transform=SandboxEgressTransform(headers={"Authorization": "Bearer brokered-token"}),
                    ),
                ],
            )
        ),
    )
    _mounts: list[SandboxMount] = sandbox.mounts
    mounted: Sandbox = client.sandboxes.create(
        mounts=[
            SandboxMountSpec(disk="dsk-0123456789abcdef", path="/mnt/archil"),
            SandboxMountSpec(disk=disk, path="/mnt/models", subdirectory="llama", read_only=True),
        ],
        wait=False,
    )
    _mounts = mounted.mounts
    mounted = mounted.start(mounts=[SandboxMountSpec(disk="dsk-0123456789abcdef", path="/mnt/other")], wait=False)
    mounted = mounted.start(mounts=[], wait=False)
    _network: SandboxNetwork = sandbox.get_network()
    _exec: archil.ExecResult = disk.exec("nproc", base_image="python:3.12-slim", vcpu_count=4, mem_size_mib=8192)
    _exec = client.exec(
        disks={"data": disk},
        command="ls /mnt/archil/data",
        image_id="0" * 64,
        network=SandboxNetwork(egress=SandboxEgressPolicy(default="deny", allow=["pypi.org"])),
    )
    _network = sandbox.update_network(SandboxNetwork())
    desk = client.sandboxes.create(desktop=True)
    _desktop_token: str = desk.desktop.start().token
    _link: str = desk.desktop.share()
    _shot: bytes = desk.desktop.screenshot()
    _desktop_size: archil.DesktopSize = desk.desktop.size()
    desk.desktop.click(10, 20, button="right", double=True)
    desk.desktop.scroll("down", 2)
    _disk_page: archil.DiskPage = client.disks.list_page(limit=10)
    _ready: archil.Disk = disk.wait_until_ready(timeout=60)
    image: Image = client.images.build(
        source="ghcr.io/acme/app:v1", registry_auth=RegistryAuth(username="bot", password="secret"), timeout=600
    )
    image = client.images.get(image.image_id)
    image_sandbox: Sandbox = client.sandboxes.create(image_id=image.image_id)
    _digest: str = image_sandbox.image_digest
    try:
        client.images.build(source="ghcr.io/acme/missing:v1")
    except ImageBuildError as e:
        _reason: Optional[str] = e.reason
    _hostname: str = sandbox.expose_port(3000)
    _ports: list[SandboxEndpoint] = sandbox.list_ports()
    sandbox.unexpose_port(3000)
    port_token: CreatedSandboxPortToken = sandbox.create_port_token(3000, ttl="1h")
    _token_metadata: SandboxPortToken = sandbox.get_port_token(port_token.id)
    _tokens: list[SandboxPortToken] = sandbox.list_port_tokens()
    for page in sandbox.list_port_token_pages(page_size=10):
        _token_page: SandboxPortTokenPage = page
    sandbox.delete_port_token(port_token)
    module_sandbox: Sandbox = archil.create_sandbox(name="trial", idle_ttl_seconds=0, on_timeout="pause", ports=[3000])
    sandbox = sandbox.set_timeout(3600)
    sandbox = sandbox.set_timeout(idle_ttl_seconds=300)
    sandbox = sandbox.set_timeout(3600, idle_ttl_seconds=0)
    _idle_ttl: int = sandbox.idle_ttl_seconds
    _on_timeout: SandboxTimeoutAction = sandbox.on_timeout
    _module_sandboxes: list[Sandbox] = archil.list_sandboxes()
    module_sandbox = archil.get_sandbox(module_sandbox.id)
    sandbox_result: SandboxProcessResult = sandbox.exec("echo ready", cwd="/workspace")
    _sandbox_exit: Optional[int] = sandbox_result.exit_code
    sandbox.files.upload_file("local.txt", "/workspace/remote.txt", mode=0o640)
    sandbox.files.download_file("/workspace/remote.txt", "downloaded.txt")
    sandbox.files.mkdir("/workspace/nested")
    sandbox.files.write("/workspace/nested/a.txt", "hello", mode=0o600)
    sandbox.files.write("/workspace/nested/b.bin", io.BytesIO(b"streamed"))
    sandbox.files.write("/workspace/nested/c.bin", (b"a", b"b"))
    _stat: Optional[SandboxFileStat] = sandbox.files.stat("/workspace/nested/a.txt")
    _entries: Optional[list[SandboxDirectoryEntry]] = sandbox.files.list("/workspace/nested")
    _stream: Optional[SandboxFileStream] = sandbox.files.read("/workspace/nested/a.txt")
    if _stream is not None:
        with _stream:
            for _chunk in _stream:
                _chunk_bytes: bytes = _chunk
                _ = _chunk_bytes
        _drained: bytes = _stream.read()
        _ = _drained
    _txt: Optional[str] = sandbox.files.read_text("/workspace/nested/a.txt")
    _deleted: bool = sandbox.files.delete("/workspace/nested", recursive=True)
    _, _, _, _, _ = _stat, _entries, _stream, _txt, _deleted
    process: SandboxProcess = sandbox.run(
        "codex",
        cwd="/workspace",
        terminal=SandboxTerminal(cols=120, rows=40),
        on_output=consume_process_output,
        collect_output=False,
    )
    process.send_input(b"Review this repository\n")
    cursor: int = process.cursor
    process.disconnect()
    resumed = sandbox.attach(process.id, offset=cursor)
    resumed.kill()
    for output in sandbox.run("cat").output():
        _output_data: bytes = output.data
    legacy_processes: SandboxProcesses = sandbox.processes
    legacy_process: SandboxProcess = legacy_processes.start("cat", collect_output=False)
    legacy_process.disconnect()
    legacy_process = legacy_processes.connect(legacy_process.id, offset=legacy_process.cursor)
    legacy_process.kill()
    sandbox.stop().delete()
    created = client.disks.create(
        name="d2",
        mounts=[
            S3CompatibleMount(bucket_name="b", bucket_endpoint="http://e", access_key_id="ak", secret_access_key="sk")
        ],
    )
    d = client.disks.get(created.disk.id)
    d = d.wait_until_ready(timeout=60)
    d = d.refresh()
    if d.status == "available":  # DiskStatus literal — typos would be a type error
        pass
    user = d.add_user(TokenUser(nickname="ci"))
    d.remove_user("token", user.identifier or "")
    s3 = d.create_s3_credentials(ttl="1h", read_only=True)
    d.remove_s3_credentials(s3.s3_access_key_id or "")
    delegations: list[Delegation] = d.list_delegations()
    if delegations:
        d.revoke_delegation(delegations[0])
    branch: Branch = d.create_branch("work", "cp1", from_branch="base")
    _branch_fs: str = branch.filesystem_id
    branches: list[Branch] = d.list_branches()
    _ = branches
    _same: Branch = d.get_branch(branch.branch_name)
    put = d.put_object("k", b"x")
    _etag = put.etag
    share = d.share("reports/data.pdf", expires_in=604800)
    _url: str = share.url
    _expires: int = share.expires_in
    body: bytes = d.get_object("k")
    _ = body
    meta = d.head_object("k")
    if meta is not None:
        _size: int = meta.size
    listing = client.disks.get(created.disk.id).list_objects("prefix/")
    for obj in listing.objects:
        _k: str = obj.key
    try:
        d.get_object("missing")
    except ArchilS3Error as e:
        _status: int = e.status


async def async_usage() -> None:
    async with Archil(api_key="key-x", region="aws-us-east-1") as client:
        sandbox = await client.sandboxes.create.aio(name="trial", idle_ttl_seconds=300, on_timeout="delete", ports=[3000])
        image: Image = await client.images.build.aio(source="node:24-bookworm")
        image = await client.images.get.aio(image.image_id)
        _hostname: str = await sandbox.expose_port.aio(3000)
        _ports: list[SandboxEndpoint] = await sandbox.list_ports.aio()
        await sandbox.unexpose_port.aio(3000)
        port_token: CreatedSandboxPortToken = await sandbox.create_port_token.aio(3000, ttl="1h")
        _token_metadata: SandboxPortToken = await sandbox.get_port_token.aio(port_token.id)
        _tokens: list[SandboxPortToken] = await sandbox.list_port_tokens.aio()
        async for token_page in sandbox.list_port_token_pages.aio(page_size=10):
            _token_page: SandboxPortTokenPage = token_page
        await sandbox.delete_port_token.aio(port_token)
        sandbox = await sandbox.set_timeout.aio(3600)
        sandbox = await sandbox.set_timeout.aio(idle_ttl_seconds=300)
        sandbox = await sandbox.set_timeout.aio(3600, idle_ttl_seconds=0)
        _network: SandboxNetwork = await sandbox.get_network.aio()
        _exec: archil.ExecResult = await client.exec.aio(disks={"data": "dsk-1"}, command="true", vcpu_count=4)
        _network = await sandbox.update_network.aio(SandboxNetwork())
        result: SandboxProcessResult = await sandbox.exec.aio("echo ready")
        _sandbox_exit: Optional[int] = result.exit_code
        await sandbox.files.upload_file.aio("local.txt", "/workspace/remote.txt")
        await sandbox.files.download_file.aio("/workspace/remote.txt", "downloaded.txt")
        await sandbox.files.mkdir.aio("/workspace/nested")
        await sandbox.files.write.aio("/workspace/nested/a.txt", b"hello", mode=0o600)
        await sandbox.files.write.aio("/workspace/nested/b.bin", io.BytesIO(b"streamed"))
        _astat: Optional[SandboxFileStat] = await sandbox.files.stat.aio("/workspace/nested/a.txt")
        _aentries: Optional[list[SandboxDirectoryEntry]] = await sandbox.files.list.aio("/workspace/nested")
        _astream: Optional[SandboxFileStream] = await sandbox.files.read.aio("/workspace/nested/a.txt")
        if _astream is not None:
            async with _astream:
                async for _achunk in _astream:
                    _achunk_bytes: bytes = _achunk
                    _ = _achunk_bytes
            _adrained: bytes = await _astream.read.aio()
            _ = _adrained
        _atxt: Optional[str] = await sandbox.files.read_text.aio("/workspace/nested/a.txt")
        _adeleted: bool = await sandbox.files.delete.aio("/workspace/nested", recursive=True)
        _, _, _, _, _ = _astat, _aentries, _astream, _atxt, _adeleted
        await (await sandbox.stop.aio()).delete.aio()
        streamed: SandboxProcess = await client.exec.aio(stream=True, command="cat", cwd="/workspace")
        await streamed.kill.aio()
        disk = await client.disks.get.aio("dsk-1")
        disk_stream: SandboxProcess = await disk.exec.aio("cat", stream=True, env={"A": "1"})
        await disk_stream.kill.aio()
        by_id_stream: SandboxProcess = await client.disks.exec.aio("dsk-1", "cat", stream=True)
        await by_id_stream.kill.aio()
        workspace_stream: SandboxProcess = await client.workspace({"data": disk}).exec.aio("ls", stream=True)
        await workspace_stream.kill.aio()
        _by_id: archil.ExecResult = await client.disks.exec.aio("dsk-1", "nproc", vcpu_count=2)
        _ws_exec: archil.ExecResult = await client.workspace({"data": disk}).exec.aio("ls", base_image="python:3.12")
        process = await sandbox.run.aio("cat", cwd="/workspace")
        await process.close_stdin.aio()
        async for output in process.output.aio():
            _output_stream: archil.SandboxProcessStream = output.stream
        _process_result = await process.wait.aio()
        legacy_process: SandboxProcess = await sandbox.processes.start.aio("cat", collect_output=False)
        await legacy_process.disconnect.aio()
        legacy_process = await sandbox.processes.connect.aio(legacy_process.id, offset=legacy_process.cursor)
        await legacy_process.kill.aio()
        d = await client.disks.get.aio("dsk-1")
        await d.put_object.aio("k", b"y")
        data: bytes = await d.get_object.aio("k")
        _ = data
        share = await d.share.aio("reports/data.pdf")
        _url: str = share.url
        delegations: list[Delegation] = await d.list_delegations.aio()
        if delegations:
            await d.revoke_delegation.aio(delegations[0])
        abranch: Branch = await d.create_branch.aio("work", "cp1", idempotency_key="6ba7b810-9dad-11d1-80b4-00c04fd430c8")
        abranches: list[Branch] = await d.list_branches.aio()
        _ = abranches
        _again: Branch = await d.get_branch.aio(abranch.branch_name)
        async for page in d.list_objects_pages.aio("p/"):
            for obj in page.objects:
                _k: str = obj.key


def consume_process_output(output: SandboxProcessOutput) -> None:
    _stream: str = output.stream
    _data: bytes = output.data


def agent_tools_usage() -> None:
    client = Archil(api_key="key-x", region="aws-us-east-1")
    d = client.disks.get("dsk-1")

    # Single disk -> AgentToolset, then the per-framework adapters.
    toolset: AgentToolset = d.agent_tools()
    _bound = toolset.tools
    _oai = toolset.for_openai_agents()
    _lc = toolset.for_langchain()

    # A Disk is itself a FileSystem.
    fs: FileSystem = d

    # Multi-disk workspace, via the module-level helper and the client method.
    ws: Workspace = archil.workspace({"data": d})
    ws2: Workspace = client.workspace({"data": d, "logs": d})
    ws.add_disk("extra", d)
    _removed: bool = ws.remove_disk("extra")
    _names: list[str] = ws.disk_names()
    # A Workspace is a FileSystem and builds agent tools just like a Disk.
    fs2: FileSystem = ws
    _tools = (ws.agent_tools().for_langchain(), ws2.agent_tools().for_openai_agents())

    # FileSystem operations resolve on both (blocking form here). A single disk's
    # keys are disk-relative; a workspace's carry the disk name as first segment.
    _data: bytes = fs.get_object("reports/q1.csv")
    fs2.put_object("data/out.txt", "hello")
    listing = fs2.list_objects("data/", recursive=True)
    _first_key: str = listing.objects[0].key


def git_usage() -> None:
    from archil.git import ArchilGit, GitCredentials, MintedToken, Repo, verify_webhook

    client = Archil(api_key="key-x", region="aws-us-east-1", git_endpoint="https://git.example.com")
    git: ArchilGit = client.git
    repo: Repo = git.repos.create(name="demo")
    _disk: str = repo.disk_id
    for r in git.repos.list():
        _name: str = r.name
    minted: MintedToken = git.tokens.mint(repos=[repo, "repo_2"], scope="write", ttl_seconds=600)
    _token: str = minted.token
    creds: GitCredentials = git.tokens.credentials(repo, scope="read", ttl_seconds=60)
    _env: dict[str, str] = creds.env
    _readme: bytes = repo.blob("main", "README.md")
    _secret: str = git.webhook.set(url="https://example.com/hook")
    _repo_id: str = verify_webhook(b"{}", "t=1,v1=00", "whsec_x").data.repo_id
    from archil.git import CommitFile, CommitIdentity, CommitResult

    result: CommitResult = repo.commit(
        branch="main",
        message="Update",
        author=CommitIdentity(name="A", email="a@example.com"),
        files=[CommitFile(path="a.txt", content="hi"), {"path": "b.bin", "content": b"\x00"}, CommitFile(path="c", delete=True)],
        expected_head="0" * 40,
    )
    _parent: str | None = result.parent
    fork: Repo = repo.fork(name="demo-fork", ref="main")
    _fork_of: str | None = fork.fork_of
    git.repos.delete(repo.id, cascade=True)
    fork.delete()


async def git_async_usage() -> None:
    git = Archil(api_key="key-x", region="aws-us-east-1", git_endpoint="https://git.example.com").git
    repo = await git.repos.create.aio(name="demo")
    _sha: str = (await repo.log.aio(ref="main")).commits[0].oid
    fork = await repo.fork.aio(name="f")
    _commit: str = (await fork.commit.aio(branch="main", message="m", author={"name": "A", "email": "a@x"}, files=[])).commit
    await repo.delete.aio(cascade=True)
    async for r in git.repos.list.aio():
        _id: str = r.id


def _unused() -> None:
    asyncio.run(async_usage())
    sync_usage()
    agent_tools_usage()
    git_usage()
    asyncio.run(git_async_usage())
