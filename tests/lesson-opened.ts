import { redisPipeline } from "@/lib/redis";
import { MEASURE_SOON_MS } from "@/lib/watch-rules";

/** What a press of Play that got a token writes for the hourly reading (lib/watch.ts, holdPlayback), with nothing held. */
export async function opened(folder: string, now: number): Promise<void> {
  await redisPipeline([
    ["SET", `nl:watch:opened:${folder}`, String(now), "EX", 7 * 24 * 60 * 60],
    ["ZADD", "nl:watch:due", "NX", now + MEASURE_SOON_MS, folder],
  ]);
}
