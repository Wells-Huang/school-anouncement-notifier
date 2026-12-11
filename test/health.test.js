import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  computeEffectiveLookbackHours,
  createEmptyHealthState,
  evaluateRunHealth,
  loadHealthState,
  planHealthTransition,
  recordAlertOutcome,
  shouldSkipBackupSchedule,
} from "../src/health.js";

test("computeEffectiveLookbackHours expands window after outage and caps at maxCatchupHours", () => {
  const now = new Date("2026-12-11T08:00:00+08:00");

  const normal = computeEffectiveLookbackHours({
    baseLookbackHours: 24,
    maxCatchupHours: 168,
    lastSuccessfulScanAt: "2026-12-10T09:00:00+08:00",
    now,
  });
  assert.equal(normal.effectiveLookbackHours, 24);
  assert.equal(normal.catchupApplied, false);

  const threeDayGap = computeEffectiveLookbackHours({
    baseLookbackHours: 24,
    maxCatchupHours: 168,
    lastSuccessfulScanAt: "2026-12-08T08:00:00+08:00",
    now,
  });
  assert.equal(threeDayGap.effectiveLookbackHours, 74);
  assert.equal(threeDayGap.catchupApplied, true);
  assert.equal(threeDayGap.cappedByMaxCatchup, false);

  const longGap = computeEffectiveLookbackHours({
    baseLookbackHours: 24,
    maxCatchupHours: 168,
    lastSuccessfulScanAt: "2026-11-25T16:00:00+08:00",
    now,
  });
  assert.equal(longGap.effectiveLookbackHours, 168);
  assert.equal(longGap.catchupApplied, true);
  assert.equal(longGap.cappedByMaxCatchup, true);

  const manualOverride = computeEffectiveLookbackHours({
    baseLookbackHours: 384,
    maxCatchupHours: 168,
    lastSuccessfulScanAt: "2026-11-25T16:00:00+08:00",
    now,
  });
  assert.equal(manualOverride.effectiveLookbackHours, 384);
  assert.equal(manualOverride.catchupApplied, false);
});

test("evaluateRunHealth flags DOM changes, RSS failures, zero notices, high detail failure rate, and email failure", () => {
  const rssAllFail = evaluateRunHealth({
    scanMode: "rss",
    status: "read_failure",
    page: { opened: false, rssSuccess: false, rssAnySuccess: false, rssError: "HTTP 503" },
    categories: { requested: ["榮譽榜", "校務公告"], successful: [], failed: [{ category: "榮譽榜" }, { category: "校務公告" }] },
    counts: { scanned: 0, detailAttempts: 0, detailFailures: 0 },
    sentState: { safeToSend: true },
    email: { sent: false },
  });
  assert.equal(rssAllFail.healthy, false);
  assert.equal(rssAllFail.issues.some((item) => item.code === "rss_all_failed"), true);

  const domFail = evaluateRunHealth({
    scanMode: "rendered",
    status: "read_failure",
    page: { opened: true, renderedPageSuccess: false, jsShellDetected: false, jsShellSummary: "首頁 標題 單位 日期" },
    categories: { requested: ["榮譽榜"], successful: [], failed: [] },
    counts: { scanned: 0, detailAttempts: 0, detailFailures: 0 },
    sentState: { safeToSend: true },
    email: { sent: false },
  });
  assert.equal(domFail.healthy, false);
  assert.equal(domFail.domChangedSuspected, true);
  assert.equal(domFail.issues[0].code, "rendered_page_failure");

  const zeroNotices = evaluateRunHealth({
    scanMode: "rendered",
    status: "no_related_announcements",
    page: { opened: true, renderedPageSuccess: true },
    categories: { requested: ["榮譽榜"], successful: ["榮譽榜"], failed: [] },
    counts: { scanned: 0, detailAttempts: 0, detailFailures: 0 },
    sentState: { safeToSend: true },
    email: { sent: false },
  });
  assert.equal(zeroNotices.healthy, false);
  assert.equal(zeroNotices.issues[0].code, "zero_notices_anomaly");

  const detailBroken = evaluateRunHealth({
    scanMode: "rendered",
    status: "no_related_announcements",
    page: { opened: true, renderedPageSuccess: true },
    categories: { requested: ["榮譽榜"], successful: ["榮譽榜"], failed: [] },
    counts: { scanned: 50, detailAttempts: 4, detailFailures: 3 },
    sentState: { safeToSend: true },
    email: { sent: false },
  });
  assert.equal(detailBroken.healthy, false);
  assert.equal(detailBroken.issues[0].code, "detail_read_degraded");

  const emailFailed = evaluateRunHealth({
    scanMode: "rss",
    status: "email_delivery_failure",
    page: { opened: true, renderedPageSuccess: true, rssSuccess: true, rssAnySuccess: true },
    categories: { requested: ["榮譽榜"], successful: ["榮譽榜"], failed: [] },
    counts: { scanned: 50, detailAttempts: 0, detailFailures: 0 },
    sentState: { safeToSend: true },
    email: { attempted: true, sent: false, reason: "SMTP timeout" },
    emailDeliveryRequired: true,
  });
  assert.equal(emailFailed.healthy, false);
  assert.equal(emailFailed.issues[0].code, "email_delivery_failure");
});

test("planHealthTransition alerts immediately, throttles repeats, re-alerts on change, and sends recovery", () => {
  const t1 = new Date("2026-12-01T08:00:00+08:00");
  const evalA = {
    healthy: false,
    status: "read_failure",
    failureSignature: "rendered_page_failure",
    summary: "公告表格未載入",
  };
  const step1 = planHealthTransition({
    previousState: createEmptyHealthState(),
    evaluation: evalA,
    runId: "r1",
    now: t1,
    alertCooldownHours: 24,
  });
  assert.equal(step1.alertDecision.action, "alert");
  assert.equal(step1.nextState.consecutiveFailures, 1);
  const state1 = recordAlertOutcome(step1.nextState, { action: "alert", sent: true, now: t1 });

  // 4 hours later, same failure -> suppressed
  const t2 = new Date("2026-12-01T12:00:00+08:00");
  const step2 = planHealthTransition({
    previousState: state1,
    evaluation: evalA,
    runId: "r2",
    now: t2,
    alertCooldownHours: 24,
  });
  assert.equal(step2.alertDecision.action, "suppress");
  assert.equal(step2.nextState.consecutiveFailures, 2);

  // 2 hours later, failure signature changed -> alert immediately
  const t3 = new Date("2026-12-01T14:00:00+08:00");
  const step3 = planHealthTransition({
    previousState: step2.nextState,
    evaluation: {
      healthy: false,
      status: "partial_scan",
      failureSignature: "partial_scan",
      summary: "部分分類失敗",
    },
    runId: "r3",
    now: t3,
    alertCooldownHours: 24,
  });
  assert.equal(step3.alertDecision.action, "alert");
  const state3 = recordAlertOutcome(step3.nextState, { action: "alert", sent: true, now: t3 });

  // 25 hours later, still failing -> cooldown elapsed, alert again
  const t4 = new Date("2026-12-02T15:00:00+08:00");
  const step4 = planHealthTransition({
    previousState: state3,
    evaluation: {
      healthy: false,
      status: "partial_scan",
      failureSignature: "partial_scan",
      summary: "部分分類失敗",
    },
    runId: "r4",
    now: t4,
    alertCooldownHours: 24,
  });
  assert.equal(step4.alertDecision.action, "alert");

  // Recovered -> send recovery notice and reset incident
  const t5 = new Date("2026-12-03T08:00:00+08:00");
  const step5 = planHealthTransition({
    previousState: step4.nextState,
    evaluation: {
      healthy: true,
      status: "relevant_found",
      failureSignature: "",
      summary: "掃描正常完成",
    },
    runId: "r5",
    now: t5,
    alertCooldownHours: 24,
  });
  assert.equal(step5.alertDecision.action, "recovery");
  assert.equal(step5.nextState.consecutiveFailures, 0);
  assert.equal(step5.nextState.activeIncident, false);
  assert.equal(step5.incidentSummary.consecutiveFailures, 4);
});

test("loadHealthState bootstraps incident and lastSuccessfulScanAt from historical logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "school-notifier-health-"));
  const logsDir = join(root, "logs");
  await mkdir(join(logsDir, "2026-11-25"), { recursive: true });
  await mkdir(join(logsDir, "2026-11-26"), { recursive: true });
  await writeFile(join(logsDir, "2026-11-25", "scan-ok.json"), JSON.stringify({
    runId: "ok-1",
    status: "relevant_found",
    execution: { completedAtUtc: "2026-11-25T08:00:00.000Z" },
    page: { renderedPageSuccess: true },
    categories: { failed: [] },
    counts: { scanned: 1000, newRelevant: 2 },
    email: { sent: true },
  }), "utf8");
  await writeFile(join(logsDir, "2026-11-26", "scan-fail.json"), JSON.stringify({
    runId: "fail-1",
    status: "read_failure",
    execution: { completedAtUtc: "2026-11-26T08:00:00.000Z" },
    page: { renderedPageSuccess: false },
    categories: { failed: [] },
    counts: { scanned: 0, newRelevant: 0 },
    failureReason: "公告表格未在等待時間內載入",
  }), "utf8");

  const loaded = await loadHealthState({
    statePath: join(root, "state", "health-state.json"),
    logsDirectory: logsDir,
  });
  assert.equal(loaded.bootstrappedFromLogs, true);
  assert.equal(loaded.state.lastSuccessfulScanAt, "2026-11-25T08:00:00.000Z");
  assert.equal(loaded.state.consecutiveFailures, 1);
  assert.equal(loaded.state.activeIncident, true);
});

test("shouldSkipBackupSchedule skips only when today already has a healthy scan", () => {
  const now = new Date("2026-12-11T12:37:00+08:00");
  assert.equal(
    shouldSkipBackupSchedule({
      healthState: { lastHealthy: true, lastSuccessfulTaipeiDate: "2026-12-11" },
      now,
    }).skip,
    true,
  );
  assert.equal(
    shouldSkipBackupSchedule({
      healthState: { lastHealthy: false, lastSuccessfulTaipeiDate: "2026-12-10" },
      now,
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipBackupSchedule({
      healthState: { lastHealthy: true, lastSuccessfulTaipeiDate: "2026-12-10" },
      now,
    }).skip,
    false,
  );
});
