// VCR 配信一覧の中継役 (Cloudflare Workers・無料プラン)
//
// できること
//   1. GET  /api/live?event=<id>  … その場で最新の配信状況 (Twitch は全員、YouTube は配信中・予約枠の状態) を返す
//                                   YouTube の無料枠を守るため、結果は 120 秒使い回す
//   2. 定期実行 (Cron)            … GitHub の取得を起動する + 新しく始まった配信をロック画面の通知 (Web プッシュ) で送る
//   3. POST /api/subscribe ほか   … 通知を受け取る端末の登録・解除
//   ※ このサイト (SITE_URL) 以外からの呼び出しと、1つの IP からの連続アクセスは断り、Workers Logs に記録する
//
// 必要な設定 (Cloudflare の画面で登録。値はコードに書かない)
//   シークレット: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, YOUTUBE_API_KEY, GH_TOKEN
//   変数:         SITE_URL (例 https://ikleir.github.io/vcrstory-list/), GH_REPO (例 ikLeir/vcrstory-list)
//   KV:           KV という名前で KV 名前空間をつなぐ
//
// 通知の中身は送らず (空のプッシュ)、受け取った端末が /api/batch に取りに来る方式。暗号化の処理が要らず安全に作れる。

const LIVE_CACHE_SEC = 120;
const MAX_SUBS = 300;
const MAX_PUSH_PER_RUN = 35; // 無料プランは1回の実行で外部への通信が50回まで

export default {
  async fetch(req, env, ctx) {
    const origin = new URL(env.SITE_URL).origin;
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const json = (data, status = 200, extra = {}) =>
      new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors, ...extra } });
    const url = new URL(req.url);

    // このサイト以外 (別のサイト・プログラムからの直接の取得) は断って記録する
    // ブラウザはこのサイトから呼ぶ時に必ず Origin を付ける。付いていない・違う物は拒否
    const reqOrigin = req.headers.get('Origin') || '';
    if (reqOrigin !== origin) {
      logBlocked(req, url, 'origin');
      return json({ error: 'このサイト以外からの利用はできません（利用規約をご覧ください）' }, 403);
    }
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    // 同じ相手からの短時間の連続アクセスを制限する
    if (await overLimit(req)) {
      logBlocked(req, url, 'rate');
      return json({ error: 'アクセスが多すぎます。しばらく待ってからもう一度お試しください' }, 429, { 'Retry-After': '60' });
    }

    try {
      if (url.pathname === '/api/live' && req.method === 'GET') {
        const ev = url.searchParams.get('event') || '';
        if (!/^[a-z0-9-]{1,64}$/.test(ev)) return json({ error: 'event が正しくありません' }, 400);
        // 同じ結果を 120 秒使い回す (YouTube の無料枠を守る)
        const key = new Request(`https://relay.cache/live/${ev}`);
        const cache = caches.default;
        const hit = await cache.match(key);
        if (hit) return json(await hit.json());
        const data = await getLatest(env, ev);
        ctx.waitUntil(cache.put(key, new Response(JSON.stringify(data), { headers: { 'Cache-Control': `max-age=${LIVE_CACHE_SEC}` } })));
        return json(data);
      }
      if (url.pathname === '/api/vapid' && req.method === 'GET') {
        const v = await vapidKeys(env);
        return json({ publicKey: v.publicKey });
      }
      if (req.method === 'POST' && ['/api/subscribe', '/api/unsubscribe', '/api/batch'].includes(url.pathname)) {
        const body = await readBody(req);
        if (!body) return json({ error: '内容が読めません' }, 400);
        if (url.pathname === '/api/subscribe') return json(await subscribe(env, body));
        if (url.pathname === '/api/unsubscribe') return json(await unsubscribe(env, body));
        return json(await batchFor(env, body));
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e).slice(0, 200) }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },
};

// ---------- 不正な利用の制限・記録 ----------
// 1つの IP からの API の呼び出しを 1分あたり RATE_LIMIT 回まで (普通の閲覧は1タブで1分に1回ほど)
// Cloudflare の拠点ごとのキャッシュで数えるので、おおよその制限
const RATE_LIMIT = 40;
async function overLimit(req) {
  const ip = req.headers.get('CF-Connecting-IP') || '';
  if (!ip) return false;
  const minute = Math.floor(Date.now() / 60000);
  const key = new Request(`https://relay.ratelimit/${encodeURIComponent(ip)}/${minute}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const count = (hit ? Number(await hit.text()) || 0 : 0) + 1;
  await cache.put(key, new Response(String(count), { headers: { 'Cache-Control': 'max-age=90' } }));
  return count > RATE_LIMIT;
}
// 断ったアクセスを Cloudflare のログ (Workers Logs) に残す。保存期間は Cloudflare の設定に従う
function logBlocked(req, url, reason) {
  console.log(
    JSON.stringify({
      type: 'blocked',
      reason,
      at: new Date().toISOString(),
      method: req.method,
      path: url.pathname + url.search.slice(0, 100),
      ip: req.headers.get('CF-Connecting-IP') || '',
      country: req.cf?.country || '',
      asn: req.cf?.asOrganization || '',
      origin: (req.headers.get('Origin') || '').slice(0, 100),
      referer: (req.headers.get('Referer') || '').slice(0, 200),
      ua: (req.headers.get('User-Agent') || '').slice(0, 200),
    }),
  );
}

// ---------- 共通 ----------
const norm = (s) => (s || '').normalize('NFKC').toLowerCase();
const normName = (s) => norm(s).replace(/\s+/g, '');
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = new TextEncoder();

async function readBody(req) {
  const text = await req.text();
  if (text.length > 20000) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function siteJson(env, path) {
  const r = await fetch(new URL(`${path}?t=${Date.now()}`, env.SITE_URL), { cf: { cacheTtl: 0 } });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

// ---------- 最新の配信状況 ----------
async function getLatest(env, eventId) {
  const d = await siteJson(env, `data/${eventId}.json`);
  const m = d.match || {};
  const keywords = (m.keywords || []).map((k) => [norm(k), k]);
  const eventKeywords = (m.eventKeywords || []).map((k) => [norm(k), k]);
  const games = (m.twitchGames || []).map(norm);
  const inEvent = Date.now() >= new Date(d.eventStart) && (!d.eventEnd || Date.now() < new Date(d.eventEnd));
  const judge = (title, game) => {
    const t = norm(title);
    const kw = keywords.find(([k]) => t.includes(k));
    if (kw) return { matched: true, reason: `タイトルに「${kw[1]}」` };
    if (inEvent) {
      const ekw = eventKeywords.find(([k]) => t.includes(k));
      if (ekw) return { matched: true, reason: `タイトルに「${ekw[1]}」` };
      if (game && games.includes(norm(game))) return { matched: true, reason: `カテゴリ「${game}」` };
    }
    return { matched: false, reason: '' };
  };

  // Twitch: 参加者全員の配信状況
  const byLogin = new Map();
  for (const mem of d.members || []) {
    const login = (mem.twitch.match(/twitch\.tv\/(\w+)/) || [])[1];
    if (login) byLogin.set(login.toLowerCase(), mem);
  }
  const twitch = [];
  const now = Date.now();
  if (byLogin.size && env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET) {
    const headers = await twitchHeaders(env);
    const logins = [...byLogin.keys()];
    for (let i = 0; i < logins.length; i += 100) {
      const qs = logins.slice(i, i + 100).map((l) => `user_login=${encodeURIComponent(l)}`).join('&');
      const r = await fetch(`https://api.twitch.tv/helix/streams?first=100&${qs}`, { headers });
      if (r.status === 401) await env.KV.delete('twtoken');
      if (!r.ok) throw new Error(`Twitch ${r.status}`);
      for (const s of (await r.json()).data || []) {
        const mem = byLogin.get(s.user_login.toLowerCase());
        if (!mem) continue;
        twitch.push({
          id: `tw:${s.id}`, platform: 'twitch', status: 'live', member: mem.name, group: mem.group || '',
          channelName: s.user_name, title: s.title, url: `https://www.twitch.tv/${s.user_login}`, login: s.user_login,
          thumbnail: s.thumbnail_url.replace('{width}', '480').replace('{height}', '270') + `?t=${now}`,
          startAt: s.started_at, scheduledAt: null, viewers: s.viewer_count, game: s.game_name || '', icon: mem.icon || '',
          ...judge(s.title, s.game_name),
        });
      }
    }
  }

  // YouTube: 配信中・予約枠として分かっている動画の今の状態 (50件で1ユニット)
  const youtube = {};
  const ids = [...new Set([...d.live, ...d.otherLive, ...d.upcoming, ...d.otherUpcoming]
    .filter((i) => i.platform === 'youtube' && i.videoId).map((i) => i.videoId))];
  if (ids.length && env.YOUTUBE_API_KEY) {
    for (let i = 0; i < ids.length; i += 50) {
      const u = new URL('https://www.googleapis.com/youtube/v3/videos');
      u.searchParams.set('part', 'snippet,liveStreamingDetails');
      u.searchParams.set('id', ids.slice(i, i + 50).join(','));
      u.searchParams.set('key', env.YOUTUBE_API_KEY);
      const r = await fetch(u);
      if (!r.ok) throw new Error(`YouTube ${r.status}`);
      for (const v of (await r.json()).items || []) {
        const lsd = v.liveStreamingDetails || {};
        youtube[v.id] = {
          status: v.snippet.liveBroadcastContent, // live / upcoming / none
          title: v.snippet.title,
          viewers: lsd.concurrentViewers ? Number(lsd.concurrentViewers) : null,
          startAt: lsd.actualStartTime || null,
        };
      }
    }
    // 結果に無い (削除・非公開になった) 動画は終わった扱い
    for (const id of ids) if (!youtube[id]) youtube[id] = { status: 'none' };
  }
  // 中継役の困りごと (GitHub のトークン切れなど) をサイトに知らせる
  const warnings = [];
  const gh = await env.KV.get('ghStatus', 'json');
  if (gh && !gh.ok) {
    warnings.push(
      gh.status === 401 || gh.status === 403
        ? '中継役: GitHub のトークンが期限切れか無効です。トークンを作り直して Cloudflare の GH_TOKEN を貼り替えてください（それまでは30分ごとの予備の取得で動きます）'
        : `中継役: GitHub の取得を起動できませんでした（${gh.status}）`
    );
  }
  return { at: new Date().toISOString(), event: eventId, twitch, youtube, warnings };
}

async function twitchHeaders(env) {
  let tok = await env.KV.get('twtoken', 'json');
  if (!tok || tok.exp < Date.now() + 3600e3) {
    const r = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET, grant_type: 'client_credentials' }),
    });
    if (!r.ok) throw new Error(`Twitch トークン ${r.status}`);
    const j = await r.json();
    tok = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    await env.KV.put('twtoken', JSON.stringify(tok));
  }
  return { 'Client-Id': env.TWITCH_CLIENT_ID, Authorization: `Bearer ${tok.token}` };
}

// ---------- 定期実行 ----------
async function runScheduled(env) {
  // 1. GitHub の取得 (Actions) を起動する
  if (env.GH_TOKEN && env.GH_REPO) {
    const status = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/update.yml/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'vcr-relay',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ ref: 'main' }),
    }).then((r) => r.status).catch(() => 0);
    // 成功/失敗が変わった時だけ記録 (KV の書き込みを節約)。トークン切れはサイトのエラー欄に出る
    const ok = status === 204;
    const prev = await env.KV.get('ghStatus', 'json');
    if (!prev || prev.ok !== ok || prev.status !== status) {
      await env.KV.put('ghStatus', JSON.stringify({ ok, status, at: Date.now() }));
    }
  }

  // 2. 新しく始まった配信を、ロック画面の通知で送る
  const subs = (await env.KV.get('subs', 'json')) || [];
  if (!subs.some((s) => s.enabled)) return;
  const evs = await siteJson(env, 'events.json');
  const eventId = evs.defaultEvent;
  if (!eventId) return;
  const base = await siteJson(env, `data/${eventId}.json`);
  const latest = await getLatest(env, eventId);
  const live = mergeLive(base, latest);

  const stateKey = `state:${eventId}`;
  const prev = await env.KV.get(stateKey, 'json');
  const ids = live.map((i) => i.id).sort();
  if (prev && JSON.stringify(prev.ids) === JSON.stringify(ids)) return; // 変化なし (KV の書き込みを節約)
  await env.KV.put(stateKey, JSON.stringify({ ids, at: Date.now() }));
  if (!prev) return; // 初回は一斉通知を避ける

  const before = new Set(prev.ids);
  const started = live.filter((i) => !before.has(i.id));
  if (!started.length) return;
  const items = started.map(({ id, member, title, url, platform, matched, icon }) => ({ id, member, title, url, platform, matched, icon }));
  await env.KV.put('batch', JSON.stringify({ at: Date.now(), items }));

  const vapid = await vapidKeys(env);
  let sent = 0;
  const dead = new Set();
  for (const s of subs) {
    if (!s.enabled || sent >= MAX_PUSH_PER_RUN) continue;
    if (!pickFor(s, items).length) continue;
    sent++;
    const status = await sendPush(s.endpoint, vapid, env.SITE_URL).catch(() => 0);
    if (status === 404 || status === 410) dead.add(s.endpoint); // 端末側で登録が消えている
  }
  if (dead.size) await env.KV.put('subs', JSON.stringify(subs.filter((s) => !dead.has(s.endpoint))));
}

// GitHub のデータ (YouTube の新しい配信) と、その場の最新 (Twitch・YouTube の状態) を合わせたライブ一覧
function mergeLive(base, latest) {
  const out = [];
  for (const i of [...base.live, ...base.otherLive]) {
    if (i.platform !== 'youtube') continue;
    const y = latest.youtube[i.videoId];
    if (!y || y.status === 'live') out.push(i);
  }
  for (const i of [...base.upcoming, ...base.otherUpcoming]) {
    if (i.platform === 'youtube' && latest.youtube[i.videoId]?.status === 'live') out.push({ ...i, status: 'live' });
  }
  return [...out, ...latest.twitch];
}

function pickFor(sub, items) {
  const wanted = new Set((sub.members || []).map(normName));
  return items.filter((i) => (i.matched || sub.other) && (sub.all || wanted.has(normName(i.member))));
}

// ---------- 通知の登録 ----------
const PUSH_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(googleapis\.com|mozilla\.com|mozaws\.net|push\.apple\.com|notify\.windows\.com|push\.services\.mozilla\.com)\//;

function cleanSub(body) {
  const endpoint = String(body?.subscription?.endpoint || body?.endpoint || '');
  if (endpoint.length > 1000 || !PUSH_HOSTS.test(endpoint)) return null;
  return {
    endpoint,
    members: Array.isArray(body.members) ? body.members.filter((m) => typeof m === 'string').map((m) => m.slice(0, 60)).slice(0, 300) : [],
    all: body.all === true,
    other: body.other === true,
    enabled: true,
    at: Date.now(),
  };
}

async function subscribe(env, body) {
  const s = cleanSub(body);
  if (!s) return { ok: false, error: '登録情報が正しくありません' };
  const subs = ((await env.KV.get('subs', 'json')) || []).filter((x) => x.endpoint !== s.endpoint);
  if (subs.length >= MAX_SUBS) return { ok: false, error: '登録数の上限に達しています' };
  subs.push(s);
  await env.KV.put('subs', JSON.stringify(subs));
  return { ok: true };
}

async function unsubscribe(env, body) {
  const endpoint = String(body?.endpoint || '');
  const subs = (await env.KV.get('subs', 'json')) || [];
  const rest = subs.filter((x) => x.endpoint !== endpoint);
  if (rest.length !== subs.length) await env.KV.put('subs', JSON.stringify(rest));
  return { ok: true };
}

// 通知を受け取った端末が、自分あての中身を取りに来る
async function batchFor(env, body) {
  const endpoint = String(body?.endpoint || '');
  const subs = (await env.KV.get('subs', 'json')) || [];
  const s = subs.find((x) => x.endpoint === endpoint);
  const batch = await env.KV.get('batch', 'json');
  if (!s || !batch || Date.now() - batch.at > 30 * 60e3) return { items: [] };
  return { items: pickFor(s, batch.items).slice(0, 10) };
}

// ---------- Web プッシュ (VAPID) ----------
// 鍵は初回に自動で作って KV に保存する (秘密鍵は Cloudflare の外に出ない)
async function vapidKeys(env) {
  const saved = await env.KV.get('vapid', 'json');
  if (saved) return saved;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const v = {
    publicKey: b64url(await crypto.subtle.exportKey('raw', kp.publicKey)),
    privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey),
  };
  await env.KV.put('vapid', JSON.stringify(v));
  return v;
}

async function sendPush(endpoint, vapid, siteUrl) {
  const aud = new URL(endpoint).origin;
  const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: siteUrl })));
  const key = await crypto.subtle.importKey('jwk', vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  const jwt = `${header}.${claims}.${b64url(sig)}`;
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { TTL: '1800', Urgency: 'high', Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`, 'Content-Length': '0' },
  });
  return r.status;
}
