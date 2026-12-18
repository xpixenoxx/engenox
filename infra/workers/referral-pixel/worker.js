// infra/workers/referral-pixel/worker.js — Cloudflare Edge AI-Referral Pixel (F8)
// Serves /pixel.js?k=<siteKey> and proxies POST /collect beacons to Perception (:9090)
// without cookies, PII, or hardcoded stage URLs.

const KEY_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS" && url.pathname === "/collect") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === "GET" && url.pathname === "/pixel.js") {
      const key = (url.searchParams.get("k") || "").trim();
      if (!KEY_PATTERN.test(key)) {
        return new Response("// Invalid Engenox pixel site key.", {
          status: 400,
          headers: { "Content-Type": "application/javascript; charset=utf-8" },
        });
      }
      const collectUrl = `${url.origin}/collect`;
      const script = `(function(){try{if(typeof window==="undefined"||typeof document==="undefined")return;var k=${JSON.stringify(key)};var ep=${JSON.stringify(collectUrl)};var sid="";try{sid=window.sessionStorage.getItem("__egx_sid")||"";if(!sid){sid=(window.crypto&&window.crypto.randomUUID?window.crypto.randomUUID():Math.random().toString(36).slice(2)+Date.now().toString(36));window.sessionStorage.setItem("__egx_sid",sid);}}catch(_){}var qs=new URLSearchParams(window.location.search||"");var payload=JSON.stringify({key:k,referrer:document.referrer||"",landingPath:window.location.pathname||"/",utmSource:qs.get("utm_source")||"",utmMedium:qs.get("utm_medium")||"",sessionHash:sid});if(navigator.sendBeacon){var blob=new Blob([payload],{type:"application/json"});if(navigator.sendBeacon(ep,blob))return;}fetch(ep,{method:"POST",keepalive:true,mode:"cors",credentials:"omit",headers:{"Content-Type":"application/json"},body:payload}).catch(function(){});}catch(_){}})();`;
      return new Response(script, {
        status: 200,
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    if (request.method === "POST" && url.pathname === "/collect") {
      const origin = (env.PERCEPTION_ORIGIN || "").replace(/\/$/, "");
      if (!origin) {
        return new Response(JSON.stringify({ error: "PERCEPTION_ORIGIN not configured" }), {
          status: 500,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }
      const body = await request.text();
      const upstream = await fetch(`${origin}/v1/pixel/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const text = await upstream.text();
      return new Response(text, {
        status: upstream.status,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};
