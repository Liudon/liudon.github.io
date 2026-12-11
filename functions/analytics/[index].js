const GA_ENDPOINT = "https://www.google-analytics.com/g/collect";
const FORWARDED_HEADERS = [
  "origin",
  "user-agent",
  "accept",
  "accept-language",
  "content-type",
  "referer",
];

export async function onRequest(context) {
  const method = context.request.method;
  if (method !== "POST" && method !== "GET") {
    return new Response(null, { status: 405 });
  }

  try {
    return await forwardToGA(context);
  } catch (e) {
    return new Response(`${e.message}\n${e.stack}`, { status: 500 });
  }
}

async function forwardToGA(context) {
  const incomingUrl = new URL(context.request.url);
  const gaUrl = new URL(GA_ENDPOINT);
  incomingUrl.searchParams.forEach((value, key) => {
    gaUrl.searchParams.append(key, value);
  });

  // Prefer the original visitor IP when proxied through domestic CDN, else Cloudflare's IP.
  const xff = context.request.headers.get("X-Forwarded-For") || "";
  const forwardedIp = xff.split(",")[0].trim();
  const cfIp = context.request.headers.get("CF-Connecting-IP") || "";
  const clientIp = forwardedIp || cfIp;
  if (clientIp) {
    gaUrl.searchParams.set("_uip", clientIp);
  }

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = context.request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "text/plain");
  }

  const init = {
    method: context.request.method,
    headers,
  };
  if (context.request.method === "POST") {
    init.body = context.request.body;
  }

  context.waitUntil(fetch(new Request(gaUrl.toString(), init)));

  return new Response(null, {
    status: 204,
    statusText: "No Content",
    headers: { "Cache-Control": "no-store" },
  });
}
