---
title: "博客加速实践：快不快，用数据说话"
date: 2026-12-04T12:09:00+08:00
draft: false
slug: "hugo-blog-ga4-observability"
description: "通过 Google Analytics 打造博客可观测性体系：零依赖采集 Web Vitals 真实性能、文章有效阅读与 Twikoo 评论性能。"
tags:
  - "博客优化"
  - "Hugo"
  - "Google Analytics"
  - "Web Vitals"
  - "Twikoo"
keywords:
  - "Google Analytics"
  - "Google Analytics 博客观测"
  - "GA4 自定义埋点"
  - "Minimal Analytics 4"
  - "Web Vitals RUM"
  - "GA4 Measurement Protocol"
  - "GA4 _uip 代理真实 IP"
  - "文章有效阅读统计"
  - "Twikoo 评论加载耗时"
  - "博客可观测性"
---

2023 年在[加速 Google Analytics](/posts/optimize-google-analytics/)里，为了甩掉 80 KB 的官方 `gtag.js`、绕开国内直连慢和广告拦截插件，把博客统计换成了 **Cloudflare 代理 + 1.5 KB 的 Minimal Analytics 4**，解决了“连得上、不拖慢页面”的问题。

但最近连续做了[让内容点开即现](/posts/hugo-blog-prefetch-practice/)和[全链路缓存与 CDN 智能刷新](/posts/hugo-blog-caching-and-cdn-sync/)两轮加速之后，发现只靠本地 Lighthouse 跑分，还是无法感知到线上的真实情况：

1. **真实用户的性能到底怎么样？** 国内和海外访客看到的 TTFB、FCP、LCP、INP 差距有多大，预渲染到底省了多少时间？
2. **文章是真的被读完了，还是点开扫一眼就关了？** 光看 PV 和平均停留时长，根本分不出哪些文章真正留住了人。
3. **评论区为什么互动很少？** 分享了很多通用的技术性文章，为什么总是没有人评论呢？没有回应，又打击了内容输出的积极性。

今天来讲讲这套可观测性体系的实践过程。

---

## 一、先修底账：把基础数据清洗干净

博客使用了 Minimal Analytics 4 进行 Google Analytics 4（下称 GA4）数据上报，在加新埋点之前，先审了一遍原有上报的数据，发现好几个基础指标有数据失真的问题。

### 1. 过滤 404，并避免预渲染产生假 PV

- **跳过 404 页面**：入口处检测到 `.terminal-guide--404` 直接 `return`，不再把爬虫乱扫出来的死链混进页面排行和参与率。
- **兼容 Speculation Rules 预渲染**：前文接入了浏览器原生预渲染，如果脚本在预渲染阶段就直接初始化，用户鼠标刚划过链接、还没真正点进去，就会提前发一条 `page_view`。改动很简单，判断 `document.prerendering`，等 `prerenderingchange` 触发再真正 `init()`：

```javascript
if (document.prerendering) {
  document.addEventListener("prerenderingchange", init, { once: true });
} else {
  init();
}
```

### 2. 代理层透传真实客户端 IP（`_uip`），恢复国内外地区维度

走 Cloudflare Pages Function（`/analytics/post`）反代 GA4 后，Google Analytics 看到的来源 IP 默认是代理节点 IP，地区报表会大面积失真。博客当前采用了国内走腾讯云 CDN、海外直连 Cloudflare 的双线路部署方式，需要明确知道真实地区的性能数据。

在代理函数里优先取 `X-Forwarded-For` 第一跳（腾讯云 CDN 转发来的真实访客 IP），取不到再回退 `CF-Connecting-IP`，通过 GA4 Measurement Protocol 的 `_uip` 参数一起转发：

```javascript
const xff = context.request.headers.get("X-Forwarded-For") || "";
const forwardedIp = xff.split(",")[0].trim();
const cfIp = context.request.headers.get("CF-Connecting-IP") || "";
const clientIp = forwardedIp || cfIp;
if (clientIp) {
  gaUrl.searchParams.set("_uip", clientIp);
}
```

同时响应头显式带上 `Cache-Control: no-store`，避免任何中间层误缓存上报请求。

### 3. URL 尾斜杠归一化

GA4 按完整 `dl` 聚合页面，如果访客从外链进来少了尾斜杠，`/posts/foo` 和 `/posts/foo/` 就会拆成两条记录。在脚本里做了路径归一化：

- 优先比对页面里 `<link rel="canonical">` 的 `pathname`（忽略大小写一致时直接采用 canonical 路径）；
- 否则对非 `.html` / `.xml` / `.json` / `.txt` 的路径统一补齐 `/`。

### 4. 修正 `seg` 参与度标记与真实停留时长

原版 Minimal Analytics 4 有两个很隐蔽的失真点：

1. **原版把 `seg` 写死成了 `"1"`**：在 GA4 协议里 `seg=1` 表示当前会话已经是“互动会话”。写死之后，几乎所有访问都被标成互动会话，跳出率和互动率基本失去参考意义。修正后按标准条件动态计算：同一会话内**浏览 ≥ 2 页**，或**会话/当前页有效互动时长 ≥ 10 秒**，才置 `seg: "1"`。
2. **后台挂机和电脑休眠会把停留时长刷爆**：只监听 `visibilitychange` 是不够的——桌面端把浏览器窗口切到别的 App 后面、或者人离开电脑几小时，标签页依然是 `visible`，停留时间会一路狂飙。

![改造前 GA4 网页平均互动时长虚高示例](ga4-engagement-distortion.jpg)

*改造前的 GA4「网页和屏幕」数据：全站平均互动时长高达 38 分 42 秒，单篇文章甚至出现 1 小时 07 分钟、3 小时 05 分钟，连文章列表页 `/posts/` 都有 15 分 32 秒。*

现在的计时器同时受三个条件约束：

```javascript
const IDLE_TIMEOUT_MS = 180000; // 3 分钟无交互自动暂停

function isPageActive() {
  return doc.visibilityState !== "hidden" && isWindowFocused && !isIdle;
}

function getActiveDeltaMs(now) {
  if (activeSince === null) return 0;
  const effectiveEnd = Math.min(now, lastActivityAt + IDLE_TIMEOUT_MS);
  return Math.max(0, effectiveEnd - activeSince);
}
```

- 监听 `window` 的 `focus` / `blur` 同步窗口焦点状态；
- 监听 `pointerdown`、`keydown`、`touchstart`、`scroll`、`mousemove` 刷新最近活跃时间（节流 1 秒）；
- 用 `Math.min(now, lastActivityAt + IDLE_TIMEOUT_MS)` 封顶，即便电脑直接合盖休眠、定时器没来得及触发，唤醒结算时也最多只计入 3 分钟；
- 页面切到后台（`visibilitychange`）或卸载（`pagehide`）时通过 `navigator.sendBeacon` 统一刷出 `user_engagement`。

---

## 二、零依赖补齐 Web Vitals 真实性能观测（RUM）

页面快不快不能只看自己电脑上的 DevTools。我直接用浏览器原生的 `PerformanceObserver` 实现了 **TTFB、FCP、LCP、CLS、INP** 五项指标采集，不引第三方 `web-vitals` 库，在页面退出时汇总成一条 `web_vitals` 事件发出：

| 事件参数 | 含义 | 单位 / 说明 |
| --- | --- | --- |
| `nav_type` | 导航类型 | `navigate`、`reload`、`back_forward`、`prerender` |
| `ttfb` | 首字节耗时 | 毫秒（扣除 `activationStart`） |
| `fcp` | 首次内容绘制 | 毫秒（扣除 `activationStart`） |
| `lcp` | 最大内容绘制 | 毫秒（扣除 `activationStart`） |
| `cls` | 累计布局偏移 | 乘以 1000 取整（例如 `0.025` 上报为 `25`） |
| `inp` | 下一次绘制交互延迟 | 毫秒（按 `interactionId` 取最差值） |

实现里专门处理了三个容易把数据搞脏的边界：

1. **兼容预渲染耗时计算**：Speculation Rules 预渲染页面被激活时，`PerformanceNavigationTiming.activationStart > 0`。TTFB、FCP、LCP 都减去 `activationStart`，并把 `nav_type` 标成 `prerender`，这样在 GA4 里可以直观对比普通跳转和预渲染的真实体感耗时。
2. **剔除后台标签页污染**：记录页面首次隐藏时刻 `firstHiddenTime`，在后台才触发的 FCP/LCP 直接丢弃；所有毫秒指标设置 `MAX_VALID_MS = 60000` 上限，避免异常长尾拉爆均值。CLS 按规范采用 1 秒间隔 / 5 秒会话窗口取最大偏移量。
3. **站内点击提前 flush**：开启预渲染后，点击同源站内链接切换极快，等到 `pagehide` 再发偶尔来不及。在捕获同源站内链接点击时主动调用一次 `flushWebVitals()`（并用 `vitalsSent` 保证每页最多上报一次），显著减少漏报。

![GA4 Web Vitals 分地区性能基线](ga4-web-vitals-baseline.png)

*按国家/地区与设备类型拆分的 Web Vitals 均值：国内桌面端平均 TTFB 为 0.3 秒、移动端为 0.5 秒（相比上一篇实测的 30–40 ms 边缘热缓存，明显受冷回源拖尾拉高）。*

---

## 三、看清谁真把文章读完了：有效阅读与关键事件

以前判断文章有没有被读完，大多看 GA4 自带的 `scroll 90%`。但在博客场景里这个指标很不准：文章下面还挂着评论区、赞赏、相关文章，短文章一进页面就已经 90%，长文章读完正文最后一段却可能还没到整页的 90%。

改用**正文末尾哨兵 + 真实有效阅读时长**来判断：

1. 在正文容器 `#prose-content` 末尾插入一个 `1px` 的不可见 `<span>` 哨兵节点；
2. 用 `IntersectionObserver` 监听哨兵进入视口，触发 `article_read_end`（每页只报一次）；
3. 取出前文经过 `focus/blur` 和 3 分钟空闲封顶后的 `read_seconds`，以 **15 秒** 为阈值区分“有效阅读（`engaged`）”和“快速扫读（`skim`）”；
4. 如果满足 `read_seconds >= 15`，额外发一条 `article_read_engaged` 作为 GA4 的**关键事件（Key Event）**。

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

### 一个手写 Measurement Protocol 的小坑：`_c=1`

一开始只发了 `sendEvent("article_read_engaged")`，虽然在 GA4 后台把它标成了关键事件，但对比实时请求发现官方 `gtag.js` 在触发关键事件时还会额外带一个 **`_c=1`** 参数。补上 `{ _c: "1" }` 后，关键事件归因和报表统计才完全对齐。

![GA4 文章有效阅读转化报表](ga4-article-read-engaged.png)

*新增完读率与有效阅读指标后的文章对比：例如《全链路缓存与 CDN 智能刷新》完读率 42%（55 次完读、28 次有效阅读）；而《音色克隆方案对比》虽然旧口径平均互动时长高达 2 小时，新指标下实际完读仅 8 次、有效阅读 3 次，一眼就能区分真读完和挂机/速查。*

---

## 四、把 Twikoo 评论区变成白盒：漏斗、错误归因与耗时桶

前面做完性能与阅读观测后，还有一个盲区一直没法量化——**评论区**。博客用的是懒加载的 Twikoo，以前只能事后看有没有收到新评论，完全不知道：

- 有多少滑到文末的读者真正触发了评论加载？
- 评论列表加载成功率是多少？失败时卡在脚本、网络超时还是接口报错？
- 评论列表加载要等多久？有没有人点了输入框最后却放弃提交？

于是围绕评论区建了一套三步漏斗：

| 事件名 | 触发时机 | 携带参数 |
| --- | --- | --- |
| `comments_load` | 首次拉取评论列表（`COMMENT_GET`）完成，或初始化失败 | `comment_status`、`comment_duration_ms`、`comment_duration_bucket`、`comment_error_reason` |
| `comment_focus` | 首次聚焦评论输入框（排除 `.tk-admin-container` 管理面板） | 无（每页最多报一次） |
| `comment_submit` | 提交评论（`COMMENT_SUBMIT`）返回结果 | `comment_status`、`comment_duration_ms`、`comment_duration_bucket`、`comment_error_reason` |

### 1. 无侵入拦截：XHR + `fetch` 双兜底 + DOM 状态兜底

为了不改 Twikoo 前端源码、也不影响后续升级，直接在统计脚本里做了三层监听：

- **只瞄准 Twikoo 接口**：读取 `#comments[data-env-id]` 并做 URL 归一化，只拦截发往该地址的 `POST` 请求，且只在请求体包含 `COMMENT_GET` 或 `COMMENT_SUBMIT` 时计时解析，完全不碰页面上的其他请求；
- **XHR 与 `fetch` 同时包装**：早期只包了 `XMLHttpRequest`，后来考虑到 Twikoo 升级或不同构建版本可能使用 `fetch`，补上了 `window.fetch` 包装（通过 `response.clone().text()` 无损读取返回 JSON，不影响 Twikoo 正常消费响应流）；
- **DOM 错误兜底**：用 `MutationObserver` 盯着 `#comments-status`，一旦出现 `.terminal-comments__status--error`（例如评论 JS 脚本本身下载失败或初始化异常，压根没发到 `COMMENT_GET`），也能补报一条 `comment_error_reason = "script_or_init_error"`。

判断成败也贴合 Twikoo 实际接口协议：HTTP 200 不等于业务成功——`COMMENT_GET` 需满足无 `message` 且 `data !== undefined`；`COMMENT_SUBMIT` 需返回有效 `data.id`，否则把后端返回的 `message` 截断清洗后记进 `comment_error_reason`（比如垃圾评论拦截或参数校验失败），网络异常则区分 `timeout`、`aborted`、`http_xxx`、`network_error`。

### 2. 为什么要同时报“原始毫秒”和“耗时桶”？

单看平均耗时很容易被一两次 15 秒的超时请求拉偏，GA4 默认界面又不方便直接拉 P95 分位数。所以在记录 `comment_duration_ms` 的同时，额外按用户体感拆了 4 个离散耗时桶 `comment_duration_bucket`：

```javascript
const getDurationBucket = (ms) => {
  if (ms < 1000) return "<1s";
  if (ms < 3000) return "1-3s";
  if (ms < 10000) return "3-10s";
  return ">10s";
};
```

这样在 GA4 里把 `comment_duration_bucket` 当维度一拉，就能一眼看出到底有多少比例落在 `<1s`、有多少掉进了 `1-3s` 甚至 `3-10s` / `>10s`。后面做评论区加速时，这个耗时桶分布就是最直接的前后验收尺子。

### 3. 顺手踩的参数命名坑

第一版上线时，我给评论事件的参数起名叫 `status`、`duration_ms`、`duration_bucket`、`error_reason`。等去 GA4 后台注册自定义维度才意识到：GA4 的自定义维度是**全站共享命名空间**的，名字太泛化，以后其他功能也想报 `status` 或 `duration_ms` 就会混在一起。趁着刚上线，果断统一加上 `comment_` 前缀（`comment_status`、`comment_duration_ms`、`comment_duration_bucket`、`comment_error_reason`），后面扩展也省心。

![GA4 Twikoo 评论转化漏斗](ga4-twikoo-comment-funnel.png)

*评论区四步漏斗：进入文章 87 人中，仅有 18 人（20.7%）触发并完成评论加载，2 人（2.3%）开始输入评论，最终 1 人（1.1%）提交成功。*

![GA4 Twikoo 评论加载耗时分桶与失败原因](ga4-twikoo-comment-buckets.png)

*按地区拆分的评论接口耗时分桶与错误原因：中国大陆加载记录中，`<1s` 为 0 次，大多落在 `3-10s`（6 次），另各有 1 次落在 `1-3s`、`>10s` 以及 1 次 `network_error` 报错（首行 `(not set)` 为上报有问题的历史事件，无需关注）。*

---

## 五、GA4 后台配套配置清单

手写事件发上去之后，如果不去 GA4 管理后台登记，自定义参数只能在 DebugView 里看到，没法直接进探索报表。进入 GA4 管理后台，到**管理 → 数据显示 → 自定义设置**下按清单添加自定义维度和自定义指标（均选择**事件范围**），关键事件则在同级的**关键事件**下标记：

| 配置类型 | 名称（事件参数） | 用途 |
| --- | --- | --- |
| 自定义维度 | `nav_type` | 区分普通导航与 `prerender` 预渲染 |
| 自定义维度 | `read_quality` | 区分 `engaged`（有效阅读）与 `skim`（扫读） |
| 自定义维度 | `comment_status` | 评论加载/提交成败（`success` / `error`） |
| 自定义维度 | `comment_duration_bucket` | 评论接口耗时分桶（`<1s` / `1-3s` / `3-10s` / `>10s`） |
| 自定义维度 | `comment_error_reason` | 评论加载/提交失败原因归类 |
| 自定义指标 | `ttfb`、`fcp`、`lcp`、`cls`、`inp` | Web Vitals 真实性能均值分析（`cls` 展示值需除以 1000） |
| 自定义指标 | `read_seconds`、`read_complete`、`read_engaged` | 阅读时长与完读统计 |
| 自定义指标 | `comment_duration_ms` | 评论请求原始耗时（毫秒） |
| 关键事件 | `article_read_engaged` | 作为内容质量与互动转化的核心目标 |

---

## 小结

整套改造做完，没有引入任何第三方统计或 RUM SDK，前端依然保持轻量，但博客从“只能看个失真的 PV 总数”，变成了能同时看清**真实性能、真实阅读深度和评论区健康度**的观测体系。

更重要的是，数据跑起来之后，线上很快暴露出两个非常具体的问题：

1. **国内回源拖尾**：缓存命中时虽然很快，但国内节点一旦未命中，跨国回源到 Cloudflare Pages 依然会把 TTFB 拉高；
2. **评论区加载偏慢**：部署在海外 Netlify 上的 Twikoo 在国内几乎落不进 `<1s` 桶，大多集中在 `3-10s`，甚至出现 `>10s` 和 `network_error` 失败。

有了这套数据打底，接下来优化就有了具体的方向。首先解决的就是第一个瓶颈——给国内 CDN 接上国内静态源站，详见下一篇：[博客加速实践：补齐国内回源的最后一公里](/posts/hugo-blog-domestic-origin/)。
