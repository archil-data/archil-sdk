import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/webhooks.ts"],
  format: ["cjs", "esm"],
  dts: true,
});
