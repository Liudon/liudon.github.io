---
title: "博客加速实践：补齐国内回源的最后一公里"
date: 2026-12-07T12:34:00+08:00
draft: false
slug: "hugo-blog-domestic-origin"
description: "记录国内海外双线路博客接入国内 VPS 静态源站，消除 CDN 冷缓存跨国回源延迟的实践。"
tags:
  - "博客优化"
  - "Hugo"
  - "CDN"
  - "Cloudflare"
  - "GitHub Actions"
keywords:
  - "国内海外双线路博客"
  - "腾讯云 CDN 国内源站"
  - "Cloudflare Pages 国内加速"
  - "GitHub Actions rsync 静态站点同步"
  - "Hugo 双源部署"
  - "CDN 冷回源优化"
  - "Web Vitals TTFB 优化"
---

在前几篇里，我们先后做完了[站内预取与预渲染](/posts/hugo-blog-prefetch-practice/)、[全链路缓存与 CDN 智能刷新](/posts/hugo-blog-caching-and-cdn-sync/)，又在上一篇[快不快，用数据说话](/posts/hugo-blog-ga4-observability/)里用零依赖 Google Analytics 4（GA4）拉出了线上真实用户的性能数据。

数据跑起来之后，瓶颈立刻变得非常直观：

- 命中腾讯云 CDN 边缘热缓存时，国内 TTFB 只有 **33–44 ms**，非常快；
- 但全站一百多篇文章加上数千张响应式图片变体，不可能在所有边缘节点永远保持热缓存。只要碰到冷节点未命中，腾讯云 CDN 就不得不跨国回源到海外的 Cloudflare Pages，单次回源就要 **700–900 ms**；
- 体现在上一篇 GA4 真实用户数据里，就是国内桌面端平均 TTFB 被拉到 **0.3 秒**、FCP **0.6 秒**；移动端更明显，平均 TTFB **0.5 秒**、FCP **0.8 秒**、LCP 直接飙到了 **1.3 秒**——因为冷缓存下，不只是 HTML，连文章首屏大图也要跨国回一次源。

拉长缓存和定时预热只能尽量提高热命中率，解决不了跨国回源本身的物理距离问题。想把国内访问的“最后一公里”真正补齐，必须**把国内回源链路也彻底留在国内，让国内和海外真正解耦**。

---

## 一、方案选型与架构升级：从“单源双线”到“双源双线”

此前沿用的是 2024 年搭的[国内海外双线路方案](/posts/%E5%8A%A0%E9%80%9Fcloudflare%E8%AE%BF%E9%97%AE/)，国内和海外共用同一个 Cloudflare Pages，国内一旦冷缓存就只能跨国回源。要把国内回源也留在国内，当时对比了三个思路：

- **直接换腾讯云 EdgeOne**：类似 Cloudflare，CDN 和 Pages Function 能力都支持，理论上能一步到位。不过早几年 EO 在鹅厂内测时折腾过一次，踩了一堆问题，最后还是继续用的 CDN；加上看它的计费策略也比较复杂，不想折腾。
- **腾讯云 CDN + COS 对象存储**：继续沿用现有 CDN，GitHub Actions 构建完后往 COS 存一份产物做源站。但这会多出一层存储和回源流量费用，Workflow 还得额外维护清理历史构建产物的逻辑（不然文件越积越多，费用就爆炸了），偏复杂。
- **腾讯云 CDN + 闲置国内 VPS（最终方案）**：刚好手头有一台空闲的国内 VPS，干脆把闲置资源利用起来——直接作为腾讯云 CDN 的国内静态源站，海外线路保持不动。

这样整站就从“单源双线”升级成了“双源双线”，两代链路对比如下：

![改造前后对比：改造前国内冷缓存跨国回源 700–900 ms；改造后国内全站回源国内 VPS，由 VPS Nginx 就近吐出静态资源并把 /analytics/* 反代给 Cloudflare Pages Function](architecture-single-vs-dual-origin.png)

*上半部分是改造前的单源双线，两条线路共用一个 Cloudflare Pages；下半部分是改造后的双源双线，国内全站先回源至国内 VPS（静态资源就近直出），`/analytics/*` 再由 VPS Nginx 反代给 Cloudflare Pages Function 转发至 Google Analytics。*

---

## 二、用 GitHub Actions + `rsync` 自动同步国内源站

既然变成了“Cloudflare Pages + 国内 VPS”双源站，最怕的就是手动维护导致两边内容不一致。必须把同步动作直接挂进现有的 `.github/workflows/main.yml`，每次 `hugo --gc --minify` 构建完成后自动双发：

1. 推送 `./public` 到 `master` 分支，供 Cloudflare Pages 自动发布（服务海外）；
2. 紧接着通过 SSH + `rsync` 把同一份 `./public` 同步到国内 VPS 静态目录（服务国内 CDN 回源）。

核心同步步骤如下：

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

这条 `rsync` 命令里的几个参数都是踩坑/实操里很有用的细节：

- **`-c`（按 checksum 比对，而不是按修改时间）**：GitHub Actions 每次构建都跑在全新 Runner 上且带 `--cleanDestinationDir`，`public/` 下所有文件的 `mtime` 都是当前时间。如果不用 `-c`，每次发一篇新文章都会把全站几百 MB 图片全量重传一遍；加上 `-c` 后只传输内容真正变化的少量文件，同步几秒内就能完成。
- **`--delay-updates` + `--delete`**：先把所有变更文件传到临时位置，最后统一原子替换并清理已删文件，尽量缩小同步过程中出现“新 HTML 指向尚未传完的新 CSS/图片”的时间窗口。
- **`--chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r`**：强制统一远程目录 `755`、文件 `644` 权限，避免 Web 服务进程读不到新文件返回 `403`。
- **`--exclude='functions/' --exclude='_headers' --exclude='_redirects' --exclude='CNAME'`**：剔除只属于 Cloudflare Pages / GitHub Pages 的控制文件，不往国内静态目录里带无用文件。

### 失败策略：宁可 CI 标红，不要静默分裂

双源部署最怕出现“海外已发布新文章、国内源站还停在旧版”的静默分裂，所以流水线里做了两道硬保障：

1. **`vps-sync` 失败直接中断标红**：不加 `continue-on-error`，只要国内源站 `rsync` 失败就立刻报错并触发通知，方便直接点 `Re-run failed jobs` 补齐同步；
2. **下游 CDN 刷新加 `CDN_ORIGIN_SKIP` 保护**：在 `Sync Tencent Cloud CDN` 步骤检查 `vps-sync` 状态，如果配置了国内源站但本次同步未成功，直接跳过 `PurgeUrlsCache` 和 `PushUrlsCache`，防止把旧源站内容重新刷回边缘缓存。

---

## 三、意外收获：干掉发版后的 45–120 秒盲等

在前面那篇[全链路缓存与 CDN 智能刷新](/posts/hugo-blog-caching-and-cdn-sync/)里，推完 `master` 后必须先跑一段 `waitForOriginReady()`：轮询探测 Cloudflare Pages 是否已经吐出新 CSS/JS 哈希或新文章返回 `200`（兜底硬等 45 秒，超时上限 120 秒），确认 Cloudflare 发布完才敢去刷腾讯云 CDN。

切到国内 VPS 源站后，这个等待逻辑就完全多余了——**只要 `rsync` 退出码为 0，国内源站的文件就已经实时就绪**，根本不需要等 Cloudflare Pages 慢慢构建传播！

![发版链路对比：改造前要先等 Cloudflare Pages 构建传播 45–120 秒才敢刷 CDN；改造后 rsync 退出即就绪，直接刷新](ci-pipeline-and-wait.png)

*改造前那一步是 45–120 秒的轮询等待；改造后它被 `rsync` 取代，退出码 0 即代表源站就绪。失败分支也不再静默——CI 直接标红，并用 `CDN_ORIGIN_SKIP` 挡住下游的 CDN 刷新。*

改动非常轻巧，在 `main.yml` 里把同步结果透传给 `.github/scripts/cdn/tencent-cdn-sync.mjs`：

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

脚本侧只需多加一个判断：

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

如果以后哪天临时切回 Cloudflare 回源（删掉 VPS Secrets），脚本依然会自动退回原来的探测等待逻辑，零侵入、可随时切换。

---

## 四、切源落地：VPS 源站配置与 CDN 避坑

同步流水线打通后，剩下的工作就是 VPS 和腾讯云 CDN 两端的落地配置：国内线路不再走 Cloudflare Pages，原来写在 `static/_headers` 里的缓存与安全头得交由 VPS 接管，再完成 CDN 的源站切换。

### VPS 源站：隐藏防直连与 Nginx 配置

这台国内 VPS 的定位很明确：**它只作为腾讯云 CDN 的后端源站，不对外公开访问，也不直接响应普通访客或搜索引擎爬虫**。部署时先做好两层隔离与防护：

- **只放行带密钥的 CDN 回源**：Nginx 入口强制校验自定义回源请求头 `X-Origin-Secret`（32 位随机密钥），绕过 CDN 直连或密钥不匹配的请求一律 `return 444` 直接断连（不返回响应头和状态码），杜绝直连刷流量和源站被爬虫收录；
- **专用部署账号最小权限隔离**：VPS 上专门建一个无 `sudo` 权限的部署账号，仅授予站点静态目录写权限，SSH 公钥行首加上 `no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty` 限制暴露面。

源站 Nginx 配置如下（精简展示核心部分，域名与路径已脱敏）：

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name origin.example.org;

    # 1. 回源密钥校验：防止绕过 CDN 直连刷流量或被搜索引擎收录源站
    if ($http_x_origin_secret != "<32位随机密钥>") {
        return 444;
    }

    root /path/to/site/public;
    index index.html;

    # 2. 无尾斜杠跳转返回相对 Location，避免暴露源站域名
    absolute_redirect off;
    port_in_redirect off;

    # 3. 用变量对齐三层 Cache-Control，避免子 location 的 add_header 清空父级安全头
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

    # 安全头加 always 确保 404 也输出；缓存头不加 always，避免把 404/5xx 缓存 24 小时
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
    add_header Cache-Control $cache_control;

    # 4. /analytics/* 反代到 Cloudflare Pages Function，保持同源上报并透传真实 IP
    location ^~ /analytics/ {
        proxy_pass https://your-site.pages.dev;
        proxy_ssl_server_name on;
        proxy_set_header Host your-site.pages.dev;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_connect_timeout 5s;
        proxy_read_timeout 10s;
    }

    # 屏蔽 Cloudflare Pages 专用文件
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

这里有三个细节：

- **`/analytics/*` 由 Nginx 反代转发**：这个路径是此前搭的 [GA4 采集代理](/posts/optimize-google-analytics/)，依赖 Cloudflare Pages Function（`your-site.pages.dev`）转发至 Google。由于腾讯云 CDN 分路径回源无法自定义「回源 HOST」，没法在 CDN 侧单独分流回 Cloudflare，只能由 VPS Nginx 接管全站回源后再将其反代过去，并透传 `X-Forwarded-For` 保证访客真实地域识别准确。
- **用 `server` 级变量设置 `Cache-Control`**：Nginx 中只要子 `location` 写了任意 `add_header`，父级 `server` 里定义的安全头就会全部失效；改用 `set $cache_control` 统一在 `server` 块输出，既完全复刻了 `static/_headers` 的三层策略，又不用在每个 `location` 重复贴安全头。同时缓存头故意不带 `always`，防止 `404`/`5xx` 被 CDN 缓存 24 小时。
- **`absolute_redirect off` 配合 `444` 守住源站域名**：访问无尾斜杠路径（如 `/posts/xxx`）时，Nginx 默认 301 会拼上 `server_name`，把源站域名直接暴露给客户端；关闭后只返回相对 `Location: /posts/xxx/`。

### 腾讯云 CDN：切源顺序与三个回源坑

切源时一定要按顺序操作：**先加回源请求头，再切主源站**。这里的「回源请求头」就是前面 Nginx 入口校验的密钥头——在腾讯云 CDN 控制台的 **回源配置 → 回源 HTTP 请求头** 里新增一条自定义请求头 `X-Origin-Secret`，值填与 VPS Nginx 完全一致的 `<32位随机密钥>`。配置生效后，腾讯云节点每次回源都会自动带上这个头；先配好它再切换主源站，就能避免切源瞬间因为缺少密钥头被 Nginx 直接 `444` 拒掉。

这里还有三处容易踩坑的 CDN 配置：

- **只配单一主源站，不挂 Cloudflare 当热备源站**：腾讯云 CDN 的主备源站共用同一个「回源 HOST」，主源站切到国内源站域名后，回源 HOST 也必须一致；如果把 Cloudflare Pages 挂成热备，一旦触发回退（包括普通的 `404` 扫描），腾讯云带着国内源站的 `Host` 去请求 Cloudflare 会直接被拒，徒增跨国回源开销。
- **保持关闭「回源 301/302 跟随」**：把目录补斜杠重定向透传给浏览器，避免 CDN 在回源阶段把跳转吞掉导致 GA4 统计路径出现无尾斜杠分叉。
- **缓存键「忽略参数」要排除 `/analytics`**：开启忽略参数可以让带 `?utm_source=`、`?from=` 等分享后缀的链接共享同一份缓存，提高命中率；但因为 GA4 上报参数全在 URL 查询串里（`/analytics/post?v=2&tid=...`），如果全局忽略参数且回源过滤查询串，GA4 会直接断流——必须把 `/analytics` 规则置顶设为「保留全部参数」（或只按静态文件后缀开启忽略参数）。

---

## 五、实测验收：GA4 真实数据前后对比

12 月 2 日完成国内源站切换后，已经稳定跑了一段时间了，拉了 **12 月 3 日至 12 月 7 日** 的纯新架构真实访问数据：

![切到国内 VPS 静态源站后的 GA4 Web Vitals 分地区数据（12/3–12/7）](ga4-web-vitals-domestic-origin.png)

*切到国内 VPS 静态源站后的 GA4 Web Vitals 分地区数据。*

对照上一篇[快不快，用数据说话](/posts/hugo-blog-ga4-observability/)里的改造前基线，国内的各项指标全部明显下降：

| 指标（国内） | 改造前（跨国回源 Cloudflare） | 改造后（国内 VPS 源站） | 变化 |
| --- | --- | --- | --- |
| **Desktop Avg TTFB** | 0.3 秒 | **0.2 秒** | **↓ 33%** |
| **Desktop Avg FCP** | 0.6 秒 | **0.4 秒** | **↓ 33%** |
| **Desktop Avg LCP** | 0.6 秒 | **0.5 秒** | **↓ 17%** |
| **Mobile Avg TTFB** | 0.5 秒 | **0.3 秒** | **↓ 40%** |
| **Mobile Avg FCP** | 0.8 秒 | **0.5 秒** | **↓ 37.5%** |
| **Mobile Avg LCP** | 1.3 秒 | **0.6 秒** | **↓ 54%（直接腰斩）** |

这组对比里最亮眼的是 **移动端平均 LCP 从 `1.3 秒` 直接腰斩到了 `0.6 秒`**：

- 改造前，移动网络本身 RTT 偏高，一旦边缘冷缓存，HTML 和首屏大图要先后跨国回两次 Cloudflare，LCP 很容易被拖到 1 秒以上；
- 切到国内源站后，即便冷启动也只是国内毫秒级回源，桌面端平均 FCP 压到了 **0.4 秒**、移动端平均 LCP 压到了 **0.6 秒**，真实用户的首屏体感基本已经稳在半秒量级。

同时，海外线路依然直连 Cloudflare Pages 不受影响（上图中香港地区桌面端平均 TTFB 仅 `0.1 秒`、LCP `0.3 秒`）。

---

## 小结

走到这里，静态页面的国内链路“最后一公里”终于彻底补齐了：

- 热缓存命中走腾讯云 CDN 边缘（30–40 ms）；
- 冷缓存回源走国内 VPS 静态源站，不再跨国绕一圈；
- 发版流水线用 `rsync -c` 秒级增量同步 + 失败阻断 + 跳过 Cloudflare 传播等待，国内生效更快更稳；
- 切源后的 GA4 真实数据也给出了最直接的验收结果：国内移动端平均 LCP 从 1.3 秒降到 0.6 秒。

切换后特意做了下引流测试，收到了一些留言反馈确实很快，效果得到了验证。😄

静态页面的国内链路补齐后，整页最后一块留在海外的短板就是底部的评论区，详见收官篇：[博客加速实践：把 Twikoo 评论区也搬回国内](/posts/hugo-blog-twikoo-self-hosted/)。
