import { fetchRss } from "./rss.js";
import { formatTaipeiDateTime, isDateOnlyWithinRecentWindow, parseTaipeiDateOnly } from "./time.js";
import { normalizeForMatch, normalizeText, stripHtml, truncate } from "./text.js";
import { CATEGORY_NAMES } from "./config.js";

const ANNOUNCEMENT_TABLE_SELECTOR = [
  "div.tab-content table.ct-table",
  "div.tab-content table",
  "li.tdset table",
  "table.ct-table",
].join(", ");

export class ScanError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ScanError";
    this.details = details;
  }
}

function cssAttribute(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function categorySelector(category) {
  return `a[role="tab"][title="${cssAttribute(category)}"]`;
}

function extractAfterLabel(text, label) {
  return normalizeText(String(text || "").replace(label, "").replace(/\|/g, ""));
}

function extractOriginalUrl(href) {
  if (!href) return "";
  const match = String(href).match(/^mailto:\?body=(.+)$/u);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1].replace(/&amp;/g, "&"));
  } catch {
    return match[1];
  }
}

function findRssMatch(items, notice) {
  if (!items?.length) return null;
  const exactMatches = items.filter((item) => item.title === notice.title);
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) {
    const listDate = parseTaipeiDateOnly(notice.listDate)?.date?.getTime() ?? Number.NaN;
    return [...exactMatches].sort((a, b) => {
      const aDate = a.pubDate?.getTime() ?? Number.NaN;
      const bDate = b.pubDate?.getTime() ?? Number.NaN;
      const aDistance = Number.isFinite(listDate) && Number.isFinite(aDate)
        ? Math.abs(aDate - listDate)
        : Number.POSITIVE_INFINITY;
      const bDistance = Number.isFinite(listDate) && Number.isFinite(bDate)
        ? Math.abs(bDate - listDate)
        : Number.POSITIVE_INFINITY;
      return aDistance - bDistance;
    })[0];
  }
  const normalized = normalizeText(notice.title);
  const byNormalized = items.find((item) => normalizeText(item.title) === normalized);
  if (byNormalized) return byNormalized;
  const matchedKey = normalizeForMatch(notice.title);
  return items.find((item) => normalizeForMatch(item.title) === matchedKey) || null;
}

export function rssItemsToNotices(rssItems = []) {
  return rssItems
    .filter((item) => item && (item.title || item.link))
    .map((item) => {
      const dateStr = item.pubDate ? formatTaipeiDateTime(item.pubDate).slice(0, 10) : "";
      return {
        category: "RSS 降級備援",
        title: normalizeText(item.title || ""),
        unit: normalizeText(item.creator || ""),
        listDate: dateStr,
        body: item.description || "",
        originalUrl: item.link || "",
        rss: item,
        detail: {
          read: false,
          publishedDate: dateStr,
          lastUpdatedDate: dateStr,
          originalUrl: item.link || "",
          attachments: item.attachments || [],
          source: "rss-fallback",
        },
      };
    });
}

function likelyRecentFromList(notice, now, hours) {
  const parsed = parseTaipeiDateOnly(notice.listDate, now);
  return Boolean(parsed && isDateOnlyWithinRecentWindow(parsed, now, hours));
}

async function currentCategoryTitles(page) {
  return page.locator('a[role="tab"][title]').evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("title")).filter(Boolean),
  );
}

async function scrollTabsToFind(page, category, directionLabel, maxSteps) {
  const seen = new Set();
  for (let step = 0; step < maxSteps; step += 1) {
    const titles = await currentCategoryTitles(page);
    if (titles.includes(category)) return true;
    const signature = titles.join("|");
    if (seen.has(signature)) break;
    seen.add(signature);
    const button = page.locator(`button[aria-label="${directionLabel}"]`).first();
    if (!(await button.count()) || !(await button.isEnabled())) break;
    await button.click({ timeout: 10_000 });
    await page.waitForTimeout(180);
  }
  return (await currentCategoryTitles(page)).includes(category);
}

async function makeVisible(page, category, maxSteps = CATEGORY_NAMES.length + 3) {
  if ((await currentCategoryTitles(page)).includes(category)) return true;
  if (await scrollTabsToFind(page, category, "下一個", maxSteps)) return true;
  if (await scrollTabsToFind(page, category, "上一個", maxSteps)) return true;
  return false;
}

async function activeCategoryContainer(page, category) {
  const selector = categorySelector(category);

  // 1. Legacy NSS layout: the active <li class="tdset active"> directly wraps <table>.
  const legacyActive = page.locator(`li.tdset.active:has(${selector})`).first();
  if ((await legacyActive.count()) && (await legacyActive.locator("table").count())) {
    return { container: legacyActive, layoutMode: "legacy-tdset" };
  }
  const legacyAncestor = page.locator(selector).locator("xpath=ancestor::li[1]").first();
  if ((await legacyAncestor.count()) && (await legacyAncestor.locator("table").count())) {
    return { container: legacyAncestor, layoutMode: "legacy-tdset" };
  }

  // 2. Current NSS layout (since 2026-11-26): tabs live in ul.nav-tabs and the
  //    announcement table + pagination live in a sibling div.tab-content inside
  //    the same module container.
  const moduleTabContent = page
    .locator(selector)
    .locator('xpath=ancestor::div[.//div[contains(@class,"tab-content")]//table][1]')
    .locator("div.tab-content:has(table)")
    .first();
  if (await moduleTabContent.count()) {
    return { container: moduleTabContent, layoutMode: "tab-content" };
  }

  // 3. Fallback: first visible tab-content containing a table, or table's wrapper div.
  const anyTabContent = page.locator("div.tab-content:has(table)").first();
  if (await anyTabContent.count()) {
    return { container: anyTabContent, layoutMode: "tab-content-fallback" };
  }

  const ctTableParent = page.locator("table.ct-table").first().locator("xpath=ancestor::div[2]").first();
  if (await ctTableParent.count()) {
    return { container: ctTableParent, layoutMode: "table-fallback" };
  }

  return { container: page.locator("body"), layoutMode: "body-fallback" };
}

async function isCategorySelected(link) {
  const ariaSelected = await link.getAttribute("aria-selected").catch(() => null);
  if (ariaSelected === "true") return true;
  const className = await link.getAttribute("class").catch(() => "");
  if (/\bactive\b/u.test(className || "")) return true;
  const parentClass = await link
    .locator("xpath=ancestor::li[1]")
    .getAttribute("class")
    .catch(() => "");
  return /\bactive\b/u.test(parentClass || "");
}

async function selectCategory(page, category) {
  if (!(await makeVisible(page, category))) {
    throw new ScanError(`找不到公告分類：${category}`, { category });
  }
  const link = page.locator(categorySelector(category)).first();
  const alreadySelected = await isCategorySelected(link);
  const { container: beforeContainer } = await activeCategoryContainer(page, category);
  const previousFirstRow = await beforeContainer.locator("table tbody tr").first().innerText().catch(() => "");

  await link.click({ timeout: 15_000 });
  // The tab's aria-selected state changes before the Vue table finishes its
  // asynchronous fetch. Do not read the previous category's table.
  await page.waitForTimeout(alreadySelected ? 400 : 1_200);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const selected = await isCategorySelected(link);
    const { container, layoutMode } = await activeCategoryContainer(page, category);
    const tableCount = await container.locator("table").count();
    const firstRow = await container.locator("table tbody tr").first().innerText().catch(() => "");
    const tableSettled = alreadySelected || firstRow !== previousFirstRow || attempt >= 5;
    if (selected && tableCount > 0 && tableSettled) {
      return { container, layoutMode };
    }
    await page.waitForTimeout(200);
  }
  throw new ScanError(`公告分類未完成載入：${category}`, { category });
}

async function closeDetail(page) {
  // The site labels this control visually as 「回上一頁」. It is not an
  // aria-labelled close button in the current site markup.
  const close = page.locator("button").filter({ hasText: "回上一頁" }).first();
  if (await close.count()) {
    await close.click({ timeout: 10_000 });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!(await page.locator("#printHere").count())) return;
      await page.waitForTimeout(100);
    }
  }
}

export function cleanTitleMatch(expectedTitle, detailTitle) {
  const left = normalizeText(expectedTitle);
  const right = normalizeText(detailTitle);
  if (!left || !right) return true;
  if (left === right) return true;
  return normalizeForMatch(left) === normalizeForMatch(right);
}

async function readDetail(page, rowLocator, timeoutMs, expectedTitle = "") {
  const link = rowLocator.locator("a").first();
  await link.click({ timeout: timeoutMs });
  const detailRoot = page.locator("#printHere").first();
  await detailRoot.waitFor({ state: "visible", timeout: timeoutMs });

  const title = normalizeText(await detailRoot.locator("h3").first().innerText().catch(() => ""));
  const unitText = await detailRoot.locator('span[remark="發布單位："]').first().locator("xpath=..").innerText().catch(() => "");
  const body = normalizeText(await detailRoot.locator("div.htmldisplay").first().innerText().catch(() => ""));
  const publishedText = await detailRoot.locator('span[remark="發佈日期："]').first().locator("xpath=..").innerText().catch(() => "");
  const updatedText = await detailRoot.locator('span[remark="最後更新日期："]').first().locator("xpath=..").innerText().catch(() => "");
  // The share/mail link sits beside #printHere rather than inside it.
  const originalMailto = await page.locator('a[href^="mailto:"]').first().getAttribute("href").catch(() => "");
  const attachments = await detailRoot.locator("a[download]").evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("download") || element.textContent || "").map((value) => value.trim()).filter(Boolean),
  ).catch(() => []);

  const result = {
    read: true,
    title,
    unit: extractAfterLabel(unitText, "發布單位："),
    body,
    publishedDate: extractAfterLabel(publishedText, "發佈日期："),
    lastUpdatedDate: extractAfterLabel(updatedText, "最後更新日期："),
    originalUrl: extractOriginalUrl(originalMailto),
    attachments,
  };
  if (expectedTitle && title && !cleanTitleMatch(expectedTitle, title)) {
    await closeDetail(page).catch(() => {});
    throw new ScanError("詳細頁標題與公告列表不一致，拒絕使用可能錯配的內容", {
      expectedTitle,
      detailTitle: title,
    });
  }
  await closeDetail(page);
  return result;
}

async function readDetailWithRetry(page, rowLocator, timeoutMs, expectedTitle, retries = 1) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await readDetail(page, rowLocator, timeoutMs, expectedTitle);
    } catch (error) {
      lastError = error;
      await closeDetail(page).catch(() => {});
      if (attempt < retries) {
        await page.waitForTimeout(400 * (attempt + 1));
      }
    }
  }
  throw lastError;
}

async function extractRowMetadata(row) {
  return row.evaluate((tr) => {
    const tds = [...tr.querySelectorAll("td")];
    if (tds.length < 3) return null;
    const titleCell = tds[0];
    const themeNode = titleCell.querySelector('.list-theme, [remark="標題"]') || titleCell;
    const clone = themeNode.cloneNode(true);
    clone.querySelectorAll('.sr-only, [aria-hidden="true"], .download_rect, .top_rect, svg').forEach((node) => {
      node.remove();
    });
    const hasAttachment = Boolean(
      titleCell.querySelector('.download_rect, [remark="附件"]') ||
        /內有附件/u.test(titleCell.textContent || ""),
    );
    return {
      title: clone.textContent || "",
      unit: tds[1]?.textContent || "",
      listDate: tds[2]?.textContent || "",
      hasAttachment,
    };
  });
}

async function tableSignature(active) {
  const firstRows = await active.locator("table tbody tr").evaluateAll((rows) =>
    rows.slice(0, 3).map((row) => row.innerText.trim()).join("||"),
  ).catch(() => "");
  const currentPage = await active.locator("button").evaluateAll((buttons) =>
    buttons
      .filter((button) => {
        const label = button.getAttribute("aria-label") || "";
        if (label === "上一頁" || label === "下一頁" || label === "上一個" || label === "下一個") {
          return false;
        }
        return button.disabled || /\bactive\b/u.test(button.className) || label.startsWith("目前頁面");
      })
      .map((button) => (button.textContent || "").trim())
      .filter(Boolean),
  ).catch(() => []);
  return `${currentPage.join("|")}::${firstRows}`;
}

async function readRowsOnPage(page, active, category, options) {
  const rows = active.locator("table tbody tr");
  const count = await rows.count();
  const notices = [];
  let detailAttempts = 0;
  let detailSuccesses = 0;
  let detailFailures = 0;

  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    const meta = await extractRowMetadata(row);
    if (!meta) continue;
    const title = normalizeText(meta.title);
    const unit = normalizeText(meta.unit);
    const listDate = normalizeText(meta.listDate);
    if (!title || !listDate) continue;

    const notice = {
      category,
      title,
      unit,
      listDate,
      hasAttachment: Boolean(meta.hasAttachment),
      detail: null,
      originalUrl: "",
    };
    const rssMatch = findRssMatch(options.rssItems, notice);
    if (rssMatch) notice.rss = rssMatch;
    const shouldReadDetail =
      options.detailScanMode === "all" ||
      likelyRecentFromList(notice, options.now, options.lookbackHours) ||
      Boolean(
        rssMatch?.pubDate &&
          rssMatch.pubDate.getTime() >= options.now.getTime() - options.lookbackHours * 60 * 60 * 1000,
      );

    if (shouldReadDetail) {
      detailAttempts += 1;
      try {
        notice.detail = await readDetailWithRetry(
          page,
          row,
          options.detailTimeoutMs,
          title,
          options.detailRetries ?? 1,
        );
        notice.body = notice.detail.body || "";
        notice.originalUrl = notice.detail.originalUrl || rssMatch?.link || "";
        detailSuccesses += 1;
      } catch (error) {
        detailFailures += 1;
        notice.detail = { read: false, error: error instanceof Error ? error.message : String(error) };
        await closeDetail(page).catch(() => {});
      }
    }
    notices.push(notice);
  }

  return { notices, detailAttempts, detailSuccesses, detailFailures };
}

async function clickNextPage(page, active, category) {
  const next = active.locator('button[aria-label="下一頁"]').first();
  if (!(await next.count()) || !(await next.isEnabled())) return false;

  const deadline = Date.now() + 15_000;
  let disabledSince = null;
  let lastError = null;
  while (Date.now() < deadline) {
    if (await next.isEnabled()) {
      disabledSince = null;
      try {
        await next.click({ timeout: 1_000 });
        return true;
      } catch (error) {
        lastError = error;
      }
    } else {
      disabledSince ??= Date.now();
      // Vue briefly disables the control while refreshing the table. If it
      // stays disabled, this is the last page rather than a category failure.
      if (Date.now() - disabledSince >= 3_000) return false;
    }
    await page.waitForTimeout(200);
  }

  throw new ScanError(`公告分類下一頁按鈕無法穩定點擊：${category}`, {
    category,
    cause: lastError instanceof Error ? lastError.message : String(lastError || "timeout"),
  });
}

async function scanCategory(page, category, options) {
  const notices = [];
  let detailAttempts = 0;
  let detailSuccesses = 0;
  let detailFailures = 0;
  const signatures = new Set();

  for (let pageNumber = 1; pageNumber <= options.maxPagesPerCategory; pageNumber += 1) {
    const { container: active } = await activeCategoryContainer(page, category);
    const firstSignature = (await tableSignature(active)) || `page-${pageNumber}`;
    if (signatures.has(firstSignature)) break;
    signatures.add(firstSignature);

    const pageResult = await readRowsOnPage(page, active, category, options);
    notices.push(...pageResult.notices);
    detailAttempts += pageResult.detailAttempts;
    detailSuccesses += pageResult.detailSuccesses;
    detailFailures += pageResult.detailFailures;

    if (!(await clickNextPage(page, active, category))) break;
    let pageChanged = false;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const { container: refreshed } = await activeCategoryContainer(page, category);
      const nextSignature = await tableSignature(refreshed);
      if (nextSignature && nextSignature !== firstSignature) {
        pageChanged = true;
        break;
      }
      await page.waitForTimeout(200);
    }
    if (!pageChanged) break;
  }

  return { notices, detailAttempts, detailSuccesses, detailFailures };
}

async function searchEngineBackup(pageUrl) {
  const query = encodeURIComponent(`site:${new URL(pageUrl).hostname} 古亭國小 公告`);
  const url = `https://www.google.com/search?q=${query}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": "school-anouncement-notifier/1.0" },
    });
    const body = await response.text();
    return {
      attempted: true,
      success: response.ok,
      url,
      status: response.status,
      summary: truncate(stripHtml(body), 300),
      usableForNoAnnouncement: false,
    };
  } catch (error) {
    return {
      attempted: true,
      success: false,
      url,
      summary: error instanceof Error ? error.message : String(error),
      usableForNoAnnouncement: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function openAndWaitForTable(page, config, pageStatus, methods) {
  let rssResult = null;
  let lastError = null;
  const maxAttempts = Math.max(1, (config.pageLoadRetries ?? 2) + 1);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    pageStatus.loadAttempts = attempt;
    try {
      const response = await page.goto(config.pageUrl, {
        waitUntil: "domcontentloaded",
        timeout: config.navigationTimeoutMs,
      });
      pageStatus.opened = true;
      pageStatus.responseStatus = response?.status() ?? null;

      await page
        .locator('a[aria-label="RSS訂閱"]')
        .first()
        .waitFor({ state: "attached", timeout: config.navigationTimeoutMs })
        .catch(() => {});

      const rssLocator = page.locator('a[aria-label="RSS訂閱"]').first();
      const rssUrl = (await rssLocator.getAttribute("href").catch(() => "")) || "";
      if (rssUrl) {
        pageStatus.rssUrl = rssUrl;
        if (!rssResult) {
          methods.push("RSS");
          try {
            rssResult = await fetchRss(rssUrl);
            pageStatus.rssSuccess = true;
            pageStatus.rssItemCount = rssResult.items.length;
          } catch (error) {
            pageStatus.rssError = error instanceof Error ? error.message : String(error);
          }
        }
      }

      let bodyText = "";
      try {
        await page
          .locator(ANNOUNCEMENT_TABLE_SELECTOR)
          .first()
          .waitFor({ state: "visible", timeout: config.navigationTimeoutMs });
        bodyText = await page.locator("body").innerText();
      } catch (error) {
        bodyText = await page.locator("body").innerText().catch(() => "");
        const jsShell = /本頁面需要瀏覽器支持\s*JavaScript|需要瀏覽器支持\s*JavaScript/iu.test(bodyText);
        pageStatus.jsShellDetected = jsShell;
        pageStatus.jsShellSummary = truncate(bodyText, 300);
        throw new ScanError(
          jsShell ? "公告頁只回傳 JavaScript 提示，未取得公告表格" : "公告表格未在等待時間內載入",
          { jsShellSummary: pageStatus.jsShellSummary, cause: error instanceof Error ? error.message : String(error) },
        );
      }

      const tableCount = await page.locator(ANNOUNCEMENT_TABLE_SELECTOR).count();
      const jsShell = /本頁面需要瀏覽器支持\s*JavaScript|需要瀏覽器支持\s*JavaScript/iu.test(bodyText);
      pageStatus.jsShellDetected = jsShell;
      pageStatus.jsShellSummary = jsShell ? truncate(bodyText, 300) : "";
      if (jsShell && tableCount === 0) {
        throw new ScanError("公告頁只回傳 JavaScript 提示，未取得公告表格", {
          jsShellSummary: pageStatus.jsShellSummary,
        });
      }

      const detected = await activeCategoryContainer(page, CATEGORY_NAMES[0]);
      pageStatus.layoutMode = detected.layoutMode;
      pageStatus.renderedPageSuccess = true;
      pageStatus.announcementListSuccess = tableCount > 0;
      return { rssResult };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await page.waitForTimeout(2_000 * attempt);
      }
    }
  }

  return { rssResult, loadError: lastError };
}

export async function scanRenderedAnnouncements({ page, config, now = new Date() }) {
  const methods = ["rendered page"];
  const pageStatus = {
    opened: false,
    renderedPageSuccess: false,
    announcementListSuccess: false,
    responseStatus: null,
    loadAttempts: 0,
    layoutMode: "",
    jsShellDetected: false,
    jsShellSummary: "",
    rssUrl: "",
    rssSuccess: false,
    rssItemCount: 0,
    rssError: "",
    searchEngineBackup: null,
  };
  const categoryStatus = [];
  const notices = [];
  let rssResult = null;
  let failureReason = "";
  let detailAttempts = 0;
  let detailSuccesses = 0;
  let detailFailures = 0;

  try {
    const loadOutcome = await openAndWaitForTable(page, config, pageStatus, methods);
    rssResult = loadOutcome.rssResult;
    if (loadOutcome.loadError) {
      throw loadOutcome.loadError;
    }

    const categoryMaxAttempts = Math.max(1, (config.categoryRetries ?? 1) + 1);
    for (const category of CATEGORY_NAMES) {
      let succeeded = false;
      let lastCategoryError = null;
      let attemptsUsed = 0;
      for (let attempt = 1; attempt <= categoryMaxAttempts; attempt += 1) {
        attemptsUsed = attempt;
        try {
          await closeDetail(page).catch(() => {});
          const selected = await selectCategory(page, category);
          if (!pageStatus.layoutMode && selected.layoutMode) {
            pageStatus.layoutMode = selected.layoutMode;
          }
          const categoryResult = await scanCategory(page, category, {
            ...config,
            now,
            rssItems: rssResult?.items || [],
          });
          notices.push(...categoryResult.notices);
          detailAttempts += categoryResult.detailAttempts;
          detailSuccesses += categoryResult.detailSuccesses;
          detailFailures += categoryResult.detailFailures;
          categoryStatus.push({
            category,
            success: true,
            notices: categoryResult.notices.length,
            attempts: attemptsUsed,
          });
          succeeded = true;
          break;
        } catch (error) {
          lastCategoryError = error;
          await closeDetail(page).catch(() => {});
          if (attempt < categoryMaxAttempts) {
            await page.waitForTimeout(1_000 * attempt);
          }
        }
      }
      if (!succeeded) {
        categoryStatus.push({
          category,
          success: false,
          notices: 0,
          attempts: attemptsUsed,
          reason: lastCategoryError instanceof Error ? lastCategoryError.message : String(lastCategoryError),
        });
      }
    }
  } catch (error) {
    failureReason = error instanceof Error ? error.message : String(error);
    if (error instanceof ScanError && error.details?.jsShellSummary) {
      pageStatus.jsShellSummary = error.details.jsShellSummary;
    }
  }

  const successfulCategories = categoryStatus.filter((item) => item.success).map((item) => item.category);
  const failedCategories = categoryStatus.filter((item) => !item.success);
  const allReadMethodsFailed = !pageStatus.renderedPageSuccess && !pageStatus.rssSuccess;
  if (allReadMethodsFailed) {
    methods.push("搜尋引擎備援");
    pageStatus.searchEngineBackup = await searchEngineBackup(config.pageUrl);
  }

  // Merge RSS content/link into rendered rows. RSS is never used as evidence
  // that there are no announcements; it only enriches a rendered row.
  for (const notice of notices) {
    if (!notice.rss && rssResult?.items?.length) {
      notice.rss = findRssMatch(rssResult.items, notice);
    }
    if (!notice.originalUrl) notice.originalUrl = notice.detail?.originalUrl || notice.rss?.link || "";
    if (!notice.body && notice.rss?.description) notice.body = notice.rss.description;
  }

  const rssFallbackEligible =
    Boolean(config.enableRssFallback) &&
    !pageStatus.renderedPageSuccess &&
    pageStatus.rssSuccess &&
    Boolean(rssResult?.items?.length);
  const rssFallbackNotices = rssFallbackEligible ? rssItemsToNotices(rssResult.items) : [];

  return {
    methods: [...new Set(methods)],
    page: pageStatus,
    categories: {
      requested: CATEGORY_NAMES,
      successful: successfulCategories,
      failed: failedCategories,
    },
    notices,
    rss: rssResult,
    rssFallbackEligible,
    rssFallbackNotices,
    counts: {
      scanned: notices.length,
      detailAttempts,
      detailSuccesses,
      detailFailures,
    },
    success: pageStatus.renderedPageSuccess && successfulCategories.length === CATEGORY_NAMES.length,
    partial: pageStatus.renderedPageSuccess && failedCategories.length > 0,
    allReadMethodsFailed,
    failureReason,
  };
}
