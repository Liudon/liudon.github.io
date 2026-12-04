---
title: "博客加速实践：全链路缓存与 CDN 智能刷新"
date: 2026-12-02T12:30:00+08:00
draft: false
slug: "hugo-blog-caching-and-cdn-sync"
description: "面向国内海外双线路博客的全链路缓存方案：资源分层缓存以及基于构建产物 Diff 的 CDN 自动刷新与定时预热。"
tags:
  - "博客优化"
  - "Hugo"
  - "HTTP 缓存"
  - "Cloudflare"
  - "CDN"
keywords:
  - "国内海外双线路博客加速"
  - "Cloudflare Pages 国内加速"
  - "Cloudflare Pages 腾讯云 CDN"
  - "Cloudflare Pages _headers"
  - "Hugo 缓存策略"
  - "Cache-Control immutable"
  - "腾讯云 CDN 自动刷新预热"
  - "PurgeUrlsCache"
---

上一篇[博客加速实践：让内容点开即现](/posts/hugo-blog-prefetch-practice/)解决了站内跳转的等待感，海外线路访问确实快了很多，但国内线路访问还是偶尔会出现卡的现象。

原因在于博客[使用国内 CDN 来加速 Cloudflare 访问](/posts/%E5%8A%A0%E9%80%9Fcloudflare%E8%AE%BF%E9%97%AE/)：国内线路访问会回源走海外节点，跨国回源一次就是七八百毫秒，节点缓存一旦过期就会出现访问变慢的情况；如果把缓存时间一刀切拉到很长，又会出现发了新文章首页半天刷不出来，或者旧文章更新了内容老访客几个月都看不到新内容的问题。

这篇文章记录博客重整全链路缓存的完整过程。

---

## 一、先给资源分层：不同文件用不同缓存策略

做好缓存的第一步，不是盲目把所有文件都设成“缓存一年”，而是按<strong>“文件名会不会随内容变化”</strong>分成三层：

![三类资源的分层缓存策略](cache-layers.png)

| 资源类型 | 代表文件 | 文件名是否带哈希 | 浏览器缓存 | CDN 边缘缓存 |
|---|---|---|---|---|
| **带内容哈希的静态资源** | `site.min.<hash>.css`、`site.min.<hash>.js`、响应式 `.<hash>.avif` / `.webp` | 是 | `1 年 + immutable` | `1 年` |
| **不带哈希的静态媒体** | 原图 `.png` / `.jpg`、`.mp4`、`.gif`、`.svg`、`favicon.ico` | 否 | `30 天` | `30 天 + SWR 7 天` |
| **HTML 与索引文件** | 页面 HTML、`/index.xml`、`/sitemap.xml`、`/search.json` | 否 | `60 秒` | `24 小时 + SWR 24 小时` |

接口类路径（如统计代理 `/analytics/*`）单独走 `Cache-Control: no-store`，确保永远不被缓存。

---

## 二、给响应式图片也补上内容哈希

CSS 和 JS 天生由 Hugo 的 `resources.Fingerprint` 带上内容哈希，可以放心给 `max-age=31536000, immutable`——只要文件内容变了，文件名就变了，浏览器直接拉新文件，永远不会命中旧缓存。

但博客正文里的响应式 AVIF / WebP 图片之前命名是 `<原图>_720x.avif`，**文件名不带哈希**，所以缓存一直不敢拉太长。

改动很直接：

1. 在媒体处理脚本（`process-media.mjs`）生成多尺寸 AVIF / WebP 变体时，计算内容前 8 位 SHA-256 拼进文件名，输出 `<原图>_<宽度>x.<8位hash>.avif` / `.webp`；
2. 在主题的响应式图片模板里优先匹配带哈希的变体文件，找不到再回退旧命名；
3. 至此，正文里实际加载的 AVIF / WebP 全部可以放心给 **`public, max-age=31536000, immutable`**。

### 无哈希的静态媒体怎么配缓存？

正文虽然走带哈希的 AVIF / WebP，但原图（`.png` / `.jpg`）、视频、赞赏二维码、头像和 `favicon.ico` 依然是不带哈希的原始文件名。这类资源的浏览器缓存从原来的 `3600`（1 小时）统一调大到 **30 天**（`public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=604800`）——既避免频繁 304 协商，又不像 `1 年 immutable` 那样在原地替换文件时把老访客锁死一年。

---

## 三、线上踩坑：`_headers` 响应头重复拼接，差点把全站缓存降级成 60 秒

调完缓存策略后，我顺手用 `curl -I` 抽查了一下线上静态资源的响应头，结果看到了一行让人头皮发麻的输出：

```http
# 线上实测带哈希的 AVIF 图片
cache-control: public, max-age=60, s-maxage=3600, stale-while-revalidate=86400, public, max-age=31536000, immutable

# 线上实测 /favicon.ico（甚至拼了三次！）
cache-control: public, max-age=60, s-maxage=3600, stale-while-revalidate=86400, public, max-age=604800, public, max-age=604800
```

明明在 `static/_headers` 里给 `/*.avif` 写了 `max-age=31536000, immutable`，前面怎么多出了一截 `max-age=60`？

排查后才发现是 **Cloudflare Pages `_headers` 的匹配规则**导致的：

- `_headers` 中所有匹配同一路径的规则会**自上而下全部生效**；
- 如果父级通配符 `/*` 和子规则 `/*.avif` 都写了 `Cache-Control`，Cloudflare Pages 默认是**追加拼接**而不是覆盖；
- 而不少浏览器和 CDN 解析同一响应里重复的 `max-age` 时，会直接采信第一个值（`60` 秒）——等于我们辛辛苦苦配的 1 年 `immutable` 缓存被静默降级成了 1 分钟！

修复方式很简单：在每一条覆写缓存策略的子规则里，先写一行 **`! Cache-Control`** 显式剥离从 `/*` 继承下来的头，再写入新值，并删掉与 `/*.ico` / `/*.png` 重叠的 `/favicon*` 规则：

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

重新部署后再次 `curl -I` 复验，每个静态资源都只剩唯一一条干净的 `Cache-Control` 响应头。

---

## 四、拉长缓存后的最后一块拼图：国内 CDN 自动智能刷新与预热

缓存头理顺之后，国内访问命中腾讯云 CDN 边缘时 TTFB 只有 **33–44 ms**，非常快。但随之而来有两个现实问题：

1. **发新文章或改旧文后，国内要等多久才能看到？** 首页、列表页、RSS 和改过的旧文章在腾讯云边缘有 `24 小时` 缓存，不刷新就得等它自然过期；
2. **冷启动依然偏慢**：国内实测数据显示，腾讯云边缘未命中时，不仅 HTML 要等 `0.7–0.9 s`，连已经是 1 年 `immutable` 的 CSS 冷启动也要 `0.77–1.34 s`——这说明耗时大头是**腾讯云节点跨国回源到 Cloudflare 的物理延迟**，不是靠缩短 `s-maxage` 或在 Cloudflare 再套一层 HTML Cache Rule 能解决的（缩短 `s-maxage` 只会让命中率暴跌、更频繁撞回源；在 Cloudflare Pages 外面再套 1 小时 HTML Cache Rule 反而会让 Pages 失去发版秒生效的优势）。

最划算的做法是：**保持较长的边缘缓存，在每次 CI 发布完成后，自动调用腾讯云 CDN API 做智能刷新与核心预热**。

### 为什么不做“源码路径 → URL”映射？

一开始想到用 `git diff` 去看改了哪些 Markdown 文件，再自己推算要刷哪些 URL。但这套逻辑很难维护：改一篇文章可能同时影响首页、第 N 页分页、指南页、上下篇链接、英文版、RSS、Sitemap 和搜索索引，只要 Hugo 配置或栏目一变，映射脚本就得跟着改。

那就换个思路，**直接对比“最终构建产物”**：

![基于 master 产物 Diff 的腾讯云 CDN 智能刷新与预热流程](cdn-smart-sync.png)

因为上一次线上的整份 `./public` 本来就完整存在 `origin/master` 分支里，GitHub Actions 在推送新 `master` 之前，只需做一次极快的纯文件哈希对比：

1. **字节级产物比对**：用 `git ls-tree -r -z FETCH_HEAD` 读出上一版 `master` 所有文件的 SHA-1，再算一遍本次 `./public` 每个文件的 git blob SHA-1（千余个文件不到 0.2 秒），精确得出**修改/删除的已有 URL**和**新增的全新 URL**；
2. **等待 Cloudflare Pages 源站就绪**：`Push` 到 `master` 后，Cloudflare Pages 还需要几十秒完成发布。脚本在真正调腾讯云 API 之前，会先探测源站是否已经吐出新的 CSS/JS 哈希（或新增文章返回 `200`），避免提前把旧内容又刷回腾讯云缓存；
3. **三档智能刷新**：
   - **0 个已有页面变动**（例如只改了 CI 脚本）：直接跳过，零消耗；
   - **1–50 个已有页面变动**（发新文、改几篇旧文、替换 `static/` 里的头像或图标）：调用 **`PurgeUrlsCache`** 精准单刷变更 URL，未改动的百余篇旧文和图片缓存 100% 保留；
   - **超过 50 个已有页面变动**（改了主题模板、全局 CSS/JS）：自动切换成 **`PurgePathCache`** 对 `https://liudon.com/` 执行 `FlushType: "flush"`（仅刷新变更资源），只花 1 次目录刷新配额；
4. **顺手预热核心入口 + 定时保活**：刷新完成后，调用 **`PushUrlsCache`** 主动把本次新增或变更的 `site.min.<hash>.css`、`site.min.<hash>.js`、首页 `/`、`/posts/` 以及新发布的文章推送预热到国内节点，让发版后的第一个国内访客也能直接命中热缓存；同时配了一个每 12 小时执行一次的 GitHub Actions 定时预热任务（配合 24 小时 `s-maxage`），避免长时间不发版时核心页面在边缘节点自然过期变冷。

整套脚本用纯 Node.js 内置模块实现（零第三方依赖），配合最小权限子账号密钥和 `continue-on-error: true` 挂在发布流水线末尾，以后不管怎么加栏目、升级主题或更换静态文件，基本都不用再管。

### 顺手揪出的隐藏坑：标签大小写混用导致多余刷新

这套产物级 Diff 上线后，又发现一个多刷新的问题：明明只改了 1 篇文章，CI 日志里却多刷了 10 篇毫不相干的旧文章。

本地连续跑两次 `hugo --gc --minify` 一对比，确实是这 10 篇的 HTML 字节在每次构建时随机变化——差异只有文章底部标签的显示大小写（比如 `#IPFS` 和 `#ipfs`、`#CORS` 和 `#cors` 来回跳）。原因是 Hugo 默认按小写合并同名标签，但并发构建页面时，谁先抢到注册就会把 `.LinkTitle` 定成谁的大小写。结果不仅白白浪费 CDN 刷新配额，还会导致每次发布时这些页面的内容哈希无故变动。把大小写混用的标签统一规范后，连续构建三次产物 100% 字节一致，多余刷新也彻底消失了。

---

## 小结

整个缓存优化其实就是三件事：**能带哈希的资源放心锁死 `immutable`、不能带哈希的合理分层、最后用产物级 Diff 把发版刷新和核心预热自动化**。

这一套下来，既能享受高缓存命中率，发新文章也能很快在国内节点生效，算是把“快”和“新”两头都顾上了。

朋友们，说说看，访问有没有变快？😁

缓存和刷新理顺之后，下一步就是用真实线上数据检验效果，详见下一篇：[博客加速实践：快不快，用数据说话](/posts/hugo-blog-ga4-observability/)。
