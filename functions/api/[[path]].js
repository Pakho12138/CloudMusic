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

export async function onRequest(context) {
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

    const canCache = cacheable && result.status === 200 && result.data?.code === 200;
    const response = new Response(result.text, {
      status: result.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': canCache ? `public, max-age=${ttl}` : 'no-store',
        'X-Proxy-Upstream': upstream.name,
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
