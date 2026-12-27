import { performRules, rulesProblem, type RulesOperation } from "./knowledge-rules-operation.js";

process.once("message", async (operation: RulesOperation) => {
  try {
    const result = await performRules(operation);
    process.send?.({ result }, () => process.disconnect());
  } catch (error) {
    process.send?.({ problem: rulesProblem(error) }, () => process.disconnect());
  }
});
