import assert from "node:assert/strict";
import { createMockDisk } from "@archildata/mock";
import type { DynamicContext, ToolContext, ToolDefinition } from "eve/tools";
import { test } from "vitest";
import { createDiskTools } from "../src/tools.js";

type DiskToolSet = Record<string, ToolDefinition> & {
  bash: ToolDefinition<{ command: string }, unknown>;
};

// eve evaluates a defineDynamic(...) value through this registered symbol.
const DYNAMIC_SENTINEL = Symbol.for("eve.dynamic");

async function resolveTools(input: Parameters<typeof createDiskTools>[0]): Promise<DiskToolSet> {
  const sentinel = createDiskTools(input) as unknown as Record<
    symbol,
    ((ctx: DynamicContext) => unknown) | undefined
  >;
  const resolve = sentinel[DYNAMIC_SENTINEL];
  assert.equal(typeof resolve, "function");
  const tools = await resolve!({} as DynamicContext);
  assertDiskToolSet(tools);
  return tools;
}

function assertDiskToolSet(tools: unknown): asserts tools is DiskToolSet {
  assert.ok(tools && typeof tools === "object" && "bash" in tools);
}

test("createDiskTools exposes Eve dynamic tools that can be executed", async () => {
  const disk = createMockDisk();
  const tools = await resolveTools(disk);

  assert.deepEqual(
    Object.keys(tools).sort(),
    ["bash", "delete_file", "glob", "grep", "list_files", "read_file", "write_file"],
  );

  await tools.bash.execute({ command: "pwd" }, {} as ToolContext);
  assert.deepEqual(disk.calls.exec, ["cd /mnt && pwd"]);
});
