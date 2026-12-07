import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const SITE_ORIGIN = "https://liudon.com";
const CDN_HOST = "cdn.tencentcloudapi.com";
const CDN_SERVICE = "cdn";
const CDN_VERSION = "2018-06-06";
const URL_PURGE_THRESHOLD = 50;
const MAX_WARMUP_URLS = 20;

const IGNORED_EXACT = new Set(["_headers", "_redirects", "CNAME", "404.html", "en/404.html"]);
const HASHED_ASSET_RE = /^(?:css|js)\/site\.min\.[0-9a-f]{16,}\.(?:css|js)$|_[0-9]+x\.[0-9a-f]{8}\.(?:avif|webp)$/;

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function gitBlobSha1(buffer) {
  return createHash("sha1")
    .update(`blob ${buffer.length}\0`)
    .update(buffer)
    .digest("hex");
}

function shouldIgnorePath(relPath) {
  if (IGNORED_EXACT.has(relPath)) return true;
  if (relPath.startsWith("functions/")) return true;
  if (relPath.startsWith(".")) return true;
  return false;
}

function relPathToUrl(relPath) {
  let urlPath;
  if (relPath === "index.html") {
    urlPath = "/";
  } else if (relPath.endsWith("/index.html")) {
    urlPath = "/" + relPath.slice(0, -"index.html".length);
  } else {
    urlPath = "/" + relPath;
  }
  const encoded = urlPath
    .split("/")
    .map((seg) => (seg ? encodeURIComponent(seg) : ""))
    .join("/");
  return SITE_ORIGIN + encoded;
}

function isRedirectStub(relPath, buf) {
  if (!relPath.endsWith(".html") || buf.length > 4096) return false;
  const text = buf.toString("utf8");
  return /http-equiv=(?:"refresh"|refresh)/i.test(text);
}

function walkFiles(dir, baseDir = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, baseDir, out);
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, full).split(path.sep).join("/"));
    }
  }
  return out;
}

function loadPreviousMasterTree() {
  try {
    execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", "master"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const raw = execFileSync("git", ["ls-tree", "-r", "-z", "FETCH_HEAD"], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const map = new Map();
    for (const record of raw.toString("utf8").split("\0")) {
      if (!record) continue;
      const tabIdx = record.indexOf("\t");
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx).split(/\s+/);
      const relPath = record.slice(tabIdx + 1);
      const sha = meta[2];
      if (sha && relPath) map.set(relPath, sha);
    }
    return map;
  } catch (err) {
    console.warn("Could not read previous origin/master tree, will fall back to path flush:", err.message);
    return null;
  }
}

function isArticleOrGuideUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    if (/^\/(?:en\/)?posts\/page\//.test(pathname)) return false;
    return /^\/(?:en\/)?posts\/[^/]+\/$/.test(pathname) || /^\/guides\/[^/]+\/$/.test(pathname);
  } catch {
    return false;
  }
}

function normalizeSiteUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, SITE_ORIGIN);
    const encodedPath = u.pathname
      .split("/")
      .map((seg) => (seg ? encodeURIComponent(decodeURIComponent(seg)) : ""))
      .join("/");
    return SITE_ORIGIN + encodedPath;
  } catch {
    return null;
  }
}

function extractRecentRssUrls(publicDir, relXmlPath) {
  const xmlPath = path.join(publicDir, relXmlPath);
  if (!existsSync(xmlPath)) return [];
  const xml = readFileSync(xmlPath, "utf8");
  const urls = [];
  for (const match of xml.matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>/g)) {
    const normalized = normalizeSiteUrl(match[1].trim());
    if (normalized && isArticleOrGuideUrl(normalized)) {
      urls.push(normalized);
    }
  }
  return urls;
}

function computeDiffPlan(publicDir, planFile) {
  const prevTree = loadPreviousMasterTree();
  const currentFiles = walkFiles(publicDir);

  let currentCssPath = null;
  let currentJsPath = null;
  const currentMap = new Map();
  const redirectSet = new Set();

  for (const relPath of currentFiles) {
    if (shouldIgnorePath(relPath)) continue;
    const buf = readFileSync(path.join(publicDir, relPath));
    currentMap.set(relPath, gitBlobSha1(buf));
    if (isRedirectStub(relPath, buf)) redirectSet.add(relPath);
    if (/^css\/site\.min\.[^/]+\.css$/.test(relPath)) currentCssPath = "/" + relPath;
    if (/^js\/site\.min\.[^/]+\.js$/.test(relPath)) currentJsPath = "/" + relPath;
  }

  let plan;
  if (!prevTree) {
    const warmupSet = new Set();
    const addWarmup = (u) => {
      if (u && warmupSet.size < MAX_WARMUP_URLS) warmupSet.add(u);
    };
    if (currentCssPath) addWarmup(SITE_ORIGIN + currentCssPath);
    if (currentJsPath) addWarmup(SITE_ORIGIN + currentJsPath);
    addWarmup(SITE_ORIGIN + "/");
    addWarmup(SITE_ORIGIN + "/posts/");
    for (const u of extractRecentRssUrls(publicDir, "index.xml")) addWarmup(u);
    for (const u of extractRecentRssUrls(publicDir, "en/index.xml")) addWarmup(u);
    plan = {
      purgeMode: "path",
      purgePaths: [SITE_ORIGIN + "/"],
      purgeUrls: [],
      warmupUrls: [...warmupSet],
      stats: { updated: -1, added: -1, deleted: -1 },
      probes: { cssPath: currentCssPath, jsPath: currentJsPath, cssOrJsChanged: true, addedHtmlUrl: null },
    };
  } else {
    const updatedUrls = new Set();
    const addedUrls = new Set();
    const addedHtmlUrls = [];
    let cssOrJsChanged = false;
    let deletedCount = 0;

    for (const [relPath, sha] of currentMap.entries()) {
      const prevSha = prevTree.get(relPath);
      const url = relPathToUrl(relPath);
      if (!prevSha) {
        addedUrls.add(url);
        if (relPath.endsWith(".html") && !redirectSet.has(relPath)) {
          addedHtmlUrls.push(url);
        }
        if (relPath === currentCssPath?.slice(1) || relPath === currentJsPath?.slice(1)) {
          cssOrJsChanged = true;
        }
      } else if (prevSha !== sha) {
        updatedUrls.add(url);
        if (relPath === currentCssPath?.slice(1) || relPath === currentJsPath?.slice(1)) {
          cssOrJsChanged = true;
        }
      }
    }

    for (const relPath of prevTree.keys()) {
      if (shouldIgnorePath(relPath)) continue;
      if (!currentMap.has(relPath)) {
        deletedCount += 1;
        if (!HASHED_ASSET_RE.test(relPath)) {
          updatedUrls.add(relPathToUrl(relPath));
        }
      }
    }

    const updatedList = [...updatedUrls];
    const addedList = [...addedUrls];

    let purgeMode = "none";
    let purgePaths = [];
    let purgeUrls = [];
    if (updatedList.length > URL_PURGE_THRESHOLD) {
      purgeMode = "path";
      purgePaths = [SITE_ORIGIN + "/"];
    } else if (updatedList.length > 0) {
      purgeMode = "urls";
      purgeUrls = updatedList;
    }

    const warmupSet = new Set();
    const addWarmup = (u) => {
      if (u && warmupSet.size < MAX_WARMUP_URLS) warmupSet.add(u);
    };

    if (cssOrJsChanged) {
      if (currentCssPath) addWarmup(SITE_ORIGIN + currentCssPath);
      if (currentJsPath) addWarmup(SITE_ORIGIN + currentJsPath);
    }
    if (purgeMode === "path" || updatedUrls.has(SITE_ORIGIN + "/")) {
      addWarmup(SITE_ORIGIN + "/");
    }
    if (purgeMode === "path" || updatedUrls.has(SITE_ORIGIN + "/posts/")) {
      addWarmup(SITE_ORIGIN + "/posts/");
    }

    for (const u of addedHtmlUrls) {
      if (isArticleOrGuideUrl(u)) addWarmup(u);
    }
    if (purgeMode === "path") {
      // On site-wide template/asset updates, warm newest posts from RSS feeds
      // rather than alphabetically-first legacy posts in updatedList.
      for (const u of extractRecentRssUrls(publicDir, "index.xml")) addWarmup(u);
      for (const u of extractRecentRssUrls(publicDir, "en/index.xml")) addWarmup(u);
      for (const u of updatedList) {
        if (/\/guides\/[^/]+\/$/.test(u)) addWarmup(u);
      }
    } else {
      for (const u of updatedList) {
        if (isArticleOrGuideUrl(u)) addWarmup(u);
      }
    }

    const probeHtmlUrl =
      addedHtmlUrls.find((u) => isArticleOrGuideUrl(u)) || addedHtmlUrls[0] || null;

    plan = {
      purgeMode,
      purgePaths,
      purgeUrls,
      warmupUrls: [...warmupSet],
      stats: {
        updated: updatedList.length,
        added: addedList.length,
        deleted: deletedCount,
      },
      probes: {
        cssPath: currentCssPath,
        jsPath: currentJsPath,
        cssOrJsChanged,
        addedHtmlUrl: probeHtmlUrl,
      },
    };
  }

  writeFileSync(planFile, JSON.stringify(plan, null, 2));
  console.log("CDN sync plan:", JSON.stringify({
    purgeMode: plan.purgeMode,
    purgeUrlCount: plan.purgeUrls.length,
    warmupUrlCount: plan.warmupUrls.length,
    stats: plan.stats,
  }));
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForOriginReady(plan, pushEpochSec) {
  const { cssPath, jsPath, cssOrJsChanged, addedHtmlUrl } = plan.probes || {};
  const maxWaitMs = 120_000;
  const pollIntervalMs = 8_000;
  const start = Date.now();

  if (cssOrJsChanged && (cssPath || jsPath)) {
    console.log(`Waiting for Cloudflare Pages to serve new asset hash (${cssPath || ""} ${jsPath || ""})...`);
    while (Date.now() - start < maxWaitMs) {
      try {
        const res = await fetch(`${SITE_ORIGIN}/?_cf_check=${Date.now()}`, {
          headers: { "Cache-Control": "no-cache" },
        });
        if (res.ok) {
          const html = await res.text();
          const cssOk = !cssPath || html.includes(cssPath);
          const jsOk = !jsPath || html.includes(jsPath);
          if (cssOk && jsOk) {
            console.log(`Origin ready after ${Math.round((Date.now() - start) / 1000)}s.`);
            return true;
          }
        }
      } catch (err) {
        console.warn("Origin poll error:", err.message);
      }
      await sleep(pollIntervalMs);
    }
    console.warn("Origin asset hash poll timed out after 120s; proceeding with CDN sync.");
    return false;
  }

  if (addedHtmlUrl) {
    console.log(`Waiting for Cloudflare Pages to serve newly added page ${addedHtmlUrl}...`);
    while (Date.now() - start < maxWaitMs) {
      try {
        const res = await fetch(addedHtmlUrl, { method: "HEAD" });
        if (res.status === 200) {
          console.log(`New page live on origin after ${Math.round((Date.now() - start) / 1000)}s.`);
          return true;
        }
      } catch (err) {
        console.warn("Origin probe error:", err.message);
      }
      await sleep(pollIntervalMs);
    }
    console.warn("Origin new-page probe timed out after 120s; proceeding with CDN sync.");
    return false;
  }

  if (pushEpochSec > 0) {
    const elapsedSec = Math.floor(Date.now() / 1000) - pushEpochSec;
    const minGraceSec = 45;
    if (elapsedSec < minGraceSec) {
      const waitSec = minGraceSec - elapsedSec;
      console.log(`Waiting ${waitSec}s for Cloudflare Pages deployment propagation...`);
      await sleep(waitSec * 1000);
    }
  }
  return true;
}

async function callTencentCdn(action, payloadObj, secretId, secretKey) {
  const payload = JSON.stringify(payloadObj);
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);

  const canonicalHeaders =
    `content-type:application/json; charset=utf-8\n` +
    `host:${CDN_HOST}\n` +
    `x-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = "content-type;host;x-tc-action";
  const canonicalRequest =
    `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${sha256Hex(payload)}`;

  const credentialScope = `${date}/${CDN_SERVICE}/tc3_request`;
  const stringToSign =
    `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

  const secretDate = hmacSha256(`TC3${secretKey}`, date);
  const secretService = hmacSha256(secretDate, CDN_SERVICE);
  const secretSigning = hmacSha256(secretService, "tc3_request");
  const signature = createHmac("sha256", secretSigning).update(stringToSign).digest("hex");

  const authorization =
    `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(`https://${CDN_HOST}/`, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json; charset=utf-8",
      Host: CDN_HOST,
      "X-TC-Action": action,
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Version": CDN_VERSION,
    },
    body: payload,
  });

  const data = await res.json();
  if (!res.ok || data?.Response?.Error) {
    const err = data?.Response?.Error;
    throw new Error(
      `${action} failed (HTTP ${res.status}): ${err ? `${err.Code}: ${err.Message}` : JSON.stringify(data)}`
    );
  }
  return data.Response;
}

function writeSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  appendFileSync(summaryPath, lines.join("\n") + "\n");
}

async function applyPlan(planFile, pushEpochSec) {
  const secretId = process.env.TENCENT_SECRET_ID || "";
  const secretKey = process.env.TENCENT_SECRET_KEY || "";
  if (!secretId || !secretKey) {
    console.log("TENCENT_SECRET_ID / TENCENT_SECRET_KEY not set; skipping Tencent Cloud CDN sync.");
    return;
  }
  if (!existsSync(planFile)) {
    console.warn(`Plan file ${planFile} not found; skipping Tencent Cloud CDN sync.`);
    return;
  }

  if (process.env.CDN_ORIGIN_SKIP === "1") {
    console.warn("Domestic VPS origin sync failed; skipping Tencent Cloud CDN purge and warmup.");
    writeSummary([
      "",
      "## Tencent Cloud CDN sync",
      "",
      "- Status: skipped (domestic VPS origin sync failed)",
    ]);
    return;
  }

  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  if (plan.purgeMode === "none" && (!plan.warmupUrls || plan.warmupUrls.length === 0)) {
    console.log("No site content changes detected; skipping Tencent Cloud CDN purge and warmup.");
    writeSummary([
      "",
      "## Tencent Cloud CDN sync",
      "",
      "- Status: skipped (no changed URLs)",
    ]);
    return;
  }

  if (process.env.CDN_ORIGIN_READY === "1") {
    console.log("Domestic VPS origin already synced; skipping Cloudflare Pages propagation wait.");
  } else {
    await waitForOriginReady(plan, pushEpochSec);
  }

  const summaryLines = [
    "",
    "## Tencent Cloud CDN sync",
    "",
    `- Diff stats: updated=${plan.stats.updated}, added=${plan.stats.added}, deleted=${plan.stats.deleted}`,
  ];

  if (plan.purgeMode === "urls" && plan.purgeUrls.length > 0) {
    console.log("Purging URLs:\n" + plan.purgeUrls.map((u) => `  - ${u}`).join("\n"));
    const resp = await callTencentCdn(
      "PurgeUrlsCache",
      { Urls: plan.purgeUrls, UrlEncode: true },
      secretId,
      secretKey
    );
    console.log(`PurgeUrlsCache OK (${plan.purgeUrls.length} URLs), TaskId=${resp.TaskId}`);
    summaryLines.push(
      `- Purge: \`PurgeUrlsCache\` (${plan.purgeUrls.length} URLs, TaskId: \`${resp.TaskId}\`)`,
      "",
      `<details><summary>Purged URLs (${plan.purgeUrls.length})</summary>`,
      "",
      ...plan.purgeUrls.map((u) => `- ${u}`),
      "",
      "</details>",
      ""
    );
  } else if (plan.purgeMode === "path" && plan.purgePaths.length > 0) {
    console.log("Purging paths:\n" + plan.purgePaths.map((p) => `  - ${p}`).join("\n"));
    const resp = await callTencentCdn(
      "PurgePathCache",
      { Paths: plan.purgePaths, FlushType: "flush", UrlEncode: true },
      secretId,
      secretKey
    );
    console.log(`PurgePathCache OK (${plan.purgePaths.join(", ")}, flush), TaskId=${resp.TaskId}`);
    summaryLines.push(
      `- Purge: \`PurgePathCache\` (\`${plan.purgePaths.join(", ")}\`, FlushType: \`flush\`, TaskId: \`${resp.TaskId}\`)`
    );
  } else {
    summaryLines.push("- Purge: skipped (only new URLs added)");
  }

  if (plan.warmupUrls && plan.warmupUrls.length > 0) {
    console.log("Warming up URLs:\n" + plan.warmupUrls.map((u) => `  - ${u}`).join("\n"));
    if (plan.purgeMode !== "none") await sleep(3000);
    try {
      const resp = await callTencentCdn(
        "PushUrlsCache",
        { Urls: plan.warmupUrls },
        secretId,
        secretKey
      );
      console.log(`PushUrlsCache OK (${plan.warmupUrls.length} URLs), TaskId=${resp.TaskId}`);
      summaryLines.push(
        `- Warmup: \`PushUrlsCache\` (${plan.warmupUrls.length} URLs, TaskId: \`${resp.TaskId}\`)`,
        "",
        `<details><summary>Warmed-up URLs (${plan.warmupUrls.length})</summary>`,
        "",
        ...plan.warmupUrls.map((u) => `- ${u}`),
        "",
        "</details>",
        ""
      );
    } catch (err) {
      console.warn("PushUrlsCache warning (purge already succeeded):", err.message);
      summaryLines.push(`- Warmup: skipped/failed (${err.message})`);
    }
  } else {
    summaryLines.push("- Warmup: skipped");
  }

  writeSummary(summaryLines);
}

async function runScheduledWarmup(siteDir, dryRun = false) {
  const indexPath = path.join(siteDir, "index.html");
  if (!existsSync(indexPath)) {
    throw new Error(`index.html not found in ${siteDir}`);
  }
  const indexHtml = readFileSync(indexPath, "utf8");
  const urls = [];
  const seen = new Set();
  const addUrl = (urlPath) => {
    if (urls.length >= MAX_WARMUP_URLS) return;
    const normalized = urlPath.startsWith("/") ? urlPath : "/" + urlPath;
    const full = SITE_ORIGIN + normalized;
    if (!seen.has(full)) {
      seen.add(full);
      urls.push(full);
    }
  };

  // 1. Core entry pages
  addUrl("/");
  for (const rel of ["posts/index.html", "guides/index.html", "links/index.html", "en/index.html", "en/posts/index.html"]) {
    if (existsSync(path.join(siteDir, rel))) {
      addUrl(rel === "index.html" ? "/" : "/" + rel.slice(0, -"index.html".length));
    }
  }

  // 2. Current fingerprinted CSS & JS from index.html
  for (const match of indexHtml.matchAll(/(?:href|src)=["']?\.?\/((?:css|js)\/site\.min\.[0-9a-f]{16,}\.(?:css|js))["'\s>]/g)) {
    addUrl(match[1]);
  }

  // 3. Latest posts linked on the homepage
  for (const match of indexHtml.matchAll(/href=["']?\.?\/(posts\/[^/"'\s>]+\/)["'\s>]/g)) {
    addUrl(match[1]);
  }

  console.log(`Prepared ${urls.length} URLs for scheduled warmup:\n` + urls.map((u) => `  - ${u}`).join("\n"));

  const secretId = process.env.TENCENT_SECRET_ID || "";
  const secretKey = process.env.TENCENT_SECRET_KEY || "";
  if (dryRun || !secretId || !secretKey) {
    console.log(dryRun ? "Dry-run mode; skipping PushUrlsCache." : "TENCENT_SECRET_ID / TENCENT_SECRET_KEY not set; skipping PushUrlsCache.");
    return;
  }

  const resp = await callTencentCdn("PushUrlsCache", { Urls: urls }, secretId, secretKey);
  console.log(`PushUrlsCache OK (${urls.length} URLs), TaskId=${resp.TaskId}`);
  writeSummary([
    "",
    "## Tencent Cloud CDN scheduled warmup",
    "",
    `- Warmup: \`PushUrlsCache\` (${urls.length} URLs, TaskId: \`${resp.TaskId}\`)`,
    "",
    `<details><summary>Warmed-up URLs (${urls.length})</summary>`,
    "",
    ...urls.map((u) => `- ${u}`),
    "",
    "</details>",
    "",
  ]);
}

const [cmd, arg1, arg2] = process.argv.slice(2);
if (cmd === "diff") {
  computeDiffPlan(arg1 || "public", arg2 || "/tmp/tencent-cdn-plan.json");
} else if (cmd === "apply") {
  await applyPlan(arg1 || "/tmp/tencent-cdn-plan.json", Number(arg2 || 0));
} else if (cmd === "warmup") {
  await runScheduledWarmup(arg1 || "public", arg2 === "--dry-run");
} else {
  console.error("Usage: node tencent-cdn-sync.mjs <diff|apply|warmup> ...");
  process.exit(1);
}
