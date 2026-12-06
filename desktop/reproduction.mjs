import { setTimeout as delay } from "node:timers/promises";

export async function waitForFreshWatchResults(targets, readResults, signal, interval = 1000) {
  // 每次查询完成后再进入下一轮，避免慢请求叠加。动态集合允许补充同一会话的其他测点。
  let failures = 0;
  while (!signal.aborted) {
    await delay(interval, undefined, { signal });
    const snapshot = [...targets.values()];
    const responses = await Promise.allSettled(snapshot.map(async ({ service, id, since }) => {
      const rows = await readResults(service, id, signal);
      return rows.filter((row) => Number(row.timestamp) >= since).slice(0, 5);
    }));
    signal.throwIfAborted();
    const matches = responses.flatMap((response, index) => response.status === "fulfilled" && response.value.length
      ? [{ service: snapshot[index].service, id: snapshot[index].id, results: response.value }]
      : []);
    if (matches.length) return matches;
    if (responses.length && responses.every((response) => response.status === "rejected")) {
      if (++failures >= 5) throw responses[0].reason;
    } else {
      failures = 0;
    }
  }
  signal.throwIfAborted();
}
