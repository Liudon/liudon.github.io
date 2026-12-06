---
title: "Hugo Blog Performance: Making Pages Open Instantly with Prefetch & Speculation Rules"
date: 2026-11-30T15:50:00+08:00
lastmod: 2026-12-06T23:15:00+08:00
draft: false
slug: "hugo-blog-prefetch-practice"
description: "How I used Speculation Rules and viewport-driven chunked prefetching to make internal navigation feel instant on a static Hugo blog without hurting initial load, plus debugging a 503 error from Cloudflare Speed Brain behind a secondary CDN."
tags:
  - "Hugo"
  - "Web Performance"
  - "Speculation Rules"
  - "Prefetch"
  - "Cloudflare"
keywords:
  - "Speculation Rules"
  - "Hugo blog prefetch"
  - "page prefetching"
  - "cf-speculation-refused"
  - "Cloudflare Speed Brain 503"
  - "IntersectionObserver prefetch"
---

In my previous [blog performance optimization post](/posts/blog-performance-optimization/) (in Chinese), responsive images, lazy-loaded scripts, and edge caching brought single-page payloads way down. Pages loaded quickly on their own, yet clicking from one post to another still had a noticeable pause.

Testing [Sukka's blog](https://blog.skk.moe), internal navigation felt almost instantaneous. Looking under the hood, that responsiveness comes down to two pieces:

- **Framework-level automatic prefetching (Next.js)**: whenever an internal `<Link>` enters the viewport, Next.js prefetches the target route so clicking feels like a 0ms client-side transition.
- **Edge-injected Speculation Rules**: Cloudflare Speed Brain serves a `speculation-rules: "/cdn-cgi/speculation"` response header, prompting browsers to fetch the next page before navigation.

My blog is a pure static site built with Hugo, with no client-side router. To get close to that "click-and-it's-already-there" experience without introducing a heavy framework, I turned to native browser prefetching. Here is how I designed it, shipped it, and debugged the pitfalls along the way.

---

## 1. How Page Prefetching Works & Picking an Approach

On a normal link click, the browser has to **send the request and wait for HTML → parse the document → fetch styles and images → paint the page**. All of that network round-trip latency happens *after* the user clicks, which is why cross-network hops or cold caches always stutter briefly.

**Prefetching** flips that timeline: while the reader is still on the current page and the network is idle, **predict which links they might click next and pull them down ahead of time**. Browsers offer two tiers:

![Comparison of load timelines for normal clicks, prefetch, and prerender](prefetch-comparison-en.png)

- **Prefetch**: downloads only the raw HTML of the target page (no JS execution, no images). Overhead is minimal, and it eliminates the most expensive part of navigation — waiting on the HTML round trip.
- **Prerender**: effectively opens a hidden background tab and renders the target page ahead of time. Clicking swaps it in immediately (~0ms), at a higher memory and execution cost, so it must be triggered selectively.

With those two primitives in mind, here is how common browser options compare:

| Approach | Mechanism | Strengths | Limitations |
|---|---|---|---|
| `<link rel="prefetch">` | Inserts a low-priority prefetch tag into `<head>` | Broad support (Chrome / Firefox) | Only loads HTML into HTTP cache; still parses and renders on click; **unsupported in iOS Safari** |
| `instant.page` | Listens for `mouseover` / `touchstart` and injects `<link rel="prefetch">` | Easy drop-in; only fetches hovered targets | ~200ms hover window on desktop; **on mobile, touchstart-to-click is only tens of milliseconds — usually too late** |
| Quicklink | Uses `IntersectionObserver` to prefetch links entering the viewport during idle time | Mobile-friendly; fetches as you scroll | Still relies on legacy `prefetch` / `fetch`; long lists with dozens of links can trigger bursts without throttling |
| **Speculation Rules API** | Native JSON rules supporting both `prefetch` and `prerender`, with configurable `eagerness` (`immediate` / `eager` / `moderate` / `conservative`) | Native browser scheduling and prioritization; `prerender` can swap in ~0ms | Modern Chromium only — needs feature detection and fallback for Firefox / Safari; can skew analytics or third-party scripts if unguarded |

Because readers visit on both desktop and mobile, **no single mechanism covers everything**:

- Relying solely on Speculation Rules with `moderate` eagerness (hover/pointerdown) feels great on desktop, but **mobile has no hover**, leaving too little lead time on tap.
- Prefetching every link on the page at startup wastes bandwidth on links far below the fold that the reader may never reach.

So I settled on a **two-layer combination**:

```text
Page loaded (window.load) + Browser idle (requestIdleCallback)
   │
   ├──► [Layer 1] Global Speculation Rules (eagerness: moderate)
   │       └─ Hover / pointerdown triggers prefetch + prerender (site-wide fallback)
   │
   └──► [Layer 2] Viewport-driven, ordered chunked prefetch
           (Speculation list rules on Chromium / <link rel="prefetch"> fallback on Firefox)
           └─ Prefetches only visible internal links, in small batches as the reader scrolls
```

---

## 2. Implementation: Zero First-Paint Interference + Ordered Chunking

The full implementation lives in [baseof.html](https://github.com/Liudon/hugo-terminal/blob/main/layouts/_default/baseof.html) and [main.js](https://github.com/Liudon/hugo-terminal/blob/main/assets/js/main.js).

### 1. Global `moderate` Fallback & Protecting Analytics

On browsers supporting Speculation Rules, a global rule block at the bottom of the page enables `eagerness: "moderate"` for same-origin internal links while excluding `.xml`, `.json`, `target="_blank"`, and `data-no-prefetch`.

Because `prerender` executes page scripts in the background, it can easily **inflate page views** if left unchecked. In my analytics script, I check `document.prerendering`: if the page is currently prerendering, `page_view` is deferred to the `prerenderingchange` event so **an event only fires when the reader actually activates the page**. Third-party ads are likewise deferred until first user interaction.

### 2. Viewport-Driven Chunked Prefetch Pipeline

For post lists and navigation links entering the viewport, chunked prefetching runs through this pipeline:

```text
  Link enters viewport (rootMargin: 100px)
         │
         ▼  Scrolled past quickly? ──► Cancel timer, never enqueue
    Visible for 150ms
         │
         ▼  Left viewport before its turn? ──► Drop from queue, save budget
  Queued in DOM order
         │
         ▼  Tab hidden (background)? ──► Pause consumption
  Dispatch 1 chunk (2 URLs) every 300ms
         │
         ▼
  Stop at 16 scroll-prefetched URLs per page (global moderate handles the rest)
```

This gives three immediate wins:

- **Zero impact on initial load**: `IntersectionObserver` does not start until after both `window.load` and `requestIdleCallback`, so it never competes with first paint for bandwidth or main-thread time.
- **No wasted fetches on fast scrolls**: if a reader flicks past twenty links to reach the bottom of a long list, links scrolled past in under `150ms` (or scrolled out of view before their chunk is dispatched) are dropped automatically, preserving the budget for what they are actually reading.
- **No request spikes**: even if a tall monitor reveals a dozen links at once, they go out top-to-bottom at `2 URLs / 300ms`, with each chunk merged into a single `<script type="speculationrules">` tag.

---

## 3. Why I Abandoned a "Sliding Window" for Pruning Old Rules

For long archive or guide pages with 20–30+ links, my first instinct was to build a sliding window:

> Chrome enforces a **50-rule cap** on `list`-type Speculation Prefetch rules. What if a FIFO queue keeps only the latest 8 chunks (16 URLs) and removes the oldest `<script type="speculationrules">` tags from the DOM as the user scrolls down? Wouldn't that allow infinite scrolling without ever hitting the 50-rule limit?

Once I verified how Chrome manages Speculation Rules cache eviction, **I scrapped that idea immediately**:

```text
Wrong intuition: Removing an old <script> just frees rule slots; fetched HTML stays cached
Actual behavior: Removing <script> ──► Chrome revokes those rules ──► Immediately discards in-memory prefetch cache
                                   ──► Scrolling back and clicking triggers a fresh network request (wasted traffic)
```

Chrome holds Speculation Prefetch responses in the current document's in-memory prefetch cache (typically ~5 minutes) and **does not guarantee they persist to the regular HTTP disk cache**. Removing a `<script>` node tells the browser those prefetches are no longer needed, throwing away HTML you already spent bandwidth downloading.

With that clarified, the design became both simpler and safer:

1. **Keep every prefetched rule — never evict them manually.**
2. Cap scroll-driven prefetches at **`16` URLs** (`24` total per page including interaction fallbacks), well under Chrome's 50-rule ceiling and independent of global `moderate` rules (which have their own 2-slot FIFO pool).
3. Prefetching fetches only compressed HTML (no DOM parsing, JS, or images): 16 posts come to ~100–200 KB over the wire and under 2 MB in memory, while links past the cap remain covered by the global `moderate` rule.

---

## 4. Production Pitfall: `200` Overseas, `503` Behind the Domestic CDN

After deploying, a subtle bug surfaced: direct overseas visits returned `200` on every prefetch, while mainland China traffic behind Tencent Cloud CDN returned empty **`503`** responses on `Prefetch` requests.

Reproducing it directly against a Tencent Cloud CDN edge IP with Chrome's `Sec-Purpose: prefetch` header:

```bash
curl -sS -D - -o /dev/null --resolve liudon.com:443:123.6.191.12 \
  -H 'Sec-Purpose: prefetch' \
  https://liudon.com/posts/gecko-stop-audio-tail/
```

The response headers pointed straight to the culprit:

```http
HTTP/2 503
cf-speculation-refused: prefetch refused: not eligible
server: cloudflare
cf-ray: ...-AMS
x-cache-lookup: Cache Miss
```

The issue came from **Speed Brain** enabled in the Cloudflare dashboard:

![Request path showing Tencent Cloud CDN forwarding Sec-Purpose: prefetch to Cloudflare Pages and triggering a Speed Brain 503](cdn-prefetch-503-en.png)

Cloudflare Speed Brain is meant to inject `/cdn-cgi/speculation` automatically, but it also enforces an edge rule: **any request carrying `Sec-Purpose: prefetch` whose Cloudflare cache status is `DYNAMIC` (uncached) gets rejected with `503`**. Because Tencent Cloud CDN forwarded that request header verbatim on origin misses, Cloudflare refused every single cold-cache prefetch — and Speed Brain's own `/cdn-cgi/speculation` injection was adding an extra ~700ms request on top.

After disabling **Speed Brain** in Cloudflare and re-running the exact same `curl` against an uncached URL on the domestic edge node:

```http
HTTP/2 200
cf-cache-status: DYNAMIC
x-cache-lookup: Cache Miss
```

Every `503` vanished immediately, along with the redundant `/cdn-cgi/speculation` request.

---

## 5. Feature Detection: Skipping Browsers Without Prefetch Support

For browsers without Speculation Rules, my initial fallback attached `pointerover` and `touchstart` listeners to inject `<link rel="prefetch" as="document">` dynamically.

However, **iOS Safari does not support `<link rel="prefetch">`** at all. Running `IntersectionObserver` and touch handlers on an unsupported browser produces zero speed gain while pointlessly mutating `<head>` on every tap.

Adding a `relList.supports('prefetch')` check at the top of the module fixes this cleanly:

```js
var supportsSpeculation =
  typeof HTMLScriptElement !== 'undefined' &&
  typeof HTMLScriptElement.supports === 'function' &&
  HTMLScriptElement.supports('speculationrules');

var supportsLinkPrefetch = (function () {
  try {
    var link = document.createElement('link');
    return !!(link.relList && typeof link.relList.supports === 'function' && link.relList.supports('prefetch'));
  } catch (e) {
    return false;
  }
})();

var allowPrefetch =
  (supportsSpeculation || supportsLinkPrefetch) &&
  (!conn || (!conn.saveData && (!conn.effectiveType || conn.effectiveType.indexOf('2g') === -1)));
```

Now Chromium gets full Speculation Rules, Firefox falls back to `<link rel="prefetch">`, and iOS Safari exits immediately at startup.

---

## 6. Verification Results

After deploying all changes, I re-tested three representative page types with Lighthouse 13.6.0 (Mobile):

| Page Type | Performance | FCP / LCP | TBT / CLS | Observed Prefetch Behavior |
|---|---|---|---|---|
| Guide `/guides/hugo-blog/` | **94** | 1.3 s / 1.3 s | 0 ms / 0 | After `load` + idle, dispatches chunk 1 (`2` URLs, `200`); 19 off-screen internal links untouched |
| Home `/` | **94** | 1.3 s / 1.3 s | 70 ms / 0 | Core payload ~`17.6 KB`; prefetches the 6 above-the-fold post HTMLs in chunks once idle |
| Article `/posts/.../` | **92** | 1.6 s / 1.6 s | 70 ms / 0 | `0` prefetches above the fold; triggers on demand only when prev/next links enter viewport |

The entire implementation is small, keeps initial page loads completely untouched, and makes moving between articles feel dramatically snappier.

Prefetching eliminated most of the wait during internal navigation, but cold origin fetches behind the domestic CDN could still lag. Next, I overhauled full-path caching and automated CDN invalidation — covered in the next post: [Hugo Blog Performance: Full-Path Caching & Artifact-Diff CDN Sync]({{< relref path="/posts/hugo-blog-caching-and-cdn-sync" lang="en" >}}).
