/**
 * Run one stage's model calls in order. The model queue admits a single running call, so the
 * next call cannot reach the provider until the previous one has finished. Starting it when the
 * first answer begins would only wait in that queue. Waiting for the answer keeps the shared
 * prompt prefix available for the next call and adds no wall time of its own.
 */
export async function runStageCalls<T>(calls: readonly (() => Promise<T>)[]): Promise<T[]> {
  const results: T[] = [];
  for (const call of calls) results.push(await call());
  return results;
}
