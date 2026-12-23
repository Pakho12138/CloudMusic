// 同源接口代理：浏览器只请求本站 /api/...，由 Cloudflare 在服务端转发到
// 网易云 API 实例。vercel.app 在国内无法直连，所以不能让前端直接调它；
// 主上游挂了自动切备用上游。只放行本项目实际用到的接口，不是开放代理。

const UPSTREAMS = [
  { name: 'vercel', base: 'https://cloud-music-api-nevermore.vercel.app' },
  { name: 'netlify', base: 'https://cloud-music-api.netlify.app' },
];

const ALLOWLIST = new Set([
  'banner',
  'personalized',
  'search/default',
  'toplist',
  'playlist/detail',
  'playlist/track/all',
  'cloudsearch',
  'song/url',
  'song/url/v1',
  'song/detail',
  'lyric',
  'comment/music',
  'comment/mv',
  'mv/all',
  'mv/url',
  'mv/detail',
  'simi/mv',
  'login/qr/key',
  'login/qr/create',
  'login/qr/check',
  'login/status',
  'login/cellphone',
  'captcha/sent',
  'user/account',
  'user/level',
  'user/playlist',
  'record/recent/song',
  'likelist',
  'like',
]);

// 公共数据边缘缓存（秒）。带 cookie 的请求永不缓存；登录/歌曲链接/歌词不缓存。
const CACHE_TTL = {
  banner: 300,
  personalized: 300,
  toplist: 300,
  'search/default': 300,
  'mv/all': 300,
  'playlist/detail': 120,
  cloudsearch: 60,
};

const UPSTREAM_TIMEOUT_MS = 7000;

// GD studio pyncmd 兜底：网易云只给试听/空链时，按歌曲 id 向 GD 取完整链。
// GD 是第三方个人站（限速 50 次/5 分钟、会整段宕机），只作锦上添花的兜底：
// 任何失败都原样降级回试听响应。浏览器不直连 GD，音频仍是网易云 CDN 直连。
const GD_API = 'https://music-api.gdstudio.xyz/api.php';
const GD_TIMEOUT_MS = 4000; // 与上游耗时叠加后仍须赶在前端 axios 10 秒超时前
const GD_CACHE_TTL = 900; // 完整链短缓存 15 分钟（网易 CDN 链接会过期）
const GD_MISS_TTL = 60; // GD 无此歌/不可用时负缓存 1 分钟，防刷新反复打 GD
const GD_MAX_PER_REQUEST = 10; // 单次批量请求最多补这么多首
const GD_CONCURRENCY = 3;
const GD_RATE_LIMIT = 40; // 本 isolate 内 5 分钟最多调 GD 这么多次，留余量防刷爆其限速
const GD_RATE_WINDOW_MS = 5 * 60 * 1000;
const gdCallTimes = [];

function jsonResponse(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function fetchUpstream(upstream, endpoint, query, method, body, contentType) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const headers = { Accept: 'application/json' };
    if (contentType) headers['Content-Type'] = contentType;
    const response = await fetch(`${upstream.base}/${endpoint}?${query}`, {
      method,
      headers,
      body: method === 'POST' ? body : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return null; // 非 JSON 视为上游故障，触发兜底
    }
    if (response.status >= 500) return null;
    // 合法 JSON 一律透传（含登录状态 800-803、业务 code 404 等），不兜底重试
    return { status: response.status, text, data };
  } catch {
    return null; // 网络错误/超时，触发兜底
  } finally {
    clearTimeout(timer);
  }
}

function gdRateAllowed() {
  const now = Date.now();
  while (gdCallTimes.length && now - gdCallTimes[0] >= GD_RATE_WINDOW_MS) {
    gdCallTimes.shift();
  }
  if (gdCallTimes.length >= GD_RATE_LIMIT) return false;
  gdCallTimes.push(now);
  return true;
}

async function gdCacheGet(origin, id) {
  if (typeof caches === 'undefined') return null;
  try {
    const hit = await caches.default.match(new Request(`${origin}/__gd_fallback__/${id}`));
    return hit ? await hit.json() : null;
  } catch {
    return null;
  }
}

function gdCachePut(context, origin, id, value, ttl) {
  if (typeof caches === 'undefined') return;
  const put = caches.default
    .put(
      new Request(`${origin}/__gd_fallback__/${id}`),
      new Response(JSON.stringify(value), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
      })
    )
    .catch(() => {});
  if (context.waitUntil) context.waitUntil(put);
}

// 向 GD 按网易云歌曲 id 取完整链，校验通过才返回 {url, br(kbps), size}，否则 null。
async function fetchGdFullUrl(context, origin, id, deadline) {
  const cached = await gdCacheGet(origin, id);
  if (cached) return cached.miss ? null : cached;
  if (!gdRateAllowed()) return null;

  const timeout = Math.min(GD_TIMEOUT_MS, deadline - Date.now());
  if (timeout < 800) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const params = new URLSearchParams({ types: 'url', source: 'netease', id: String(id), br: '320' });
    const response = await fetch(`${GD_API}?${params}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`gd ${response.status}`);
    const data = await response.json();
    const br = Number(data?.br);
    const size = Number(data?.size);
    let host = '';
    try {
      host = new URL(data?.url).hostname;
    } catch {
      host = '';
    }
    // 只接受网易云 CDN 的完整链，br/size 须为完整版量级
    if (!host.endsWith('.music.126.net') || !(br >= 64 && br <= 2000) || !(size > 300000)) {
      gdCachePut(context, origin, id, { miss: true }, GD_MISS_TTL);
      return null;
    }
    const value = { url: data.url, br, size };
    gdCachePut(context, origin, id, value, GD_CACHE_TTL);
    return value;
  } catch {
    // GD 宕机/超时/限速：负缓存 1 分钟后降级试听，不报错、不打断播放
    gdCachePut(context, origin, id, { miss: true }, GD_MISS_TTL);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// song/url、song/url/v1 响应里试听/空链的歌，用 GD 完整链替换；其余原样。
// 返回实际补链成功的首数。非试听歌零改动、零额外请求。
async function applyGdFallback(context, origin, data, startedAt) {
  const items = Array.isArray(data?.data) ? data.data : [];
  const needy = items
    .filter(item => item && item.id && (item.freeTrialInfo || !item.url))
    .slice(0, GD_MAX_PER_REQUEST);
  if (!needy.length) return 0;

  // 总耗时控制在前端 10 秒超时之内，给响应传输留 1 秒
  const deadline = startedAt + 9000;
  let filled = 0;
  let index = 0;
  async function worker() {
    while (index < needy.length) {
      const item = needy[index++];
      const gd = await fetchGdFullUrl(context, origin, item.id, deadline);
      if (!gd) continue;
      const estTimeMs = Math.round((gd.size * 8) / gd.br); // size/br 推算完整时长(ms)
      const trialEndSec = Number(item.freeTrialInfo?.end) || 0;
      if (estTimeMs < (trialEndSec + 15) * 1000) continue; // 疑似仍是片段，不替换
      if (item.size && gd.size <= item.size) continue;
      item.url = gd.url;
      item.br = gd.br * 1000; // GD 的 br 是 kbps，网易云响应里是 bps
      item.size = gd.size;
      item.time = estTimeMs;
      item.md5 = null;
      item.freeTrialInfo = null;
      if (item.freeTrialPrivilege) item.freeTrialPrivilege.resConsumable = false;
      item.level = gd.br >= 320 ? 'exhigh' : gd.br >= 192 ? 'higher' : 'standard';
      const ext = gd.url.split('?')[0].split('.').pop()?.toLowerCase();
      if (ext === 'mp3' || ext === 'flac' || ext === 'm4a') {
        item.type = ext;
        item.encodeType = ext;
      }
      filled++;
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(GD_CONCURRENCY, needy.length) }, () => worker())
  );
  return filled;
}

export async function onRequest(context) {
  const startedAt = Date.now();
  const { request } = context;
  const url = new URL(request.url);
  const endpoint = decodeURIComponent(url.pathname.replace(/^\/api\//, '')).replace(/\/$/, '');

  if (!ALLOWLIST.has(endpoint)) {
    return jsonResponse({ code: 404, message: '接口不存在' }, 404);
  }
  if (request.method !== 'GET' && request.method !== 'POST') {
    return jsonResponse({ code: 405, message: '请求方法不允许' }, 405);
  }

  const query = new URLSearchParams(url.search);
  if (!query.has('realIP')) query.set('realIP', '116.25.146.177');

  const ttl = CACHE_TTL[endpoint];
  const cacheable = request.method === 'GET' && ttl && !query.has('cookie');
  let cacheKey = null;
  if (cacheable) {
    // 前端每个请求都带 timestamp，去掉它缓存才能命中，上游也能缓存
    query.delete('timestamp');
    const sorted = new URLSearchParams([...query.entries()].sort());
    cacheKey = new Request(`${url.origin}/api/${endpoint}?${sorted}`);
    const cached = await caches.default.match(cacheKey);
    if (cached) {
      const hit = new Response(cached.body, cached);
      hit.headers.set('X-Proxy-Upstream', 'cache');
      return hit;
    }
  }

  const body = request.method === 'POST' ? await request.text() : undefined;
  const contentType = request.headers.get('content-type') || undefined;

  for (const upstream of UPSTREAMS) {
    const result = await fetchUpstream(
      upstream,
      endpoint,
      query.toString(),
      request.method,
      body,
      contentType
    );
    if (!result) continue;

    let text = result.text;
    let gdFilled = 0;
    if (
      (endpoint === 'song/url' || endpoint === 'song/url/v1') &&
      result.status === 200 &&
      result.data?.code === 200
    ) {
      gdFilled = await applyGdFallback(context, url.origin, result.data, startedAt);
      if (gdFilled) text = JSON.stringify(result.data);
    }

    const canCache = cacheable && result.status === 200 && result.data?.code === 200;
    const response = new Response(text, {
      status: result.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': canCache ? `public, max-age=${ttl}` : 'no-store',
        'X-Proxy-Upstream': upstream.name,
        ...(gdFilled ? { 'X-Proxy-Gd-Filled': String(gdFilled) } : {}),
      },
    });
    if (canCache) {
      const put = caches.default.put(cacheKey, response.clone());
      if (context.waitUntil) context.waitUntil(put);
      else await put;
    }
    return response;
  }

  return jsonResponse({ code: 502, message: '接口暂时不可用，请稍后重试' }, 502);
}
