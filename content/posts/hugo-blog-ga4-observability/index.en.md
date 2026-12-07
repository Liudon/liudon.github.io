---
title: "Hugo Blog Performance: Measuring Real Speed & Engagement with GA4"
date: 2026-12-04T12:09:00+08:00
lastmod: 2026-12-06T23:15:00+08:00
draft: false
slug: "hugo-blog-ga4-observability"
description: "Building a lightweight observability pipeline on Google Analytics 4 with zero third-party SDKs: fixing engagement distortion, collecting native Web Vitals RUM, tracking real article reads, and instrumenting the Twikoo comment funnel."
tags:
  - "Hugo"
  - "Web Performance"
  - "Google Analytics"
  - "Web Vitals"
  - "Twikoo"
keywords:
  - "Google Analytics 4 blog observability"
  - "Minimal Analytics 4"
  - "zero-dependency Web Vitals RUM"
  - "GA4 Measurement Protocol _uip"
  - "document.prerendering GA4"
  - "article engaged read tracking"
  - "Twikoo comment latency funnel"
---

Back in 2023, in [Speeding Up Google Analytics](/posts/optimize-google-analytics/) (in Chinese), I ditched the 80 KB official `gtag.js` bundle to avoid slow direct connections and ad-blocker drops, replacing it with a **Cloudflare proxy + 1.5 KB Minimal Analytics 4**. That kept analytics reliable without slowing down page loads.

After shipping two recent optimization rounds — [Making Pages Open Instantly with Prefetch & Speculation Rules]({{< relref path="/posts/hugo-blog-prefetch-practice" lang="en" >}}) and [Full-Path Caching & Artifact-Diff CDN Sync]({{< relref path="/posts/hugo-blog-caching-and-cdn-sync" lang="en" >}}) — I realized local Lighthouse scores still left me blind to what was actually happening in production:

1. **How fast is the site for real visitors?** What are the real TTFB, FCP, LCP, and INP gaps between domestic and overseas users, and how much time does prerendering actually save?
2. **Are readers finishing posts or bouncing after a glance?** Pageviews and average engagement time alone can't separate genuine reads from background tabs.
3. **Why is comment activity so quiet?** When broad technical posts get zero replies, is it a UX/latency bottleneck in the comment widget or simply low intent?

This post documents how I built a lightweight observability setup on top of GA4 to answer all three questions.

---

## 1. Clean the Baseline Data First

Before adding new custom events to Minimal Analytics 4, I audited the existing GA4 reports and caught four sources of silent distortion.

### 1. Skip 404 Pages & Prevent Prerendered Fake Pageviews

- **Skip 404 pages**: return immediately when `.terminal-guide--404` is detected, keeping crawler noise out of top pages and engagement rates.
- **Handle Speculation Rules prerendering**: once native prerendering is enabled, initializing analytics eagerly fires a `page_view` while the user is only hovering a link. Guarding `init()` on `document.prerendering` ensures tracking only starts upon actual activation:

```javascript
if (document.prerendering) {
  document.addEventListener("prerenderingchange", init, { once: true });
} else {
  init();
}
```

### 2. Forward the Real Client IP (`_uip`) Through the Proxy

When proxying GA4 hits through a Cloudflare Pages Function (`/analytics/post`), Google Analytics sees the proxy node's IP by default, scrambling geographic reports. Because my blog serves domestic visitors via Tencent Cloud CDN and overseas visitors directly via Cloudflare, accurate region breakdowns matter.

In the Pages Function, grab the first hop of `X-Forwarded-For` (the real visitor IP forwarded by Tencent Cloud CDN), fall back to `CF-Connecting-IP`, and pass it via GA4 Measurement Protocol's `_uip` parameter:

```javascript
const xff = context.request.headers.get("X-Forwarded-For") || "";
const forwardedIp = xff.split(",")[0].trim();
const cfIp = context.request.headers.get("CF-Connecting-IP") || "";
const clientIp = forwardedIp || cfIp;
if (clientIp) {
  gaUrl.searchParams.set("_uip", clientIp);
}
```

The proxy also returns `Cache-Control: no-store` so no intermediary ever caches analytics hits.

### 3. Normalize Trailing Slashes

GA4 groups pages by exact `dl` URL, splitting `/posts/foo` and `/posts/foo/` into separate rows whenever an external referrer omits the trailing slash. I normalized paths before sending:

- Match against the page's `<link rel="canonical">` pathname first (adopting it when case-insensitively equal).
- Otherwise append `/` to paths not ending in `.html`, `.xml`, `.json`, or `.txt`.

### 4. Fix Hardcoded `seg` & Runaway Engagement Timers

Stock Minimal Analytics 4 had two subtle flaws:

1. **Hardcoding `seg: "1"`**: in GA4's protocol, `seg=1` marks a session as engaged. Hardcoding it marked nearly every hit as engaged, rendering bounce and engagement rates useless. I switched to dynamic evaluation: set `seg: "1"` only when the session has **≥ 2 pageviews** or **≥ 10 seconds of active engagement**.
2. **Idle tabs and sleeping laptops inflating engagement time**: listening only to `visibilitychange` isn't enough — on desktop, a browser window sitting behind another app or left open for hours still reports `visible`, driving engagement averages through the roof.

![Inflated GA4 average engagement times before fixing idle and sleep tracking](ga4-engagement-distortion.jpg)

*Before the fix (screenshots retain the original GA4 Chinese interface): site-wide average engagement time was an absurd 38m 42s, individual posts hit 1h 07m and 3h 05m, and even the `/posts/` index showed 15m 32s.*

The updated active timer enforces three conditions together:

```javascript
const IDLE_TIMEOUT_MS = 180000; // auto-pause after 3 minutes of inactivity

function isPageActive() {
  return doc.visibilityState !== "hidden" && isWindowFocused && !isIdle;
}

function getActiveDeltaMs(now) {
  if (activeSince === null) return 0;
  const effectiveEnd = Math.min(now, lastActivityAt + IDLE_TIMEOUT_MS);
  return Math.max(0, effectiveEnd - activeSince);
}
```

- Tracks `window` `focus` / `blur` to reflect real window focus.
- Refreshes `lastActivityAt` on `pointerdown`, `keydown`, `touchstart`, `scroll`, and `mousemove` (throttled to 1s).
- Caps elapsed time with `Math.min(now, lastActivityAt + IDLE_TIMEOUT_MS)`, so even if a laptop lid closes before a timer fires, waking it up credits at most 3 minutes.
- Flushes `user_engagement` via `navigator.sendBeacon` on `visibilitychange` (hidden) and `pagehide`.

---

## 2. Zero-Dependency Web Vitals RUM

Instead of pulling in the third-party `web-vitals` library, I collected **TTFB, FCP, LCP, CLS, and INP** directly with native `PerformanceObserver` and emitted a single summary `web_vitals` event on exit:

| Parameter | Meaning | Unit / Notes |
| --- | --- | --- |
| `nav_type` | Navigation type | `navigate`, `reload`, `back_forward`, `prerender` |
| `ttfb` | Time to First Byte | Milliseconds (minus `activationStart`) |
| `fcp` | First Contentful Paint | Milliseconds (minus `activationStart`) |
| `lcp` | Largest Contentful Paint | Milliseconds (minus `activationStart`) |
| `cls` | Cumulative Layout Shift | Multiplied by 1000 and rounded (e.g., `0.025` → `25`) |
| `inp` | Interaction to Next Paint | Milliseconds (worst duration grouped by `interactionId`) |

Three edge cases are handled explicitly to keep the metrics clean:

1. **Prerender-aware timings**: when a Speculation Rules prerendered page activates, `PerformanceNavigationTiming.activationStart > 0`. Subtracting `activationStart` from TTFB, FCP, and LCP — and tagging `nav_type` as `prerender` — lets GA4 compare perceived latency of normal navigations against prerendered ones directly.
2. **Excluding background tabs & outliers**: track `firstHiddenTime` and drop FCP/LCP entries painted while hidden; cap millisecond metrics at `MAX_VALID_MS = 60000` so pathological stalls don't wreck averages; compute CLS using the standard 1s gap / 5s session window max.
3. **Early flush on internal link clicks**: with prerendering active, clicking a same-origin link swaps pages so fast that `pagehide` occasionally drops beacons. Calling `flushWebVitals()` on same-origin link clicks (guarded by `vitalsSent` so each page sends at most once) significantly cut missing reports.

![GA4 Web Vitals baseline broken down by country and device](ga4-web-vitals-baseline.png)

*Web Vitals averages by region and device: China desktop TTFB averaged 0.3s and mobile 0.5s — clearly pulled up by cold origin misses compared to the 30–40 ms warm edge hits measured earlier.*

---

## 3. Measuring Real Article Completion: Engaged Reads & Key Events

GA4's built-in `scroll 90%` event is a poor proxy for reading a blog post: footers, comments, and tip jars make short posts hit 90% on load, while long posts can be finished before reaching 90% of total document height.

Instead, I paired an **end-of-prose sentinel** with **active reading duration**:

1. Append an invisible `1px` `<span>` sentinel at the end of `#prose-content`.
2. Fire `article_read_end` once via `IntersectionObserver` when the sentinel enters the viewport.
3. Read the focus/idle-capped `read_seconds` and classify **≥ 15 seconds** as `engaged` versus `< 15 seconds` as `skim`.
4. When `read_seconds >= 15`, also emit `article_read_engaged` as a GA4 **Key Event**.

```javascript
const readSeconds = getTotalVisibleSeconds();
const isEngaged = readSeconds >= 15;
sendEvent("article_read_end", {
  "epn.read_seconds": readSeconds,
  "ep.read_quality": isEngaged ? "engaged" : "skim",
  "epn.read_complete": 1,
  "epn.read_engaged": isEngaged ? 1 : 0
});
if (isEngaged) {
  sendEvent("article_read_engaged", { _c: "1" });
}
```

### A Hand-Rolled Measurement Protocol Gotcha: `_c=1`

Initially I only called `sendEvent("article_read_engaged")`. Even after marking it as a Key Event in GA4 Admin, comparing live network hits against official `gtag.js` revealed that GA4 attaches **`_c=1`** to conversion/key-event hits. Adding `{ _c: "1" }` brought Key Event attribution and reporting fully into sync.

![GA4 article completion and engaged read report](ga4-article-read-engaged.png)

*Comparing posts with the new completion and engaged-read metrics: for instance, the caching post hit a 42% completion rate (55 completions, 28 engaged reads), whereas an older voice-cloning post with a 2-hour legacy engagement average had only 8 completions and 3 engaged reads — immediately separating genuine reading from idle tabs or quick lookups.*

---

## 4. Turning the Comment Widget into a White Box: Funnel, Errors & Latency Buckets

One blind spot remained: **the lazy-loaded Twikoo comment section**. Previously I only knew whether a comment arrived, with zero visibility into:

- How many readers who scroll to the bottom actually trigger comment loading?
- How often does loading succeed, and when it fails is it the script, a timeout, or an API error?
- How long does it take to load, and do readers click into the composer only to abandon submitting?

I instrumented a three-step comment funnel:

| Event | Trigger | Parameters |
| --- | --- | --- |
| `comments_load` | First `COMMENT_GET` request finishes, or widget init fails | `comment_status`, `comment_duration_ms`, `comment_duration_bucket`, `comment_error_reason` |
| `comment_focus` | First focus inside the comment composer (excluding `.tk-admin-container`) | None (at most once per page) |
| `comment_submit` | `COMMENT_SUBMIT` response completes | `comment_status`, `comment_duration_ms`, `comment_duration_bucket`, `comment_error_reason` |

### 1. Non-Invasive Interception: XHR + `fetch` + DOM Fallback

To avoid forking Twikoo or breaking future upgrades, all instrumentation lives inside the analytics script across three layers:

- **Scoped strictly to Twikoo's endpoint**: read `#comments[data-env-id]`, normalize the URL, and only time `POST` requests to that endpoint whose payload contains `COMMENT_GET` or `COMMENT_SUBMIT`.
- **Wrap both `XMLHttpRequest` and `fetch`**: early versions wrapped only XHR; adding a `window.fetch` wrapper (reading JSON losslessly via `response.clone().text()`) keeps it resilient across Twikoo versions.
- **DOM error fallback**: watch `#comments-status` with a `MutationObserver` so if `.terminal-comments__status--error` appears (e.g., the comment JS bundle itself fails to download before any API call happens), it still emits `comment_error_reason = "script_or_init_error"`.

Success checks follow Twikoo's actual payload contract rather than HTTP status alone: `COMMENT_GET` requires no `message` and `data !== undefined`; `COMMENT_SUBMIT` requires a valid `data.id`. Backend rejections (such as spam filtering or validation errors) are sanitized into `comment_error_reason`, while transport failures classify into `timeout`, `aborted`, `http_xxx`, or `network_error`.

### 2. Why Report Both Raw Milliseconds and Latency Buckets?

A single 15-second timeout easily skews mean latency, and standard GA4 reports don't expose P95 cleanly. Alongside raw `comment_duration_ms`, I bucket every request into four UX-oriented bands:

```javascript
const getDurationBucket = (ms) => {
  if (ms < 1000) return "<1s";
  if (ms < 3000) return "1-3s";
  if (ms < 10000) return "3-10s";
  return ">10s";
};
```

Pulling `comment_duration_bucket` as a dimension in GA4 immediately shows what share lands under `<1s` versus `1-3s`, `3-10s`, or `>10s` — giving an unambiguous before/after yardstick for speeding up comments later.

### 3. Parameter Naming Pitfall

My first draft used generic names: `status`, `duration_ms`, `duration_bucket`, and `error_reason`. When registering custom dimensions in GA4 Admin, I remembered that GA4 custom definitions share a **property-wide namespace** — generic names collide as soon as another feature logs its own `status` or `duration_ms`. Prefixing everything with `comment_` (`comment_status`, `comment_duration_ms`, `comment_duration_bucket`, `comment_error_reason`) keeps the schema clean for future expansion.

![GA4 Twikoo comment conversion funnel](ga4-twikoo-comment-funnel.png)

*Four-step comment funnel: out of 87 article visitors, 18 (20.7%) triggered and completed comment loading, 2 (2.3%) focused the composer, and 1 (1.1%) submitted successfully.*

![GA4 Twikoo comment load latency buckets and failure reasons](ga4-twikoo-comment-buckets.png)

*Comment API latency buckets and errors by region: among mainland China loads, zero landed in `<1s`, most fell into `3-10s` (6), plus one each in `1-3s`, `>10s`, and `network_error` (the top `(not set)` row is legacy traffic before the prefix change).*

---

## 5. Companion GA4 Admin Setup Checklist

Custom parameters emitted via Measurement Protocol only appear in DebugView until registered in GA4. Under **Admin → Data display → Custom definitions** (all **Event-scoped**) and **Key events**, register:

| Type | Event Parameter | Purpose |
| --- | --- | --- |
| Custom dimension | `nav_type` | Compare normal navigations vs. `prerender` |
| Custom dimension | `read_quality` | Separate `engaged` reads from `skim` |
| Custom dimension | `comment_status` | Comment load/submit outcome (`success` / `error`) |
| Custom dimension | `comment_duration_bucket` | Latency distribution (`<1s` / `1-3s` / `3-10s` / `>10s`) |
| Custom dimension | `comment_error_reason` | Categorized failure reasons |
| Custom metrics | `ttfb`, `fcp`, `lcp`, `cls`, `inp` | Web Vitals RUM averages (divide displayed `cls` by 1000) |
| Custom metrics | `read_seconds`, `read_complete`, `read_engaged` | Reading time & completion counts |
| Custom metric | `comment_duration_ms` | Raw comment API latency (ms) |
| Key event | `article_read_engaged` | Core content quality & engagement conversion |

---

## Summary

Without adding a single third-party analytics or RUM SDK, the blog stays lightweight while upgrading from noisy pageview counts to clear visibility into **real-user performance, actual reading depth, and comment health**.

More importantly, the data immediately surfaced two concrete bottlenecks to tackle next:

1. **Domestic cold-origin tail latency**: warm CDN hits are fast, yet cold origin misses back to Cloudflare Pages still pull domestic TTFB upward.
2. **Slow comment loading in China**: hosting Twikoo on overseas Netlify left zero domestic loads under `<1s`, clustering in `3-10s` with occasional `>10s` stalls and `network_error` failures.

With real numbers in place, the next optimization targets are no longer guesswork. First up was eliminating domestic cold-origin latency by adding a domestic static origin behind Tencent Cloud CDN — covered in the next post: [Hugo Blog Performance: Closing the Last Mile with a Domestic Origin]({{< relref path="/posts/hugo-blog-domestic-origin" lang="en" >}}).
