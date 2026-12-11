import { readFile } from "node:fs/promises";
import { join } from "node:path";

const latestPath = join(process.cwd(), "logs", "latest.json");

let log;
try {
  log = JSON.parse(await readFile(latestPath, "utf8"));
} catch (error) {
  console.error(`無法讀取掃描日誌 ${latestPath}：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const health = log?.health;
if (!health) {
  console.error("logs/latest.json 缺少 health 欄位，視為異常。");
  process.exit(1);
}

if (!health.healthy) {
  console.error(`掃描健康檢查未通過（status=${log.status}, consecutiveFailures=${health.consecutiveFailures}）：${health.summary}`);
  for (const issue of health.issues || []) {
    console.error(`  - [${issue.code}] ${issue.message}`);
  }
  process.exit(1);
}

console.log(`掃描健康檢查通過（status=${log.status}, scanned=${log.counts?.scanned ?? 0}）。`);
