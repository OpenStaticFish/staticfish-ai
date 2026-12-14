import { infer } from "./infer";
import { snapshot } from "./review-diff";
import { prepare } from "./prepare";
import { pendingReview, publicationPlan, publish } from "./publish";
import { reuseReview } from "./review-reuse";
import { InputError } from "./runtime";

const commands = new Map<string, () => void>([
  ["snapshot", snapshot],
  ["prepare", prepare], ["reuse", reuseReview], ["infer", infer], ["pending", pendingReview],
  ["plan", publicationPlan], ["publish", publish],
]);

if (import.meta.main) {
  const command = commands.get(process.argv[2] ?? "");
  try {
    if (!command) throw new InputError("Usage: bun scripts/staticfish.ts prepare|reuse|infer|plan|publish");
    command();
  } catch (error) {
    // API output, proxy diagnostics, and model content can contain private data.
    console.error(error instanceof InputError ? error.message : "Invalid response, missing configuration, or a command failed");
    process.exitCode = 1;
  }
}
