import type { RecordReader } from "../record/index.js";
import type { Tokens } from "../record/usage.js";
import { modelCapPercent } from "../settings/values.js";
import { weightedTokens } from "./budget-policy.js";
import { modelWeights } from "./budget-prices.js";
import { modelBudgetSnapshot } from "./budget-queue.js";

const DAY_MS = 86_400_000;

/** The same seven UTC calendar days and estimated share used by `mex doctor`. */
export function readModelUse(reader: Pick<RecordReader, "all" | "setting"> | undefined, now: number) {
  if (!reader) return { runs: 0, percent: null, capPercent: modelCapPercent(), estimated: true as const };

  const budget = modelBudgetSnapshot(reader, now);
  const from = new Date(now - 6 * DAY_MS).toISOString().slice(0, 10);
  const through = new Date(now + DAY_MS).toISOString().slice(0, 10);
  // Match admission and Hub Usage. Context tiers apply per call, and a
  // provider that omits the model name leaves the requested model as evidence.
  const calls = reader.all<Tokens & { model: string }>(`SELECT c.input,c.cache_write,c.cache_read,c.output,
    CASE WHEN c.model='unknown' THEN coalesce(b.requested_model,c.model) ELSE c.model END model
    FROM model_calls c LEFT JOIN model_batches b ON b.id=c.batch_id
    WHERE c.kind='headless' AND c.ts>=? AND c.ts<?`, from, through);
  const used = calls.reduce((sum, row) => sum + weightedTokens(row, modelWeights(row.model, row)), 0);
  return {
    runs: calls.length,
    percent: budget.ownUsageReadable && budget.lastSevenUnits > 0 ? 100 * used / budget.lastSevenUnits : null,
    capPercent: budget.capPercent,
    estimated: true as const,
  };
}
