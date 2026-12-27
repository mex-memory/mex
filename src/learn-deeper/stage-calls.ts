import { ModelRunError } from "../model-runner/errors.js";

export interface StageControl { stopping(): boolean; stop(error: unknown): void }
type Call<T> = (control: StageControl) => Promise<T>;
type Calls<T> = Iterable<Call<T>> | AsyncIterable<Call<T>>;
export type StageCalls<T> = Calls<T> | ((stopping: () => boolean) => Calls<T>);

/** Keep source order and drain admitted work before returning a hold to the job runner. */
export async function runStageCalls<T>(calls: StageCalls<T>, width = 1): Promise<T[]> {
  const results: T[] = [];
  if (width === 1 && Array.isArray(calls)) {
    for (const call of calls) results.push(await call({ stopping: () => false, stop: () => {} }));
    return results;
  }
  const active = new Set<Promise<void>>();
  const errors: unknown[] = [];
  const stopping = () => errors.length > 0;
  const control: StageControl = { stopping, stop: error => { errors.push(error); } };
  let index = 0;
  try {
    for await (const call of typeof calls === "function" ? calls(stopping) : calls) {
      while (!stopping() && active.size >= width) await Promise.race(active);
      if (stopping()) break;
      const position = index++;
      const task = Promise.resolve().then(() => call(control))
        .then(value => { results[position] = value; }, error => { errors.push(error); })
        .finally(() => { active.delete(task); });
      active.add(task);
    }
  } catch (error) { errors.push(error); }
  await Promise.all(active);
  if (stopping()) {
    const limit = errors.find(error => error instanceof ModelRunError && error.category === "usage_limit");
    throw limit ?? errors[0];
  }
  return results;
}
