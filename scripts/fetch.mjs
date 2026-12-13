// YouTube / Twitch から参加者の配信状況を取得して data.json を作り、配信開始を Discord / ntfy に通知するスクリプト
// 使い方: node scripts/fetch.mjs [出力先 (既定: public/data.json)]
// 環境変数 (無いものはスキップしてエラーとして記録する):
//   YOUTUBE_API_KEY, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET  … 配信情報の取得
//   DISCORD_WEBHOOK_URL                                      … Discord に通知
//   NTFY_TOPIC (NTFY_SERVER 省略時 https://ntfy.sh)          … ntfy アプリに通知
// .cache/ フォルダに、チャンネルIDの変換結果・Directory の同期結果・前回のライブ状況を保存する
// (GitHub Actions のキャッシュで次の実行に引き継ぐ)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const OUT = process.argv[2] || 'public/data.json';
const CACHE = '.cache';
const env = process.env;
const YT_KEY = env.YOUTUBE_API_KEY;
const TW_ID = env.TWITCH_CLIENT_ID;
const TW_SECRET = env.TWITCH_CLIENT_SECRET;

const now = new Date();
const errors = [];

async function readJson(path, fallback) {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}
async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2));
}

const settings = await readJson('config/settings.json', null);
if (!settings) throw new Error('config/settings.json が読めません');
// 通知する配信者のリスト。公開しないように GitHub の Secret「NOTIFY_CONFIG」から読む
// (手元で試す時用に config/notify.json があればそれも読む)
function loadNotifyConfig() {
  const fallback = { all: false, includeUnmatched: false, members: [] };
  const raw = env.NOTIFY_CONFIG;
  if (!raw) return null;
  try {
    const c = JSON.parse(raw);
    return {
      all: c.all === true,
      includeUnmatched: c.includeUnmatched === true,
      members: Array.isArray(c.members) ? c.members.filter((m) => typeof m === 'string').slice(0, 500) : [],
    };
  } catch {
    errors.push('NOTIFY_CONFIG の形式が正しくありません（サイトの「内容をコピー」で作った物を貼ってください）');
    return fallback;
  }
}
const notifyCfg =
  loadNotifyConfig() ?? (await readJson('config/notify.json', { all: false, includeUnmatched: false, members: [] }));
const localParticipants = await readJson('config/participants.json', []);
const channelCache = await readJson(`${CACHE}/channel-ids.json`, {});
const dirCache = await readJson(`${CACHE}/directory.json`, null);
const prevState = await readJson(`${CACHE}/state.json`, null);

const norm = (s) => (s || '').normalize('NFKC').toLowerCase();
const normName = (s) => norm(s).replace(/\s+/g, '');

// ---------- 共通 ----------
async function pool(items, size, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}
const chunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 参加者 (手元のリスト + VCR STORY Directory) ----------
function twitchLogin(v) {
  if (!v) return '';
  const m = String(v).match(/twitch\.tv\/(\w+)/i);
  return (m ? m[1] : String(v).replace(/^@/, '')).toLowerCase();
}

async function syncDirectory() {
  const url = settings.directoryUrl;
  if (!url) return { rows: [], syncedAt: null };
  const maxAge = (settings.directorySyncMinutes ?? 60) * 60e3;
  if (dirCache && now - new Date(dirCache.syncedAt) < maxAge) return dirCache;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'vcrstory-list (stream list bot)' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (text.length > 2_000_000) throw new Error('データが大きすぎます');
    const rows = [];
    const maxRows = settings.directoryMaxRows ?? 400;
    // 外部のデータなので、形がおかしい物は取り込まない (乗っ取り・誤記の対策)
    const clean = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');
    for (const line of text.split('\n')) {
      if (rows.length >= maxRows) {
        errors.push(`参加者一覧 (Directory) が ${maxRows} 人を超えたため、それ以降は取り込んでいません`);
        break;
      }
      if (!/^\s*\{\s*"name"/.test(line)) continue;
      try {
        const o = JSON.parse(line.trim().replace(/,\s*$/, ''));
        const name = clean(o?.name, 60);
        if (!name) continue;
        const youtube = clean(o.youtube, 200);
        const tw = twitchLogin(clean(o.twitch, 200));
        const row = {
          name,
          group: o.org && o.org !== 'Indie / Unknown' ? clean(o.org, 60) : '',
          youtube: youtube && parseYouTube(youtube) ? youtube : '',
          twitch: /^[a-z0-9_]{2,25}$/.test(tw) ? tw : '',
        };
        if (row.youtube || row.twitch) rows.push(row);
      } catch {
        /* 読めない行は飛ばす */
      }
    }
    if (rows.length < 10) throw new Error(`参加者を読み取れませんでした (${rows.length}件)`);
    const result = { syncedAt: now.toISOString(), rows };
    await writeJson(`${CACHE}/directory.json`, result);
    return result;
  } catch (e) {
    errors.push(`参加者一覧 (Directory) の同期に失敗: ${e.message}。前回の内容と手元のリストを使います`);
    return dirCache || { rows: [], syncedAt: null };
  }
}

const directory = await syncDirectory();
const participants = [];
{
  const byName = new Map();
  const add = (p) => {
    const key = normName(p.name);
    const tw = twitchLogin(p.twitch);
    const existing =
      byName.get(key) ||
      participants.find((q) => (tw && q.twitch === tw) || (p.youtube && q.youtube && q.youtube === p.youtube));
    if (existing) {
      if (!existing.youtube && p.youtube) existing.youtube = p.youtube;
      if (!existing.twitch && tw) existing.twitch = tw;
      if (!existing.group && p.group) existing.group = p.group;
      return;
    }
    const q = { name: p.name, group: p.group || '', youtube: p.youtube || '', twitch: tw };
    participants.push(q);
    byName.set(key, q);
  };
  localParticipants.forEach(add); // 手元のリストを優先
  directory.rows.forEach(add);
}

// ---------- 判定 ----------
// [比較用 (小文字), 表示用 (元の表記)] の組
const keywords = (settings.keywords || []).map((k) => [norm(k), k]);
const eventKeywords = (settings.eventKeywords || []).map((k) => [norm(k), k]);
const twitchGames = (settings.twitchGames || []).map(norm);
const inEvent = now >= new Date(settings.eventStart) && now < new Date(settings.eventEnd);

// VCR STORY の配信かどうか
// 1. タイトルに常時キーワード (VCR など) がある
// 2. 開催期間中で、タイトルに期間限定キーワード (GTA など) がある
// 3. 開催期間中で、Twitch のカテゴリが GTA V
function judge({ title, game }) {
  const t = norm(title);
  const kw = keywords.find(([k]) => t.includes(k));
  if (kw) return { matched: true, reason: `タイトルに「${kw[1]}」` };
  if (inEvent) {
    const ekw = eventKeywords.find(([k]) => t.includes(k));
    if (ekw) return { matched: true, reason: `タイトルに「${ekw[1]}」` };
    if (game && twitchGames.includes(norm(game))) return { matched: true, reason: `カテゴリ「${game}」` };
  }
  return { matched: false, reason: '' };
}

// ---------- YouTube ----------
let ytUnits = 0;
async function yt(path, params) {
  const u = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries({ ...params, key: YT_KEY })) u.searchParams.set(k, v);
  ytUnits++;
  const r = await fetch(u);
  if (!r.ok) throw new Error(`YouTube ${path} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// UC〜 / @ハンドル / 各種URL を読み分ける
function parseYouTube(v) {
  const s = String(v).trim();
  let m;
  if ((m = s.match(/^(UC[\w-]{22})$/)) || (m = s.match(/youtube\.com\/channel\/(UC[\w-]{22})/))) return { id: m[1] };
  if ((m = s.match(/^@([^/?#\s]+)$/)) || (m = s.match(/youtube\.com\/@([^/?#\s]+)/))) {
    return { handle: decodeURIComponent(m[1]) };
  }
  if ((m = s.match(/youtube\.com\/user\/([^/?#\s]+)/))) return { username: decodeURIComponent(m[1]) };
  if ((m = s.match(/youtube\.com\/c\/([^/?#\s]+)/))) return { handle: decodeURIComponent(m[1]) };
  return null;
}

// チャンネルIDに変換 (結果はキャッシュ。見つからなかった物は1日後に再挑戦)
async function resolveChannelId(value) {
  const ref = parseYouTube(value);
  if (!ref) return null;
  if (ref.id) return ref.id;
  const cached = channelCache[value];
  if (cached?.id) return cached.id;
  if (cached && now - new Date(cached.at) < 24 * 3600e3) return null;
  const params = ref.handle ? { part: 'id', forHandle: ref.handle } : { part: 'id', forUsername: ref.username };
  const j = await yt('channels', params);
  const id = j.items?.[0]?.id || null;
  channelCache[value] = { id, at: now.toISOString() };
  return id;
}

let fallbackLeft = settings.playlistFallbackMax ?? 20;
// RSS (使用量を消費しない) で最新の動画IDを取る。失敗したらアップロード再生リスト (1ユニット) で取る
async function recentVideoIds(channelId) {
  const limit = settings.rssVideosPerChannel || 5;
  try {
    const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
    if (r.ok) {
      const xml = await r.text();
      const ids = [...xml.matchAll(/<yt:videoId>([^<]+)<\/yt:videoId>/g)].map((m) => m[1]);
      if (ids.length) return ids.slice(0, limit);
    }
  } catch {
    /* フォールバックへ */
  }
  if (fallbackLeft <= 0) throw new Error('RSS が読めず、予備の取得も上限に達しました');
  fallbackLeft--;
  const j = await yt('playlistItems', {
    part: 'contentDetails',
    playlistId: 'UU' + channelId.slice(2),
    maxResults: String(limit),
  });
  return (j.items || []).map((it) => it.contentDetails.videoId);
}

async function fetchYouTube() {
  const members = participants.filter((p) => p.youtube);
  const empty = { items: [], icons: {}, channelIds: {} };
  if (!members.length) return empty;
  if (!YT_KEY) {
    errors.push('YOUTUBE_API_KEY が設定されていないため、YouTube を取得していません');
    return empty;
  }

  const channelOf = new Map(); // channelId -> participant
  const channelIds = {}; // name -> channelId
  await pool(members, 5, async (p) => {
    try {
      const id = await resolveChannelId(p.youtube);
      if (id) {
        channelOf.set(id, p);
        channelIds[p.name] = id;
      } else errors.push(`YouTube チャンネルが見つかりません: ${p.name} (${p.youtube})`);
    } catch (e) {
      errors.push(`YouTube チャンネルの確認に失敗: ${p.name}: ${e.message}`);
    }
  });

  const videoIds = new Set();
  let rssFailed = 0;
  await pool([...channelOf.keys()], 8, async (cid) => {
    try {
      for (const v of await recentVideoIds(cid)) videoIds.add(v);
    } catch (e) {
      rssFailed++;
    }
  });
  if (rssFailed) errors.push(`YouTube: ${rssFailed} チャンネルの最新動画を取得できませんでした`);

  const items = [];
  const graceMs = (settings.upcomingGraceHours ?? 3) * 3600e3;
  const withinMs = (settings.upcomingWithinHours ?? 168) * 3600e3;
  for (const ids of chunk([...videoIds], 50)) {
    const j = await yt('videos', { part: 'snippet,liveStreamingDetails', id: ids.join(',') });
    for (const v of j.items || []) {
      const status = v.snippet.liveBroadcastContent;
      if (status !== 'live' && status !== 'upcoming') continue;
      const p = channelOf.get(v.snippet.channelId);
      if (!p) continue;
      const lsd = v.liveStreamingDetails || {};
      if (status === 'upcoming') {
        const t = new Date(lsd.scheduledStartTime || 0).getTime();
        // 予定時刻を大きく過ぎた枠・ずっと先の枠 (フリーチャット等) は除外
        if (!t || t < now.getTime() - graceMs || t > now.getTime() + withinMs) continue;
      }
      const th = v.snippet.thumbnails || {};
      items.push({
        id: `yt:${v.id}`,
        platform: 'youtube',
        status,
        member: p.name,
        group: p.group || '',
        channelName: v.snippet.channelTitle,
        title: v.snippet.title,
        url: `https://www.youtube.com/watch?v=${v.id}`,
        videoId: v.id,
        // 一番大きいサイズ (1280x720) はスマホで重いので、480x360 を使う
        thumbnail: (th.high || th.medium || th.default || {}).url || '',
        startAt: lsd.actualStartTime || null,
        scheduledAt: lsd.scheduledStartTime || null,
        viewers: lsd.concurrentViewers ? Number(lsd.concurrentViewers) : null,
        game: '',
        ...judge({ title: v.snippet.title, game: '' }),
      });
    }
  }

  const icons = {};
  for (const ids of chunk([...channelOf.keys()], 50)) {
    try {
      const j = await yt('channels', { part: 'snippet', id: ids.join(',') });
      for (const c of j.items || []) {
        const p = channelOf.get(c.id);
        if (p) icons[p.name] = c.snippet.thumbnails?.default?.url || '';
      }
    } catch (e) {
      errors.push(`YouTube アイコンの取得に失敗: ${e.message}`);
    }
  }
  return { items, icons, channelIds };
}

// ---------- Twitch ----------
async function fetchTwitch() {
  const members = participants.filter((p) => p.twitch);
  const empty = { items: [], icons: {} };
  if (!members.length) return empty;
  if (!TW_ID || !TW_SECRET) {
    errors.push('TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET が設定されていないため、Twitch を取得していません');
    return empty;
  }

  const tokRes = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: TW_ID, client_secret: TW_SECRET, grant_type: 'client_credentials' }),
  });
  if (!tokRes.ok) throw new Error(`トークン取得 ${tokRes.status}: ${(await tokRes.text()).slice(0, 200)}`);
  const { access_token } = await tokRes.json();
  const headers = { 'Client-Id': TW_ID, Authorization: `Bearer ${access_token}` };

  const byLogin = new Map(members.map((p) => [p.twitch, p]));
  const items = [];
  const icons = {};

  for (const logins of chunk([...byLogin.keys()], 100)) {
    const qs = logins.map((l) => `user_login=${encodeURIComponent(l)}`).join('&');
    const r = await fetch(`https://api.twitch.tv/helix/streams?first=100&${qs}`, { headers });
    if (!r.ok) throw new Error(`streams ${r.status}: ${(await r.text()).slice(0, 200)}`);
    for (const s of (await r.json()).data || []) {
      const p = byLogin.get(s.user_login.toLowerCase());
      if (!p) continue;
      items.push({
        id: `tw:${s.id}`,
        platform: 'twitch',
        status: 'live',
        member: p.name,
        group: p.group || '',
        channelName: s.user_name,
        title: s.title,
        url: `https://www.twitch.tv/${s.user_login}`,
        login: s.user_login,
        thumbnail: s.thumbnail_url.replace('{width}', '480').replace('{height}', '270') + `?t=${now.getTime()}`,
        startAt: s.started_at,
        scheduledAt: null,
        viewers: s.viewer_count,
        game: s.game_name || '',
        ...judge({ title: s.title, game: s.game_name }),
      });
    }

    const qu = logins.map((l) => `login=${encodeURIComponent(l)}`).join('&');
    const ru = await fetch(`https://api.twitch.tv/helix/users?${qu}`, { headers });
    if (ru.ok) {
      for (const u of (await ru.json()).data || []) {
        const p = byLogin.get(u.login.toLowerCase());
        if (p) icons[p.name] = u.profile_image_url;
      }
    }
  }
  return { items, icons };
}

// ---------- 通知 (Discord / ntfy) ----------
const DISCORD = env.DISCORD_WEBHOOK_URL;
const NTFY_TOPIC = env.NTFY_TOPIC;
const NTFY_SERVER = (env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');

async function sendDiscord(item) {
  const r = await fetch(DISCORD, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: settings.siteTitle || 'VCR STORY 配信通知',
      embeds: [
        {
          title: `🔴 ${item.member} が配信開始`.slice(0, 256),
          url: item.url,
          description: item.title.slice(0, 2000),
          color: item.platform === 'twitch' ? 0x9b5cff : 0xff3b3b,
          image: item.thumbnail ? { url: item.thumbnail } : undefined,
          thumbnail: item.icon ? { url: item.icon } : undefined,
          footer: { text: `${item.platform === 'twitch' ? 'Twitch' : 'YouTube'}${item.game ? ' / ' + item.game : ''}` },
          timestamp: item.startAt || now.toISOString(),
        },
      ],
    }),
  });
  if (!r.ok) throw new Error(`Discord ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function sendNtfy({ title, message, click }) {
  const r = await fetch(NTFY_SERVER, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: NTFY_TOPIC, title, message, click, tags: ['red_circle'] }),
  });
  if (!r.ok) throw new Error(`ntfy ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function sendDiscordText(content) {
  const r = await fetch(DISCORD, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: settings.siteTitle || 'VCR STORY 配信通知', content: content.slice(0, 2000) }),
  });
  if (!r.ok) throw new Error(`Discord ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function notifyNewLives(liveAll) {
  if (!DISCORD && !NTFY_TOPIC) return 0;
  // 前回の状況が無い (初回やキャッシュ切れ) 時は、一斉通知を避けるため送らない
  if (!prevState?.liveIds) return 0;
  const prev = new Set(prevState.liveIds);
  const wanted = new Set((notifyCfg.members || []).map(normName));
  const targets = liveAll.filter(
    (i) =>
      !prev.has(i.id) &&
      (i.matched || notifyCfg.includeUnmatched) &&
      (notifyCfg.all || wanted.has(normName(i.member)))
  );
  if (!targets.length) return 0;

  const max = settings.notifyMaxPerRun ?? 8;
  const send = targets.slice(0, max);
  const rest = targets.slice(max);
  for (const item of send) {
    if (DISCORD) await sendDiscord(item).catch((e) => errors.push(`通知 (Discord) に失敗: ${e.message}`));
    if (NTFY_TOPIC) {
      await sendNtfy({ title: `${item.member} が配信開始`, message: item.title, click: item.url }).catch((e) =>
        errors.push(`通知 (ntfy) に失敗: ${e.message}`)
      );
    }
    await sleep(700);
  }
  if (rest.length) {
    const names = rest.map((i) => i.member).join('、');
    const text = `ほか ${rest.length} 人も配信開始: ${names}`;
    if (DISCORD) await sendDiscordText(text).catch((e) => errors.push(`通知 (Discord) に失敗: ${e.message}`));
    if (NTFY_TOPIC) {
      await sendNtfy({ title: '配信開始', message: text, click: settings.siteUrl || undefined }).catch((e) =>
        errors.push(`通知 (ntfy) に失敗: ${e.message}`)
      );
    }
  }
  return targets.length;
}

// ---------- 実行 ----------
async function safe(name, fn) {
  try {
    return await fn();
  } catch (e) {
    errors.push(`${name} の取得に失敗: ${e.message}`);
    return { items: [], icons: {}, channelIds: {} };
  }
}

const [yRes, tRes] = await Promise.all([safe('YouTube', fetchYouTube), safe('Twitch', fetchTwitch)]);
const all = [...yRes.items, ...tRes.items];
const icons = { ...yRes.icons, ...tRes.icons };
for (const it of all) it.icon = icons[it.member] || '';

const liveAll = all.filter((i) => i.status === 'live');
const notified = await notifyNewLives(liveAll);

const byTime = (k) => (a, b) => new Date(a[k] || 0) - new Date(b[k] || 0);
const data = {
  updatedAt: now.toISOString(),
  siteTitle: settings.siteTitle,
  eventStart: settings.eventStart,
  eventEnd: settings.eventEnd,
  inEvent,
  source: directory.syncedAt
    ? { name: 'VCR STORY Directory', url: settings.directoryPage || '', syncedAt: directory.syncedAt }
    : null,
  members: participants.map((p) => {
    const ytRef = p.youtube ? parseYouTube(p.youtube) : null;
    const ytId = yRes.channelIds?.[p.name] || ytRef?.id;
    let youtube = '';
    if (ytId) youtube = `https://www.youtube.com/channel/${ytId}`;
    else if (ytRef?.handle) youtube = `https://www.youtube.com/@${encodeURIComponent(ytRef.handle)}`;
    else if (/^https?:\/\//.test(p.youtube)) youtube = p.youtube;
    return {
      name: p.name,
      group: p.group || '',
      youtube,
      twitch: p.twitch ? `https://www.twitch.tv/${p.twitch}` : '',
      icon: icons[p.name] || '',
    };
  }),
  live: all.filter((i) => i.status === 'live' && i.matched).sort(byTime('startAt')).reverse(),
  upcoming: all.filter((i) => i.status === 'upcoming' && i.matched).sort(byTime('scheduledAt')),
  otherLive: all.filter((i) => i.status === 'live' && !i.matched).sort(byTime('startAt')).reverse(),
  otherUpcoming: all.filter((i) => i.status === 'upcoming' && !i.matched).sort(byTime('scheduledAt')),
  errors,
};

await writeJson(OUT, data);
await writeJson(`${CACHE}/channel-ids.json`, channelCache);
// どちらかの取得に丸ごと失敗した時は、次回の一斉通知を避けるため前回のライブIDも残す
const failedPlatform = errors.some((e) => /^(YouTube|Twitch) の取得に失敗/.test(e));
const keepIds = failedPlatform && prevState?.liveIds ? prevState.liveIds : [];
await writeJson(`${CACHE}/state.json`, {
  updatedAt: now.toISOString(),
  liveIds: [...new Set([...liveAll.map((i) => i.id), ...keepIds])].slice(-2000),
});

console.log(
  `members=${participants.length} live=${data.live.length} upcoming=${data.upcoming.length} ` +
    `otherLive=${data.otherLive.length} otherUpcoming=${data.otherUpcoming.length} ` +
    `notified=${notified} ytUnits≈${ytUnits} errors=${errors.length}`
);
for (const e of errors) console.warn('  ! ' + e);
