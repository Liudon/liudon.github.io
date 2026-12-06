---
title: "Hugo Blog Performance: Full-Path Caching & Artifact-Diff CDN Sync"
date: 2026-12-02T12:30:00+08:00
lastmod: 2026-12-06T23:15:00+08:00
draft: false
slug: "hugo-blog-caching-and-cdn-sync"
description: "A full-path caching strategy for a dual-route Hugo blog on Cloudflare Pages and Tencent Cloud CDN: three-tier cache headers, content-hashed responsive images, fixing duplicate _headers rules, and automated CDN purge/warmup via build artifact diffing."
tags:
  - "Hugo"
  - "Web Performance"
  - "HTTP Caching"
  - "Cloudflare"
  - "CDN"
keywords:
  - "Hugo caching strategy"
  - "Cloudflare Pages _headers"
  - "Cache-Control immutable"
  - "Cloudflare Pages duplicate Cache-Control"
  - "CDN smart purge"
  - "PurgeUrlsCache"
  - "dual-route CDN caching"
---

In the previous post, [Making Pages Open Instantly with Prefetch & Speculation Rules]({{< relref path="/posts/hugo-blog-prefetch-practice" lang="en" >}}), internal navigation became noticeably smoother — especially on overseas routes. Yet mainland China traffic still stuttered occasionally.

The root cause was my [dual-route setup using a domestic CDN in front of Cloudflare Pages](/posts/%E5%8A%A0%E9%80%9Fcloudflare%E8%AE%BF%E9%97%AE/) (in Chinese): whenever a domestic CDN edge node missed cache, fetching back across the ocean to Cloudflare added 700–800 ms. On the other hand, setting a blanket long TTL meant new posts took hours to appear on the homepage, or edits to old posts stayed stale for months.

This post walks through how I rebuilt the blog's entire caching and invalidation pipeline from browser to edge.

---

## 1. Tier Resources First: Different Files Need Different TTLs

Good caching isn't about slapping a 1-year TTL on everything. The first step is splitting assets into three tiers based on **whether the filename changes when content changes**:

![Three-tier caching strategy across hashed assets, unhashed media, and HTML/index files](cache-layers-en.png)

| Asset Tier | Examples | Content-Hashed? | Browser Cache | CDN Edge Cache |
|---|---|---|---|---|
| **Hashed static assets** | `site.min.<hash>.css`, `site.min.<hash>.js`, responsive `.<hash>.avif` / `.webp` | Yes | `1 year + immutable` | `1 year` |
| **Unhashed static media** | Original `.png` / `.jpg`, `.mp4`, `.gif`, `.svg`, `favicon.ico` | No | `30 days` | `30 days + 7d SWR` |
| **HTML & index files** | Page HTML, `/index.xml`, `/sitemap.xml`, `/search.json` | No | `60s` | `24h + 24h SWR` |

Dynamic proxy endpoints (such as `/analytics/*`) explicitly return `Cache-Control: no-store` so nothing ever caches them.

---

## 2. Adding Content Hashes to Responsive Images

CSS and JS already receive content hashes via Hugo's `resources.Fingerprint`, making `max-age=31536000, immutable` completely safe — whenever the file changes, its URL changes too, so browsers immediately fetch the new version.

My pre-generated responsive AVIF / WebP images, however, were named `<image>_720x.avif` **without a content hash**, so I had never dared give them a long immutable TTL.

The fix was straightforward:

1. In the media processing script (`process-media.mjs`), compute the first 8 hex characters of each generated AVIF / WebP variant's SHA-256 hash and embed it in the filename: `<image>_<width>x.<8-char-hash>.avif` / `.webp`.
2. Update the theme's responsive image partial to look for hashed variants first and fall back to legacy names if absent.
3. With that in place, every AVIF / WebP served inside article bodies can safely carry **`public, max-age=31536000, immutable`**.

### What About Unhashed Static Media?

While article bodies load hashed AVIF / WebP files, original `.png` / `.jpg` assets, videos, QR codes, avatars, and `favicon.ico` keep plain filenames. I raised their browser and CDN TTL from `3600` (1 hour) to **30 days** (`public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=604800`) — cutting unnecessary `304` revalidations without locking returning visitors out for a full year if a file is replaced in place.

---

## 3. Production Pitfall: Cloudflare Pages `_headers` Concatenation Silently Downgraded Cache to 60s

Right after rolling out the new rules, I spot-checked production static assets with `curl -I` and ran into an alarming response header:

```http
# Live hashed AVIF image
cache-control: public, max-age=60, s-maxage=3600, stale-while-revalidate=86400, public, max-age=31536000, immutable

# Live /favicon.ico (appended three times!)
cache-control: public, max-age=60, s-maxage=3600, stale-while-revalidate=86400, public, max-age=604800, public, max-age=604800
```

Even though `static/_headers` explicitly assigned `max-age=31536000, immutable` to `/*.avif`, a `max-age=60` clause was sitting right in front of it.

The culprit is how **Cloudflare Pages evaluates `_headers`**:

- Every matching rule in `_headers` applies **top to bottom**.
- If both a catch-all `/*` rule and a more specific `/*.avif` rule set `Cache-Control`, Cloudflare Pages **appends** them instead of replacing the earlier value.
- Many browsers and CDNs honor the *first* `max-age` directive when duplicates appear — silently downgrading a 1-year `immutable` asset down to 60 seconds.

The fix is simple: in every child rule that overrides caching, add **`! Cache-Control`** first to strip the inherited header before writing the new one, and drop overlapping `/favicon*` rules that collided with `/*.ico` / `/*.png`:

```text
/*
  Cache-Control: public, max-age=60, s-maxage=86400, stale-while-revalidate=86400

/analytics/*
  ! Cache-Control
  Cache-Control: no-store

/*.png
  ! Cache-Control
  Cache-Control: public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=604800

/*.avif
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable
```

After redeploying, `curl -I` showed a single clean `Cache-Control` header on every static asset.

---

## 4. The Last Piece: Automated CDN Smart Purge & Warmup

Once cache headers were clean, domestic CDN edge hits dropped to **33–44 ms TTFB**. Two practical issues remained:

1. **Freshness after deploys**: HTML pages, list pages, RSS, and edited posts carry a `24h` CDN edge TTL. Without invalidation, domestic readers could wait up to a day to see updates.
2. **Cold-cache latency**: domestic tests showed that on a CDN edge miss, not only HTML took `0.7–0.9 s` — even a 1-year `immutable` CSS file took `0.77–1.34 s` on cold fetch. The bottleneck was physical cross-ocean origin latency back to Cloudflare. Shortening `s-maxage` would only tank hit rates and trigger *more* origin fetches, while adding a 1-hour Cloudflare HTML Cache Rule in front of Pages would sacrifice instant deploys on Pages.

The clean solution: **keep long edge TTLs, and automatically call the Tencent Cloud CDN API after every CI deploy to purge only changed URLs and warm core entry points.**

### Why Diff Build Artifacts Instead of Mapping Source Files to URLs?

My first thought was parsing `git diff` on Markdown files and computing affected URLs. That approach is fragile: editing a single post can change the homepage, paginated archive pages, guide pages, prev/next links, English translations, RSS, Sitemap, and `search.json`. Every theme or taxonomy change breaks the mapper.

Instead, **diff the final build output directly**:

![CI pipeline diffing built ./public artifacts against origin/master to drive smart CDN purge and warmup](cdn-smart-sync-en.png)

Because the previous live `./public` directory is already stored verbatim in `origin/master`, GitHub Actions runs a fast file-hash diff right before pushing the new `master`:

1. **Byte-level artifact diff**: read every file's SHA-1 from the previous `master` via `git ls-tree -r -z FETCH_HEAD`, compute git blob SHA-1s for the newly built `./public` (under 0.2s for 1,000+ files), and get the exact list of **modified/deleted URLs** and **brand-new URLs**.
2. **Wait for Cloudflare Pages to go live**: after pushing to `master`, Cloudflare Pages takes a few dozen seconds to finish publishing. Before touching the CDN API, the script polls the origin until it serves the new CSS/JS hash (or returns `200` for a new post) so the CDN doesn't accidentally re-cache stale content.
3. **Three-tier smart purge**:
   - **0 changed existing URLs** (e.g., CI-only tweaks): skip completely, zero quota spent.
   - **1–50 changed existing URLs** (new post, editing a few posts, swapping an icon): call **`PurgeUrlsCache`** for only the changed URLs, keeping hundreds of untouched posts and images warm in cache.
   - **> 50 changed existing URLs** (theme layout or global CSS/JS change): switch automatically to **`PurgePathCache`** on `https://liudon.com/` with `FlushType: "flush"` (refresh changed files only), using just 1 directory-purge quota unit.
4. **Core warmup + scheduled keep-alive**: after purging, call **`PushUrlsCache`** to proactively push newly built `site.min.<hash>.css`, `site.min.<hash>.js`, `/`, `/posts/`, and new posts onto domestic edge nodes so even the very first visitor after a deploy gets a warm cache hit. A scheduled GitHub Actions workflow also runs every 12 hours (paired with the 24h `s-maxage`) to keep core pages warm during quiet weeks without deploys.

The whole script uses only built-in Node.js modules (zero third-party dependencies), runs with a least-privilege sub-account key and `continue-on-error: true` at the end of the deploy workflow, and stays maintenance-free no matter how sections or templates evolve.

### Bonus Bug Caught by Artifact Diffing: Mixed-Case Tags Triggering Spurious Purges

Once artifact diffing went live, CI logs exposed a subtle bug: editing 1 post caused 10 unrelated old posts to be purged on every deploy.

Running `hugo --gc --minify` twice locally confirmed those 10 HTML files changed bytes non-deterministically between runs — solely in the casing of footer tag labels (flipping between `#IPFS` and `#ipfs`, or `#CORS` and `#cors`). Hugo folds taxonomy terms case-insensitively, so under concurrent page builds whichever page registers a tag first wins `.LinkTitle` casing. Normalizing mixed-case tags across all posts made repeated builds 100% byte-identical and eliminated every spurious CDN purge.

---

## Summary

Full-path caching boils down to three principles: **lock hashed assets to `immutable`, tier unhashed assets sensibly, and automate post-deploy purge & warmup via artifact-level diffing.**

With that in place, the blog keeps high edge cache hit rates while publishing updates cleanly to domestic nodes within minutes.

Once caching and invalidation were solid, the next question was how fast the site *actually* felt to real visitors — covered in the next post: [Hugo Blog Performance: Measuring Real Speed & Engagement with GA4]({{< relref path="/posts/hugo-blog-ga4-observability" lang="en" >}}).
