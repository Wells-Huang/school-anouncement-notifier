import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { buildReport } from "./classify.js";
import { loadConfig } from "./config.js";
import {
  buildAlertEmail,
  buildEmail,
  buildRecoveryEmail,
  sendAlertEmail,
  sendSummaryEmail,
} from "./email.js";
import {
  computeEffectiveLookbackHours,
  evaluateRunHealth,
  loadHealthState,
  planHealthTransition,
  recordAlertOutcome,
  saveHealthState,
} from "./health.js";
import { scanCategoryRssFeeds } from "./rss.js";
import { scanRenderedAnnouncements } from "./scrape.js";
import {
  applyContentUpdateDetection,
  canonicalizeAnnouncementUrl,
  loadSentState,
  markSuccessfullySent,
  partitionAnnouncementsBySentState,
  recordObservedContentHashes,
  saveSentState,
} from "./sent-state.js";
import { formatTaipeiDateTime, taipeiDateKey } from "./time.js";

function logFileStamp(date = new Date()) {
  return `${taipeiDateKey(date)}-${formatTaipeiDateTime(date).slice(11).replaceAll(":", "")}`;
}

async function writeRunLogs(log, now, cwd = process.cwd()) {
  const directory = join(cwd, "logs", taipeiDateKey(now));
  await mkdir(directory, { recursive: true });
  const archivePath = join(directory, `scan-${logFileStamp(now)}-${log.runId}.json`);
  const latestPath = join(cwd, "logs", "latest.json");
  const data = `${JSON.stringify({
    ...log,
    logFiles: { archivePath, latestPath },
  }, null, 2)}\n`;
  await writeFile(archivePath, data, "utf8");
  await writeFile(latestPath, data, "utf8");
  return { archivePath, latestPath };
}

function githubRunUrl(env = process.env) {
  if (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) {
    return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  }
  return "";
}

async function writeStepSummary(log, env = process.env) {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const badge = log.health?.healthy ? "✅ 正常" : log.health?.degraded ? "⚠️ 降級備援" : "❌ 異常";
  const lines = [
    `## 古亭國小公告掃描結果：${badge}`,
    "",
    "| 項目 | 數值 |",
    "| --- | --- |",
    `| 執行時間（台北） | ${log.execution?.executedAtTaipei || ""} |`,
    `| 掃描模式 | \`${log.scanMode || "rss"}\`（\`${log.page?.layoutMode || "未知"}\`） |`,
    `| 狀態 | \`${log.status}\` |`,
    `| 回溯視窗 | ${log.recovery?.effectiveLookbackHours || 24} 小時${log.recovery?.catchupApplied ? "（自動擴大補掃）" : ""} |`,
    `| 分類成功 | ${log.categories?.successful?.length || 0}/${log.categories?.requested?.length || 0} |`,
    `| 掃描總數 / 近期 / 內容更新 / 相關 / 新通知 | ${log.counts?.scanned || 0} / ${log.counts?.recent24h || 0} / ${log.counts?.contentUpdated || 0} / ${log.counts?.relevant || 0} / ${log.counts?.newRelevant || 0} |`,
    `| 摘要信 | ${log.email?.sent ? "已寄出" : `未寄出（${log.email?.reason || "無"}）`} |`,
    `| 告警／恢復通知 | ${log.alert?.sent ? `${log.alert.action} 已寄出` : `${log.alert?.action || "none"}（${log.alert?.reason || "無"}）`} |`,
    `| 連續異常次數 | ${log.health?.consecutiveFailures || 0} |`,
  ];

  if (log.health?.issues?.length) {
    lines.push("", "### 異常明細");
    for (const issue of log.health.issues) {
      lines.push(`- \`${issue.code}\`: ${issue.message}`);
    }
  }
  lines.push("");

  await appendFile(summaryPath, `${lines.join("\n")}\n`, "utf8").catch(() => {});
}

function noEmail(reason) {
  return { attempted: false, sent: false, reason };
}

function buildFailureLog({ runId, startedAt, now, config, recovery, error }) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    runId,
    scanMode: config.scanMode,
    execution: {
      startedAtUtc: startedAt.toISOString(),
      completedAtUtc: now.toISOString(),
      executedAtTaipei: formatTaipeiDateTime(now),
      timezone: config.timezone,
      windowStartUtc: new Date(
        now.getTime() - (recovery?.effectiveLookbackHours || config.lookbackHours) * 60 * 60 * 1000,
      ).toISOString(),
      windowEndUtc: now.toISOString(),
    },
    source: { pageUrl: config.pageUrl },
    methods: config.scanMode === "rss" ? ["RSS (9 categories)"] : ["rendered page", "RSS", "搜尋引擎備援"],
    page: {
      opened: false,
      renderedPageSuccess: false,
      announcementListSuccess: false,
      rssSuccess: false,
      rssAnySuccess: false,
      failureReason: message,
    },
    categories: { requested: [], successful: [], failed: [] },
    counts: {
      scanned: 0,
      recent24h: 0,
      contentUpdated: 0,
      relevant: 0,
      newRelevant: 0,
      alreadySent: 0,
      sameVersionDuplicates: 0,
      skipped: 0,
      duplicatesRemoved: 0,
      detailAttempts: 0,
      detailSuccesses: 0,
      detailFailures: 0,
    },
    relevantAnnouncements: [],
    emailAnnouncements: [],
    alreadySentAnnouncements: [],
    sameVersionDuplicateAnnouncements: [],
    skippedAnnouncements: [],
    sentState: {
      safeToSend: false,
      saved: false,
      reason: "掃描流程失敗，未變更已寄送狀態",
    },
    recovery,
    email: noEmail("公告讀取失敗／無法判斷；未寄送摘要信"),
    status: "read_failure",
    noEmailReason: "公告讀取失敗／無法判斷；未寄送摘要信",
    failureReason: `公告讀取失敗／無法判斷：${message}`,
  };
}

export async function run({
  now = new Date(),
  env = process.env,
  cwd = process.cwd(),
  scanImpl = null,
  fetchImpl = fetch,
  sendSummaryEmailImpl = sendSummaryEmail,
  sendAlertEmailImpl = sendAlertEmail,
} = {}) {
  const config = loadConfig(env);
  const runId = randomUUID();
  const startedAt = new Date();
  let browser;
  let scanResult;
  let report;
  let email = null;
  let log;
  let emailDeliveryRequired = false;
  let rssFallbackUsed = false;

  const sentStatePath = join(cwd, "state", "sent-announcements.json");
  const healthStatePath = join(cwd, "state", "health-state.json");
  const logsDirectory = join(cwd, "logs");

  const healthStateLoad = await loadHealthState({ statePath: healthStatePath, logsDirectory });
  const recovery = computeEffectiveLookbackHours({
    baseLookbackHours: config.lookbackHours,
    maxCatchupHours: config.maxCatchupHours,
    lastSuccessfulScanAt: healthStateLoad.state.lastSuccessfulScanAt,
    now,
  });
  const effectiveConfig = {
    ...config,
    lookbackHours: recovery.effectiveLookbackHours,
  };

  try {
    const sentStateLoad = await loadSentState({ statePath: sentStatePath, logsDirectory });

    if (scanImpl) {
      scanResult = await scanImpl({ config: effectiveConfig, now });
    } else if (effectiveConfig.scanMode === "rss") {
      scanResult = await scanCategoryRssFeeds({
        feeds: effectiveConfig.categoryFeeds,
        config: effectiveConfig,
        fetchImpl,
      });
    } else {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({
        locale: "zh-TW",
        timezoneId: effectiveConfig.timezone,
        userAgent: "school-anouncement-notifier/1.0 (+GitHub Actions)",
      });
      const page = await context.newPage();
      scanResult = await scanRenderedAnnouncements({ page, config: effectiveConfig, now });
    }

    rssFallbackUsed = Boolean(
      effectiveConfig.scanMode !== "rss" &&
        scanResult.rssFallbackEligible &&
        scanResult.rssFallbackNotices?.length,
    );
    const rawNotices = rssFallbackUsed ? scanResult.rssFallbackNotices : scanResult.notices;
    const contentCheck = applyContentUpdateDetection(rawNotices, sentStateLoad.state, {
      now,
      watchDays: effectiveConfig.contentWatchDays,
    });
    const noticesForReport = contentCheck.notices;

    report = buildReport(noticesForReport, now, effectiveConfig.lookbackHours);
    const delivery = partitionAnnouncementsBySentState(report.relevant, sentStateLoad.state);
    const deliveryReport = {
      ...report,
      relevant: delivery.pending,
      counts: {
        ...report.counts,
        relevant: delivery.pending.length,
      },
    };

    const readComplete = scanResult.success;
    const canSendSummary = (readComplete || rssFallbackUsed) && sentStateLoad.safeToSend;
    emailDeliveryRequired = canSendSummary && delivery.pending.length > 0;

    if (effectiveConfig.dryRun) {
      email = noEmail("乾跑模式（DRY_RUN=true）：略過寄送摘要信與狀態寫入");
    } else if (!rssFallbackUsed && (scanResult.allReadMethodsFailed || !scanResult.page.renderedPageSuccess || scanResult.partial)) {
      email = noEmail("公告讀取失敗／不完整；僅記錄 log，不寄送摘要信");
    } else if (!sentStateLoad.safeToSend && report.relevant.length > 0) {
      email = noEmail("已寄送狀態讀取失敗／無法安全判斷新舊公告；僅記錄 log，不寄送");
    } else if (delivery.pending.length > 0 && canSendSummary) {
      const message = buildEmail({
        dateKey: taipeiDateKey(now),
        report: deliveryReport,
        degradedMode: rssFallbackUsed,
        lookbackHours: effectiveConfig.lookbackHours,
        catchupApplied: recovery.catchupApplied,
      });
      email = await sendSummaryEmailImpl({ ...message, config: effectiveConfig, env });
    } else if (report.relevant.length > 0 && delivery.pending.length === 0) {
      email = noEmail("符合條件公告皆已成功通知；僅記錄 log，不重複寄送");
    } else if (report.relevant.length === 0) {
      email = noEmail(
        rssFallbackUsed
          ? "RSS 降級備援未發現相關新公告；僅記錄 log，不寄送摘要信"
          : "今日無相關公告；僅記錄 log，不寄送掃描狀態信",
      );
    }

    const sentAt = new Date().toISOString();
    const marked = markSuccessfullySent(sentStateLoad.state, delivery.pending, {
      emailSent: !effectiveConfig.dryRun && email?.sent === true,
      sentAt,
    });

    // Record observed content hashes for future edit detection, excluding any
    // pending notices whose delivery failed so they will be retried next run.
    const skipHashUrls = new Set();
    if (emailDeliveryRequired && email?.sent !== true) {
      for (const item of delivery.pending) {
        const canonical = canonicalizeAnnouncementUrl(item.originalUrl);
        if (canonical) skipHashUrls.add(canonical);
      }
    }
    const hashObservation = !effectiveConfig.dryRun && sentStateLoad.safeToSend && (readComplete || rssFallbackUsed)
      ? recordObservedContentHashes(sentStateLoad.state, noticesForReport, {
          now,
          watchDays: effectiveConfig.contentWatchDays,
          skipUrls: skipHashUrls,
        })
      : { updated: 0, pruned: 0, total: Object.keys(sentStateLoad.state.contentHashes || {}).length };

    const sentStateStatus = {
      path: "state/sent-announcements.json",
      loadedFromFile: sentStateLoad.loadedFromFile,
      safeToSend: sentStateLoad.safeToSend,
      readError: sentStateLoad.readError,
      recordsBeforeImport: sentStateLoad.recordsBeforeImport,
      recordsAfterImport: sentStateLoad.recordsAfterImport,
      historicalLogsRead: sentStateLoad.history.filesRead,
      historicalSuccessfulLogs: sentStateLoad.history.successfulLogs,
      historicalVersionsImported: sentStateLoad.history.imported,
      historicalVersionsRefreshed: sentStateLoad.history.refreshed,
      historyErrors: sentStateLoad.history.errors,
      markedAfterEmailSuccess: marked.added,
      recordsAfterRun: marked.total,
      contentHashesUpdated: hashObservation.updated,
      contentHashesPruned: hashObservation.pruned,
      contentHashesTotal: hashObservation.total,
      saved: false,
      saveError: "",
    };
    const shouldSaveState = !effectiveConfig.dryRun && sentStateLoad.safeToSend && (
      !sentStateLoad.loadedFromFile ||
      sentStateLoad.dirty ||
      marked.added > 0 ||
      hashObservation.updated > 0 ||
      hashObservation.pruned > 0
    );
    sentStateStatus.saveNeeded = shouldSaveState;
    sentStateStatus.saveReason = effectiveConfig.dryRun
      ? "乾跑模式不寫入已寄送狀態"
      : shouldSaveState
        ? ""
        : sentStateLoad.safeToSend
          ? "已寄送狀態無變更"
          : "狀態不安全，拒絕覆寫";
    if (shouldSaveState) {
      try {
        await saveSentState(sentStatePath, sentStateLoad.state);
        sentStateStatus.saved = true;
        sentStateStatus.saveReason = "已儲存已寄送狀態";
      } catch (error) {
        sentStateStatus.saveError = error instanceof Error ? error.message : String(error);
        sentStateStatus.saveReason = "已寄送狀態儲存失敗";
      }
    }

    const status = rssFallbackUsed
      ? "degraded_rss_fallback"
      : scanResult.allReadMethodsFailed || !scanResult.page.renderedPageSuccess
        ? "read_failure"
        : scanResult.partial
          ? "partial_scan"
          : !sentStateLoad.safeToSend && report.relevant.length > 0
            ? "sent_state_failure"
            : !effectiveConfig.dryRun && emailDeliveryRequired && email?.sent !== true
              ? "email_delivery_failure"
              : delivery.pending.length > 0
                ? "relevant_found"
                : report.relevant.length > 0
                  ? "already_notified"
                  : "no_related_announcements";

    log = {
      runId,
      scanMode: effectiveConfig.scanMode,
      execution: {
        startedAtUtc: startedAt.toISOString(),
        completedAtUtc: new Date().toISOString(),
        executedAtTaipei: formatTaipeiDateTime(now),
        timezone: effectiveConfig.timezone,
        windowStartUtc: new Date(now.getTime() - effectiveConfig.lookbackHours * 60 * 60 * 1000).toISOString(),
        windowEndUtc: now.toISOString(),
      },
      source: { pageUrl: effectiveConfig.pageUrl },
      methods: rssFallbackUsed ? [...new Set([...scanResult.methods, "RSS 降級備援"])] : scanResult.methods,
      page: scanResult.page,
      categories: scanResult.categories,
      counts: {
        scanned: scanResult.counts.scanned,
        recent24h: report.counts.recent24h,
        contentUpdated: contentCheck.contentUpdatedCount,
        relevant: report.counts.relevant,
        newRelevant: delivery.pending.length,
        alreadySent: delivery.alreadySent.length,
        sameVersionDuplicates: delivery.sameVersionDuplicates.length,
        skipped: report.counts.skipped,
        duplicatesRemoved: report.counts.duplicatesRemoved,
        detailAttempts: scanResult.counts.detailAttempts,
        detailSuccesses: scanResult.counts.detailSuccesses,
        detailFailures: scanResult.counts.detailFailures,
      },
      relevantAnnouncements: report.relevant,
      emailAnnouncements: delivery.pending,
      alreadySentAnnouncements: delivery.alreadySent.map(({ notice, previous }) => ({
        title: notice.title,
        publishedDate: notice.publishedDate,
        updatedDate: notice.updatedDate,
        category: notice.category,
        originalUrl: notice.originalUrl,
        firstSentAt: previous.firstSentAt || previous.lastSentAt,
        lastSentAt: previous.lastSentAt,
        reason: "相同原始公告連結與更新日期已成功寄送",
      })),
      sameVersionDuplicateAnnouncements: delivery.sameVersionDuplicates.map(({ notice }) => ({
        title: notice.title,
        publishedDate: notice.publishedDate,
        updatedDate: notice.updatedDate,
        category: notice.category,
        originalUrl: notice.originalUrl,
        reason: "本次掃描已有相同原始公告連結與更新日期，僅保留一則",
      })),
      skippedAnnouncements: report.skipped,
      rss: scanResult.rss
        ? {
            success: scanResult.rss.success !== false,
            sourceUrl: scanResult.rss.sourceUrl,
            itemCount: scanResult.rss.itemCount ?? scanResult.rss.items?.length ?? 0,
            feedsRequested: scanResult.rss.feedsRequested,
            feedsSucceeded: scanResult.rss.feedsSucceeded,
            feeds: scanResult.rss.feeds,
            lastBuildDate: scanResult.rss.lastBuildDate || "",
            fallbackUsed: rssFallbackUsed,
          }
        : { success: false, fallbackUsed: false },
      recovery: {
        ...recovery,
        rssFallbackUsed,
      },
      email,
      sentState: sentStateStatus,
      status,
      noEmailReason: email?.sent ? "" : email?.reason || "",
      failureReason: scanResult.failureReason || "",
    };
  } catch (error) {
    log = buildFailureLog({ runId, startedAt, now, config: effectiveConfig, recovery, error });
  } finally {
    await browser?.close().catch(() => {});
  }

  // Evaluate overall run health, update incident state, and send alert/recovery notification.
  const evaluation = evaluateRunHealth({
    scanMode: effectiveConfig.scanMode,
    status: log.status,
    page: log.page,
    categories: log.categories,
    counts: log.counts,
    sentState: log.sentState,
    email: log.email,
    emailDeliveryRequired,
    rssFallbackUsed,
    failureReason: log.failureReason,
    dryRun: effectiveConfig.dryRun,
  });

  const transition = planHealthTransition({
    previousState: healthStateLoad.state,
    evaluation,
    runId,
    now,
    alertCooldownHours: effectiveConfig.alertCooldownHours,
  });

  const runUrl = githubRunUrl(env);
  let alertResult = {
    action: transition.alertDecision.action,
    attempted: false,
    sent: false,
    reason: transition.alertDecision.reason,
  };

  if (transition.alertDecision.action === "alert" || transition.alertDecision.action === "recovery") {
    if (effectiveConfig.dryRun) {
      alertResult = {
        ...alertResult,
        reason: `乾跑模式（DRY_RUN=true）：略過寄送 ${transition.alertDecision.action} 通知信`,
      };
    } else if (!effectiveConfig.enableAlertEmail) {
      alertResult = {
        ...alertResult,
        reason: "已透過 ENABLE_ALERT_EMAIL=false 停用告警／恢復通知信",
      };
    } else {
      const message = transition.alertDecision.action === "alert"
        ? buildAlertEmail({
            dateKey: taipeiDateKey(now),
            log,
            health: evaluation,
            incidentSummary: transition.incidentSummary,
            runUrl,
          })
        : buildRecoveryEmail({
            dateKey: taipeiDateKey(now),
            log,
            incidentSummary: transition.incidentSummary,
            recovery: log.recovery,
            runUrl,
          });
      const deliveryResult = await sendAlertEmailImpl({
        ...message,
        config: effectiveConfig,
        env,
      });
      alertResult = {
        action: transition.alertDecision.action,
        triggerReason: transition.alertDecision.reason,
        ...deliveryResult,
      };
    }
  }

  const finalHealthState = recordAlertOutcome(transition.nextState, {
    action: transition.alertDecision.action,
    sent: alertResult.sent === true,
    now,
  });

  let healthSaved = false;
  let healthSaveError = "";
  if (!effectiveConfig.dryRun) {
    try {
      await saveHealthState(healthStatePath, finalHealthState);
      healthSaved = true;
    } catch (error) {
      healthSaveError = error instanceof Error ? error.message : String(error);
    }
  }

  log.health = {
    healthy: evaluation.healthy,
    degraded: evaluation.degraded,
    domChangedSuspected: evaluation.domChangedSuspected,
    failureSignature: evaluation.failureSignature,
    summary: evaluation.summary,
    issues: evaluation.issues,
    warnings: evaluation.warnings,
    consecutiveFailures: finalHealthState.consecutiveFailures,
    activeIncident: finalHealthState.activeIncident,
    firstFailureAt: finalHealthState.firstFailureAt,
    lastSuccessfulScanAt: finalHealthState.lastSuccessfulScanAt,
    stateLoadedFromFile: healthStateLoad.loadedFromFile,
    bootstrappedFromLogs: healthStateLoad.bootstrappedFromLogs,
    stateReadError: healthStateLoad.readError,
    stateSaved: healthSaved,
    stateSaveError: healthSaveError,
  };
  log.alert = alertResult;

  const paths = await writeRunLogs(log, now, cwd);
  await writeStepSummary(log, env);
  console.log(JSON.stringify({ ...log, logFiles: paths }, null, 2));

  if (effectiveConfig.failOnUnhealthy && !evaluation.healthy) {
    process.exitCode = 1;
  }

  return { log, paths };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
