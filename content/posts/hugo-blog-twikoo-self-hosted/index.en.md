---
title: "Hugo Blog Performance: Self-Hosting Twikoo Comments on a Domestic VPS"
date: 2026-12-11T11:16:00+08:00
draft: false
slug: "hugo-blog-twikoo-self-hosted"
description: "Migrating Twikoo comments from Netlify to a domestic VPS."
tags:
  - "Web Performance"
  - "Twikoo"
keywords:
  - "self-hosted Twikoo"
  - "Twikoo China latency optimization"
  - "systemd whitelist sandbox"
  - "tkserver Node.js deployment"
  - "Twikoo auto-upgrade cooldown"
  - "npm supply chain attack defense"
  - "migrate Twikoo from Netlify to VPS"
---

Across the previous posts in this series, I rolled out [Prefetch & Speculation Rules]({{< relref path="/posts/hugo-blog-prefetch-practice" lang="en" >}}), overhauled [Full-Path Caching & Artifact-Diff CDN Sync]({{< relref path="/posts/hugo-blog-caching-and-cdn-sync" lang="en" >}}), and in [Closing the Last Mile with a Domestic Origin]({{< relref path="/posts/hugo-blog-domestic-origin" lang="en" >}}) brought static page delivery entirely inside China — cutting domestic mobile average LCP down to 0.6s.

Static content was finally fast, yet the GA4 comment telemetry introduced in [Measuring Real Speed & Engagement with GA4]({{< relref path="/posts/hugo-blog-ga4-observability" lang="en" >}}) exposed **the very last overseas bottleneck left on the page**:

- The comment backend was still running on my 2023 [Netlify + MongoDB Atlas setup](/posts/deploy-twikoo-on-netlify/) (in Chinese), stacking overseas serverless cold starts on top of cross-border database queries and unstable domestic routing.
- In GA4's comment latency buckets, domestic `<1s` loads stood at **0** — most landed in `3-10s`, alongside `>10s` stalls and outright `network_error` failures.

No wonder comments had been so quiet — they were taking forever to load! 😅

Since I was already putting an idle domestic VPS to work as the blog's static origin, I went all the way and migrated the Twikoo comment backend onto the same machine.

---

## 1. Deployment Choice: Native Node.js Direct, Keep It Simple

Rather than recreating a heavy serverless stack on a VPS, I sized the architecture to a personal blog's actual scale and chose the simplest path:

- **Native Node.js + `tkserver`**: `tkserver` (currently `2.0.19`, requiring Node `>= 22.12.0`) ships with an embedded LokiJS single-file database (`db.json`). For a personal blog with hundreds to thousands of comments, that's more than enough — zero separate database daemon to maintain, and it eliminates the second cross-border hop to MongoDB Atlas. Steady-state RAM usage sits at only **~14 MB**, far lighter than running a full Docker stack.
- **Direct HTTPS to the domestic VPS**: Twikoo's core endpoints are all dynamic `POST` requests that CDN edges cannot cache anyway. Calling the domestic VPS directly over HTTPS dropped response times to **~10 ms** inside China and **~600 ms** overseas. Combined with the theme's 1000px-ahead lazy loading for the comment block, comments finish loading well before overseas readers reach the bottom — no extra overseas proxy needed.

---

## 2. Production Rollout: Four-Layer Isolation & Migration Gotchas

Faster responses come with a clear trade-off: exposing a dynamic Node.js backend on the same VPS **expands the public attack surface**.

To keep a potential vulnerability in `tkserver` or an npm dependency from spilling over into other sites or static origin files on the host, I put security isolation first with four defensive layers:

### 1. Dedicated Low-Privilege Account & Split Permissions

Create a non-login, non-`sudo` system user `twikoo`, keeping binaries, runtime data, logs, and backups cleanly separated:

```bash
# Create a dedicated system user with no login shell
sudo useradd -r -s /sbin/nologin twikoo

# Create app, data, log, and backup directories
sudo mkdir -p /srv/twikoo/data /var/log/twikoo /var/backups/twikoo

# Install via domestic mirror with postinstall scripts disabled
sudo npm --prefix /srv/twikoo \
  install --omit=dev --ignore-scripts \
  --registry=https://registry.npmmirror.com \
  tkserver@2.0.19

# App dir owned by root (read-only for twikoo); only data/ and logs writable; backups root-only
sudo chown -R root:twikoo /srv/twikoo
sudo chmod 750 /srv/twikoo
sudo chown -R twikoo:twikoo /srv/twikoo/data /var/log/twikoo
sudo chmod 700 /srv/twikoo/data
sudo chmod 750 /var/log/twikoo
sudo chown root:root /var/backups/twikoo
sudo chmod 700 /var/backups/twikoo
```

### 2. `systemd` Whitelist Sandbox Isolation

At first I tried hiding the parent directory with `InaccessiblePaths` and carving out a subdirectory with `ReadWritePaths`, only to hit a `systemd` rule: once a parent path is masked via `InaccessiblePaths`, child paths cannot be reopened underneath it.

A much cleaner approach is a whitelist mount using **`TemporaryFileSystem` + `BindReadOnlyPaths` + `BindPaths`** — masking the entire parent web root with an empty read-only tmpfs, then selectively binding only Twikoo's own app directory (read-only), data directory, and log directory. Even if the process is compromised, neighboring sites, TLS private keys, Nginx configs, and backups simply do not exist in its mount namespace:

```ini
[Unit]
Description=Twikoo Comment Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=twikoo
Group=twikoo
WorkingDirectory=/srv/twikoo
Environment=NODE_ENV=production
Environment=TWIKOO_HOST=127.0.0.1
Environment=TWIKOO_PORT=8080
Environment=TWIKOO_DATA=/srv/twikoo/data
ExecStart=/usr/bin/node /srv/twikoo/node_modules/.bin/tkserver
Restart=on-failure
RestartSec=3

StandardOutput=append:/var/log/twikoo/twikoo.log
StandardError=append:/var/log/twikoo/twikoo-error.log

# Whitelist sandbox (using /srv as the example multi-site root)
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectProc=invisible
TemporaryFileSystem=/srv:ro
BindReadOnlyPaths=/srv/twikoo
BindPaths=/srv/twikoo/data /var/log/twikoo
InaccessiblePaths=-/etc/nginx -/etc/letsencrypt -/var/backups
MemoryMax=256M

[Install]
WantedBy=multi-user.target
```

Pair this with `/etc/logrotate.d/twikoo` (daily rotation, 14 days retention) so logs never fill up the disk.

### 3. Nginx Rate Limiting, Body Limits & Anti-IP-Spoofing

Nginx handles TLS termination, per-IP rate limiting, and request size caps:

```nginx
limit_req_zone $binary_remote_addr zone=twikoo_limit:10m rate=5r/s;

server {
    listen 443 ssl;
    http2 on;
    server_name comment.example.org;

    # 128k is plenty without comment image uploads; raise to 2m if needed
    client_max_body_size 128k;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;
    add_header X-Content-Type-Options "nosniff" always;

    location / {
        limit_req zone=twikoo_limit burst=10 nodelay;
        limit_req_status 429;

        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        # Overwrite forwarding headers with the real peer IP so spoofed XFF cannot bypass rate limits
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_connect_timeout 5s;
        proxy_read_timeout 15s;
    }
}
```

One easy pitfall to avoid: **do not add `Access-Control-Allow-Origin` in Nginx**. Twikoo already emits CORS headers based on `CORS_ALLOW_ORIGIN` in its admin panel; adding another header in Nginx produces duplicate CORS headers that browsers reject.

### 4. Daily Backups Guarded Against Symlink Attacks

Automated daily backups are mandatory for a single-file `db.json`. A `root` cron job copies `db.json` into a `root:root 700` directory with 30-day retention — completely unreachable even if the `twikoo` user is compromised.

Because `data/` is writable by the unprivileged `twikoo` user, guard against classic **symlink-following attacks** before copying by rejecting symbolic links with `[ ! -L "$SRC" ]` and passing `-P` (`--no-dereference`) to `cp`:

```cron
20 3 * * * SRC=/srv/twikoo/data/db.json; [ -f "$SRC" ] && [ ! -L "$SRC" ] && cp -P "$SRC" /var/backups/twikoo/db-$(date +\%F).json && find /var/backups/twikoo -maxdepth 1 -type f -name 'db-*.json' -mtime +30 -delete
```

### Two Subtle Migration Gotchas

1. **`TWIKOO_LOCALHOST_ONLY=true` only bound IPv6 `[::1]`**: Starting with `TWIKOO_LOCALHOST_ONLY=true` as documented left the service `active (running)`, yet `curl http://127.0.0.1:8080` immediately failed with `Connection refused`. Checking `ss -tlnp` revealed that on EL10 + Node 22, `localhost` resolved solely to IPv6 `[::1]`. Switching to explicit `Environment=TWIKOO_HOST=127.0.0.1` fixed it immediately.
2. **Importing comment history threw a "CORS error" that was actually Nginx `413`**: For a zero-downtime cutover, I imported the exported Netlify comments and config JSON into the new VPS backend via local preview first. Even with `CORS_ALLOW_ORIGIN` empty, the browser reported a CORS failure. Testing preflight via `curl` showed CORS was fine — the real culprit was that the full comment export exceeded `client_max_body_size 128k`, causing Nginx to reject the request with `413` before it reached Twikoo. Because Nginx's default error response lacks CORS headers, browsers surface it as a CORS error. Also watch the import order: **import comments first and config last** (so an existing `CORS_ALLOW_ORIGIN` doesn't lock out `localhost` mid-import), then restore `128k` afterward.

---

## 3. Automated Upgrades: 7-Day Cooldown Against Supply-Chain Attacks + One-Click Rollback

Back in 2023 in [Deploying Twikoo on Netlify](/posts/deploy-twikoo-on-netlify/) (in Chinese), I set up a fully automated upgrade flow: a scheduled GitHub Action inside the forked `twikoo-netlify` repo fetched `twikoojs/twikoo/releases/latest` daily, bumped `package.json` to trigger a Netlify redeploy, and the main blog repo read that `package.json` during builds to align the frontend script version.

Chasing `latest` on day zero was convenient, but its downsides kept growing: first, an automatic jump from `1.x` to `2.x` broke production comments once before (documented in [Twikoo 2.x Upgrade Pitfall: Netlify CORS Errors](/posts/twikoo-2-netlify-cors/), in Chinese); second, **supply-chain attacks across open-source and npm ecosystems have become increasingly common** — blindly auto-installing a brand-new release onto a self-hosted VPS hosting other services on day zero is simply too risky.

Moving to the domestic VPS let me consolidate the entire lifecycle into `.github/workflows/upgrade-twikoo.yml` in the main blog repo (retiring `twikoo-netlify` completely), guarded by a **7-day cooldown** and multi-layer verification:

![7-day cooldown auto-upgrade and frontend sync loop: daily check -> two gates -> restricted sudo upgrade -> local and public health checks -> trigger frontend rebuild -> dual-origin deploy](twikoo-upgrade-loop.png)

*Gating and orchestration live in GitHub Actions while the VPS exposes only a single restricted `sudo` entry point; any failed gate halts safely, failed health checks trigger automatic rollback, and frontend sync runs only after public verification succeeds.*

1. **Daily check + 7-day cooldown**: At `10:00 CST` each day, the workflow reads `tag_name` and `published_at` from GitHub `releases/latest` and compares against live `GET_FUNC_VERSION`. If a new version is less than **7 days (168 hours)** old, the run skips and waits — giving the community a full week to catch poisoned packages or breaking regressions.
2. **Dual-registry readiness check**: Once the cooldown clears, it probes both `registry.npmmirror.com/tkserver/<ver>` (backend) and `cdn.jsdelivr.net/npm/twikoo@<ver>/dist/twikoo.min.js` (frontend) before touching the VPS, avoiding version skew.
3. **Restricted `sudo` upgrade + automatic rollback**: Reusing the static origin deploy user's SSH secrets, `/etc/sudoers.d/` grants exactly one command:
   ```text
   Defaults:deploy !requiretty
   deploy ALL=(root) NOPASSWD: /usr/local/bin/upgrade-twikoo.sh *
   ```
   On the VPS, `/usr/local/bin/upgrade-twikoo.sh` validates the version string, backs up `db.json`, installs with `--ignore-scripts`, restarts the service, and verifies `GET_FUNC_VERSION` locally — **automatically rolling back to the previous version** and exiting non-zero to trigger a GitHub alert if verification fails.
4. **Automatic frontend rebuild**: After verifying the public endpoint serves the new version, the workflow triggers `main.yml` via `workflow_dispatch`. The blog build now queries live `GET_FUNC_VERSION` directly (no longer reading `twikoo-netlify`), downloads the matching frontend bundle, computes its SRI hash, and deploys to both origins so frontend and backend stay locked in step.
5. **Manual version pinning & instant rollback**: `workflow_dispatch` accepts an optional `target_version` input. For urgent security patches or immediate downgrades, entering a version (such as `2.0.19`) bypasses the 7-day cooldown and switches both backend and frontend in one click.

The core cooldown and registry preflight checks in `.github/workflows/upgrade-twikoo.yml`:

```bash
# Auto-upgrade only after cooldown_days (default 7 days); manual target_version bypasses cooldown
if (( AGE_HOURS < REQUIRED_HOURS )); then
  echo "should_upgrade=false" >> "$GITHUB_OUTPUT"
  echo "reason=Release ${TARGET_VER} is within ${COOLDOWN_DAYS}-day cooldown (${AGE_HOURS}h old)" >> "$GITHUB_OUTPUT"
  exit 0
fi

# Verify both npmmirror (backend) and jsDelivr (frontend) have the target version before touching the VPS
curl -fsS --max-time 15 "https://registry.npmmirror.com/tkserver/${TARGET_VER}" >/dev/null
curl -fsSI --max-time 15 "https://cdn.jsdelivr.net/npm/twikoo@${TARGET_VER}/dist/twikoo.min.js" >/dev/null
```

And the full `/usr/local/bin/upgrade-twikoo.sh` script on the VPS (owned by `root:root`, mode `755` so unprivileged users cannot modify it):

```bash
#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/srv/twikoo"
DATA_DIR="${APP_DIR}/data"
BACKUP_DIR="/var/backups/twikoo"
REGISTRY="https://registry.npmmirror.com"

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <semver>" >&2
  exit 2
fi

# Strictly validate semver to prevent argument injection
NEW_VER="$1"
if [[ ! "$NEW_VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Invalid version format: $NEW_VER" >&2
  exit 2
fi

OLD_VER=""
if [[ -f "${APP_DIR}/node_modules/tkserver/package.json" ]]; then
  OLD_VER=$(/usr/bin/node -p "require('${APP_DIR}/node_modules/tkserver/package.json').version" 2>/dev/null || true)
fi

if [[ "$OLD_VER" == "$NEW_VER" ]]; then
  echo "Twikoo is already at ${NEW_VER}; nothing to do."
  exit 0
fi

install_and_restart() {
  local ver="$1"
  /usr/bin/npm --prefix "$APP_DIR" install --omit=dev --ignore-scripts \
    --registry="$REGISTRY" "tkserver@${ver}"
  chown -R root:twikoo "$APP_DIR"
  chmod 750 "$APP_DIR"
  chown -R twikoo:twikoo "$DATA_DIR"
  chmod 700 "$DATA_DIR"
  systemctl restart twikoo
}

check_health() {
  local expected="$1"
  local i resp actual
  for i in $(seq 1 10); do
    resp=$(curl -fsS --max-time 3 -X POST -H 'Content-Type: application/json' \
      -d '{"event":"GET_FUNC_VERSION"}' http://127.0.0.1:8080 2>/dev/null || true)
    actual=$(/usr/bin/node -e "try{console.log(JSON.parse(process.argv[1]).version||'')}catch{}" "$resp")
    if [[ "$actual" == "$expected" ]]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# Back up db.json before upgrading (refuse symlinks)
mkdir -p "$BACKUP_DIR"
if [[ -f "${DATA_DIR}/db.json" && ! -L "${DATA_DIR}/db.json" ]]; then
  cp -P "${DATA_DIR}/db.json" "${BACKUP_DIR}/db-pre-${NEW_VER}-$(date +%Y%m%d%H%M%S).json"
fi

echo "Switching tkserver: ${OLD_VER:-none} -> ${NEW_VER}"
install_and_restart "$NEW_VER"

if check_health "$NEW_VER"; then
  echo "Twikoo ${NEW_VER} is healthy."
  exit 0
fi

# Roll back automatically if health check fails
echo "ERROR: Twikoo ${NEW_VER} failed health check!" >&2
if [[ -n "$OLD_VER" ]]; then
  echo "Rolling back to ${OLD_VER}..." >&2
  install_and_restart "$OLD_VER"
  check_health "$OLD_VER" && echo "Rollback to ${OLD_VER} succeeded." >&2
fi
exit 1
```

---

## 4. Production Results: From 0% to Over 90% Under 1 Second

Right after switching the backend on the morning of December 4, direct probes already showed **~10 ms inside China and ~600 ms from overseas**.

After letting production run for several days, I pulled clean GA4 comment latency bucket data from December 5 to December 8:

![GA4 Twikoo comment latency buckets after self-hosting on the domestic VPS](ga4-twikoo-comment-buckets-after.png)

*Post-migration GA4 comment load and submission latency buckets broken down by country/region.*

Compared against the pre-migration Netlify baseline in [Measuring Real Speed & Engagement with GA4]({{< relref path="/posts/hugo-blog-ga4-observability" lang="en" >}}), the turnaround is night and day:

| Metric (China `comments_load`) | Before (Netlify + MongoDB Atlas) | After (Self-Hosted Domestic VPS `tkserver`) |
| --- | --- | --- |
| **`<1s` share** | **0%** (0 loads) | **> 90%** (vast majority) |
| **`1-3s` share** | ~11% | **~6%** |
| **`3-10s` / `>10s` share** | **~78%** (heavy tail) | **~1.4%** (nearly eliminated) |
| **Comment submission (`comment_submit`)** | Typically several seconds | **100% under `<1s`** |

Nearby and overseas regions held up just as well:

- **Hong Kong**: 90% in `<1s`, the rest in `1-3s`, zero errors.
- **United States & overseas**: Even crossing the ocean back to the domestic VPS, over 80% still finished under `3s` (nearly 40% under `<1s`) with comment submissions succeeding cleanly — paired with 1000px-ahead lazy loading, it feels effortless without adding another overseas proxy tier.

As for the tiny remaining domestic `error` count (under 2%, mostly within `<1s`), that's ordinary noise from mobile network handoffs or readers navigating away right after lazy loading fires.

---

## Summary

With that, the entire five-part **Hugo Blog Performance** series comes full circle:

1. [Prefetch & Speculation Rules]({{< relref path="/posts/hugo-blog-prefetch-practice" lang="en" >}}): making internal navigation feel instantaneous;
2. [Full-Path Caching & Artifact-Diff CDN Sync]({{< relref path="/posts/hugo-blog-caching-and-cdn-sync" lang="en" >}}): aligning three-tier browser/edge caching with byte-exact CDN invalidation and warmup;
3. [Measuring Real Speed & Engagement with GA4]({{< relref path="/posts/hugo-blog-ga4-observability" lang="en" >}}): building zero-dependency Web Vitals, engaged-read, and comment latency telemetry to pinpoint real bottlenecks;
4. [Closing the Last Mile with a Domestic Origin]({{< relref path="/posts/hugo-blog-domestic-origin" lang="en" >}}): putting a hidden domestic VPS static origin behind Tencent Cloud CDN, cutting domestic mobile average LCP from 1.3s to 0.6s;
5. **Self-Hosting Twikoo Comments on a Domestic VPS** (this post): consolidating dynamic comments onto the same VPS at zero extra cost, locked down with a `systemd` whitelist sandbox and 7-day cooldown auto-upgrades, lifting domestic `<1s` comment loads from **0% to over 90%**.

With the whole stack tuned end-to-end, several readers have already dropped notes saying the site feels blazingly fast.

If you want to optimize your own blog or website and don't know where to start, try handing this series to your AI coding assistant and letting it walk you through applying it step by step.

One reader on X did exactly that — and their site got so fast during testing that Cloudflare hit them with a 1015 rate limit! Give it a try!

![Reader feedback on X after applying this blog optimization series](reader-speed-feedback.png)
