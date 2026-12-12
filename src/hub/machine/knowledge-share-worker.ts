import { performShare, shareFailure, type ShareOperation } from "./knowledge-share-operation.js";
import { setTimeout } from "node:timers/promises";

process.once("message", async (request: ShareOperation) => {
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      const result = await performShare(request);
      process.send?.({ result }, () => process.disconnect());
      return;
    } catch (error) {
      const problem = shareFailure(error);
      if (problem.code === "MEX_BUSY" && Date.now() < deadline) {
        process.send?.({ busy: true });
        await setTimeout(150);
        continue;
      }
      process.send?.({ problem }, () => process.disconnect());
      return;
    }
  }
});
