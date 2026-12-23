/**
 * Run `task` for every item, at most `limit` at a time. Every item is tried:
 * a task that fails does not stop the others, and the first failure is thrown
 * once all of them have finished.
 */
export async function eachLimit<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const failures: unknown[] = [];
  const work = async (): Promise<void> => {
    while (queue.length > 0) await task(queue.shift() as T).catch((error: unknown) => failures.push(error));
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, work));
  if (failures.length > 0) throw failures[0];
}
