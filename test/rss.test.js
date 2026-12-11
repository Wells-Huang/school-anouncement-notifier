import test from "node:test";
import assert from "node:assert/strict";
import { computeNoticeContentHash, parseRssXml, scanCategoryRssFeeds } from "../src/rss.js";

test("parseRssXml parses CDATA title, body, link and pubDate", () => {
  const xml = `<?xml version="1.0"?><rss><channel><title><![CDATA[古亭公告]]></title><item><title><![CDATA[五年級活動]]></title><description><![CDATA[<p>請於 2026/08/22 報名</p>]]></description><link>https://example.test/freeze/abc12345678901234567890</link><guid>abc12345678901234567890</guid><pubDate>Fri, 21 Aug 2026 00:30:00 GMT</pubDate><name>簡章.pdf</name></item></channel></rss>`;
  const result = parseRssXml(xml, "https://example.test/feed");
  assert.equal(result.title, "古亭公告");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].title, "五年級活動");
  assert.match(result.items[0].description, /2026\/08\/22 報名/);
  assert.equal(result.items[0].guid, "abc12345678901234567890");
  assert.deepEqual(result.items[0].attachments, ["簡章.pdf"]);
  assert.ok(result.items[0].pubDate instanceof Date);
});

test("computeNoticeContentHash changes when title, body, or attachments change", () => {
  const base = computeNoticeContentHash({
    title: "寒假課後照顧班",
    body: "12/15 截止",
    attachments: ["a.pdf", "b.pdf"],
  });
  const reorderedAttachments = computeNoticeContentHash({
    title: "寒假課後照顧班",
    body: "12/15 截止",
    attachments: ["b.pdf", "a.pdf"],
  });
  const editedBody = computeNoticeContentHash({
    title: "寒假課後照顧班",
    body: "12/18 截止",
    attachments: ["a.pdf", "b.pdf"],
  });
  assert.equal(base, reorderedAttachments);
  assert.notEqual(base, editedBody);
});

test("scanCategoryRssFeeds retries transient failures and reports partial feed failures", async () => {
  const xmlOk = `<?xml version="1.0"?><rss><channel><title>校務公告</title><item><title><![CDATA[寒假課後照顧班]]></title><description><![CDATA[<p>請家長報名</p>]]></description><link>https://example.test/freeze/1</link><dc:creator>62e752cc05af84636a937225</dc:creator><pubDate>Tue, 08 Dec 2026 06:30:00 GMT</pubDate><name>簡章.pdf</name></item></channel></rss>`;
  const attemptsByUrl = new Map();

  const fakeFetch = async (url) => {
    const count = (attemptsByUrl.get(url) || 0) + 1;
    attemptsByUrl.set(url, count);
    if (url.includes("feed-retry") && count === 1) {
      throw new Error("ECONNRESET");
    }
    if (url.includes("feed-broken")) {
      return {
        ok: false,
        status: 404,
        headers: new Headers(),
        text: async () => "Not Found",
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/xml" }),
      text: async () => xmlOk,
    };
  };

  const result = await scanCategoryRssFeeds({
    feeds: [
      { category: "校務公告", feedId: "feed-retry", url: "https://example.test/feed-retry" },
      { category: "活動/競賽", feedId: "feed-broken", url: "https://example.test/feed-broken" },
    ],
    config: { rssRetries: 1, rssTimeoutMs: 5000 },
    fetchImpl: fakeFetch,
    sleep: async () => {},
  });

  assert.equal(result.success, false);
  assert.equal(result.partial, true);
  assert.deepEqual(result.categories.successful, ["校務公告"]);
  assert.equal(result.categories.failed.length, 1);
  assert.equal(result.categories.failed[0].category, "活動/競賽");
  assert.equal(result.notices.length, 1);
  // Opaque 24-hex creator ID is stripped cleanly.
  assert.equal(result.notices[0].unit, "");
  assert.ok(result.notices[0].contentHash);
});
