import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import { packContext } from "../src/build-context.js";

vi.mock("node:path", async (importOriginal) => {
  const path = await importOriginal<typeof import("node:path")>();
  const windows = { ...path, normalize: path.win32.normalize, sep: path.win32.sep };
  return { ...windows, default: windows };
});

test("packContext reads .dockerignore backslashes as separators on Windows", async () => {
  const root = await mkdtemp(join(tmpdir(), "archil-context-"));
  await mkdir(join(root, "secrets"));
  await writeFile(join(root, "secrets", "key.pem"), "x");
  await writeFile(join(root, "app.py"), "x");
  await writeFile(join(root, ".dockerignore"), "secrets\\*\n");

  const { data } = await packContext(root);

  const entries = execFileSync("tar", ["-tzf", "-"], { input: data }).toString().trim().split("\n");
  assert.deepEqual(entries, [".dockerignore", "app.py", "secrets/"]);
});
