---
title: "Hugo Blog Performance: Closing the Last Mile with a Domestic Origin"
date: 2026-12-07T12:34:00+08:00
draft: false
slug: "hugo-blog-domestic-origin"
description: "Adding a domestic VPS static origin to a dual-route Hugo blog to eliminate cross-border CDN cold-cache latency."
tags:
  - "Hugo"
  - "Web Performance"
  - "CDN"
  - "Cloudflare"
  - "GitHub Actions"
keywords:
  - "dual-route Hugo blog"
  - "Tencent Cloud CDN domestic origin"
  - "Cloudflare Pages China acceleration"
  - "GitHub Actions rsync static site sync"
  - "Hugo dual-origin deployment"
  - "CDN cold origin pull optimization"
  - "Web Vitals TTFB optimization"
---

Over the previous posts in this series, I rolled out [Prefetch & Speculation Rules]({{< relref path="/posts/hugo-blog-prefetch-practice" lang="en" >}}), rebuilt [Full-Path Caching & Artifact-Diff CDN Sync]({{< relref path="/posts/hugo-blog-caching-and-cdn-sync" lang="en" >}}), and in the last post — [Measuring Real Speed & Engagement with GA4]({{< relref path="/posts/hugo-blog-ga4-observability" lang="en" >}}) — instrumented zero-dependency Google Analytics 4 (GA4) telemetry to pull real-user performance numbers from production.

Once real data started flowing in, the bottleneck was impossible to miss:

- When requests hit warm Tencent Cloud CDN edge cache, domestic TTFB was only **33–44 ms** — blazing fast.
- With over a hundred posts and thousands of responsive image variants, however, every edge POP cannot stay warm forever. Whenever a cold edge node missed cache, Tencent Cloud CDN had to pull across the border from Cloudflare Pages overseas, costing **700–900 ms** on a single origin fetch.
- In the previous GA4 baseline, those cold misses dragged domestic desktop averages up to **0.3s TTFB** and **0.6s FCP**. Mobile suffered even more: **0.5s TTFB**, **0.8s FCP**, and **1.3s LCP** — because on a cold miss, both the HTML document and the hero image had to make cross-border trips.

Longer TTLs and scheduled warmups can improve cache hit rates, but they cannot erase the physical distance of a cross-border origin pull. To close the last mile for domestic visitors, **the domestic origin path itself had to stay inside China, decoupling domestic and overseas delivery completely**.

---

## 1. Option Evaluation & Architecture Upgrade: Single-Origin to Dual-Origin

Previously, I was still using the [dual-route setup](/posts/%E5%8A%A0%E9%80%9Fcloudflare%E8%AE%BF%E9%97%AE/) (in Chinese) from 2024: both domestic and overseas traffic shared a single Cloudflare Pages origin, forcing cross-border fetches on any domestic cache miss. To bring the domestic origin path inside China, I compared three options:

- **Switch directly to Tencent Cloud EdgeOne**: Similar to Cloudflare, it supports both CDN and Pages Functions and could theoretically replace the stack in one shot. However, I tested EdgeOne during its early beta years ago and ran into a pile of rough edges before falling back to regular CDN; its pricing model also looked needlessly complex, so I passed.
- **Tencent Cloud CDN + COS Object Storage**: Keep the existing CDN and upload build artifacts from GitHub Actions to COS as the domestic origin. That introduces an extra layer of storage and egress costs, plus extra workflow logic to prune old build artifacts (otherwise files accumulate indefinitely and costs blow up).
- **Tencent Cloud CDN + an idle domestic VPS (final choice)**: I already had an idle domestic VPS sitting around, so putting it to work cost nothing extra — serve it directly as the domestic static origin for Tencent Cloud CDN while keeping the overseas route untouched.

That upgraded the site from a "single-origin, dual-route" layout to a **"dual-origin, dual-route"** architecture:

![Architecture comparison: before, domestic cold cache misses pulled cross-border from Cloudflare Pages in 700–900 ms; after, Tencent Cloud CDN pulls from a domestic VPS Nginx origin that serves static files locally and reverse-proxies /analytics/* to Cloudflare Pages Function](architecture-single-vs-dual-origin.png)

*Top: the previous single-origin dual-route setup sharing one Cloudflare Pages origin. Bottom: the upgraded dual-origin dual-route setup where domestic requests pull from the domestic VPS (static files served locally), while `/analytics/*` is reverse-proxied by VPS Nginx to Cloudflare Pages Functions for Google Analytics forwarding.*

---

## 2. Automating Domestic Origin Sync with GitHub Actions + `rsync`

Running two origins ("Cloudflare Pages + domestic VPS") creates one obvious risk: manual sync drifting out of date. Syncing had to be wired directly into `.github/workflows/main.yml` so every `hugo --gc --minify` build deploys to both origins automatically:

1. Push `./public` to the `master` branch so Cloudflare Pages builds and publishes automatically (for overseas visitors).
2. Immediately sync the exact same `./public` output over SSH + `rsync` to the domestic VPS static directory (for Tencent Cloud CDN origin pulls).

Here is the core sync step:

```yaml
- name: Sync to domestic VPS origin
  if: github.event_name == 'push' || github.event_name == 'workflow_dispatch'
  id: vps-sync
  env:
    ORIGIN_VPS_HOST: ${{ secrets.ORIGIN_VPS_HOST }}
    ORIGIN_VPS_PORT: ${{ secrets.ORIGIN_VPS_PORT }}
    ORIGIN_VPS_USER: ${{ secrets.ORIGIN_VPS_USER }}
    ORIGIN_VPS_SSH_KEY: ${{ secrets.ORIGIN_VPS_SSH_KEY }}
    ORIGIN_VPS_PATH: ${{ secrets.ORIGIN_VPS_PATH }}
  shell: bash
  run: |
    set -euo pipefail

    if [[ -z "$ORIGIN_VPS_HOST" || -z "$ORIGIN_VPS_USER" || -z "$ORIGIN_VPS_SSH_KEY" || -z "$ORIGIN_VPS_PATH" ]]; then
      echo "configured=false" >> "$GITHUB_OUTPUT"
      echo "synced=false" >> "$GITHUB_OUTPUT"
      exit 0
    fi

    echo "configured=true" >> "$GITHUB_OUTPUT"

    PORT="${ORIGIN_VPS_PORT:-22}"
    TARGET_PATH="${ORIGIN_VPS_PATH%/}"
    KEY_FILE="${RUNNER_TEMP}/origin_vps_key"
    trap 'rm -f "$KEY_FILE"' EXIT

    printf '%s\n' "$ORIGIN_VPS_SSH_KEY" > "$KEY_FILE"
    chmod 600 "$KEY_FILE"

    rsync -rcz --delete --delay-updates --stats --timeout=30 \
      --chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r \
      --exclude='functions/' --exclude='_headers' --exclude='_redirects' --exclude='CNAME' \
      -e "ssh -i $KEY_FILE -p $PORT -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15" \
      public/ "${ORIGIN_VPS_USER}@${ORIGIN_VPS_HOST}:${TARGET_PATH}/"

    echo "synced=true" >> "$GITHUB_OUTPUT"
```

Several flags in this `rsync` command matter a lot in practice:

- **`-c` (compare by checksum instead of modification time)**: Every GitHub Actions run executes on a fresh runner with `--cleanDestinationDir`, giving every file in `public/` the current timestamp as its `mtime`. Without `-c`, publishing a single post would re-upload hundreds of megabytes of unchanged images every time. With `-c`, only genuinely modified files transfer, finishing in seconds.
- **`--delay-updates` + `--delete`**: Uploads all changed files to temporary locations first, then swaps them into place together and deletes removed files — minimizing the window where newly published HTML points to CSS or images that haven't finished transferring.
- **`--chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r`**: Enforces `755` on directories and `644` on files so Nginx never hits a `403` trying to read newly synced assets.
- **`--exclude='functions/' --exclude='_headers' --exclude='_redirects' --exclude='CNAME'`**: Strips Cloudflare Pages / GitHub Pages control files that do not belong in the domestic web root.

### Failure Policy: Fail CI Loudly, Never Split Silently

The worst failure mode in a dual-origin pipeline is silent divergence — overseas already serving the new post while the domestic origin stays stuck on the old version. Two safeguards prevent that:

1. **Fail the workflow immediately if `vps-sync` fails**: No `continue-on-error`. Any `rsync` failure turns the CI run red and triggers a notification so I can hit `Re-run failed jobs` right away.
2. **Guard downstream CDN invalidation with `CDN_ORIGIN_SKIP`**: The `Sync Tencent Cloud CDN` step inspects the `vps-sync` outcome. If a domestic origin is configured but syncing did not succeed, it skips `PurgeUrlsCache` and `PushUrlsCache` altogether instead of flushing fresh edge cache back to stale origin files.

---

## 3. Bonus Win: Eliminating the 45–120s Post-Deploy Blind Wait

In the earlier [Full-Path Caching & Artifact-Diff CDN Sync]({{< relref path="/posts/hugo-blog-caching-and-cdn-sync" lang="en" >}}) post, pushing `master` had to be followed by `waitForOriginReady()`: polling Cloudflare Pages until the new CSS/JS hash appeared or new post URLs returned `200` (with a 45s fallback wait and 120s timeout) before safely purging Tencent Cloud CDN.

Once Tencent Cloud CDN pulls from the domestic VPS, that wait becomes completely unnecessary — **the moment `rsync` exits with code 0, the domestic origin is live immediately**, with zero need to wait for Cloudflare Pages to build and propagate.

![Deploy pipeline comparison: before, CI waited 45–120 seconds polling Cloudflare Pages before purging CDN; after, rsync exit code 0 means the origin is immediately ready, with failed syncs failing CI and setting CDN_ORIGIN_SKIP=1](ci-pipeline-and-wait.png)

*Before: a 45–120s polling wait blocked CDN invalidation. After: `rsync` replaces the wait — exit code 0 means the origin is ready immediately, while failures mark CI red and set `CDN_ORIGIN_SKIP` to halt CDN purging.*

The change is minimal — pass sync state from `main.yml` into `.github/scripts/cdn/tencent-cdn-sync.mjs`:

```yaml
- name: Sync Tencent Cloud CDN
  if: (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && !cancelled()
  continue-on-error: true
  env:
    TENCENT_SECRET_ID: ${{ secrets.TENCENT_SECRET_ID }}
    TENCENT_SECRET_KEY: ${{ secrets.TENCENT_SECRET_KEY }}
    CDN_ORIGIN_READY: ${{ steps.vps-sync.outputs.synced == 'true' && '1' || '0' }}
    CDN_ORIGIN_SKIP: ${{ steps.vps-sync.outputs.configured == 'true' && steps.vps-sync.outcome != 'success' && '1' || '0' }}
  run: node .github/scripts/cdn/tencent-cdn-sync.mjs apply "${RUNNER_TEMP}/tencent-cdn-plan.json" "${{ steps.push-timestamp.outputs.epoch || 0 }}"
```

And add one branch in the sync script:

```javascript
if (process.env.CDN_ORIGIN_SKIP === "1") {
  console.warn("Domestic VPS origin sync failed; skipping Tencent Cloud CDN purge and warmup.");
  return;
}

if (process.env.CDN_ORIGIN_READY === "1") {
  console.log("Domestic VPS origin already synced; skipping Cloudflare Pages propagation wait.");
} else {
  await waitForOriginReady(plan, pushEpochSec);
}
```

If I ever switch domestic origin pulls back to Cloudflare (by removing the VPS secrets), the script seamlessly falls back to the original propagation polling logic.

---

## 4. Cutover Setup: VPS Origin Config & CDN Gotchas

With deployment sync wired up, the remaining work is configuring both ends — the VPS and Tencent Cloud CDN. Since domestic traffic no longer passes through Cloudflare Pages, the caching and security headers previously defined in `static/_headers` have to be taken over by the VPS, followed by switching the CDN origin.

### VPS Origin: Keeping It Hidden & Nginx Configuration

The domestic VPS has a strict role: **it acts solely as a private origin behind Tencent Cloud CDN — never exposed for direct public traffic or search engine crawling**. Two security layers go in first:

- **Allow only secret-authenticated CDN origin pulls**: Nginx enforces a custom origin request header `X-Origin-Secret` (a 32-character random secret) at the server entry point. Any direct request missing or failing the check gets dropped immediately with `return 444` (closing the connection with no headers or status body), blocking direct bandwidth abuse and origin indexing.
- **Least-privilege deploy account**: A dedicated non-`sudo` account owns only the static web root, with its SSH authorized key prefixed by `no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty` to minimize blast radius.

Here is the trimmed core Nginx configuration (domain and paths sanitized):

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name origin.example.org;

    # 1. Origin secret check: block direct access bypassing CDN and prevent search engine indexing
    if ($http_x_origin_secret != "<32-char-random-secret>") {
        return 444;
    }

    root /path/to/site/public;
    index index.html;

    # 2. Return relative Location on trailing-slash redirects so the origin domain never leaks
    absolute_redirect off;
    port_in_redirect off;

    # 3. Use a server-level variable for three-tier Cache-Control without wiping inherited security headers
    set $cache_control "public, max-age=60, s-maxage=86400, stale-while-revalidate=86400";
    if ($uri ~* "\.(png|jpe?g|gif|svg|ico|mp4|wav)$") {
        set $cache_control "public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=604800";
    }
    if ($uri ~* "\.(webp|avif)$") {
        set $cache_control "public, max-age=31536000, immutable";
    }
    if ($uri ~ "^/(css|js|assets)/") {
        set $cache_control "public, max-age=31536000, immutable";
    }
    if ($uri ~ "^/analytics/") {
        set $cache_control "no-store";
    }

    # Add `always` on security headers so 404s include them; omit `always` on Cache-Control to avoid caching 404/5xx for 24h
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
    add_header Cache-Control $cache_control;

    # 4. Reverse-proxy /analytics/* to Cloudflare Pages Function, keeping same-origin requests and forwarding real client IP
    location ^~ /analytics/ {
        proxy_pass https://your-site.pages.dev;
        proxy_ssl_server_name on;
        proxy_set_header Host your-site.pages.dev;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_connect_timeout 5s;
        proxy_read_timeout 10s;
    }

    # Block Cloudflare Pages control files
    location ~ ^/(functions|_headers|_redirects|CNAME)(/|$) {
        return 404;
    }

    error_page 404 /404.html;
    location = /404.html {
        internal;
    }

    location / {
        try_files $uri $uri/ =404;
    }
}
```

Three details here are worth calling out:

- **Reverse-proxying `/analytics/*` through Nginx**: This endpoint powers my [GA4 collection proxy](/posts/optimize-google-analytics/) (in Chinese), which relies on Cloudflare Pages Functions (`your-site.pages.dev`) to forward hits to Google. Because Tencent Cloud CDN's path-based origin routing cannot customize the `Host` header per route, it cannot split `/analytics/*` directly to Cloudflare at the CDN layer. Instead, VPS Nginx handles all origin pulls, reverse-proxies `/analytics/*` onward to Cloudflare Pages, and preserves `X-Forwarded-For` so visitor geolocation stays accurate.
- **Setting `Cache-Control` via a `server`-level variable**: In Nginx, adding *any* `add_header` inside a child `location` silently drops all `add_header` directives inherited from `server`. Computing `$cache_control` at the `server` level faithfully mirrors the three-tier strategy from `static/_headers` without duplicating security headers in every `location`. Omitting `always` on `Cache-Control` ensures `404` and `5xx` responses aren't cached for 24 hours.
- **Pairing `absolute_redirect off` with `444`**: On requests missing a trailing slash (like `/posts/xxx`), Nginx defaults to building an absolute 301 redirect using `server_name`, which would expose the hidden origin hostname. Disabling `absolute_redirect` emits a relative `Location: /posts/xxx/` instead.

### Tencent Cloud CDN: Cutover Order & Three Origin Gotchas

During cutover, order matters: **add the origin request header first, then switch the primary origin**. That "origin request header" is the exact secret Nginx validates above — in the Tencent Cloud CDN console under **Origin Configuration → Origin HTTP Request Headers**, add a custom header `X-Origin-Secret` with the same `<32-char-random-secret>` configured in Nginx. Once active, every CDN origin pull carries it automatically, preventing instant `444` drops the moment traffic switches over.

Three additional CDN settings are easy to trip over:

- **Configure a single primary origin — do not attach Cloudflare as a hot backup**: Tencent Cloud CDN shares one Origin `Host` across primary and backup origins. Once the primary origin switches to the domestic origin domain, any fallback to Cloudflare Pages (triggered even by routine `404` scanner probes) sends the domestic `Host` header to Cloudflare, where it gets rejected anyway while wasting a cross-border round trip.
- **Keep "Follow Origin 301/302 Redirects" disabled**: Pass trailing-slash redirects through to the browser instead of swallowing them at the CDN layer, preventing GA4 URL reports from splitting between slash and non-slash paths.
- **Exclude `/analytics` from cache-key "Ignore Query Parameters"**: Ignoring query parameters lets shared URLs with `?utm_source=` or `?from=` share one cache entry, improving hit rate. However, GA4 hits carry all event parameters in the query string (`/analytics/post?v=2&tid=...`). If query strings are stripped globally on origin pulls, analytics immediately goes dark — place `/analytics` at the top of the rules with "Preserve all parameters" (or restrict parameter stripping to static file extensions only).

---

## 5. Production Results: Before & After GA4 Web Vitals

After completing the domestic origin cutover on December 2 and letting it run stably for several days, I pulled clean post-cutover real-user telemetry from **December 3 to December 7**:

![GA4 Web Vitals breakdown by country and device after switching to the domestic VPS static origin (Dec 3–7)](ga4-web-vitals-domestic-origin.png)

*GA4 real-user Web Vitals breakdown by country and device after switching to the domestic VPS origin.*

Compared against the pre-migration baseline from [Measuring Real Speed & Engagement with GA4]({{< relref path="/posts/hugo-blog-ga4-observability" lang="en" >}}), every domestic metric dropped sharply:

| Metric (China) | Before (Cross-border Cloudflare Origin) | After (Domestic VPS Origin) | Change |
| --- | --- | --- | --- |
| **Desktop Avg TTFB** | 0.3s | **0.2s** | **↓ 33%** |
| **Desktop Avg FCP** | 0.6s | **0.4s** | **↓ 33%** |
| **Desktop Avg LCP** | 0.6s | **0.5s** | **↓ 17%** |
| **Mobile Avg TTFB** | 0.5s | **0.3s** | **↓ 40%** |
| **Mobile Avg FCP** | 0.8s | **0.5s** | **↓ 37.5%** |
| **Mobile Avg LCP** | 1.3s | **0.6s** | **↓ 54% (cut in half)** |

The standout improvement is **mobile average LCP dropping from `1.3s` straight down to `0.6s` — more than cut in half**:

- Before the switch, higher mobile RTT meant a cold edge miss forced both the HTML and the hero image to fetch across the border from Cloudflare, routinely pushing LCP past a full second.
- With the domestic VPS origin in place, even cold-cache misses resolve inside China in milliseconds, bringing desktop average FCP down to **0.4s** and mobile average LCP down to **0.6s** — putting real-user first-paint perception solidly in the half-second range.

Meanwhile, overseas traffic continues hitting Cloudflare Pages directly with zero regression (Hong Kong desktop averaged `0.1s` TTFB and `0.3s` LCP in the table above).

---

## Summary

With this piece in place, the last mile of domestic static page delivery is finally closed:

- Warm edge cache hits serve from Tencent Cloud CDN in 30–40 ms;
- Cold cache misses pull from the domestic VPS origin instead of crossing the border;
- CI deploys via `rsync -c` incremental sync with loud failure blocking and no more waiting on Cloudflare Pages propagation;
- Real GA4 production metrics confirm the impact directly: domestic mobile average LCP dropped from 1.3s to 0.6s.

I even ran a small traffic test after the switch and got several comments saying the site feels noticeably snappy — mission accomplished. 😄

With static delivery inside China sorted out, only one overseas bottleneck remained on the page — the comment section at the bottom, covered in the final post of this series: [Hugo Blog Performance: Self-Hosting Twikoo Comments on a Domestic VPS]({{< relref path="/posts/hugo-blog-twikoo-self-hosted" lang="en" >}}).
