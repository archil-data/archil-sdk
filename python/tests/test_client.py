import httpx
import pytest

from archil import Archil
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


def test_missing_api_key_raises(monkeypatch):
    monkeypatch.delenv("ARCHIL_API_KEY", raising=False)
    with pytest.raises(ValueError, match="API key"):
        Archil(region="aws-us-east-1")


def test_missing_region_raises(monkeypatch):
    monkeypatch.delenv("ARCHIL_REGION", raising=False)
    with pytest.raises(ValueError, match="region"):
        Archil(api_key="key-test")


def test_s3_request_without_base_url_raises():
    import asyncio

    from archil._http import _Transport

    transport = _Transport("http://cp.test", "key-test", None)
    with pytest.raises(ValueError, match="S3 base URL not configured"):
        asyncio.run(transport.s3_request("GET", "dsk-1", "k"))


def test_configure_closes_previous_instance(monkeypatch):
    import archil as archil_mod

    closed = {"count": 0}

    class FakeArchil:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def close(self):
            closed["count"] += 1

    monkeypatch.setattr(archil_mod, "Archil", FakeArchil)
    # Reset module state and restore it afterward so other tests are unaffected.
    monkeypatch.setattr(archil_mod, "_instance", None)
    monkeypatch.setattr(archil_mod, "_options", None)

    archil_mod.configure(api_key="k1", region="aws-us-east-1")
    archil_mod._client()  # materialize the first instance
    archil_mod.configure(api_key="k2", region="aws-us-east-1")  # must close the first
    assert closed["count"] == 1


def test_configure_takes_the_clients_options(monkeypatch):
    import archil as archil_mod

    class FakeArchil:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def close(self):
            pass

    monkeypatch.setattr(archil_mod, "Archil", FakeArchil)
    monkeypatch.setattr(archil_mod, "_instance", None)
    monkeypatch.setattr(archil_mod, "_options", None)

    archil_mod.configure(api_key="k", region="aws-us-east-1", timeout=None, max_throttle_wait=0, git_endpoint="https://git.test")
    kwargs = archil_mod._client().kwargs
    assert (kwargs["timeout"], kwargs["max_throttle_wait"], kwargs["git_endpoint"]) == (None, 0, "https://git.test")

    archil_mod.configure(api_key="k", region="aws-us-east-1")
    # Unset options keep the client's defaults.
    assert archil_mod._client().kwargs["timeout"] == 30.0


def test_client_lazy_init_is_thread_safe(monkeypatch):
    import threading
    import time

    import archil as archil_mod

    constructed = []

    class FakeArchil:
        def __init__(self, **kwargs):
            time.sleep(0.01)  # widen the race window
            constructed.append(self)

    monkeypatch.setattr(archil_mod, "Archil", FakeArchil)
    monkeypatch.setattr(archil_mod, "_instance", None)
    monkeypatch.setattr(archil_mod, "_options", {})

    barrier = threading.Barrier(8)
    results = []

    def worker():
        barrier.wait()
        results.append(archil_mod._client())

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    # Exactly one client constructed, and every thread got the same instance.
    assert len(constructed) == 1
    assert len({id(r) for r in results}) == 1


def test_sync_context_manager(router, archil):
    router.set(lambda req: ok_envelope(DISK_JSON))
    with archil as client:
        d = client.disks.get("dsk-1")
        assert d.id == "dsk-1"


def test_control_plane_request_sends_python_user_agent(router, archil):
    router.set(lambda req: ok_envelope([]))
    archil.disks.list()
    # Distinct from the JS SDK so the control plane can tell the clients apart,
    # and carries the package version.
    ua = router.requests[0].headers["user-agent"]
    assert ua.startswith("archil-python/")
    assert "httpx" not in ua  # our UA replaced httpx's default


@pytest.mark.asyncio
async def test_control_plane_clients_share_http2_pool_by_origin_and_api_key():
    from archil._http import _Transport

    first = _Transport("https://control.example.test/api", "key-shared", None)
    second = _Transport("https://control.example.test/other-path", "key-shared", None)
    different_credential = _Transport("https://control.example.test", "key-other", None)
    different_origin = _Transport("https://other-control.example.test", "key-shared", None)

    shared_client = first._cp_client()
    assert second._cp_client() is shared_client
    assert different_credential._cp_client() is not shared_client
    assert different_origin._cp_client() is not shared_client

    # Releasing one owner must not close a pool that another Archil instance is
    # still using; the final owner closes it.
    await first.aclose()
    assert not shared_client.is_closed
    await second.aclose()
    assert shared_client.is_closed

    await different_credential.aclose()
    await different_origin.aclose()


@pytest.mark.parametrize("api_key", ["key-abc123", "abc123"])
def test_control_plane_and_s3_send_bearer_api_key(api_key):
    seen: list[tuple[str, str]] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append((request.url.host, request.headers["authorization"]))
        if request.url.host == "cp.test":
            return ok_envelope(DISK_JSON)
        return httpx.Response(200, headers={"etag": '"ok"'})

    client = Archil(
        api_key=api_key,
        region="aws-us-east-1",
        base_url="http://cp.test",
        s3_base_url="http://s3.test",
        _http_transport=httpx.MockTransport(handle),
    )
    try:
        client.disks.get("dsk-1").put_object("hello.txt", b"hi")
    finally:
        client.close()

    assert seen == [("cp.test", f"Bearer {api_key}"), ("s3.test", f"Bearer {api_key}")]


def test_tls_ca_replaces_the_trusted_certificates_for_api_s3_and_exec_connections(monkeypatch):
    import asyncio
    import ssl

    import certifi

    import archil._archil as archil_module
    from archil import Archil

    with open(certifi.where()) as bundle:
        pem = bundle.read()
    first_certificate = pem[: pem.index("-----END CERTIFICATE-----") + len("-----END CERTIFICATE-----")]

    from archil._synchronizer import translate_in

    client = Archil(api_key="k", region="aws-us-east-1", base_url="https://cp.test", tls_ca=first_certificate)
    transport = translate_in(client)._transport
    context, key = transport._tls
    assert isinstance(context, ssl.SSLContext)
    # Only the given certificate is trusted, with verification on.
    assert len(context.get_ca_certs()) == 1
    assert context.verify_mode == ssl.CERT_REQUIRED and context.check_hostname

    async def clients():
        cp = transport._cp_client()
        s3 = transport._s3_client()
        return cp, s3

    cp, s3 = asyncio.run(clients())
    assert cp._transport._pool._ssl_context is context
    assert s3._transport._pool._ssl_context is context
    # A client trusting other certificates gets its own pooled connections.
    plain = Archil(api_key="k", region="aws-us-east-1", base_url="https://cp.test")
    assert transport._cp_pool_handle[1] != asyncio.run(_pool_key(plain))

    opened = {}

    async def open_socket(url, subprotocols, headers, ssl=None):
        opened["ssl"] = ssl
        raise ConnectionError("stop")

    monkeypatch.setattr(archil_module, "_open_exec_socket", open_socket)
    try:
        client.exec(command="true", stream=True)
    except Exception:
        pass
    assert opened["ssl"] is context


async def _pool_key(client):
    from archil._synchronizer import translate_in

    transport = translate_in(client)._transport
    transport._cp_client()
    return transport._cp_pool_handle[1]
