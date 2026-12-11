import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { CATEGORY_FEEDS } from "./config.js";
import { stripHtml, normalizeText } from "./text.js";
import { formatTaipeiDateTime } from "./time.js";

function valueOf(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "object") {
    return String(value.__cdata ?? value["#text"] ?? value.text ?? "");
  }
  return "";
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isOpaqueCreatorId(value = "") {
  return /^[0-9a-f]{24}$/iu.test(String(value).trim());
}

export function extractGuidFromUrl(url = "") {
  const match = String(url).match(/\/([a-z0-9]{20,40})(?:[/?#]|$)/iu);
  return match?.[1] ?? "";
}

export function computeNoticeContentHash({ title = "", body = "", attachments = [] } = {}) {
  const normalizedAttachments = [...new Set((attachments || []).map((item) => normalizeText(item)).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  return createHash("sha256")
    .update(JSON.stringify([normalizeText(title), normalizeText(body), normalizedAttachments]))
    .digest("hex");
}

export function parseRssXml(xml, sourceUrl = "") {
  const parser = new XMLParser({
    ignoreAttributes: false,
    cdataPropName: "__cdata",
    processEntities: true,
    trimValues: false,
  });
  const parsed = parser.parse(xml);
  const rawItems = parsed?.rss?.channel?.item ?? [];
  const items = (Array.isArray(rawItems) ? rawItems : [rawItems]).map((item) => {
    const link = valueOf(item.link).trim();
    const title = normalizeText(valueOf(item.title));
    const descriptionHtml = valueOf(item.description);
    const pubDateRaw = valueOf(item.pubDate).trim();
    const pubDate = pubDateRaw ? new Date(pubDateRaw) : null;
    const rawCreator = normalizeText(valueOf(item["dc:creator"] ?? item.creator));
    return {
      title,
      descriptionHtml,
      description: stripHtml(descriptionHtml),
      link,
      guid: valueOf(item.guid).trim() || extractGuidFromUrl(link),
      creator: rawCreator,
      pubDate: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate : null,
      pubDateRaw,
      attachments: Array.isArray(item.name)
        ? item.name.map((name) => valueOf(name).trim()).filter(Boolean)
        : valueOf(item.name).trim()
          ? [valueOf(item.name).trim()]
          : [],
    };
  });

  return {
    sourceUrl,
    title: normalizeText(valueOf(parsed?.rss?.channel?.title)),
    lastBuildDate: valueOf(parsed?.rss?.channel?.lastBuildDate).trim(),
    items: items.filter((item) => item.title || item.link),
  };
}

export async function fetchRss(sourceUrl, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(sourceUrl, {
      signal: controller.signal,
      headers: {
        accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
        "user-agent": "school-anouncement-notifier/1.0 (+GitHub Actions)",
      },
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`RSS HTTP ${response.status}`);
    }
    if (!/<rss\b/iu.test(body)) {
      throw new Error("RSS 回應內容非有效 XML/RSS 格式");
    }
    const result = parseRssXml(body, sourceUrl);
    return {
      success: true,
      status: response.status,
      contentType: response.headers.get("content-type") || "",
      bytes: Buffer.byteLength(body, "utf8"),
      ...result,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function rssItemToNotice(item, category = "RSS") {
  const dateStr = item.pubDate ? formatTaipeiDateTime(item.pubDate).slice(0, 10) : "";
  const title = normalizeText(item.title || "");
  const body = item.description || "";
  const attachments = item.attachments || [];
  const unit = isOpaqueCreatorId(item.creator) ? "" : normalizeText(item.creator || "");
  const contentHash = computeNoticeContentHash({ title, body, attachments });

  return {
    category,
    title,
    unit,
    listDate: dateStr,
    body,
    originalUrl: item.link || "",
    attachments,
    hasAttachment: attachments.length > 0,
    contentHash,
    rss: item,
    detail: {
      read: true,
      source: "rss",
      title,
      unit,
      body,
      publishedDate: dateStr,
      lastUpdatedDate: dateStr,
      originalUrl: item.link || "",
      attachments,
    },
  };
}

export async function scanCategoryRssFeeds({
  feeds = CATEGORY_FEEDS,
  config = {},
  fetchImpl = fetch,
  sleep = defaultSleep,
} = {}) {
  const maxAttempts = Math.max(1, (config.rssRetries ?? 2) + 1);
  const timeoutMs = config.rssTimeoutMs ?? 20_000;
  const notices = [];
  const feedResults = [];
  const successfulCategories = [];
  const failedCategories = [];
  let totalItems = 0;

  for (const feed of feeds) {
    let lastError = null;
    let succeeded = false;
    let attemptsUsed = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attemptsUsed = attempt;
      try {
        const result = await fetchRss(feed.url, { fetchImpl, timeoutMs });
        const feedNotices = result.items.map((item) => rssItemToNotice(item, feed.category));
        notices.push(...feedNotices);
        totalItems += result.items.length;
        successfulCategories.push(feed.category);
        feedResults.push({
          category: feed.category,
          feedId: feed.feedId || "",
          sourceUrl: feed.url,
          success: true,
          status: result.status,
          itemCount: result.items.length,
          lastBuildDate: result.lastBuildDate,
          attempts: attemptsUsed,
        });
        succeeded = true;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          await sleep(1_000 * attempt);
        }
      }
    }

    if (!succeeded) {
      const reason = lastError instanceof Error ? lastError.message : String(lastError);
      failedCategories.push({
        category: feed.category,
        success: false,
        notices: 0,
        attempts: attemptsUsed,
        sourceUrl: feed.url,
        reason,
      });
      feedResults.push({
        category: feed.category,
        feedId: feed.feedId || "",
        sourceUrl: feed.url,
        success: false,
        itemCount: 0,
        attempts: attemptsUsed,
        error: reason,
      });
    }
  }

  const allSucceeded = failedCategories.length === 0 && successfulCategories.length === feeds.length;
  const anySucceeded = successfulCategories.length > 0;
  const partial = anySucceeded && failedCategories.length > 0;
  const failureReason = allSucceeded
    ? ""
    : !anySucceeded
      ? `所有分類 RSS 讀取失敗（${failedCategories.map((item) => `${item.category}: ${item.reason}`).slice(0, 3).join("；")}）`
      : `部分分類 RSS 讀取失敗（${failedCategories.length}/${feeds.length}）：${failedCategories.map((item) => item.category).join("、")}`;

  return {
    methods: ["RSS (9 categories)"],
    page: {
      opened: anySucceeded,
      renderedPageSuccess: true,
      announcementListSuccess: anySucceeded && notices.length > 0,
      responseStatus: anySucceeded ? 200 : null,
      loadAttempts: 1,
      layoutMode: "rss-9-categories",
      jsShellDetected: false,
      jsShellSummary: "",
      rssUrl: feeds[0]?.url || "",
      rssSuccess: allSucceeded,
      rssAnySuccess: anySucceeded,
      rssFeedsRequested: feeds.length,
      rssFeedsSucceeded: successfulCategories.length,
      rssItemCount: totalItems,
      rssError: failureReason,
      searchEngineBackup: null,
    },
    categories: {
      requested: feeds.map((item) => item.category),
      successful: successfulCategories,
      failed: failedCategories,
    },
    feeds: feedResults,
    notices,
    rss: {
      success: allSucceeded,
      sourceUrl: `${feeds.length} category RSS feeds`,
      itemCount: totalItems,
      feedsSucceeded: successfulCategories.length,
      feedsRequested: feeds.length,
      feeds: feedResults,
      lastBuildDate: feedResults.find((item) => item.lastBuildDate)?.lastBuildDate || "",
    },
    rssFallbackEligible: false,
    rssFallbackNotices: [],
    counts: {
      scanned: notices.length,
      detailAttempts: 0,
      detailSuccesses: 0,
      detailFailures: 0,
    },
    success: allSucceeded,
    partial,
    allReadMethodsFailed: !anySucceeded,
    failureReason,
  };
}
