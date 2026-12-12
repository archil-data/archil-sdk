import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { Archil, ArchilApiError } from "../src/index.js";
import { json, startOrigin } from "./helpers/origin.js";

const execResult = {
  success: true,
  data: {
    exitCode: 0,
    stdout: "",
    stderr: "",
    timing: { totalMs: 0, queueMs: 0, executeMs: 0 },
  },
};

test("exec forwards multi-disk mount options", async () => {
  const control = await startOrigin((request) => {
    if (request.url.pathname === "/api/exec") return json(execResult);
    return json({ success: false, error: `unexpected request: ${request.method} ${request.url}` }, 500);
  });

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    await archil.exec({
      command: "npm test",
      disks: {
        data: {
          disk: "dsk-1",
          checkoutPaths: ["src", "tmp/cache"],
          queueMs: 250,
          conditional: true,
        },
        shared: { disk: "dsk-2", authTags: ["reader"] },
        scratch: { disk: "dsk-3", authTags: [] },
      },
    });

    const exec = control.requests.find((request) => request.url.pathname === "/api/exec");
    assert.ok(exec, "expected a POST /api/exec request");
    assert.deepEqual(JSON.parse(exec.body), {
      command: "npm test",
      disks: {
        data: {
          disk: "dsk-1",
          readOnly: false,
          conditional: true,
          queueMs: 250,
          checkoutPaths: ["src", "tmp/cache"],
        },
        // Naming no tags is not the same as leaving them out, which takes the key's own.
        shared: { disk: "dsk-2", readOnly: false, conditional: false, authTags: ["reader"] },
        scratch: { disk: "dsk-3", readOnly: false, conditional: false, authTags: [] },
      },
    });
  } finally {
    await control.close();
  }
});

test("disks.exec runs against an id without fetching the disk", async () => {
  const control = await startOrigin(() => json({
    success: true,
    data: {
      exitCode: 0,
      stdout: "hello\n",
      stderr: "",
      timing: { totalMs: 12, queueMs: 3, executeMs: 9 },
    },
  }));

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    const result = await archil.disks.exec("dsk-existing", "printf hello");

    assert.equal(result.stdout, "hello\n");
    assert.deepEqual(
      control.requests.map((request) => ({
        method: request.method,
        pathname: request.url.pathname,
        body: request.method === "POST" ? JSON.parse(request.body) : undefined,
      })),
      [
        {
          method: "POST",
          pathname: "/api/disks/dsk-existing/exec",
          body: { command: "printf hello" },
        },
      ],
    );
  } finally {
    await control.close();
  }
});

test("exec without disks sends none", async () => {
  const control = await startOrigin((request) => {
    if (request.url.pathname === "/api/exec") return json(execResult);
    return json({ success: false, error: `unexpected request: ${request.method} ${request.url}` }, 500);
  });

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    await archil.exec({ command: "uname -a" });

    const exec = control.requests.find((request) => request.url.pathname === "/api/exec");
    assert.ok(exec, "expected a POST /api/exec request");
    assert.deepEqual(JSON.parse(exec.body), { command: "uname -a" });
  } finally {
    await control.close();
  }
});

test("exec waits on the exec's status when the API hands off a still-running command", async () => {
  let polls = 0;
  const control = await startOrigin((request) => {
    if (request.url.pathname === "/api/disks/dsk-1/exec") {
      return json({ success: true, data: { execId: "exec-1", status: "running" } }, 202);
    }
    if (request.url.pathname === "/api/exec/exec-1") {
      polls += 1;
      if (polls === 1) return json({ success: true, data: { execId: "exec-1", status: "running" } });
      return json({
        success: true,
        data: { execId: "exec-1", status: "completed", exitCode: 3, stdout: "out", stderr: "err", executeMs: 0 },
      });
    }
    return json({ success: false, error: `unexpected request: ${request.method} ${request.url}` }, 500);
  });

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    const result = await archil.disks.exec("dsk-1", "sleep 300");

    assert.equal(result.exitCode, 3);
    assert.equal(result.stdout, "out");
    assert.equal(result.stderr, "err");
    assert.equal(result.timing.executeMs, 0);
    assert.equal(result.timing.queueMs, result.timing.totalMs);
    const statusRequests = control.requests.filter((request) => request.url.pathname === "/api/exec/exec-1");
    assert.equal(statusRequests.length, 2);
    for (const request of statusRequests) {
      assert.equal(request.method, "GET");
      assert.equal(request.url.searchParams.get("wait"), "60");
    }
  } finally {
    await control.close();
  }
});

test("exec throws when a handed-off exec fails", async () => {
  const control = await startOrigin((request) => {
    if (request.url.pathname === "/api/exec") {
      return json({ success: true, data: { execId: "exec-2", status: "running" } }, 202);
    }
    if (request.url.pathname === "/api/exec/exec-2") {
      return json({ success: true, data: { execId: "exec-2", status: "failed", error: "command timed out" } });
    }
    return json({ success: false, error: `unexpected request: ${request.method} ${request.url}` }, 500);
  });

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    await assert.rejects(archil.exec({ command: "sleep 9999" }), (error: unknown) => {
      assert.ok(error instanceof ArchilApiError);
      assert.equal(error.message, "command timed out");
      assert.equal(error.code, "EXEC_FAILED");
      return true;
    });
  } finally {
    await control.close();
  }
});

test("exec throws when a handed-off exec completes without an exit code", async () => {
  const control = await startOrigin((request) => {
    if (request.url.pathname === "/api/exec") {
      return json({ success: true, data: { execId: "exec-3", status: "running" } }, 202);
    }
    if (request.url.pathname === "/api/exec/exec-3") {
      return json({ success: true, data: { execId: "exec-3", status: "completed", stdout: null, executeMs: null } });
    }
    return json({ success: false, error: `unexpected request: ${request.method} ${request.url}` }, 500);
  });

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    await assert.rejects(archil.exec({ command: "true" }), (error: unknown) => {
      assert.ok(error instanceof ArchilApiError);
      assert.equal(error.code, "EXEC_FAILED");
      assert.equal(error.status, 409);
      return true;
    });
  } finally {
    await control.close();
  }
});

test("exec reads a handed-off exec's missing output and run time as empty", async () => {
  const control = await startOrigin((request) => {
    if (request.url.pathname === "/api/exec") {
      return json({ success: true, data: { execId: "exec-4", status: "running" } }, 202);
    }
    if (request.url.pathname === "/api/exec/exec-4") {
      return json({
        success: true,
        data: { execId: "exec-4", status: "completed", exitCode: 0, stdout: null, stderr: null, executeMs: null },
      });
    }
    return json({ success: false, error: `unexpected request: ${request.method} ${request.url}` }, 500);
  });

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    const result = await archil.exec({ command: "true" });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    assert.equal(result.timing.executeMs, 0);
  } finally {
    await control.close();
  }
});

test("exec stops waiting on a handed-off exec at the deadline, asking only for the time left", async () => {
  const waits: (string | null)[] = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  const control = await startOrigin((request) => {
    if (request.url.pathname === "/api/exec") {
      return json({ success: true, data: { execId: "exec-5", status: "running" } }, 202);
    }
    if (request.url.pathname === "/api/exec/exec-5") {
      waits.push(request.url.searchParams.get("wait"));
      // The first poll leaves 30 s of the 360 s deadline, the second runs past it.
      vi.setSystemTime(Date.now() + (waits.length === 1 ? 330_000 : 40_000));
      return json({ success: true, data: { execId: "exec-5", status: "running" } });
    }
    return json({ success: false, error: `unexpected request: ${request.method} ${request.url}` }, 500);
  });

  try {
    const archil = new Archil({
      apiKey: "key-test",
      region: "aws-us-east-1",
      baseUrl: control.url,
      s3BaseUrl: "http://s3.test",
    });

    await assert.rejects(archil.exec({ command: "sleep 9999" }), (error: unknown) => {
      assert.ok(error instanceof ArchilApiError);
      assert.equal(error.code, "EXEC_FAILED");
      assert.match(error.message, /still running 360 s after/);
      return true;
    });
    assert.deepEqual(waits, ["60", "30"]);
  } finally {
    vi.useRealTimers();
    await control.close();
  }
});
