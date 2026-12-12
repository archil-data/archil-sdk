"""What the SDK adds for disks with ACLs: a disk's ACL entries, and the ACL tags
of disk credentials, API keys and exec mounts."""

from archil import AclEntry, AclEntryInput, AwsStsUser, ExecMountSpec, S3User, TokenUser
from conftest import ok_envelope

DISK_JSON = {
    "id": "dsk-1",
    "name": "my-disk",
    "organization": "org-1",
    "status": "available",
    "provider": "aws",
    "region": "aws-us-east-1",
    "createdAt": "2026-01-01T00:00:00Z",
}
ENTRY_JSON = {"aclId": "k7_Nw4rQ6p2xYb3dT9sLmA", "path": "/reports", "tags": ["analytics"], "mode": "lr"}
ENTRY = AclEntry(acl_id="k7_Nw4rQ6p2xYb3dT9sLmA", path="/reports", tags=["analytics"], mode="lr")
EXEC_RESULT = {"exitCode": 0, "stdout": "", "stderr": "", "timing": {"totalMs": 1, "queueMs": 0, "executeMs": 1}}


def _disk(archil, router):
    router.set(lambda req: ok_envelope(DISK_JSON))
    return archil.disks.get("dsk-1")


def test_list_acl_entries(archil, router):
    d = _disk(archil, router)
    router.set(lambda req: ok_envelope({"entries": [ENTRY_JSON]}))
    assert d.list_acl_entries() == [ENTRY]
    assert (router.requests[-1].method, router.requests[-1].path) == ("GET", "/api/disks/dsk-1/acl")


def test_acl_entries_are_created_read_replaced_and_deleted_by_acl_id(archil, router):
    d = _disk(archil, router)
    router.set(lambda req: ok_envelope(ENTRY_JSON))

    assert d.create_acl_entry("/reports", "lr", tags=["analytics"]) == ENTRY
    assert d.get_acl_entry(ENTRY.acl_id) == ENTRY
    # An empty mode and no tags are both meaningful: nothing, for everyone.
    assert d.replace_acl_entry(ENTRY.acl_id, "/reports", "") == ENTRY
    d.delete_acl_entry(ENTRY.acl_id)

    by_id = f"/api/disks/dsk-1/acl/{ENTRY.acl_id}"
    assert [(r.method, r.path, r.json) for r in router.requests[-4:]] == [
        ("POST", "/api/disks/dsk-1/acl", {"path": "/reports", "tags": ["analytics"], "mode": "lr"}),
        ("GET", by_id, None),
        ("PUT", by_id, {"path": "/reports", "tags": [], "mode": ""}),
        ("DELETE", by_id, None),
    ]


def test_create_disk_with_an_initial_acl(archil, router):
    router.set(lambda req: ok_envelope({"diskId": "dsk-1"} if req.method == "POST" else DISK_JSON))
    archil.disks.create(name="shared", acl=[AclEntryInput("/", "lr"), AclEntryInput("/drop", "w", ["writer"])])
    created = next(r for r in router.requests if r.method == "POST")
    assert created.json == {
        "name": "shared",
        "acl": [{"path": "/", "tags": [], "mode": "lr"}, {"path": "/drop", "tags": ["writer"], "mode": "w"}],
    }


def test_disk_users_carry_acl_tags(archil, router):
    d = _disk(archil, router)
    arn = "arn:aws:iam::123456789012:role/app"
    router.set(lambda req: ok_envelope({"type": "awssts", "identifier": arn, "authTags": ["writer"]}))

    assert d.add_user(AwsStsUser(principal=arn, auth_tags=["reader"])).auth_tags == ["writer"]
    assert router.requests[-1].json == {"type": "awssts", "principal": arn, "authTags": ["reader"]}
    # Naming no tags is not the same as leaving them out, which takes the key's own.
    assert TokenUser(nickname="ci", auth_tags=[]).to_json() == {"type": "token", "nickname": "ci", "authTags": []}
    assert "authTags" not in TokenUser(nickname="ci").to_json()
    assert S3User(auth_tags=["reader"]).to_json() == {"type": "s3", "authTags": ["reader"]}

    updated = d.set_user_auth_tags("awssts", arn, ["writer"])
    req = router.requests[-1]
    assert updated.auth_tags == ["writer"]
    assert (req.method, req.path, req.query["identifier"]) == ("PATCH", "/api/disks/dsk-1/users/awssts", arn)
    assert req.json == {"authTags": ["writer"]}


def test_api_keys_carry_acl_tags(archil, router):
    router.set(lambda req: ok_envelope({"id": "t1", "name": "ci", "authTags": ["reader"]}))
    assert archil.tokens.create(name="ci", auth_tags=["reader"]).auth_tags == ["reader"]
    assert router.requests[-1].json == {"name": "ci", "authTags": ["reader"]}

    # An empty list clears the tags; it is not the same as leaving them alone.
    router.set(lambda req: ok_envelope({"id": "t1", "authTags": []}))
    assert archil.tokens.set_auth_tags("t1", []) == []
    req = router.requests[-1]
    assert (req.method, req.path, req.json) == ("PATCH", "/api/tokens/t1", {"authTags": []})


def test_exec_mounts_a_disk_with_the_acl_tags_it_is_given(archil, router):
    d = _disk(archil, router)
    router.set(lambda req: ok_envelope(EXEC_RESULT))

    d.exec("ls", auth_tags=["reader"])
    assert router.requests[-1].json == {"authTags": ["reader"], "command": "ls"}
    d.exec("ls")
    assert router.requests[-1].json == {"command": "ls"}

    archil.exec(
        disks={"shared": ExecMountSpec(disk="dsk-2", auth_tags=["reader"]), "scratch": ExecMountSpec(disk="dsk-3", auth_tags=[])},
        command="ls",
    )
    assert router.requests[-1].json["disks"] == {
        "shared": {"disk": "dsk-2", "readOnly": False, "conditional": False, "authTags": ["reader"]},
        "scratch": {"disk": "dsk-3", "readOnly": False, "conditional": False, "authTags": []},
    }
