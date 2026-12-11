import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sendMailMessage } from "../src/email.js";
import { cleanTitleMatch, rssItemsToNotices } from "../src/scrape.js";
import { run } from "../src/main.js";

test("sendMailMessage retries transient SMTP failures and stops immediately on auth error", async () => {
  let transientAttempts = 0;
  const okResult = await sendMailMessage({
    subject: "test",
    text: "body",
    html: "<p>body</p>",
    config: { recipient: "parent@example.invalid", emailRetries: 2 },
    env: { GMAIL_USERNAME: "bot@example.invalid", GMAIL_APP_PASSWORD: "secret" },
    sleep: async () => {},
    createTransportImpl: () => ({
      sendMail: async () => {
        transientAttempts += 1;
        if (transientAttempts < 3) throw new Error("ETIMEDOUT");
        return { response: "250 OK" };
      },
    }),
  });
  assert.equal(okResult.sent, true);
  assert.equal(okResult.attempts, 3);

  let authAttempts = 0;
  const authResult = await sendMailMessage({
    subject: "test",
    text: "body",
    html: "<p>body</p>",
    config: { recipient: "parent@example.invalid", emailRetries: 3 },
    env: { GMAIL_USERNAME: "bot@example.invalid", GMAIL_APP_PASSWORD: "wrong" },
    sleep: async () => {},
    createTransportImpl: () => ({
      sendMail: async () => {
        authAttempts += 1;
        const err = new Error("Invalid login: 535-5.7.8 Username and Password not accepted");
        err.code = "EAUTH";
        err.responseCode = 535;
        throw err;
      },
    }),
  });
  assert.equal(authResult.sent, false);
  assert.equal(authAttempts, 1);
});

test("cleanTitleMatch tolerates punctuation width differences while rejecting mismatched titles", () => {
  assert.equal(cleanTitleMatch("【重要】寒假課後照顧班招生簡章", "【重要】寒假課後照顧班招生簡章"), true);
  assert.equal(cleanTitleMatch("115學年度社團招生！", "115學年度社團招生!"), true);
  assert.equal(cleanTitleMatch("寒假課後照顧班招生簡章", "教師研習進修公告"), false);
});

test("end-to-end degraded RSS fallback then recovery catch-up without duplicate delivery", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "school-notifier-e2e-"));
  const env = {
    SCAN_MODE: "rendered",
    GMAIL_TO: "parent@example.invalid",
    GMAIL_USERNAME: "bot@example.invalid",
    GMAIL_APP_PASSWORD: "secret",
    LOOKBACK_HOURS: "24",
    MAX_CATCHUP_HOURS: "168",
    ENABLE_RSS_FALLBACK: "true",
    ENABLE_ALERT_EMAIL: "true",
  };

  const sentSummaries = [];
  const sentAlerts = [];
  const fakeSendSummary = async (payload) => {
    sentSummaries.push(payload);
    return { attempted: true, sent: true, attempts: 1, provider: "mock", response: "250 OK" };
  };
  const fakeSendAlert = async (payload) => {
    sentAlerts.push(payload);
    return { attempted: true, sent: true, attempts: 1, provider: "mock", response: "250 OK" };
  };

  // Day 1: healthy baseline run
  const day1 = new Date("2026-12-08T08:17:00+08:00");
  await run({
    now: day1,
    env,
    cwd,
    sendSummaryEmailImpl: fakeSendSummary,
    sendAlertEmailImpl: fakeSendAlert,
    scanImpl: async () => ({
      methods: ["rendered page", "RSS"],
      page: { opened: true, renderedPageSuccess: true, announcementListSuccess: true, rssSuccess: true },
      categories: { requested: ["校務公告"], successful: ["校務公告"], failed: [] },
      notices: [
        {
          category: "校務公告",
          title: "舊公告",
          unit: "教務處",
          listDate: "2026/12/01",
          body: "過往公告",
          originalUrl: "https://example.test/old",
        },
      ],
      rss: { sourceUrl: "https://example.test/rss", items: [], lastBuildDate: "" },
      rssFallbackEligible: false,
      rssFallbackNotices: [],
      counts: { scanned: 1, detailAttempts: 0, detailSuccesses: 0, detailFailures: 0 },
      success: true,
      partial: false,
      allReadMethodsFailed: false,
      failureReason: "",
    }),
  });
  assert.equal(sentSummaries.length, 0);
  assert.equal(sentAlerts.length, 0);

  // Day 2: rendered page fails due to DOM change, but RSS succeeds -> degraded fallback + alert
  const day2 = new Date("2026-12-09T08:17:00+08:00");
  const rssItem = {
    title: "115學年寒假課後照顧班招生簡章",
    description: "請五年級學生家長於 2026/12/20 前完成報名與繳費。",
    link: "https://www.gtes.tp.edu.tw/nss/main/freeze/example-1",
    creator: "教務處",
    pubDate: new Date("2026-12-09T01:00:00+08:00"),
    attachments: [],
  };
  const degradedRun = await run({
    now: day2,
    env,
    cwd,
    sendSummaryEmailImpl: fakeSendSummary,
    sendAlertEmailImpl: fakeSendAlert,
    scanImpl: async () => ({
      methods: ["rendered page", "RSS"],
      page: {
        opened: true,
        renderedPageSuccess: false,
        announcementListSuccess: false,
        jsShellDetected: false,
        jsShellSummary: "首頁 標題 單位 日期",
        rssSuccess: true,
        rssItemCount: 1,
      },
      categories: { requested: ["校務公告"], successful: [], failed: [] },
      notices: [],
      rss: { sourceUrl: "https://example.test/rss", items: [rssItem], lastBuildDate: "" },
      rssFallbackEligible: true,
      rssFallbackNotices: rssItemsToNotices([rssItem]),
      counts: { scanned: 0, detailAttempts: 0, detailSuccesses: 0, detailFailures: 0 },
      success: false,
      partial: false,
      allReadMethodsFailed: false,
      failureReason: "公告表格未在等待時間內載入",
    }),
  });
  assert.equal(degradedRun.log.status, "degraded_rss_fallback");
  assert.equal(degradedRun.log.health.healthy, false);
  assert.equal(degradedRun.log.health.degraded, true);
  assert.equal(sentSummaries.length, 1);
  assert.match(sentSummaries[0].subject, /^【降級備援】/);
  assert.equal(sentAlerts.length, 1);
  assert.match(sentAlerts[0].subject, /告警/);

  // Day 4: rendered page recovers -> auto catch-up expands lookbackHours to cover Day 1..4,
  // suppresses the already-emailed RSS notice, sends the missed Day 2 web-only notice, and sends recovery email!
  const day4 = new Date("2026-12-11T08:17:00+08:00");
  let observedLookbackHours = null;
  const recoveryRun = await run({
    now: day4,
    env,
    cwd,
    sendSummaryEmailImpl: fakeSendSummary,
    sendAlertEmailImpl: fakeSendAlert,
    scanImpl: async ({ config }) => {
      observedLookbackHours = config.lookbackHours;
      return {
        methods: ["rendered page", "RSS"],
        page: { opened: true, renderedPageSuccess: true, announcementListSuccess: true, rssSuccess: true },
        categories: { requested: ["校務公告"], successful: ["校務公告"], failed: [] },
        notices: [
          {
            category: "校務公告",
            title: "115學年寒假課後照顧班招生簡章",
            unit: "教務處",
            listDate: "2026/12/09",
            body: "請五年級學生家長於 2026/12/20 前完成報名與繳費。",
            originalUrl: "https://www.gtes.tp.edu.tw/nss/main/freeze/example-1",
            detail: { read: true, publishedDate: "2026/12/09", lastUpdatedDate: "2026/12/09" },
          },
          {
            category: "校務公告",
            title: "【重要】115學年度第2學期課外社團招生簡章",
            unit: "學務處",
            listDate: "2026/12/09",
            body: "適合國小五年級學生參加，請家長於 2026/12/22 前完成報名。",
            originalUrl: "https://www.gtes.tp.edu.tw/nss/main/freeze/example-2",
            detail: { read: true, publishedDate: "2026/12/09", lastUpdatedDate: "2026/12/09" },
          },
        ],
        rss: { sourceUrl: "https://example.test/rss", items: [], lastBuildDate: "" },
        rssFallbackEligible: false,
        rssFallbackNotices: [],
        counts: { scanned: 2, detailAttempts: 2, detailSuccesses: 2, detailFailures: 0 },
        success: true,
        partial: false,
        allReadMethodsFailed: false,
        failureReason: "",
      };
    },
  });

  assert.equal(observedLookbackHours, 74); // 72h gap + 2h buffer
  assert.equal(recoveryRun.log.health.healthy, true);
  assert.equal(recoveryRun.log.recovery.catchupApplied, true);
  assert.equal(recoveryRun.log.counts.alreadySent, 1);
  assert.equal(recoveryRun.log.counts.newRelevant, 1);
  assert.equal(sentSummaries.length, 2);
  assert.match(sentSummaries[1].text, /自動補掃說明/);
  assert.match(sentSummaries[1].text, /課外社團招生簡章/);
  assert.doesNotMatch(sentSummaries[1].text, /寒假課後照顧班招生簡章/);
  assert.equal(sentAlerts.length, 2);
  assert.match(sentAlerts[1].subject, /恢復正常/);

  const persistedHealth = JSON.parse(await readFile(join(cwd, "state", "health-state.json"), "utf8"));
  assert.equal(persistedHealth.activeIncident, false);
  assert.equal(persistedHealth.consecutiveFailures, 0);
});

test("RSS primary mode detects post-publication edits via content hash without re-sending old baseline notices", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "school-notifier-rss-hash-"));
  const env = {
    SCAN_MODE: "rss",
    GMAIL_TO: "parent@example.invalid",
    GMAIL_USERNAME: "bot@example.invalid",
    GMAIL_APP_PASSWORD: "secret",
    LOOKBACK_HOURS: "24",
    CONTENT_WATCH_DAYS: "30",
    RSS_RETRIES: "0",
  };

  let olderBody = "請五年級家長於 2026/12/20 前完成課後照顧班報名。";
  let olderAttachment = "簡章v1.pdf";
  const makeFeedXml = () => `<?xml version="1.0"?><rss><channel><title>校務公告</title>
    <item>
      <title><![CDATA[115學年寒假課後照顧班招生簡章]]></title>
      <description><![CDATA[<p>${olderBody}</p>]]></description>
      <link>https://www.gtes.tp.edu.tw/nss/main/freeze/example-old?vector=private</link>
      <pubDate>Sun, 06 Dec 2026 02:00:00 GMT</pubDate>
      <name>${olderAttachment}</name>
    </item>
  </channel></rss>`;

  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/xml" }),
    text: async () => makeFeedXml(),
  });

  const sentEmails = [];
  const fakeSendSummary = async (payload) => {
    sentEmails.push(payload);
    return { attempted: true, sent: true, attempts: 1, provider: "mock", response: "250 OK" };
  };

  // Day 1 (Dec 10): 4-day-old notice is outside 24h lookback -> seeded into contentHashes without spurious email
  const run1 = await run({
    now: new Date("2026-12-10T08:17:00+08:00"),
    env,
    cwd,
    fetchImpl: fakeFetch,
    sendSummaryEmailImpl: fakeSendSummary,
  });
  assert.equal(run1.log.health.healthy, true);
  assert.equal(run1.log.counts.contentUpdated, 0);
  assert.equal(sentEmails.length, 0);

  // Day 2 (Dec 11): school edits body & attachment of the old notice (pubDate stays Dec 6!)
  olderBody = "請五年級家長於 2026/12/22 前完成課後照顧班報名（延長截止日）。";
  olderAttachment = "簡章v2.pdf";
  const run2 = await run({
    now: new Date("2026-12-11T08:17:00+08:00"),
    env,
    cwd,
    fetchImpl: fakeFetch,
    sendSummaryEmailImpl: fakeSendSummary,
  });
  assert.equal(run2.log.health.healthy, true);
  assert.equal(run2.log.counts.contentUpdated >= 1, true);
  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].text, /【內容已更新】/);
  assert.match(sentEmails[0].text, /延長截止日/);

  // Day 3 (Dec 12): no further edit -> suppressed, no duplicate email
  const run3 = await run({
    now: new Date("2026-12-12T08:17:00+08:00"),
    env,
    cwd,
    fetchImpl: fakeFetch,
    sendSummaryEmailImpl: fakeSendSummary,
  });
  assert.equal(run3.log.health.healthy, true);
  assert.equal(run3.log.counts.contentUpdated, 0);
  assert.equal(sentEmails.length, 1);
});
