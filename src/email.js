import nodemailer from "nodemailer";
import { escapeHtml } from "./text.js";

function displayCount(count) {
  return Number.isFinite(count) ? count : 0;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPermanentAuthError(error) {
  const code = String(error?.code || "");
  const responseCode = Number(error?.responseCode || 0);
  const message = String(error?.message || "");
  return (
    code === "EAUTH" ||
    responseCode === 535 ||
    responseCode === 534 ||
    /invalid login|username and password not accepted|application-specific password/iu.test(message)
  );
}

export function buildEmailSubject(dateKey, report, { degradedMode = false } = {}) {
  const date = String(dateKey).replace(/-/g, "/");
  const mustRead = report.relevant.filter((item) => item.bucket === "今天必看").length;
  const participate = report.relevant.filter((item) => item.bucket === "適合女兒參加").length;
  const prefix = degradedMode ? "【降級備援】" : "";
  return `${prefix}【古亭國小公告摘要】${date}｜必看 ${mustRead} 則、可參加 ${participate} 則`;
}

function renderTextNotice(item) {
  return [
    `- ${item.title}`,
    `  發布日期：${item.publishedDate || "未提供"}｜更新日期：${item.updatedDate || "未提供"}`,
    `  分類：${item.category}｜優先級：${item.priority}`,
    `  適合原因：${item.reason}`,
    `  家長需要做什麼：${item.action}`,
    `  截止／重要日期：${item.deadline}`,
    `  摘要：${item.summary}`,
    `  原始連結：${item.originalUrl || "未取得"}`,
  ].join("\n");
}

function renderHtmlNotice(item) {
  return `<article style="margin:0 0 18px;padding:0 0 14px;border-bottom:1px solid #ddd">
  <h3 style="margin:0 0 6px;font-size:16px">${escapeHtml(item.title)}</h3>
  <p style="margin:4px 0;color:#555">發布日期：${escapeHtml(item.publishedDate || "未提供")}｜更新日期：${escapeHtml(item.updatedDate || "未提供")}｜分類：${escapeHtml(item.category)}｜優先級：${escapeHtml(item.priority)}</p>
  <p style="margin:4px 0"><strong>適合原因：</strong>${escapeHtml(item.reason)}</p>
  <p style="margin:4px 0"><strong>家長需要做什麼：</strong>${escapeHtml(item.action)}</p>
  <p style="margin:4px 0"><strong>截止／重要日期：</strong>${escapeHtml(item.deadline)}</p>
  <p style="margin:4px 0"><strong>摘要：</strong>${escapeHtml(item.summary)}</p>
  <p style="margin:4px 0"><a href="${escapeHtml(item.originalUrl || "#")}">查看原始公告</a></p>
</article>`;
}

export function buildEmail({
  dateKey,
  report,
  degradedMode = false,
  lookbackHours = 24,
  catchupApplied = false,
}) {
  const subject = buildEmailSubject(dateKey, report, { degradedMode });
  const groups = ["今天必看", "適合女兒參加", "家長知道即可"];
  const textSections = [];
  const htmlSections = [];

  for (const group of groups) {
    const items = report.relevant.filter((item) => item.bucket === group);
    textSections.push(`【${group}】${items.length} 則`);
    textSections.push(items.length ? items.map(renderTextNotice).join("\n\n") : "（無）");
    htmlSections.push(`<h2 style="font-size:18px;margin:22px 0 10px">【${escapeHtml(group)}】${items.length} 則</h2>`);
    htmlSections.push(items.length ? items.map(renderHtmlNotice).join("\n") : "<p>（無）</p>");
  }

  const windowLabel = lookbackHours === 24 ? "最近 24 小時" : `最近 ${lookbackHours} 小時`;
  const bannersText = [];
  const bannersHtml = [];
  if (degradedMode) {
    bannersText.push("⚠️ 注意：學校公告網頁表格目前讀取異常，本封摘要係由 RSS 降級備援產生，可能缺少未收錄於 RSS 的公告。系統已同步送出異常告警。");
    bannersHtml.push(
      '<div style="margin:0 0 14px;padding:12px 14px;background:#fff4e5;border-left:4px solid #d97706;color:#7c2d12"><strong>⚠️ 降級備援模式：</strong>學校公告網頁表格目前讀取異常，本封摘要改由 RSS 降級產生，可能缺少未收錄於 RSS 的公告。系統已同步送出異常告警。</div>',
    );
  }
  if (catchupApplied && lookbackHours > 24) {
    bannersText.push(`ℹ️ 自動補掃說明：因先前掃描曾中斷，本次已自動將回溯視窗擴大至最近 ${lookbackHours} 小時，以補寄斷層期間漏掉的新公告（已寄送過者自動略過）。`);
    bannersHtml.push(
      `<div style="margin:0 0 14px;padding:10px 14px;background:#eff6ff;border-left:4px solid #2563eb;color:#1e3a8a"><strong>ℹ️ 自動補掃說明：</strong>因先前掃描曾中斷，本次已自動將回溯視窗擴大至最近 ${escapeHtml(String(lookbackHours))} 小時，補寄斷層期間的新公告（已寄送過者自動略過）。</div>`,
    );
  }

  const text = [
    `古亭國小${windowLabel}公告摘要`,
    ...(bannersText.length ? ["", ...bannersText] : []),
    "",
    ...textSections,
    "",
    `${windowLabel}新增或更新：${displayCount(report.counts.recent24h)} 則；符合條件：${displayCount(report.counts.relevant)} 則。`,
  ].join("\n");
  const html = `<div style="font-family:Arial,'Microsoft JhengHei',sans-serif;line-height:1.6;color:#222">
  <p>古亭國小${escapeHtml(windowLabel)}公告摘要</p>
  ${bannersHtml.join("\n  ")}
  ${htmlSections.join("\n")}
  <p style="color:#666">${escapeHtml(windowLabel)}新增或更新：${displayCount(report.counts.recent24h)} 則；符合條件：${displayCount(report.counts.relevant)} 則。</p>
</div>`;

  return { subject, text, html };
}

export function buildAlertEmail({ dateKey, log, health, incidentSummary, runUrl = "" }) {
  const date = String(dateKey).replace(/-/g, "/");
  const count = incidentSummary?.consecutiveFailures || 1;
  const titleTag = health.degraded ? "降級備援運作中" : "掃描異常";
  const subject = `【古亭國小公告掃描告警】${date}｜${titleTag}（連續第 ${count} 次）`;

  const issueLines = (health.issues || []).map(
    (issue) => `- [${issue.code}] ${issue.message}`,
  );
  const hints = [];
  if (health.issues?.some((item) => item.code === "rss_all_failed")) {
    hints.push("全部 9 個分類 RSS 均讀取失敗，請確認學校網站是否維護中，或檢查 src/config.js 的 CATEGORY_FEEDS 連結是否異動。");
  }
  if (health.domChangedSuspected) {
    hints.push("頁面有回應但表格或詳細頁未依預期解析，極可能是學校網站前端版面／DOM 結構改版，請檢查 src/scrape.js 的 selector。");
  }
  if (health.issues?.some((item) => item.code === "partial_scan")) {
    hints.push("部分分類掃描失敗，請檢視 logs/latest.json 的 categories.failed 欄位確認失敗分類（若為 RSS 模式，可能該分類 Feed ID 已異動）。");
  }
  if (health.issues?.some((item) => item.code === "sent_state_failure" || item.code === "sent_state_save_failure")) {
    hints.push("已寄送狀態檔異常，請檢查 state/sent-announcements.json 格式，必要時執行 npm run bootstrap-state 重建。");
  }
  if (health.degraded) {
    hints.push("本次已自動啟用 RSS 降級備援送出急迫公告；待主網頁解析修復後，系統將自動擴大回溯視窗補掃遺漏項目。");
  }

  const textLines = [
    `古亭國小公告每日掃描偵測到異常（連續第 ${count} 次）。`,
    "",
    `執行時間（台北）：${log.execution?.executedAtTaipei || ""}`,
    `掃描狀態：${log.status}`,
    `首次異常時間（UTC）：${incidentSummary?.firstFailureAt || log.execution?.completedAtUtc || ""}`,
    `頁面開啟：${log.page?.opened ? "是" : "否"}（HTTP ${log.page?.responseStatus ?? "未知"}）`,
    `網頁表格讀取：${log.page?.renderedPageSuccess ? "成功" : "失敗"}｜RSS 讀取：${log.page?.rssSuccess ? `成功（${log.page?.rssItemCount || 0} 筆）` : "失敗"}`,
    `分類成功：${log.categories?.successful?.length || 0}/${log.categories?.requested?.length || 0}｜掃描筆數：${log.counts?.scanned || 0}`,
    "",
    "【偵測到的異常項目】",
    ...(issueLines.length ? issueLines : [`- ${health.summary}`]),
    ...(hints.length ? ["", "【建議排查方向】", ...hints.map((hint) => `- ${hint}`)] : []),
    ...(runUrl ? ["", `GitHub Actions 執行紀錄：${runUrl}`] : []),
  ];

  const htmlIssues = (health.issues || [])
    .map((issue) => `<li><code>${escapeHtml(issue.code)}</code>：${escapeHtml(issue.message)}</li>`)
    .join("");
  const htmlHints = hints.map((hint) => `<li>${escapeHtml(hint)}</li>`).join("");

  const html = `<div style="font-family:Arial,'Microsoft JhengHei',sans-serif;line-height:1.6;color:#222">
  <div style="padding:12px 14px;background:#fef2f2;border-left:4px solid #dc2626;color:#7f1d1d;margin-bottom:14px">
    <strong>古亭國小公告掃描異常告警</strong>（連續第 ${escapeHtml(String(count))} 次）
  </div>
  <p>
    執行時間（台北）：${escapeHtml(log.execution?.executedAtTaipei || "")}<br>
    掃描狀態：<code>${escapeHtml(log.status || "")}</code><br>
    首次異常時間（UTC）：${escapeHtml(incidentSummary?.firstFailureAt || log.execution?.completedAtUtc || "")}<br>
    頁面開啟：${log.page?.opened ? "是" : "否"}（HTTP ${escapeHtml(String(log.page?.responseStatus ?? "未知"))}）<br>
    網頁表格讀取：${log.page?.renderedPageSuccess ? "成功" : "失敗"}｜RSS 讀取：${log.page?.rssSuccess ? `成功（${escapeHtml(String(log.page?.rssItemCount || 0))} 筆）` : "失敗"}<br>
    分類成功：${escapeHtml(String(log.categories?.successful?.length || 0))}/${escapeHtml(String(log.categories?.requested?.length || 0))}｜掃描筆數：${escapeHtml(String(log.counts?.scanned || 0))}
  </p>
  <h3 style="font-size:16px">偵測到的異常項目</h3>
  <ul>${htmlIssues || `<li>${escapeHtml(health.summary)}</li>`}</ul>
  ${htmlHints ? `<h3 style="font-size:16px">建議排查方向</h3><ul>${htmlHints}</ul>` : ""}
  ${runUrl ? `<p><a href="${escapeHtml(runUrl)}">查看 GitHub Actions 執行紀錄</a></p>` : ""}
</div>`;

  return { subject, text: textLines.join("\n"), html };
}

export function buildRecoveryEmail({ dateKey, log, incidentSummary, recovery, runUrl = "" }) {
  const date = String(dateKey).replace(/-/g, "/");
  const prevCount = incidentSummary?.consecutiveFailures || 0;
  const subject = `【古亭國小公告掃描恢復正常】${date}｜已結束連續 ${prevCount} 次異常`;

  const textLines = [
    "古亭國小公告每日掃描已恢復正常運作。",
    "",
    `恢復時間（台北）：${log.execution?.executedAtTaipei || ""}`,
    `先前故障起訖（UTC）：${incidentSummary?.firstFailureAt || "未知"} ～ ${incidentSummary?.lastFailureAt || "未知"}`,
    `先前連續異常次數：${prevCount} 次`,
    `先前失敗原因：${incidentSummary?.lastFailureReason || "未記錄"}`,
    "",
    "【本次掃描與補救摘要】",
    `- 掃描分類：${log.categories?.successful?.length || 0}/${log.categories?.requested?.length || 0} 成功`,
    `- 掃描總筆數：${log.counts?.scanned || 0} 筆`,
    `- 實際回溯視窗：${recovery?.effectiveLookbackHours || 24} 小時${recovery?.catchupApplied ? "（已自動擴大補掃）" : ""}`,
    `- 本次新通知公告：${log.counts?.newRelevant || 0} 則（已寄出：${log.email?.sent ? "是" : "否"}）`,
    ...(runUrl ? ["", `GitHub Actions 執行紀錄：${runUrl}`] : []),
  ];

  const html = `<div style="font-family:Arial,'Microsoft JhengHei',sans-serif;line-height:1.6;color:#222">
  <div style="padding:12px 14px;background:#ecfdf5;border-left:4px solid #16a34a;color:#14532d;margin-bottom:14px">
    <strong>古亭國小公告掃描已恢復正常</strong>（已結束連續 ${escapeHtml(String(prevCount))} 次異常）
  </div>
  <p>
    恢復時間（台北）：${escapeHtml(log.execution?.executedAtTaipei || "")}<br>
    先前故障起訖（UTC）：${escapeHtml(incidentSummary?.firstFailureAt || "未知")} ～ ${escapeHtml(incidentSummary?.lastFailureAt || "未知")}<br>
    先前失敗原因：${escapeHtml(incidentSummary?.lastFailureReason || "未記錄")}
  </p>
  <h3 style="font-size:16px">本次掃描與補救摘要</h3>
  <ul>
    <li>掃描分類：${escapeHtml(String(log.categories?.successful?.length || 0))}/${escapeHtml(String(log.categories?.requested?.length || 0))} 成功</li>
    <li>掃描總筆數：${escapeHtml(String(log.counts?.scanned || 0))} 筆</li>
    <li>實際回溯視窗：${escapeHtml(String(recovery?.effectiveLookbackHours || 24))} 小時${recovery?.catchupApplied ? "（已自動擴大補掃）" : ""}</li>
    <li>本次新通知公告：${escapeHtml(String(log.counts?.newRelevant || 0))} 則（摘要信已寄出：${log.email?.sent ? "是" : "否"}）</li>
  </ul>
  ${runUrl ? `<p><a href="${escapeHtml(runUrl)}">查看 GitHub Actions 執行紀錄</a></p>` : ""}
</div>`;

  return { subject, text: textLines.join("\n"), html };
}

export async function sendMailMessage({
  subject,
  text,
  html,
  config,
  env = process.env,
  failurePrefix = "寄信失敗",
  createTransportImpl = nodemailer.createTransport,
  sleep = defaultSleep,
}) {
  const recipient = String(config?.recipient || "").trim();
  const username = env.GMAIL_USERNAME || env.SMTP_USER;
  const password = (env.GMAIL_APP_PASSWORD || env.SMTP_PASS || "").replace(/\s/g, "");
  if (!recipient) {
    return {
      attempted: false,
      sent: false,
      attempts: 0,
      provider: "Gmail SMTP",
      reason: `${failurePrefix}：未設定 GMAIL_TO（收件地址 Secret）`,
    };
  }
  if (!username || !password) {
    return {
      attempted: false,
      sent: false,
      attempts: 0,
      provider: "Gmail SMTP",
      reason: `${failurePrefix}：未設定 GMAIL_USERNAME/GMAIL_APP_PASSWORD（或 SMTP_USER/SMTP_PASS）`,
    };
  }

  const maxAttempts = Math.max(1, (config?.emailRetries ?? 2) + 1);
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const transporter = createTransportImpl({
      host: env.SMTP_HOST || "smtp.gmail.com",
      port: Number(env.SMTP_PORT || 465),
      secure: String(env.SMTP_SECURE || "true") !== "false",
      auth: { user: username, pass: password },
    });

    try {
      const info = await transporter.sendMail({
        from: env.GMAIL_FROM || username,
        to: recipient,
        subject,
        text,
        html,
      });
      return {
        attempted: true,
        sent: true,
        attempts: attempt,
        provider: "Gmail SMTP",
        response: info?.response || "SMTP accepted",
      };
    } catch (error) {
      lastError = error;
      if (isPermanentAuthError(error) || attempt >= maxAttempts) {
        break;
      }
      await sleep(1_000 * attempt);
    }
  }

  return {
    attempted: true,
    sent: false,
    attempts: maxAttempts,
    provider: "Gmail SMTP",
    reason: `${failurePrefix}：${lastError instanceof Error ? lastError.message : String(lastError)}`,
  };
}

export async function sendSummaryEmail(options) {
  return sendMailMessage({
    ...options,
    failurePrefix: "有相關公告但寄信失敗",
  });
}

export async function sendAlertEmail(options) {
  return sendMailMessage({
    ...options,
    failurePrefix: "系統告警信寄送失敗",
  });
}
