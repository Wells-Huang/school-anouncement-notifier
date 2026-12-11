export const CATEGORY_RSS_BASE_URL =
  "https://www.gtes.tp.edu.tw/nss/main/feeder/5abf2d62aa93092cee58ceb4/T5NtG6S4123";

export const CATEGORY_FEEDS = [
  { category: "榮譽榜", feedId: "sNYL9UH2305" },
  { category: "校務公告", feedId: "95PXGjq3979" },
  { category: "獎補助資訊", feedId: "Vm6nnlI2161" },
  { category: "公文公告", feedId: "Hu8gUdk3979" },
  { category: "活動/競賽", feedId: "kXDwJ9n3979" },
  { category: "研習進修", feedId: "aat9lsX3979" },
  { category: "人事服務", feedId: "81zyXD27774" },
  { category: "音樂班聯招", feedId: "UJ1gWuT7619" },
  { category: "教師甄選", feedId: "aX20QyZ5090" },
].map((item) => ({
  ...item,
  url: `${CATEGORY_RSS_BASE_URL}?f=normal&%240=${encodeURIComponent(item.feedId)}&vector=private&static=false`,
}));

export const CATEGORY_NAMES = CATEGORY_FEEDS.map((item) => item.category);

export const DEFAULT_CONFIG = {
  pageUrl: "https://www.gtes.tp.edu.tw/nss/p/index",
  timezone: "Asia/Taipei",
  // Primary scan mode: "rss" (pure HTTP across all 9 category feeds) or "rendered" (Playwright fallback).
  scanMode: "rss",
  categoryFeeds: CATEGORY_FEEDS,
  // The recipient must be supplied through GMAIL_TO; never commit it here.
  recipient: "",
  lookbackHours: 24,
  maxCatchupHours: 168,
  // Watch window (in days) for detecting content/attachment edits on older RSS notices via content hash.
  contentWatchDays: 30,
  maxPagesPerCategory: 20,
  // "all" is used when rendered mode needs authoritative detail dates; "recent" for fast rendered fallback.
  detailScanMode: "recent",
  navigationTimeoutMs: 45_000,
  detailTimeoutMs: 20_000,
  rssTimeoutMs: 20_000,
  rssRetries: 2,
  pageLoadRetries: 2,
  categoryRetries: 1,
  detailRetries: 1,
  emailRetries: 2,
  alertCooldownHours: 24,
  enableRssFallback: true,
  enableAlertEmail: true,
  dryRun: false,
  failOnUnhealthy: false,
};

function numberFromEnv(env, name, fallback, { allowZero = false } = {}) {
  const raw = env?.[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const value = Number.parseInt(String(raw), 10);
  const valid = allowZero ? Number.isFinite(value) && value >= 0 : Number.isFinite(value) && value > 0;
  return valid ? value : fallback;
}

function booleanFromEnv(env, name, fallback) {
  const raw = env?.[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

export function loadConfig(env = process.env) {
  const rawScanMode = String(env.SCAN_MODE || DEFAULT_CONFIG.scanMode).trim().toLowerCase();
  const scanMode = rawScanMode === "rendered" ? "rendered" : "rss";

  const config = {
    ...DEFAULT_CONFIG,
    scanMode,
    pageUrl: env.SCHOOL_ANNOUNCEMENT_URL || DEFAULT_CONFIG.pageUrl,
    recipient: env.GMAIL_TO || DEFAULT_CONFIG.recipient,
    lookbackHours: numberFromEnv(env, "LOOKBACK_HOURS", DEFAULT_CONFIG.lookbackHours),
    maxCatchupHours: numberFromEnv(env, "MAX_CATCHUP_HOURS", DEFAULT_CONFIG.maxCatchupHours),
    contentWatchDays: numberFromEnv(env, "CONTENT_WATCH_DAYS", DEFAULT_CONFIG.contentWatchDays, {
      allowZero: true,
    }),
    maxPagesPerCategory: numberFromEnv(
      env,
      "MAX_PAGES_PER_CATEGORY",
      DEFAULT_CONFIG.maxPagesPerCategory,
    ),
    detailScanMode: env.DETAIL_SCAN_MODE === "all" ? "all" : "recent",
    navigationTimeoutMs: numberFromEnv(
      env,
      "NAVIGATION_TIMEOUT_MS",
      DEFAULT_CONFIG.navigationTimeoutMs,
    ),
    detailTimeoutMs: numberFromEnv(
      env,
      "DETAIL_TIMEOUT_MS",
      DEFAULT_CONFIG.detailTimeoutMs,
    ),
    rssTimeoutMs: numberFromEnv(env, "RSS_TIMEOUT_MS", DEFAULT_CONFIG.rssTimeoutMs),
    rssRetries: numberFromEnv(env, "RSS_RETRIES", DEFAULT_CONFIG.rssRetries, {
      allowZero: true,
    }),
    pageLoadRetries: numberFromEnv(env, "PAGE_LOAD_RETRIES", DEFAULT_CONFIG.pageLoadRetries, {
      allowZero: true,
    }),
    categoryRetries: numberFromEnv(env, "CATEGORY_RETRIES", DEFAULT_CONFIG.categoryRetries, {
      allowZero: true,
    }),
    detailRetries: numberFromEnv(env, "DETAIL_RETRIES", DEFAULT_CONFIG.detailRetries, {
      allowZero: true,
    }),
    emailRetries: numberFromEnv(env, "EMAIL_RETRIES", DEFAULT_CONFIG.emailRetries, {
      allowZero: true,
    }),
    alertCooldownHours: numberFromEnv(
      env,
      "ALERT_COOLDOWN_HOURS",
      DEFAULT_CONFIG.alertCooldownHours,
    ),
    enableRssFallback: booleanFromEnv(env, "ENABLE_RSS_FALLBACK", DEFAULT_CONFIG.enableRssFallback),
    enableAlertEmail: booleanFromEnv(env, "ENABLE_ALERT_EMAIL", DEFAULT_CONFIG.enableAlertEmail),
    dryRun: booleanFromEnv(env, "DRY_RUN", DEFAULT_CONFIG.dryRun),
    failOnUnhealthy: booleanFromEnv(env, "FAIL_ON_UNHEALTHY", DEFAULT_CONFIG.failOnUnhealthy),
  };

  return config;
}
