/** A counting limit: at most `max` tasks run at once, the rest wait their turn (first come, first served). */
export function createSlots(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];

  return async (task) => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next task, so a newcomer can't jump the queue
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
