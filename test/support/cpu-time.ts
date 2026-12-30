/**
 * The CPU time of this thread in milliseconds. The tests with a time bound use it, because a busy
 * machine makes the time of the clock longer, but not the work of the thread.
 */
export function cpuMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}
