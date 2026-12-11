import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { taipeiDateKey } from "./time.js";

export const HEALTH_STATE_VERSION = 1;

export function createEmptyHealthState() {
  return {
    version: HEALTH_STATE_VERSION,
    updatedAt: "",
    lastRunAt: "",
    lastRunId: "",
    lastStatus: "",
    lastHealthy: true,
    lastSuccessfulScanAt: "",
    lastSuccessfulTaipeiDate: "",
    consecutiveFailures: 0,
    firstFailureAt: "",
    lastFailureAt: "",
    lastFailureReason: "",
    lastFailureSignature: "",
    activeIncident: false,
    alertCount: 0,
    lastAlertSentAt: "",
    lastRecoverySentAt: "",
  };
}

function normalizeHealthState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("健康狀態不是有效的 JSON 物件");
  }
  if (value.version !== HEALTH_STATE_VERSION) {
    throw new Error(`不支援的健康狀態版本：${value.version ?? "missing"}`);
  }
  return {
    ...createEmptyHealthState(),
    ...value,
    version: HEALTH_STATE_VERSION,
    consecutiveFailures: Number.isFinite(Number(value.consecutiveFailures))
      ? Math.max(0, Math.floor(Number(value.consecutiveFailures)))
      : 0,
    alertCount: Number.isFinite(Number(value.alertCount))
      ? Math.max(0, Math.floor(Number(value.alertCount)))
      : 0,
    activeIncident: Boolean(value.activeIncident),
    lastHealthy: value.lastHealthy !== false,
  };
}

async function listScanLogs(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }

  const files = [];
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listScanLogs(fullPath));
    } else if (/^scan-.*\.json$/u.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function isHistoricalLogHealthy(log) {
  const healthyStatuses = new Set(["relevant_found", "already_notified", "no_related_announcements"]);
  if (!healthyStatuses.has(log?.status)) return false;
  if (log?.page?.renderedPageSuccess === false) return false;
  if ((log?.categories?.failed?.length || 0) > 0) return false;
  if ((log?.counts?.scanned || 0) === 0) return false;
  if ((log?.counts?.newRelevant || 0) > 0 && log?.email?.sent !== true) return false;
  return true;
}

async function bootstrapHealthFromLogs(logsDirectory) {
  const files = await listScanLogs(logsDirectory);
  if (!files.length) return null;

  const state = createEmptyHealthState();
  let consecutiveFailures = 0;
  let firstFailureAt = "";
  let lastFailureAt = "";
  let lastFailureReason = "";
  let lastFailureSignature = "";

  for (const file of files) {
    let log;
    try {
      log = JSON.parse(await readFile(file, "utf8"));
    } catch {
      continue;
    }
    const timestamp = log?.execution?.completedAtUtc || log?.execution?.startedAtUtc || "";
    const parsedTime = timestamp ? new Date(timestamp) : null;
    const validIso = parsedTime && !Number.isNaN(parsedTime.getTime()) ? parsedTime.toISOString() : "";
    state.lastRunAt = validIso || state.lastRunAt;
    state.lastRunId = log?.runId || state.lastRunId;
    state.lastStatus = log?.status || state.lastStatus;

    if (isHistoricalLogHealthy(log)) {
      state.lastHealthy = true;
      if (validIso) {
        state.lastSuccessfulScanAt = validIso;
        state.lastSuccessfulTaipeiDate = taipeiDateKey(parsedTime);
      }
      consecutiveFailures = 0;
      firstFailureAt = "";
      lastFailureAt = "";
      lastFailureReason = "";
      lastFailureSignature = "";
    } else {
      state.lastHealthy = false;
      consecutiveFailures += 1;
      if (!firstFailureAt) firstFailureAt = validIso;
      lastFailureAt = validIso;
      lastFailureReason = log?.failureReason || log?.email?.reason || log?.status || "unknown_failure";
      lastFailureSignature = log?.status || "unknown_failure";
    }
  }

  state.consecutiveFailures = consecutiveFailures;
  state.activeIncident = consecutiveFailures > 0;
  state.firstFailureAt = firstFailureAt;
  state.lastFailureAt = lastFailureAt;
  state.lastFailureReason = lastFailureReason;
  state.lastFailureSignature = lastFailureSignature;
  return state;
}

export async function loadHealthState({ statePath, logsDirectory }) {
  try {
    const raw = JSON.parse(await readFile(statePath, "utf8"));
    return {
      state: normalizeHealthState(raw),
      loadedFromFile: true,
      bootstrappedFromLogs: false,
      readError: "",
    };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return {
        state: createEmptyHealthState(),
        loadedFromFile: false,
        bootstrappedFromLogs: false,
        readError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const bootstrapped = logsDirectory ? await bootstrapHealthFromLogs(logsDirectory) : null;
  if (bootstrapped) {
    return {
      state: bootstrapped,
      loadedFromFile: false,
      bootstrappedFromLogs: true,
      readError: "",
    };
  }

  return {
    state: createEmptyHealthState(),
    loadedFromFile: false,
    bootstrappedFromLogs: false,
    readError: "",
  };
}

export async function saveHealthState(statePath, state) {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return statePath;
}

export function computeEffectiveLookbackHours({
  baseLookbackHours = 24,
  maxCatchupHours = 168,
  lastSuccessfulScanAt = "",
  now = new Date(),
  bufferHours = 2,
} = {}) {
  const base = Number.isFinite(baseLookbackHours) && baseLookbackHours > 0 ? baseLookbackHours : 24;
  const maxCap = Number.isFinite(maxCatchupHours) && maxCatchupHours > 0 ? maxCatchupHours : 168;
  const effectiveCap = Math.max(base, maxCap);

  if (!lastSuccessfulScanAt) {
    return {
      baseLookbackHours: base,
      effectiveLookbackHours: base,
      catchupApplied: false,
      gapHours: null,
      cappedByMaxCatchup: false,
      lastSuccessfulScanAt: "",
    };
  }

  const lastDate = new Date(lastSuccessfulScanAt);
  if (Number.isNaN(lastDate.getTime())) {
    return {
      baseLookbackHours: base,
      effectiveLookbackHours: base,
      catchupApplied: false,
      gapHours: null,
      cappedByMaxCatchup: false,
      lastSuccessfulScanAt,
    };
  }

  const gapHours = Math.max(0, (now.getTime() - lastDate.getTime()) / 3_600_000);
  if (gapHours <= base) {
    return {
      baseLookbackHours: base,
      effectiveLookbackHours: base,
      catchupApplied: false,
      gapHours: Number(gapHours.toFixed(2)),
      cappedByMaxCatchup: false,
      lastSuccessfulScanAt: lastDate.toISOString(),
    };
  }

  const desired = Math.ceil(gapHours) + bufferHours;
  const effective = Math.min(effectiveCap, Math.max(base, desired));
  return {
    baseLookbackHours: base,
    effectiveLookbackHours: effective,
    catchupApplied: effective > base,
    gapHours: Number(gapHours.toFixed(2)),
    cappedByMaxCatchup: desired > effectiveCap,
    lastSuccessfulScanAt: lastDate.toISOString(),
  };
}

export function evaluateRunHealth({
  scanMode = "rss",
  status,
  page,
  categories,
  counts,
  sentState,
  email,
  emailDeliveryRequired = false,
  rssFallbackUsed = false,
  failureReason = "",
  dryRun = false,
}) {
  const issues = [];
  const warnings = [];

  if (scanMode === "rss") {
    if (page?.rssAnySuccess === false || (!page?.opened && !page?.rssSuccess)) {
      issues.push({
        code: "rss_all_failed",
        severity: "critical",
        message: failureReason || page?.rssError || "所有分類 RSS 均無法讀取",
      });
    }
  } else if (!page?.renderedPageSuccess) {
    const domChangedHint = page?.opened && !page?.jsShellDetected && Boolean(page?.jsShellSummary);
    issues.push({
      code: rssFallbackUsed ? "degraded_rss_fallback" : "rendered_page_failure",
      severity: rssFallbackUsed ? "degraded" : "critical",
      message: failureReason || page?.failureReason || "公告頁表格讀取失敗",
      domChangedSuspected: domChangedHint,
    });
  }

  if ((categories?.failed?.length || 0) > 0) {
    const names = categories.failed.map((item) => item.category).join("、");
    issues.push({
      code: "partial_scan",
      severity: "error",
      message: `部分公告分類掃描失敗（${categories.failed.length}/${categories.requested?.length || 0}）：${names}`,
    });
  }

  const readSucceeded = scanMode === "rss" ? Boolean(page?.rssAnySuccess || page?.rssSuccess) : Boolean(page?.renderedPageSuccess);
  if (readSucceeded && (counts?.scanned || 0) === 0) {
    issues.push({
      code: "zero_notices_anomaly",
      severity: "critical",
      message: scanMode === "rss"
        ? "RSS 雖有回應但掃描結果為 0 筆，疑似分類 Feed ID 異動或站台回傳空白"
        : "公告頁雖已開啟但掃描結果為 0 筆，疑似網站版面或表格結構異動",
      domChangedSuspected: scanMode !== "rss",
    });
  }

  const detailAttempts = counts?.detailAttempts || 0;
  const detailFailures = counts?.detailFailures || 0;
  if (detailAttempts >= 3 && detailFailures / detailAttempts >= 0.5) {
    issues.push({
      code: "detail_read_degraded",
      severity: "error",
      message: `詳細頁讀取失敗率偏高（${detailFailures}/${detailAttempts} 失敗），疑似詳細頁結構異動或標題比對異常`,
      domChangedSuspected: true,
    });
  }

  if (sentState && sentState.safeToSend === false) {
    issues.push({
      code: "sent_state_failure",
      severity: "error",
      message: sentState.readError || sentState.reason || "已寄送狀態讀取失敗",
    });
  }

  if (sentState?.saveError) {
    issues.push({
      code: "sent_state_save_failure",
      severity: "error",
      message: `已寄送狀態儲存失敗：${sentState.saveError}`,
    });
  }

  if (!dryRun && emailDeliveryRequired && email?.sent !== true) {
    issues.push({
      code: "email_delivery_failure",
      severity: "critical",
      message: email?.reason || "有待寄送公告但 SMTP 寄信失敗",
    });
  }

  if (scanMode !== "rss" && page?.renderedPageSuccess && page?.rssUrl && !page?.rssSuccess) {
    warnings.push({
      code: "rss_fetch_warning",
      message: page?.rssError || "RSS 輔助讀取失敗（不影響主頁面掃描）",
    });
  }

  const healthy = issues.length === 0;
  const failureSignature = issues
    .map((item) => item.code)
    .sort()
    .join("+");
  const summary = healthy
    ? "掃描正常完成"
    : issues.map((item) => item.message).join("；");

  return {
    healthy,
    status,
    degraded: !healthy && rssFallbackUsed,
    domChangedSuspected: issues.some((item) => item.domChangedSuspected),
    failureSignature,
    summary,
    issues,
    warnings,
  };
}

export function planHealthTransition({
  previousState,
  evaluation,
  runId,
  now = new Date(),
  alertCooldownHours = 24,
}) {
  const prev = previousState ? { ...createEmptyHealthState(), ...previousState } : createEmptyHealthState();
  const nowIso = now.toISOString();

  if (evaluation.healthy) {
    const wasIncident = Boolean(prev.activeIncident);
    const incidentSummary = wasIncident
      ? {
          consecutiveFailures: prev.consecutiveFailures,
          firstFailureAt: prev.firstFailureAt,
          lastFailureAt: prev.lastFailureAt,
          lastFailureReason: prev.lastFailureReason,
          lastFailureSignature: prev.lastFailureSignature,
        }
      : null;

    const nextState = {
      ...prev,
      updatedAt: nowIso,
      lastRunAt: nowIso,
      lastRunId: runId || "",
      lastStatus: evaluation.status || "ok",
      lastHealthy: true,
      lastSuccessfulScanAt: nowIso,
      lastSuccessfulTaipeiDate: taipeiDateKey(now),
      consecutiveFailures: 0,
      firstFailureAt: "",
      lastFailureAt: "",
      lastFailureReason: "",
      lastFailureSignature: "",
      activeIncident: false,
      alertCount: 0,
    };

    return {
      nextState,
      incidentSummary,
      alertDecision: wasIncident
        ? { action: "recovery", reason: "系統已從連續異常狀態恢復正常" }
        : { action: "none", reason: "掃描正常且無進行中的異常事件" },
    };
  }

  const consecutiveFailures = prev.consecutiveFailures + 1;
  const firstFailureAt = prev.activeIncident && prev.firstFailureAt ? prev.firstFailureAt : nowIso;
  const signatureChanged = Boolean(
    prev.activeIncident &&
      prev.lastFailureSignature &&
      prev.lastFailureSignature !== evaluation.failureSignature,
  );
  const lastAlertMs = prev.lastAlertSentAt ? Date.parse(prev.lastAlertSentAt) : Number.NaN;
  const cooldownMs = Math.max(1, alertCooldownHours) * 3_600_000;
  const cooldownElapsed = !Number.isFinite(lastAlertMs) || now.getTime() - lastAlertMs >= cooldownMs;

  let alertDecision;
  if (!prev.activeIncident || consecutiveFailures === 1) {
    alertDecision = { action: "alert", reason: "首次偵測到掃描異常" };
  } else if (signatureChanged) {
    alertDecision = { action: "alert", reason: "異常類型已變更，立即通知" };
  } else if (cooldownElapsed) {
    alertDecision = { action: "alert", reason: `持續異常已超過 ${alertCooldownHours} 小時提醒間隔` };
  } else {
    alertDecision = { action: "suppress", reason: `同類型異常於 ${alertCooldownHours} 小時冷卻期內，不重複寄送告警信` };
  }

  const nextState = {
    ...prev,
    updatedAt: nowIso,
    lastRunAt: nowIso,
    lastRunId: runId || "",
    lastStatus: evaluation.status || "error",
    lastHealthy: false,
    consecutiveFailures,
    firstFailureAt,
    lastFailureAt: nowIso,
    lastFailureReason: evaluation.summary,
    lastFailureSignature: evaluation.failureSignature,
    activeIncident: true,
  };

  return {
    nextState,
    incidentSummary: {
      consecutiveFailures,
      firstFailureAt,
      lastFailureAt: nowIso,
      lastFailureReason: evaluation.summary,
      lastFailureSignature: evaluation.failureSignature,
    },
    alertDecision,
  };
}

export function recordAlertOutcome(state, { action, sent, now = new Date() }) {
  if (!sent) return state;
  const nowIso = now.toISOString();
  if (action === "alert") {
    return {
      ...state,
      alertCount: (state.alertCount || 0) + 1,
      lastAlertSentAt: nowIso,
    };
  }
  if (action === "recovery") {
    return {
      ...state,
      lastRecoverySentAt: nowIso,
    };
  }
  return state;
}

export function shouldSkipBackupSchedule({ healthState, now = new Date() }) {
  if (!healthState?.lastHealthy || !healthState?.lastSuccessfulTaipeiDate) {
    return { skip: false, reason: "今日尚無完整成功的掃描紀錄，執行補跑" };
  }
  const today = taipeiDateKey(now);
  if (healthState.lastSuccessfulTaipeiDate === today) {
    return { skip: true, reason: `今日（${today}）已有完整成功的掃描紀錄，略過備援排程` };
  }
  return { skip: false, reason: `上次成功為 ${healthState.lastSuccessfulTaipeiDate}，今日（${today}）尚未成功，執行補跑` };
}
