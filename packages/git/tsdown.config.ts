import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/webhooks.ts", "src/bootstrap.ts"],
  format: ["cjs", "esm"],
  dts: true,
});
