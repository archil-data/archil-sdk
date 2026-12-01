import { defineAgent } from "eve";
import { gateway } from "ai"

export default defineAgent({
  build: {
    externalDependencies: ["disk"],
  },
  // The disk tools reuse eve's default tool names (bash, read_file, ...), and
  // eve keeps a built-in tool over a dynamic one with the same name.
  defaultTools: false,
  model: gateway(process.env.EVE_E2E_MODEL ?? "openai/gpt-5.4-nano"),
  reasoning: "low",
  modelContextWindowTokens: 400_000,
});
