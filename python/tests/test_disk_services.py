import httpx
import pytest

from archil import ArchilApiError
from conftest import error_envelope, ok_envelope

SERVICE = {
    "service_id": "svc-1",
    "owner": {"kind": "disk", "id": "dsk-1"},
    "name": "files",
    "hostname": "files.example.test",
    "status": "stopped",
    "mounts": [{"disk_id": "dsk-1", "path": "/srv"}],
    "port": 8080,
    "auth_mode": "token",
    "stop_timeout_seconds": 15,
    "created_at": "2026-01-01T00:00:00Z",
    "updated_at": "2026-01-01T00:00:00Z",
}


@pytest.fixture
def disk(archil, router):
    router.set(
        lambda req: ok_envelope(
            {
                "id": "dsk-1",
                "name": "my-disk",
                "organization": "org-1",
                "status": "available",
                "provider": "aws",
                "region": "aws-us-east-1",
                "createdAt": SERVICE["created_at"],
            }
        )
    )
    return archil.disks.get("dsk-1")


async def test_install_preset_directly_and_patch_one_param(disk, router):
    router.set(lambda req: ok_envelope({**SERVICE, "template": "fileserver"}))
    installed = await disk.services.install.aio("files", template="fileserver", params={"auth_mode": "token"}, wait=True)
    await disk.services.update.aio(installed.id, params={"browse": False})
    router.set(lambda req: httpx.Response(204))
    await disk.services.delete.aio(installed.id)
    install, update, delete = router.requests[-3:]
    assert install.raw_path == "/api/disks/dsk-1/services?wait=true"
    assert install.json == {"name": "files", "template": "fileserver", "params": {"auth_mode": "token"}}
    assert (update.method, update.path) == ("PATCH", "/api/disks/dsk-1/services/svc-1")
    assert update.json == {"params": {"browse": False}}
    assert (delete.method, delete.path) == ("DELETE", update.path)


def test_only_custom_services_expose_launch_settings(disk, router):
    custom = {**SERVICE, "base_image": "example", "command": ["serve"], "args": ["/srv"]}
    preset = {**custom, "template": "fileserver"}
    router.set(lambda req: ok_envelope(preset))
    handle = disk.services.file_server("files")
    updated = handle.update(browse=False)
    router.set(lambda req: ok_envelope({"services": [preset, custom]}))
    listed, web = disk.services.list()
    for snapshot in (handle.data, updated.data, listed):
        assert snapshot.hostname == SERVICE["hostname"]
        assert snapshot.base_image is snapshot.command is snapshot.args is None
        assert snapshot.mounts is snapshot.stop_timeout_seconds is None
    assert web.base_image == "example"
    assert web.command == ["serve"]
    assert web.mounts[0]["path"] == "/srv"


def test_custom_mount_and_clear_runtime_overrides(disk, router):
    router.set(lambda req: ok_envelope(SERVICE))
    mount = {"path": "/srv", "subdirectory": "site", "read_only": True}
    installed = disk.services.install("files", base_image="nginx", port=80, auth_mode="token", mounts=[mount])
    assert router.requests[-1].json == {
        "name": "files",
        "base_image": "nginx",
        "port": 80,
        "auth_mode": "token",
        "mounts": [mount],
    }
    disk.services.update(installed.id, env={}, args=[], working_dir="")
    assert router.requests[-1].json == {"env": {}, "args": [], "working_dir": ""}


def test_generated_password_only_on_creating_response(disk, router):
    router.set(lambda req: ok_envelope({**SERVICE, "secrets": {"password": "generated"}}))
    installed = disk.services.install("db", template="postgres")
    assert installed.secrets["password"] == "generated"
    assert "generated" not in repr(installed)
    router.set(lambda req: ok_envelope(SERVICE))
    assert disk.services.get(installed.id).secrets is None
    router.set(lambda req: ok_envelope({"services": [SERVICE]}))
    assert disk.services.list()[0].secrets is None


async def test_timed_token_and_revocation(disk, router):
    token = {
        "id": "t/1",
        "service_id": "svc-1",
        "created_at": SERVICE["created_at"],
        "expires_at": "2026-01-01T01:00:00Z",
    }
    router.set(lambda req: ok_envelope({**token, "hostname": SERVICE["hostname"], "token": "one-time"}))
    created = await disk.services.create_token.aio("svc-1", ttl="1h")
    assert created.token == "one-time"
    assert "one-time" not in repr(created)
    assert router.requests[-1].json == {"ttl": "1h"}
    router.set(lambda req: ok_envelope({"tokens": [token]}))
    (listed,) = await disk.services.list_tokens.aio("svc-1")
    assert not hasattr(listed, "token")
    assert (listed.expires_at - created.created_at).total_seconds() == 3600
    router.set(lambda req: httpx.Response(204))
    await disk.services.delete_token.aio(listed.service_id, listed.id)
    assert router.requests[-1].raw_path == "/api/disks/dsk-1/services/svc-1/tokens/t%2F1"


@pytest.mark.parametrize("field", ["token", "id"])
def test_reject_incomplete_token_without_replaying_creation(disk, router, field):
    data = {
        "id": "t-1",
        "token": "one-time",
        "service_id": "svc-1",
        "created_at": SERVICE["created_at"],
        "hostname": SERVICE["hostname"],
    }
    del data[field]
    router.set(lambda req: ok_envelope(data))
    with pytest.raises(RuntimeError, match="Server did not return a disk service token and ID"):
        disk.services.create_token("svc-1")
    assert sum(req.method == "POST" for req in router.requests) == 1


def test_retry_reads_but_do_not_replay_writes_after_503(disk, router):
    responses = iter([error_envelope(503, "busy"), ok_envelope({"services": None})])
    router.set(lambda req: next(responses))
    assert disk.services.list() == []
    router.set(lambda req: error_envelope(503, "busy"))
    with pytest.raises(ArchilApiError, match="busy"):
        disk.services.install("db", template="postgres")
    with pytest.raises(ArchilApiError, match="busy"):
        disk.services.update("svc-1", params={})
    with pytest.raises(ArchilApiError, match="busy"):
        disk.services.create_token("svc-1")
    assert [r.method for r in router.requests[1:]] == ["GET", "GET", "POST", "PATCH", "POST"]


async def test_template_handle_keeps_its_disk_and_service(disk, router):
    files = {**SERVICE, "template": "fileserver", "params": {"auth_mode": "token", "browse": True}}
    router.set(lambda req: ok_envelope(files))
    installed = await disk.services.file_server.aio("files", auth_mode="token", directory="site", wait=True)
    assert router.requests[-1].json == {
        "name": "files",
        "template": "fileserver",
        "params": {"auth_mode": "token", "directory": "site"},
    }
    assert router.requests[-1].query == {"wait": "true"}
    router.set(lambda req: ok_envelope({**files, "params": {"browse": False}}))
    changed = await installed.update.aio(browse=False)
    assert installed.params["browse"] is True
    assert changed.params["browse"] is False
    assert router.requests[-1].json == {"params": {"browse": False}}
    token = {"id": "t-1", "service_id": files["service_id"], "created_at": files["created_at"]}
    router.set(lambda req: ok_envelope({**token, "hostname": files["hostname"], "token": "one-time"}))
    access = await changed.create_token.aio(ttl="1h")
    assert router.requests[-1].json == {"ttl": "1h"}
    router.set(lambda req: ok_envelope({"tokens": [token]}))
    assert (await changed.list_tokens.aio())[0].id == access.id
    router.set(lambda req: httpx.Response(204))
    await changed.delete_token.aio(access.id)
    await changed.delete.aio()
    root = "/api/disks/dsk-1/services/svc-1"
    assert [(r.method, r.path) for r in router.requests[-5:]] == [
        ("PATCH", root),
        ("POST", root + "/tokens"),
        ("GET", root + "/tokens"),
        ("DELETE", root + "/tokens/t-1"),
        ("DELETE", root),
    ]


def test_template_secrets_only_on_creating_response(disk, router):
    db = {**SERVICE, "template": "postgres", "params": {"database": "app"}}
    router.set(lambda req: ok_envelope({**db, "secrets": {"password": "generated"}}))
    installed = disk.services.postgres("db", database="app", data_directory="db")
    assert installed.hostname == db["hostname"]
    assert router.requests[-1].json == {
        "name": "db",
        "template": "postgres",
        "params": {"database": "app", "data_directory": "db"},
    }
    router.set(lambda req: ok_envelope(db))
    changed = installed.update(database="orders")
    assert router.requests[-1].json == {"params": {"database": "orders"}}
    router.set(lambda req: ok_envelope({**db, "secrets": {"password": "replacement"}}))
    rotated = changed.update(password="")
    assert router.requests[-1].json == {"params": {"password": ""}}
    assert installed.secrets.password == "generated"
    assert changed.secrets.password is None
    assert rotated.secrets.password == "replacement"
    assert "generated" not in repr(installed)
    assert "replacement" not in repr(rotated.secrets)
