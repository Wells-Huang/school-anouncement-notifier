import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

test("recipient is not embedded in the public default config", () => {
  assert.equal(loadConfig({}).recipient, "");
  assert.equal(loadConfig({ GMAIL_TO: "test@example.invalid" }).recipient, "test@example.invalid");
});

test("loadConfig reads numeric and boolean options from provided env object", () => {
  const cfg = loadConfig({
    LOOKBACK_HOURS: "72",
    MAX_CATCHUP_HOURS: "240",
    PAGE_LOAD_RETRIES: "0",
    CATEGORY_RETRIES: "3",
    DETAIL_RETRIES: "2",
    EMAIL_RETRIES: "4",
    ALERT_COOLDOWN_HOURS: "12",
    ENABLE_RSS_FALLBACK: "false",
    ENABLE_ALERT_EMAIL: "0",
    DRY_RUN: "true",
    FAIL_ON_UNHEALTHY: "1",
  });
  assert.equal(cfg.lookbackHours, 72);
  assert.equal(cfg.maxCatchupHours, 240);
  assert.equal(cfg.pageLoadRetries, 0);
  assert.equal(cfg.categoryRetries, 3);
  assert.equal(cfg.detailRetries, 2);
  assert.equal(cfg.emailRetries, 4);
  assert.equal(cfg.alertCooldownHours, 12);
  assert.equal(cfg.enableRssFallback, false);
  assert.equal(cfg.enableAlertEmail, false);
  assert.equal(cfg.dryRun, true);
  assert.equal(cfg.failOnUnhealthy, true);
});
