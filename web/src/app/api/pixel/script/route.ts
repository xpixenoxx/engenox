// web/src/app/api/pixel/script/route.ts
// Serves the zero-PII, zero-cookie first-party AI-referral pixel script (F8).
// Validates opaque key parameter k and emits a lightweight sendBeacon/fetch snippet.

const KEY_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

export async function GET(request: Request) {
  const reqUrl = new URL(request.url);
  const key = (reqUrl.searchParams.get('k') ?? '').trim();

  if (!KEY_PATTERN.test(key)) {
    return new Response('// Invalid or missing Engenox pixel site key.', {
      status: 400,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const cfEndpoint = process.env.CLOUDFLARE_PIXEL_URL?.trim();
  const collectUrl = cfEndpoint
    ? `${cfEndpoint.replace(/\/$/, '')}/collect`
    : `${reqUrl.origin}/api/pixel/collect`;

  const script = `(function(){try{if(typeof window==="undefined"||typeof document==="undefined")return;var k=${JSON.stringify(key)};var ep=${JSON.stringify(collectUrl)};var sid="";try{sid=window.sessionStorage.getItem("__egx_sid")||"";if(!sid){sid=(window.crypto&&window.crypto.randomUUID?window.crypto.randomUUID():Math.random().toString(36).slice(2)+Date.now().toString(36));window.sessionStorage.setItem("__egx_sid",sid);}}catch(_){}var qs=new URLSearchParams(window.location.search||"");var payload=JSON.stringify({key:k,referrer:document.referrer||"",landingPath:window.location.pathname||"/",utmSource:qs.get("utm_source")||"",utmMedium:qs.get("utm_medium")||"",sessionHash:sid});if(navigator.sendBeacon){var blob=new Blob([payload],{type:"application/json"});if(navigator.sendBeacon(ep,blob))return;}fetch(ep,{method:"POST",keepalive:true,mode:"cors",credentials:"omit",headers:{"Content-Type":"application/json"},body:payload}).catch(function(){});}catch(_){}})();`;

  return new Response(script, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
