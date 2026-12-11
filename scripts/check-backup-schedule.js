import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { loadHealthState, shouldSkipBackupSchedule } from "../src/health.js";

const root = process.cwd();
const statePath = join(root, "state", "health-state.json");
const logsDirectory = join(root, "logs");

const eventName = process.env.GITHUB_EVENT_NAME || "";
const scheduleCron = process.env.GITHUB_SCHEDULE || "";
const backupCron = process.env.BACKUP_CRON || "37 4 * * *";

let shouldRun = true;
let reason = "一般排程或手動觸發，執行掃描";

if (eventName === "schedule" && scheduleCron === backupCron) {
  const loaded = await loadHealthState({ statePath, logsDirectory });
  const decision = shouldSkipBackupSchedule({ healthState: loaded.state });
  shouldRun = !decision.skip;
  reason = decision.reason;
}

console.log(JSON.stringify({ eventName, scheduleCron, shouldRun, reason }, null, 2));

if (process.env.GITHUB_OUTPUT) {
  await appendFile(
    process.env.GITHUB_OUTPUT,
    `should_run=${shouldRun ? "true" : "false"}\nreason=${reason.replace(/\r?\n/g, " ")}\n`,
    "utf8",
  );
}
