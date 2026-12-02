// Minimal Analytics 4 (customized with Web Vitals RUM & visibility-aware engagement)
// Base: https://github.com/idarek/minimal-analytics-4
(function () {
  const analyticsHosts = new Set(["liudon.com", "blog.liudon.xyz"]);
  if (!analyticsHosts.has(window.location.hostname)) return;

  const config = {
    tid: "G-G9ZDJQN9E2",
    timeout: 1800000,
    endpoint: "https://liudon.com/analytics/post",
    ext: [
      "pdf", "xls", "xlsx", "doc", "docx", "txt", "rtf", "csv", "exe",
      "key", "pps", "ppt", "pptx", "7z", "pkg", "rar", "gz", "zip",
      "avi", "mov", "mp4", "mpe", "mpeg", "wmv", "mid", "midi", "mp3",
      "wav", "wma"
    ],
    searchKeys: ["q", "s", "search", "query", "keyword"]
  };

  function init() {
    if (document.querySelector(".terminal-guide--404")) return;

    const debug = false;
    const IDLE_TIMEOUT_MS = 180000;
    const ACTIVITY_THROTTLE_MS = 1000;
    const pageId = Math.floor(Math.random() * 1000000000) + 1;
    const pageStartTime = Date.now();
    let rafPending = false;
    let initialViewSent = false;

    const lStor = (function () {
      try {
        localStorage.setItem("t", "t");
        localStorage.removeItem("t");
        return localStorage;
      } catch (error) {
        return {
          getItem: () => null,
          setItem: () => null,
          removeItem: () => null
        };
      }
    })();

    const doc = document;
    const docEl = document.documentElement;
    const docBody = document.body;
    const docLoc = document.location;
    const display = screen;
    const nav = navigator || {};
    const generateId = () => Math.floor(Math.random() * 1000000000) + 1;
    const generateDateId = () => Math.floor(Date.now() / 1000);
    const generateClientId = () => generateId() + "." + generateDateId();
    const encode = encodeURIComponent;

    const clientId = () => {
      let cid = lStor.getItem("cid_v4");
      if (!cid) {
        cid = generateClientId();
        lStor.setItem("cid_v4", cid);
      }
      return cid;
    };

    const serialize = (object) => {
      const fields = [];
      for (const property in object) {
        if (Object.prototype.hasOwnProperty.call(object, property) && object[property] !== undefined) {
          fields.push(encode(property) + "=" + encode(object[property]));
        }
      }
      return fields.join("&");
    };

    function getNormalizedPathname() {
      const pathname = docLoc.pathname || "/";
      if (pathname.endsWith("/")) return pathname;
      const canonicalEl = doc.querySelector('link[rel="canonical"][href]');
      if (canonicalEl) {
        try {
          const canonicalPath = new URL(canonicalEl.href, docLoc.origin).pathname;
          if (canonicalPath.toLowerCase() === (pathname + "/").toLowerCase()) {
            return canonicalPath;
          }
        } catch (e) {}
      }
      return /\.(html?|xml|json|txt)$/i.test(pathname) ? pathname : pathname + "/";
    }

    const normalizedPathname = getNormalizedPathname();
    const searchString = docLoc.search;
    const searchParams = new URLSearchParams(searchString);
    const getUtm = (key) => searchParams.get("utm_" + key);
    const searchKey = [...searchParams.keys()].find((key) =>
      config.searchKeys.includes(key.toLowerCase())
    );
    const searchTerm = searchKey ? searchParams.get(searchKey) : undefined;
    const isSearch = Boolean(searchTerm);

    let isWindowFocused = typeof doc.hasFocus === "function" ? doc.hasFocus() : true;
    let lastActivityAt = pageStartTime;
    let isIdle = false;
    let idleTimer = null;
    let accumulatedVisibleMs = 0;
    let consumedVisibleMs = 0;

    function isPageActive() {
      return doc.visibilityState !== "hidden" && isWindowFocused && !isIdle;
    }

    let activeSince = isPageActive() ? pageStartTime : null;

    function getActiveDeltaMs(now) {
      if (activeSince === null) return 0;
      const effectiveEnd = Math.min(now, lastActivityAt + IDLE_TIMEOUT_MS);
      return Math.max(0, effectiveEnd - activeSince);
    }

    function clearIdleTimer() {
      if (idleTimer !== null) {
        window.clearTimeout(idleTimer);
        idleTimer = null;
      }
    }

    function pauseEngagement(now) {
      const ts = now !== undefined ? now : Date.now();
      if (activeSince !== null) {
        accumulatedVisibleMs += getActiveDeltaMs(ts);
        activeSince = null;
      }
      clearIdleTimer();
    }

    function scheduleIdleTimer() {
      clearIdleTimer();
      if (!isPageActive()) return;
      const remaining = Math.max(0, lastActivityAt + IDLE_TIMEOUT_MS - Date.now());
      idleTimer = window.setTimeout(function () {
        idleTimer = null;
        pauseEngagement();
        isIdle = true;
      }, remaining);
    }

    function resumeEngagement(now) {
      const ts = now !== undefined ? now : Date.now();
      if (activeSince !== null && ts - lastActivityAt >= IDLE_TIMEOUT_MS) {
        pauseEngagement(ts);
      }
      lastActivityAt = ts;
      isIdle = false;
      if (isPageActive()) {
        if (activeSince === null) {
          activeSince = ts;
        }
        scheduleIdleTimer();
      }
    }

    function markActivity(canFocus) {
      if (doc.visibilityState === "hidden") return;
      if (canFocus) {
        isWindowFocused = true;
      } else if (!isWindowFocused) {
        if (typeof doc.hasFocus === "function" && doc.hasFocus()) {
          isWindowFocused = true;
        } else {
          return;
        }
      }
      const now = Date.now();
      if (activeSince !== null && now - lastActivityAt >= IDLE_TIMEOUT_MS) {
        pauseEngagement(now);
      }
      if (now - lastActivityAt < ACTIVITY_THROTTLE_MS && !isIdle && activeSince !== null) {
        return;
      }
      lastActivityAt = now;
      isIdle = false;
      if (activeSince === null) {
        activeSince = now;
      }
      scheduleIdleTimer();
    }

    scheduleIdleTimer();

    function getPendingVisibleMs() {
      return accumulatedVisibleMs + getActiveDeltaMs(Date.now());
    }

    function getTotalVisibleSeconds() {
      return Math.round((consumedVisibleMs + getPendingVisibleMs()) / 1000);
    }

    function consumeEngagementTime() {
      const now = Date.now();
      let total = accumulatedVisibleMs;
      if (activeSince !== null) {
        total += getActiveDeltaMs(now);
        if (now >= lastActivityAt + IDLE_TIMEOUT_MS) {
          activeSince = null;
          isIdle = true;
          clearIdleTimer();
        } else {
          activeSince = isPageActive() ? now : null;
        }
      }
      accumulatedVisibleMs = 0;
      consumedVisibleMs += total;
      return total;
    }

    function sendEvent(eventName, extraParams) {
      const engagementTime = consumeEngagementTime();
      const existingClientId = lStor.getItem("cid_v4");
      const isInitial = eventName === "page_view" || eventName === "view_search_results";
      const firstVisit = !existingClientId && isInitial ? "1" : undefined;

      const now = generateDateId();
      const lastActive = Number(lStor.getItem("_ga_last") || 0);
      let sessionId = lStor.getItem("_ga_sid");
      let sessionCount = Number(lStor.getItem("_ga_sct") || 0);
      let isNewSession = false;

      if (!sessionId || now - lastActive > config.timeout / 1000) {
        isNewSession = true;
        sessionId = now;
        sessionCount += 1;
        lStor.setItem("_ga_sid", String(sessionId));
        lStor.setItem("_ga_sct", String(sessionCount));
        lStor.setItem("_ga_hits", "0");
        lStor.setItem("_ga_views", "0");
        lStor.setItem("_ga_et", "0");
      }

      lStor.setItem("_ga_last", String(now));
      const hits = Number(lStor.getItem("_ga_hits") || 0) + 1;
      lStor.setItem("_ga_hits", String(hits));

      const sessionViews = Number(lStor.getItem("_ga_views") || 0) + (isInitial ? 1 : 0);
      if (isInitial) {
        lStor.setItem("_ga_views", String(sessionViews));
      }

      const sessionEngagementMs = Number(lStor.getItem("_ga_et") || 0) + engagementTime;
      lStor.setItem("_ga_et", String(sessionEngagementMs));

      const isEngagedSession =
        sessionViews >= 2 ||
        sessionEngagementMs >= 10000 ||
        consumedVisibleMs >= 10000;

      const utmSource = getUtm("source");
      const utmMedium = getUtm("medium");
      const utmCampaign = getUtm("campaign");

      if (isNewSession) {
        if (utmSource) {
          lStor.setItem("_ga_utm_source", utmSource);
          lStor.setItem("_ga_utm_medium", utmMedium || "");
          lStor.setItem("_ga_utm_campaign", utmCampaign || "");
        } else {
          lStor.removeItem("_ga_utm_source");
          lStor.removeItem("_ga_utm_medium");
          lStor.removeItem("_ga_utm_campaign");
        }
      }

      const payload = Object.assign(
        {
          v: "2",
          tid: config.tid,
          _p: pageId,
          sr: display.width + "x" + display.height,
          ul: nav.language ? nav.language.toLowerCase() : undefined,
          cid: clientId(),
          _fv: firstVisit,
          dl: docLoc.origin + normalizedPathname + searchString,
          dt: doc.title || undefined,
          dr: doc.referrer || undefined,
          seg: isEngagedSession ? "1" : undefined,
          _s: hits,
          sid: sessionId,
          sct: sessionCount,
          _ss: isNewSession ? "1" : undefined,
          en: eventName,
          _et: engagementTime,
          cs: lStor.getItem("_ga_utm_source") || undefined,
          cm: lStor.getItem("_ga_utm_medium") || undefined,
          cn: lStor.getItem("_ga_utm_campaign") || undefined,
          _dbg: debug ? 1 : undefined
        },
        extraParams || {}
      );

      const url = config.endpoint + "?" + serialize(payload);
      if (nav.sendBeacon) {
        nav.sendBeacon(url);
      } else {
        const request = new XMLHttpRequest();
        request.open("POST", url, true);
        request.send();
      }
    }

    function sendInitialPageView() {
      if (initialViewSent) return;
      initialViewSent = true;
      if (isSearch) {
        sendEvent("view_search_results", { "ep.search_term": searchTerm });
      } else {
        sendEvent("page_view");
      }
    }

    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(sendInitialPageView, { timeout: 2000 });
    } else {
      window.setTimeout(sendInitialPageView, 0);
    }

    /* ------------------------------------------------------------------
       Web Vitals RUM (TTFB, FCP, LCP, CLS, INP) — zero external deps
       Flushes at most once per page when the page hides or unloads.
       ------------------------------------------------------------------ */
    const MAX_VALID_MS = 60000;
    const observers = [];
    let firstHiddenTime = doc.visibilityState === "hidden" ? 0 : Infinity;
    let vitalsSent = false;
    let fcpMs;
    let lcpMs;
    let clsMax = 0;
    let clsSupported = false;
    let clsSessionValue = 0;
    let clsSessionEntries = [];
    const inpByInteraction = new Map();

    const getNavEntry = () => {
      if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") {
        return null;
      }
      const list = performance.getEntriesByType("navigation");
      return list && list.length ? list[0] : null;
    };

    const getActivationStart = () => {
      const navEntry = getNavEntry();
      return (navEntry && navEntry.activationStart) || 0;
    };

    const observeMetric = (options, callback) => {
      if (typeof PerformanceObserver !== "function") return false;
      try {
        const po = new PerformanceObserver((list) => {
          callback(list.getEntries());
        });
        po.observe(options);
        observers.push({ po, callback });
        return true;
      } catch (e) {
        // Unsupported entry type on this browser; safely ignore.
        return false;
      }
    };

    observeMetric({ type: "paint", buffered: true }, (entries) => {
      const activationStart = getActivationStart();
      for (const entry of entries) {
        if (entry.name === "first-contentful-paint" && entry.startTime < firstHiddenTime) {
          const val = Math.max(0, Math.round(entry.startTime - activationStart));
          if (val <= MAX_VALID_MS) fcpMs = val;
        }
      }
    });

    observeMetric({ type: "largest-contentful-paint", buffered: true }, (entries) => {
      const activationStart = getActivationStart();
      for (const entry of entries) {
        if (entry.startTime < firstHiddenTime) {
          const val = Math.max(0, Math.round(entry.startTime - activationStart));
          if (val <= MAX_VALID_MS) lcpMs = val;
        }
      }
    });

    clsSupported = observeMetric({ type: "layout-shift", buffered: true }, (entries) => {
      for (const entry of entries) {
        if (entry.hadRecentInput) continue;
        const firstEntry = clsSessionEntries[0];
        const lastEntry = clsSessionEntries[clsSessionEntries.length - 1];
        if (
          clsSessionValue &&
          firstEntry &&
          lastEntry &&
          entry.startTime - lastEntry.startTime < 1000 &&
          entry.startTime - firstEntry.startTime < 5000
        ) {
          clsSessionValue += entry.value;
          clsSessionEntries.push(entry);
        } else {
          clsSessionValue = entry.value;
          clsSessionEntries = [entry];
        }
        if (clsSessionValue > clsMax) clsMax = clsSessionValue;
      }
    });

    observeMetric({ type: "event", buffered: true, durationThreshold: 40 }, (entries) => {
      for (const entry of entries) {
        if (!entry.interactionId) continue;
        const prev = inpByInteraction.get(entry.interactionId) || 0;
        if (entry.duration > prev && entry.duration <= MAX_VALID_MS) {
          inpByInteraction.set(entry.interactionId, entry.duration);
        }
      }
    });

    function flushWebVitals() {
      if (vitalsSent) return;
      vitalsSent = true;

      for (const item of observers) {
        try {
          if (typeof item.po.takeRecords === "function") {
            const pending = item.po.takeRecords();
            if (pending && pending.length) item.callback(pending);
          }
          item.po.disconnect();
        } catch (e) {}
      }
      observers.length = 0;

      const navEntry = getNavEntry();
      const activationStart = (navEntry && navEntry.activationStart) || 0;
      const navType = activationStart > 0
        ? "prerender"
        : ((navEntry && navEntry.type) || "navigate");

      let ttfbMs;
      if (navEntry && navEntry.responseStart > 0 && firstHiddenTime > 0) {
        const rawTtfb = Math.max(0, Math.round(navEntry.responseStart - activationStart));
        if (rawTtfb <= MAX_VALID_MS) ttfbMs = rawTtfb;
      }

      let inpMs;
      if (inpByInteraction.size > 0) {
        let worst = 0;
        inpByInteraction.forEach((d) => {
          if (d > worst) worst = d;
        });
        if (worst > 0) inpMs = Math.round(worst);
      }

      const clsThousandths = clsSupported ? Math.round(clsMax * 1000) : undefined;
      if (
        ttfbMs === undefined &&
        fcpMs === undefined &&
        lcpMs === undefined &&
        clsThousandths === undefined &&
        inpMs === undefined
      ) {
        return;
      }

      sendEvent("web_vitals", {
        "ep.nav_type": navType,
        "epn.ttfb": ttfbMs,
        "epn.fcp": fcpMs,
        "epn.lcp": lcpMs,
        "epn.cls": clsThousandths,
        "epn.inp": inpMs
      });
    }

    function getScrollPercentage() {
      const scrollable = (docEl.scrollHeight || docBody.scrollHeight) - docEl.clientHeight;
      return scrollable > 0
        ? ((docEl.scrollTop || docBody.scrollTop) / scrollable) * 100
        : 0;
    }

    function handleScroll() {
      if (rafPending) return;
      rafPending = true;

      requestAnimationFrame(function () {
        rafPending = false;
        if (getScrollPercentage() >= 90) {
          sendEvent("scroll", { "epn.percent_scrolled": "90" });
          doc.removeEventListener("scroll", handleScroll);
        }
      });
    }

    doc.addEventListener("scroll", handleScroll, { passive: true });

    const proseEl = doc.getElementById("prose-content");
    if (proseEl && typeof IntersectionObserver === "function") {
      const endSentinel = doc.createElement("span");
      endSentinel.setAttribute("aria-hidden", "true");
      endSentinel.style.cssText = "display:block;height:1px;pointer-events:none;";
      proseEl.appendChild(endSentinel);

      let readEndSent = false;
      const readObserver = new IntersectionObserver(function (entries) {
        if (readEndSent) return;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            readEndSent = true;
            readObserver.disconnect();
            if (!initialViewSent) sendInitialPageView();
            const readSeconds = getTotalVisibleSeconds();
            const isEngaged = readSeconds >= 15;
            sendEvent("article_read_end", {
              "epn.read_seconds": readSeconds,
              "ep.read_quality": isEngaged ? "engaged" : "skim",
              "epn.read_complete": 1,
              "epn.read_engaged": isEngaged ? 1 : 0
            });
            if (isEngaged) {
              sendEvent("article_read_engaged");
            }
            break;
          }
        }
      }, { threshold: 0 });
      readObserver.observe(endSentinel);
    }

    const commentsWrap = doc.getElementById("comments");
    const commentsContainer = doc.getElementById("twikoo-container");
    const commentsEnvId = commentsWrap && commentsWrap.dataset ? commentsWrap.dataset.envId : "";
    if (commentsWrap && commentsContainer && commentsEnvId) {
      const getDurationBucket = (ms) => {
        if (ms < 1000) return "<1s";
        if (ms < 3000) return "1-3s";
        if (ms < 10000) return "3-10s";
        return ">10s";
      };

      const normalizeErrorReason = (raw) => {
        if (raw === undefined || raw === null) return "";
        return String(raw).replace(/\s+/g, " ").trim().substring(0, 80);
      };

      const normalizeEndpointUrl = (rawUrl) => {
        try {
          const parsedUrl = new URL(rawUrl, docLoc.href);
          return parsedUrl.origin + parsedUrl.pathname.replace(/\/+$/, "");
        } catch (e) {
          return "";
        }
      };

      const twikooEndpoint = normalizeEndpointUrl(commentsEnvId);
      let commentsLoadSent = false;
      let commentFocusSent = false;
      let commentsStatusObserver = null;

      function emitCommentsLoad(status, durationMs, errorReason) {
        if (commentsLoadSent) return;
        commentsLoadSent = true;
        if (commentsStatusObserver) {
          commentsStatusObserver.disconnect();
          commentsStatusObserver = null;
        }
        if (!initialViewSent) sendInitialPageView();
        const params = { "ep.status": status };
        if (durationMs !== undefined) {
          params["epn.duration_ms"] = durationMs;
          params["ep.duration_bucket"] = getDurationBucket(durationMs);
        }
        if (errorReason) {
          params["ep.error_reason"] = errorReason;
        }
        sendEvent("comments_load", params);
      }

      const commentsStatusEl = doc.getElementById("comments-status");
      if (commentsStatusEl) {
        const checkCommentsStatusError = () => {
          if (commentsStatusEl.classList && commentsStatusEl.classList.contains("terminal-comments__status--error")) {
            emitCommentsLoad("error", undefined, "script_or_init_error");
          }
        };
        checkCommentsStatusError();
        if (!commentsLoadSent && typeof MutationObserver === "function") {
          commentsStatusObserver = new MutationObserver(checkCommentsStatusError);
          commentsStatusObserver.observe(commentsStatusEl, {
            attributes: true,
            attributeFilter: ["class"]
          });
        }
      }

      commentsContainer.addEventListener("focusin", function (event) {
        if (commentFocusSent || !(event.target instanceof Element)) return;
        if (
          !event.target.matches(
            "textarea, input[type='text'], input[type='email'], input[type='url'], input:not([type])"
          )
        ) {
          return;
        }
        if (event.target.closest(".tk-admin-container")) return;
        commentFocusSent = true;
        if (!initialViewSent) sendInitialPageView();
        sendEvent("comment_focus");
      });

      function parseTrackedTwikooEvent(body) {
        if (typeof body !== "string") return null;
        if (
          body.indexOf('"COMMENT_SUBMIT"') === -1 &&
          (commentsLoadSent || body.indexOf('"COMMENT_GET"') === -1)
        ) {
          return null;
        }
        try {
          const payload = JSON.parse(body);
          const twikooEvent = payload && payload.event;
          if (
            twikooEvent === "COMMENT_SUBMIT" ||
            (twikooEvent === "COMMENT_GET" && !commentsLoadSent)
          ) {
            return twikooEvent;
          }
        } catch (e) {}
        return null;
      }

      function handleTwikooResponse(twikooEvent, startedAt, httpStatus, responseText, failureKind) {
        try {
          const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const durationMs = Math.max(0, Math.round(endedAt - startedAt));
          let status = "error";
          let errorReason = "";

          if (httpStatus === 200) {
            let data = null;
            try {
              data = JSON.parse(responseText);
            } catch (e) {
              errorReason = "invalid_json";
            }
            if (!errorReason) {
              if (twikooEvent === "COMMENT_SUBMIT") {
                if (data && data.id) {
                  status = "success";
                } else {
                  errorReason = normalizeErrorReason(data && data.message) || "submit_rejected";
                }
              } else {
                if (data && !data.message && data.data !== undefined) {
                  status = "success";
                } else {
                  errorReason = normalizeErrorReason(data && data.message) || "load_failed";
                }
              }
            }
          } else {
            errorReason = failureKind || (httpStatus ? "http_" + httpStatus : "network_error");
          }

          if (twikooEvent === "COMMENT_GET") {
            emitCommentsLoad(status, durationMs, errorReason);
          } else {
            if (!initialViewSent) sendInitialPageView();
            const params = {
              "ep.status": status,
              "epn.duration_ms": durationMs,
              "ep.duration_bucket": getDurationBucket(durationMs)
            };
            if (errorReason) {
              params["ep.error_reason"] = errorReason;
            }
            sendEvent("comment_submit", params);
          }
        } catch (e) {}
      }

      if (twikooEndpoint && typeof window.XMLHttpRequest === "function") {
        const xhrProto = window.XMLHttpRequest.prototype;
        if (!xhrProto.__gaTwikooWrapped) {
          xhrProto.__gaTwikooWrapped = true;
          const origOpen = xhrProto.open;
          const origSend = xhrProto.send;

          xhrProto.open = function (method, url) {
            try {
              this.__gaTwikooTarget =
                String(method || "").toUpperCase() === "POST" &&
                normalizeEndpointUrl(url) === twikooEndpoint;
            } catch (e) {
              this.__gaTwikooTarget = false;
            }
            return origOpen.apply(this, arguments);
          };

          xhrProto.send = function (body) {
            try {
              const twikooEvent = this.__gaTwikooTarget ? parseTrackedTwikooEvent(body) : null;
              if (twikooEvent) {
                const xhr = this;
                const startedAt =
                  typeof performance !== "undefined" ? performance.now() : Date.now();
                let failureKind = "";

                xhr.addEventListener(
                  "timeout",
                  function () {
                    failureKind = "timeout";
                  },
                  { once: true }
                );
                xhr.addEventListener(
                  "abort",
                  function () {
                    failureKind = "aborted";
                  },
                  { once: true }
                );
                xhr.addEventListener(
                  "loadend",
                  function () {
                    handleTwikooResponse(
                      twikooEvent,
                      startedAt,
                      xhr.status,
                      xhr.responseText,
                      failureKind
                    );
                  },
                  { once: true }
                );
              }
            } catch (e) {}
            return origSend.apply(this, arguments);
          };
        }
      }

      if (twikooEndpoint && typeof window.fetch === "function" && !window.fetch.__gaTwikooWrapped) {
        const origFetch = window.fetch;
        const wrappedFetch = function (input, init) {
          let twikooEvent = null;
          let startedAt = 0;
          try {
            const rawUrl = typeof input === "string" ? input : input && input.url;
            const method =
              (init && init.method) ||
              (input && typeof input === "object" && input.method) ||
              "GET";
            if (
              String(method).toUpperCase() === "POST" &&
              normalizeEndpointUrl(rawUrl) === twikooEndpoint
            ) {
              twikooEvent = parseTrackedTwikooEvent(init && init.body);
              if (twikooEvent) {
                startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
              }
            }
          } catch (e) {
            twikooEvent = null;
          }

          const fetchPromise = origFetch.apply(this, arguments);
          if (twikooEvent && fetchPromise && typeof fetchPromise.then === "function") {
            fetchPromise.then(
              function (response) {
                try {
                  if (response && typeof response.clone === "function") {
                    response
                      .clone()
                      .text()
                      .then(
                        function (text) {
                          handleTwikooResponse(twikooEvent, startedAt, response.status, text, "");
                        },
                        function () {
                          handleTwikooResponse(twikooEvent, startedAt, response.status, "", "");
                        }
                      );
                  } else {
                    handleTwikooResponse(
                      twikooEvent,
                      startedAt,
                      response ? response.status : 0,
                      "",
                      ""
                    );
                  }
                } catch (e) {}
              },
              function (err) {
                const failureKind =
                  err && err.name === "AbortError" ? "aborted" : "network_error";
                handleTwikooResponse(twikooEvent, startedAt, 0, "", failureKind);
              }
            );
          }
          return fetchPromise;
        };
        wrappedFetch.__gaTwikooWrapped = true;
        window.fetch = wrappedFetch;
      }
    }

    doc.addEventListener("click", function (event) {
      if (!(event.target instanceof Element)) return;
      const element = event.target.closest("a");
      if (!element || !element.getAttribute("href")) return;

      const url = element.getAttribute("href");
      const cleanPath = url.split(/[?#]/)[0];
      const file = cleanPath.substring(cleanPath.lastIndexOf("/") + 1);
      const lastDotIndex = file.lastIndexOf(".");
      const extension = lastDotIndex !== -1
        ? file.substring(lastDotIndex + 1).toLowerCase()
        : "";
      const cleanFilename = lastDotIndex !== -1 ? file.substring(0, lastDotIndex) : file;
      const linkText = element.textContent ? element.textContent.trim().substring(0, 100) : "";

      if (element.hasAttribute("download") || config.ext.includes(extension)) {
        sendEvent("file_download", {
          "ep.file_extension": extension || undefined,
          "ep.file_name": cleanFilename || undefined,
          "ep.link_text": linkText || undefined,
          "ep.link_url": url.replace(docLoc.origin, "")
        });
      } else if (element.hostname && element.hostname !== docLoc.hostname) {
        sendEvent("click", {
          "ep.link_text": linkText || undefined,
          "ep.link_url": url,
          "ep.outbound": "true"
        });
      }
    }, true);

    doc.addEventListener("click", function (event) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !(event.target instanceof Element)
      ) {
        return;
      }
      const element = event.target.closest("a[href]");
      if (!element || element.hasAttribute("download")) return;
      const targetAttr = element.getAttribute("target");
      if (targetAttr && targetAttr !== "_self") return;

      let targetUrl;
      try {
        targetUrl = new URL(element.href, docLoc.href);
      } catch (e) {
        return;
      }
      if (targetUrl.origin !== docLoc.origin) return;
      if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") return;
      if (targetUrl.pathname === docLoc.pathname && targetUrl.search === docLoc.search) return;

      if (!initialViewSent) sendInitialPageView();
      flushWebVitals();
    });

    function flushOnExit() {
      if (!initialViewSent) sendInitialPageView();
      flushWebVitals();
      pauseEngagement();
      if (accumulatedVisibleMs > 0) {
        sendEvent("user_engagement");
      }
    }

    const onFocusActivity = function () { markActivity(true); };
    const onPassiveActivity = function () { markActivity(false); };
    doc.addEventListener("pointerdown", onFocusActivity, { passive: true });
    doc.addEventListener("keydown", onFocusActivity, { passive: true });
    doc.addEventListener("touchstart", onFocusActivity, { passive: true });
    doc.addEventListener("scroll", onPassiveActivity, { passive: true });
    doc.addEventListener("mousemove", onPassiveActivity, { passive: true });

    window.addEventListener("blur", function () {
      isWindowFocused = false;
      pauseEngagement();
    });

    window.addEventListener("focus", function () {
      isWindowFocused = true;
      resumeEngagement();
    });

    doc.addEventListener("visibilitychange", function () {
      if (doc.visibilityState === "hidden") {
        if (typeof performance !== "undefined") {
          firstHiddenTime = Math.min(firstHiddenTime, performance.now());
        }
        flushOnExit();
      } else {
        if (typeof doc.hasFocus === "function") {
          isWindowFocused = doc.hasFocus();
        }
        resumeEngagement();
      }
    });

    window.addEventListener("pagehide", function () {
      if (typeof performance !== "undefined") {
        firstHiddenTime = Math.min(firstHiddenTime, performance.now());
      }
      flushOnExit();
    });
  }

  if (document.prerendering) {
    document.addEventListener("prerenderingchange", init, { once: true });
  } else {
    init();
  }
})();
