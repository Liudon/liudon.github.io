---
title: "博客加速实践：让内容点开即现"
date: 2026-11-30T15:50:00+08:00
draft: false
slug: "hugo-blog-prefetch-practice"
description: "记录如何通过 Speculation Rules 与可视区域分块预取让内容点开即现，避免抢占首屏带宽，并排查解决国内 CDN 预取 503 问题。"
tags:
  - "Hugo"
  - "博客优化"
  - "Speculation Rules"
  - "Prefetch"
  - "Cloudflare"
keywords:
  - "Speculation Rules"
  - "页面预取"
  - "Hugo 博客预取"
  - "cf-speculation-refused"
  - "Speed Brain 503"
  - "IntersectionObserver 预取"
---

上一篇[博客加速实践](/posts/blog-performance-optimization/)里，通过响应式图片、延迟加载和边缘缓存把单页的首屏体积压下来之后，网页访问已经很快了。但在实际访问中，文章间的跳转仍会有卡一下的感觉。

我测了 [Sukka 大佬的博客](https://blog.skk.moe)，内部的文章跳转非常丝滑，感觉就是秒开。

分析了一下它的实现，跳转之所以这么快，核心靠两件事：

- **Next.js 框架层自动预取**：底层基于 Next.js，站内 `<Link>` 进入屏幕可视区域（viewport）时会自动预取目标页数据，点击后几乎 0ms 无刷新切换；
- **边缘层 Speculation Rules**：通过 Cloudflare Speed Brain 下发 `speculation-rules: "/cdn-cgi/speculation"` 响应头，在浏览器空闲或交互前提前拉取下一页。

而我的博客是用 Hugo 生成的纯静态站点，没有这套客户端软路由能力。想在不引入重框架的前提下把站内跳转也做到接近“点开即现”，只能靠浏览器原生的预取能力来实现。

这篇文章就讲一讲这套预取方案在 Hugo 博客的落地过程和踩过的坑。

---

## 一、页面预取的原理与方案选型

普通网页点击链接时，浏览器要依次完成**发请求等 HTML → 解析文档 → 加载样式和图片 → 绘制页面**，中间的网络往返时间全压在用户“点下去”之后，所以跨网或冷缓存时总会明显停顿一下。

**页面预取（Prefetch）** 的思路很直接：趁用户还在读当前页、网络空闲的时候，**猜用户接下来可能点的链接，提前把下一页拉到本地**。按提前的程度不同，浏览器里主要分两档：

![普通点击、Prefetch 预取与 Prerender 预渲染的加载时序对比](prefetch-comparison.png)

- **Prefetch（预取）**：只提前下载下一页的纯 HTML 文本（不执行 JS、不拉图片），开销极小；点击后省掉最耗时的 HTML 网络等待。
- **Prerender（预渲染）**：相当于在后台开一个隐藏标签页，把下一页提前渲染好；点击瞬间直接切换，体感就是“秒开”，但内存和执行成本更高，只能谨慎按需触发。

理解这两个概念后，再看浏览器里常见的几类落地手段就清楚了：

| 方案 | 核心机制 | 优点 | 局限 |
|---|---|---|---|
| `<link rel="prefetch">` | 在 `<head>` 插入低优先级预取标签 | 兼容性好（Chrome / Firefox 支持） | 只拉文档进 HTTP 缓存，点击后仍需完整解析渲染；**iOS Safari 不支持** |
| `instant.page` 类库 | 监听 `mouseover` / `touchstart`，动态插 `<link rel="prefetch">` | 接入简单，只拉用户指向的链接 | 桌面端鼠标悬停后留给请求的窗口约 200ms；**移动端按下到松开仅几十毫秒，基本来不及** |
| Quicklink 类库 | 用 `IntersectionObserver` 监听进入可视区域的链接，空闲时全量预取 | 对移动端友好，滚到哪拉到哪 | 仍走传统 `prefetch` / `fetch`；在十几个链接的长列表里若不做节流，容易一次发出一批并发请求 |
| **Speculation Rules API** | 浏览器原生 JSON 规则，支持 `prefetch` 与 `prerender`，并可配 `eagerness`（`immediate`/`eager`/`moderate`/`conservative`） | 原生调度、优先级控制更好；`prerender` 甚至能在后台完成解析渲染，切换几乎 0ms | 仅现代 Chromium 支持，Firefox / Safari 需探测回退；如果不加限制，容易与统计或第三方脚本冲突 |

结合博客“桌面阅读 + 手机翻阅”的双端场景，**单一方案都不够理想**：

- 只用 `Speculation Rules` 的 `moderate`（悬停/按下触发），桌面端体验很好，但**手机端没有 hover**，点击链接时依然来不及提前加载；
- 只在页面初始化时直接全量预取，又会把长页面里还没滚动到的链接全部拉一遍，白费流量。

所以最终选定的方向是**两层组合**：

```
页面加载 (window.load) + 浏览器空闲 (requestIdleCallback)
   │
   ├──► [第一层] 全局 Speculation Rules (eagerness: moderate)
   │       └─ 鼠标悬停 / 按下时触发 prefetch + prerender（全站内链兜底）
   │
   └──► [第二层] 可视区域驱动 · 有序分块预取 (Chromium 用 list 规则 / Firefox 回退 link prefetch)
           └─ 只预取当前屏幕内可见的站内链接，随滚动一小块一小块拉
```

---

## 二、方案落地：零首屏干扰 + 按序分块预取

对应的实现位于 [baseof.html](https://github.com/Liudon/hugo-terminal/blob/main/layouts/_default/baseof.html) 和 [main.js](https://github.com/Liudon/hugo-terminal/blob/main/assets/js/main.js)。

### 1. 全局 `moderate` 兜底与防统计污染

在支持 Speculation Rules 的浏览器上，页面底部注入全局规则，对同源站内链接启用 `eagerness: "moderate"`，同时排除 `.xml`、`.json`、`target="_blank"`、`data-no-prefetch` 等路由。

由于 `prerender` 会在后台执行页面脚本，这里容易踩到**预渲染虚增 PV** 的问题。做法是在统计脚本里判断 `document.prerendering`：如果当前处于预渲染阶段，先把 `page_view` 挂到 `prerenderingchange` 事件上，**只有用户真正点进来激活页面时才上报**；第三方广告也延迟到首次交互再加载。

### 2. 可视区域分块预取的执行链路

对进入当前屏幕可视区域的文章列表与导航链接，分块预取按下面这条流水线工作：

```
  链接进入可视区域 (rootMargin: 100px)
         │
         ▼  快速划过？──► 取消定时器，不入队
    停留满 150ms
         │
         ▼  轮到前已滚出屏幕？──► 移出队列，省下额度
  按 DOM 顺序排队
         │
         ▼  页面切后台 (hidden)？──► 暂停消费
  每 300ms 发 1 块 (2 条)
         │
         ▼
  达到单页滚动预取上限 16 条即停止（后续交由 moderate 规则兜底）
```

这样做有三个直接好处：

- **首屏绝对干净**：必须等 `window.load` 和 `requestIdleCallback` 之后才启动 `IntersectionObserver`，不会抢占当前页首屏的任何带宽与主线程。
- **划过的段落零浪费**：用户如果在二三十条链接的长列表里快速往下拖，停在第 20 条附近看，前面快速划过的链接因为没停满 `150ms`（或在排到前已滚出屏幕）全部自动跳过，累计额度留给当前真正阅读的区域。
- **无并发突刺**：高屏/宽屏下哪怕一次露出十几条链接，也会按从上到下的顺序以 `2 条 / 300ms` 的节奏错峰发出，单块在 Speculation Rules 下合并进同一个 `<script type="speculationrules">` 节点。

---

## 三、为什么放弃“滑动窗口回收旧规则”？

在考虑包含二三十条甚至更多链接的长列表页时，我一开始想过一个“滑动窗口”方案：

> Chrome 对 `list` 类型的 Speculation Prefetch 有 **50 条**规则上限。如果用一个 FIFO 队列只保留最近 8 块（16 条），往下滚时把最早插入的 `<script type="speculationrules">` 从 DOM 移除，不就可以无限滚、永远不撞 50 条上限了吗？

查清 Speculation Rules 的缓存回收机制后，**这个设计被直接否决了**。

```
错误直觉：移除旧 <script> 只是“腾出规则槽位”，已拉取的 HTML 还在缓存里
真实行为：移除 <script> ──► Chrome 撤销该批规则 ──► 立即丢弃对应的内存预取缓存
                           ──► 用户滚回去再点，必须重新发网络请求（白费流量）
```

Chrome 的 Speculation Prefetch 缓存在当前文档的内存空间里（默认保留约 5 分钟），**并不保证落盘进普通 HTTP 磁盘缓存**。把 `<script>` 从 DOM 摘掉等于告诉浏览器“这批预取不再需要”，结果就是已经花流量下载的 HTML 被直接扔掉。

算清这笔账后，方案反而变得简单而稳妥：

1. **保留所有已预取的规则，不主动回收**；
2. 滚动预取累计上限设在 **`16` 条**（整页含交互兜底上限 `24` 条），远低于 50 条硬上限，同时和全局 `moderate` 规则（独立 2 条 FIFO 槽位）互不冲突；
3. 预取只下载纯 HTML 文本（不解析 DOM、不执行 JS、不拉图片），16 篇压缩后通常也就一两百 KB、内存不到 2 MB，且超过 16 条后的底部链接依然有 `moderate` 规则兜底。

---

## 四、上线踩坑：海外全 `200`，国内 CDN 却返回 `503`

线上实测却遇到了一个非常隐蔽的问题：海外直连测试时所有预取全部是 `200`，但在国内网络下 `Prefetch` 请求里居然返回了 **`503`** 错误，响应体为空。

带上浏览器预取请求头 `Sec-Purpose: prefetch`，直接指定国内腾讯云 CDN 节点 IP 做 `curl` 复现：

```bash
curl -sS -D - -o /dev/null --resolve liudon.com:443:123.6.191.12 \
  -H 'Sec-Purpose: prefetch' \
  https://liudon.com/posts/gecko-stop-audio-tail/
```

抓回来的响应头立刻指出了真正原因：

```http
HTTP/2 503
cf-speculation-refused: prefetch refused: not eligible
server: cloudflare
cf-ray: ...-AMS
x-cache-lookup: Cache Miss
```

问题出在 Cloudflare 后台开启的 **Speed Brain** 上：

![浏览器经腾讯云 CDN 回源 Cloudflare Pages 触发 Speed Brain 503 的链路图](cdn-prefetch-503.png)

Cloudflare Speed Brain 的本意是自动注入 `/cdn-cgi/speculation` 帮站点做预取，但它在边缘带了一条限制：**凡是带着 `Sec-Purpose: prefetch` 且在 Cloudflare 侧属于 `DYNAMIC` 未缓存状态的请求，一律直接回 `503`**。国内链路经过腾讯云 CDN 回源透传了这个请求头，结果把自己的预取全挡在了门外；同时 Speed Brain 自身注入的 `/cdn-cgi/speculation` 还会额外多出一个耗时约 700ms 的请求。

到 Cloudflare 后台关闭 **Speed Brain** 后，用同一条 `curl` 对国内节点未缓存 URL 复测：

```http
HTTP/2 200
cf-cache-status: DYNAMIC
x-cache-lookup: Cache Miss
```

国内所有预取请求的 `503` 瞬间清零，多余的 `/cdn-cgi/speculation` 请求也一并消失。

---

## 五、能力探测：跳过不支持预取的浏览器

对于不支持 Speculation Rules 的浏览器，代码原本会在初始化后挂上 `pointerover` 和 `touchstart` 监听，在用户触摸链接时动态插入 `<link rel="prefetch" as="document">`。

但 **iOS Safari 实际上并不支持 `<link rel="prefetch">`**。在不支持的浏览器上跑整套 `IntersectionObserver` 和触摸监听器，不仅没有任何预取效果，还会在用户按下链接瞬间无效往 `<head>` 插节点。

因此在模块最外层补上 `relList.supports('prefetch')` 探测：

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

改完之后，Chromium 系继续走完整的 Speculation Rules，Firefox 走 `<link rel="prefetch">` 回退，iOS Safari 则在入口处直接跳过。

---

## 六、实测结果

全部调整上线后，使用 Lighthouse 13.6.0（Mobile）对站点三类典型页面进行复测：

| 页面类型 | 性能分 | FCP / LCP | TBT / CLS | 预取实测行为 |
|---|---|---|---|---|
| 指南页 `/guides/hugo-blog/` | **94** | 1.3 s / 1.3 s | 0 ms / 0 | `load` 空闲后按 DOM 顺序发出第 1 块 `2` 条（`200`），页面共 21 篇内链，屏外 19 篇未拉取 |
| 首页 `/` | **94** | 1.3 s / 1.3 s | 70 ms / 0 | 自身核心约 `17.6 KB`，空闲后分块预取首屏内 6 篇文章 HTML |
| 文章页 `/posts/.../` | **92** | 1.6 s / 1.6 s | 70 ms / 0 | 首屏 `0` 条预取，滚至文末“上一篇 / 下一篇”进入屏幕后按需触发 |

整套预取方案代码并不复杂，在保证首屏零抢占的前提下，让站内文章跳转明显顺滑了很多。

快来说说看，访问快不快！😁

预取解决了站内跳转的等待感，但国内冷缓存回源慢的问题依然存在；接下来我重整了全链路缓存与国内 CDN 智能刷新，详见下一篇：[博客加速实践：全链路缓存与 CDN 智能刷新](/posts/hugo-blog-caching-and-cdn-sync/)。
