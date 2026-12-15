// VCR 系イベントの配信状況・アーカイブ・クリップ・新着動画を取得して public/ に JSON を作り、
// 配信開始を Discord / ntfy に通知するスクリプト
// 使い方: node scripts/fetch.mjs [出力先フォルダ (既定: public)]
//
// 設定:
//   config/settings.json      … 全体の設定
//   config/events/*.json      … イベントごとの設定 (1ファイル = 1イベント。足せばメニューに増える)
//   config/feeds.json         … 新着動画のタブ (1セクション = 1タブ)
// 環境変数 (GitHub Secrets。無い物はスキップしてエラーとして記録):
//   YOUTUBE_API_KEY, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, DISCORD_WEBHOOK_URL,
//   NTFY_TOPIC (NTFY_SERVER 省略時 https://ntfy.sh), NOTIFY_CONFIG (通知する配信者のリスト)
// .cache/ に、チャンネルIDの変換結果・同期結果・前回の状態などを保存し、GitHub Actions のキャッシュで引き継ぐ

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const OUT = process.argv[2] || 'public';
const CACHE = '.cache';
const env = process.env;
const YT_KEY = env.YOUTUBE_API_KEY;
const TW_ID = env.TWITCH_CLIENT_ID;
const TW_SECRET = env.TWITCH_CLIENT_SECRET;

const now = new Date();
const globalErrors = [];
const HOUR = 3600e3;

// ---------- 共通 ----------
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
const norm = (s) => (s || '').normalize('NFKC').toLowerCase();
const normName = (s) => norm(s).replace(/\s+/g, '');
const clean = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');
function twitchLogin(v) {
  if (!v) return '';
  const m = String(v).match(/twitch\.tv\/(\w+)/i);
  return (m ? m[1] : String(v).replace(/^@/, '')).toLowerCase();
}
const decodeXml = (s) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

// ---------- 設定 ----------
const settings = await readJson('config/settings.json', null);
if (!settings) throw new Error('config/settings.json が読めません');

const events = [];
for (const f of (await readdir('config/events').catch(() => [])).filter((f) => f.endsWith('.json')).sort()) {
  const ev = await readJson(join('config/events', f), null);
  if (ev?.id && /^[a-z0-9-]+$/.test(ev.id)) events.push(ev);
  else globalErrors.push(`config/events/${f} が読めないか、id が正しくありません`);
}
if (!events.length) throw new Error('config/events/ にイベントの設定がありません');

// 通知する配信者のリスト (公開しないよう Secret「NOTIFY_CONFIG」から読む。手元で試す時は config/notify.json)
function loadNotifyConfig() {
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
    globalErrors.push('NOTIFY_CONFIG の形式が正しくありません（サイトの「内容をコピー」で作った物を貼ってください）');
    return { all: false, includeUnmatched: false, members: [] };
  }
}
const notifyCfg =
  loadNotifyConfig() ?? (await readJson('config/notify.json', { all: false, includeUnmatched: false, members: [] }));

const channelCache = await readJson(`${CACHE}/channel-ids.json`, {});
const prevState = await readJson(`${CACHE}/state.json`, null);
const ytIcons = await readJson(`${CACHE}/yt-icons.json`, {}); // チャンネルID -> { url, at }
const discoverCache = await readJson(`${CACHE}/discover.json`, {}); // 未登録の配信探し (Twitch のゲームID・YouTube の検索結果)
const orgText = new WeakMap(); // 配信 -> 組織の推測に使う追加の文字 (Twitch のタグ)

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
  if (cached && now - new Date(cached.at) < 24 * HOUR) return null;
  if (!YT_KEY) return null;
  const params = ref.handle ? { part: 'id', forHandle: ref.handle } : { part: 'id', forUsername: ref.username };
  const j = await yt('channels', params);
  const id = j.items?.[0]?.id || null;
  channelCache[value] = { id, at: now.toISOString() };
  return id;
}

// RSS を読む (API の使用量を消費しない)
async function readRss(channelId) {
  const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  if (!r.ok) throw new Error(`RSS ${r.status}`);
  const xml = await r.text();
  const author = decodeXml((xml.match(/<author>\s*<name>([^<]*)<\/name>/) || [])[1] || '');
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
    const e = m[1];
    const pick = (re) => decodeXml((e.match(re) || [])[1] || '');
    return {
      videoId: pick(/<yt:videoId>([^<]+)<\/yt:videoId>/),
      title: pick(/<title>([^<]*)<\/title>/),
      published: pick(/<published>([^<]+)<\/published>/),
      author,
    };
  }).filter((x) => x.videoId);
}

let fallbackLeft = settings.playlistFallbackMax ?? 20;
// 最新の動画IDを取る。RSS が読めない時はアップロード再生リスト (1ユニット) で取る
async function recentVideoIds(channelId) {
  const limit = settings.rssVideosPerChannel || 5;
  try {
    const ids = (await readRss(channelId)).map((x) => x.videoId);
    if (ids.length) return ids.slice(0, limit);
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

// ---------- Twitch ----------
let twHeaders = null;
async function twitchHeaders() {
  if (twHeaders) return twHeaders;
  const r = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: TW_ID, client_secret: TW_SECRET, grant_type: 'client_credentials' }),
  });
  if (!r.ok) throw new Error(`トークン取得 ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const { access_token } = await r.json();
  twHeaders = { 'Client-Id': TW_ID, Authorization: `Bearer ${access_token}` };
  return twHeaders;
}
async function helix(path) {
  const r = await fetch(`https://api.twitch.tv/helix/${path}`, { headers: await twitchHeaders() });
  if (!r.ok) throw new Error(`${path.split('?')[0]} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
// "3h2m1s" → ミリ秒
function twitchDuration(s) {
  const m = String(s || '').match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
  return m ? ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 : 0;
}

// ---------- 1イベント分の処理 ----------
async function processEvent(ev) {
  const errors = [];
  const cacheFile = `${CACHE}/data/${ev.id}.json`;
  const prevData = await readJson(cacheFile, null);
  const start = new Date(ev.start);
  const end = ev.end ? new Date(ev.end) : null; // 終了日が空 = 未定 (ずっと開催中として扱う)
  const buffer = (ev.activeBufferHours ?? 24) * HOUR;
  const active = now >= start - buffer && (!end || now <= end.getTime() + buffer);
  const inEvent = now >= start && (!end || now < end);
  const eventInfo = { id: ev.id, title: ev.title, subtitle: ev.subtitle || '', start: ev.start, end: ev.end || null, active };

  // 開催期間外は、最後に取得した内容をそのまま使う (使用量の節約)
  if (!active && prevData) return { data: { ...prevData, event: eventInfo }, liveAll: [] };

  // --- 参加者 (手元のリスト + Directory) ---
  const local = ev.participantsFile ? await readJson(ev.participantsFile, []) : [];
  const directory = await syncDirectory(ev, errors);
  const jobSources = await syncJobs(ev, errors);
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
    local.forEach(add); // 手元のリストを優先
    directory.rows.forEach(add);
  }

  // --- 判定 ---
  const keywords = (ev.keywords || []).map((k) => [norm(k), k]);
  const eventKeywords = (ev.eventKeywords || []).map((k) => [norm(k), k]);
  const twitchGames = (ev.twitchGames || []).map(norm);
  const judge = ({ title, game }) => {
    const t = norm(title);
    const kw = keywords.find(([k]) => t.includes(k));
    if (kw) return { matched: true, reason: `タイトルに「${kw[1]}」` };
    if (inEvent) {
      const ekw = eventKeywords.find(([k]) => t.includes(k));
      if (ekw) return { matched: true, reason: `タイトルに「${ekw[1]}」` };
      if (game && twitchGames.includes(norm(game))) return { matched: true, reason: `カテゴリ「${game}」` };
    }
    return { matched: false, reason: '' };
  };

  const archiveMs = (ev.archiveDays ?? 3) * 24 * HOUR;
  const [yRes, tRes] = await Promise.all([
    fetchYouTube(ev, participants, judge, archiveMs, errors).catch((e) => {
      errors.push(`YouTube の取得に失敗: ${e.message}`);
      return { items: [], archives: [], icons: {}, channelIds: {} };
    }),
    fetchTwitch(ev, participants, judge, archiveMs, inEvent, prevData, errors).catch((e) => {
      errors.push(`Twitch の取得に失敗: ${e.message}`);
      return { items: [], archives: [], clips: prevData?.clips || [], icons: {} };
    }),
  ]);
  // 参加者一覧に未登録の人の配信 (タイトルに「VCR」などがある物だけ)
  let found = [];
  if (ev.discover !== false) {
    const strong = (title) => keywords.find(([k]) => norm(title).includes(k))?.[1] || null;
    const names = new Map(participants.map((p) => [normName(p.name), p.name]));
    const nameOf = (channelName) => names.get(normName(channelName)) || channelName; // 同じ名前の参加者がいればその名前で
    const knownLogins = new Set(participants.map((p) => p.twitch).filter(Boolean));
    const knownChannels = new Set(Object.values(yRes.channelIds || {}));
    const knownVideos = new Set(yRes.items.map((i) => i.videoId));
    const [dy, dt] = await Promise.all([
      discoverYouTube(ev, knownChannels, knownVideos, nameOf, strong).catch((e) => {
        errors.push(`未登録の配信の検索（YouTube）に失敗: ${e.message}`);
        return [];
      }),
      discoverTwitch(ev, knownLogins, nameOf, strong).catch((e) => {
        errors.push(`未登録の配信の検索（Twitch）に失敗: ${e.message}`);
        return [];
      }),
    ]);
    found = [...dy, ...dt];
  }
  const all = [...yRes.items, ...tRes.items, ...found];
  const icons = { ...yRes.icons, ...tRes.icons };

  // アーカイブは前回の分とまとめ、期限切れを消す
  const archMap = new Map();
  for (const a of [...(prevData?.archives || []), ...yRes.archives, ...tRes.archives]) archMap.set(a.id, a);
  const archives = [...archMap.values()]
    .filter((a) => now - new Date(a.endAt || a.startAt) < archiveMs)
    .sort((a, b) => new Date(b.startAt) - new Date(a.startAt))
    .slice(0, 400);

  for (const it of [...all, ...archives, ...tRes.clips]) it.icon = icons[it.member] || it.icon || '';

  // --- 組織 (設定ファイル > 配信タイトルからの推測) ---
  const orgsCfg = ev.orgsFile ? await readJson(ev.orgsFile, { orgs: [] }) : { orgs: [] };
  const orgDefs = (orgsCfg.orgs || []).filter((o) => o?.id && o?.name);
  const manualOrg = new Map();
  for (const o of orgDefs) for (const n of o.members || []) manualOrg.set(normName(n), o.id);
  const inferred = await readJson(`${CACHE}/orgs-${ev.id}.json`, {});
  const orgKw = orgDefs.map((o) => [o.id, (o.keywords || []).map(norm).filter(Boolean)]);
  for (const it of [...all, ...archives]) {
    const t = norm(`${it.title} ${orgText.get(it) || ''}`);
    const hit = orgKw.find(([, kws]) => kws.some((k) => t.includes(k)));
    if (hit) inferred[it.member] = { org: hit[0], at: now.toISOString() };
  }
  await writeJson(`${CACHE}/orgs-${ev.id}.json`, inferred);

  // 外部サイトの職業名 → 組織ID (aliases の完全一致 → aliasContains を含む物)
  const aliasMap = new Map();
  for (const o of orgDefs) for (const a of o.aliases || []) aliasMap.set(norm(a), o.id);
  const orgOfJob = (job) => {
    const j = norm(job);
    if (!j) return '';
    if (aliasMap.has(j)) return aliasMap.get(j);
    return orgDefs.find((o) => (o.aliasContains || []).some((s) => s && j.includes(norm(s))))?.id || '';
  };
  // 組織の中の細かい分類 (店の種類・ギャングのチーム名)。subs: true の組織だけ。大まかな職業名 (subIgnore) は分類なし
  const subOfJob = (orgId, job) => {
    const o = orgDefs.find((x) => x.id === orgId);
    if (!o?.subs || !job) return '';
    if ((o.subIgnore || []).some((s) => norm(s) === norm(job))) return '';
    const rename = Object.entries(o.subRename || {}).find(([k]) => norm(k) === norm(job));
    return clean(rename ? rename[1] : job, 40);
  };
  // 取得元ごとに、名前・YouTube・Twitch から引けるようにする (上の取得元ほど優先)
  const jobIndex = jobSources
    .sort((a, b) => a.order - b.order)
    .map((s) => {
      const byName = new Map(), byYt = new Map(), byTw = new Map();
      for (const r of s.rows) {
        const org = orgOfJob(r.job);
        if (!org) continue;
        const v = { org, sub: subOfJob(org, r.job), source: s.name };
        for (const n of [r.name, ...(r.aliases || [])]) if (!byName.has(normName(n))) byName.set(normName(n), v);
        if (r.youtube) byYt.set(r.youtube, v);
        if (r.twitch) byTw.set(r.twitch, v);
      }
      return { byName, byYt, byTw };
    });
  const jobOf = (p) => {
    const ytId = yRes.channelIds?.[p.name] || (p.youtube ? parseYouTube(p.youtube)?.id : '');
    // 組織は一番上の取得元から。細かい分類は、同じ組織で分類を持つ取得元から補う
    let hit = null;
    for (const ix of jobIndex) {
      const v = (ytId && ix.byYt.get(ytId)) || (p.twitch && ix.byTw.get(p.twitch)) || ix.byName.get(normName(p.name));
      if (!v) continue;
      if (!hit) hit = { ...v };
      else if (!hit.sub && v.sub && v.org === hit.org) hit.sub = v.sub;
      if (hit.sub) break;
    }
    return hit;
  };

  const orgOf = (p) => {
    const m = manualOrg.get(normName(p.name));
    const j = jobOf(p);
    if (m) return { org: m, orgInferred: false, orgSub: j?.org === m ? j.sub : '' };
    if (j) return { org: j.org, orgInferred: false, orgSource: j.source, orgSub: j.sub };
    const i = inferred[p.name];
    return i ? { org: i.org, orgInferred: true } : { org: '', orgInferred: false };
  };

  const byTime = (k) => (a, b) => new Date(a[k] || 0) - new Date(b[k] || 0);
  const liveAll = all.filter((i) => i.status === 'live');
  const data = {
    updatedAt: now.toISOString(),
    siteTitle: settings.siteTitle,
    event: eventInfo,
    eventStart: ev.start,
    eventEnd: ev.end || null,
    inEvent,
    source: directory.syncedAt ? { name: ev.directory?.name || '参加者一覧', url: ev.directory?.page || '', syncedAt: directory.syncedAt } : null,
    jobSources: jobSources.map((s) => ({ name: s.name, url: s.page, syncedAt: s.syncedAt })),
    // keywords はページがその場の最新タイトルから組織を推測するのに使う
    // spoiler: 細かい分類 (ギャングのチーム名) はネタバレなので、ページの設定でオンにした時だけ見せる
    orgs: orgDefs.map((o) => ({ id: o.id, name: o.name, keywords: o.keywords || [], spoiler: !!o.spoiler })),
    // 中継役 (Cloudflare) がその場で判定するためのルール
    match: { keywords: ev.keywords || [], eventKeywords: ev.eventKeywords || [], twitchGames: ev.twitchGames || [] },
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
        ...orgOf(p),
      };
    }),
    live: all.filter((i) => i.status === 'live' && i.matched).sort(byTime('startAt')).reverse(),
    upcoming: all.filter((i) => i.status === 'upcoming' && i.matched).sort(byTime('scheduledAt')),
    otherLive: all.filter((i) => i.status === 'live' && !i.matched).sort(byTime('startAt')).reverse(),
    otherUpcoming: all.filter((i) => i.status === 'upcoming' && !i.matched).sort(byTime('scheduledAt')),
    archives,
    clips: tRes.clips,
    clipsAt: prevData?.clipsAt || null,
    errors,
  };
  await writeJson(cacheFile, data);
  return { data, liveAll };
}

// --- Directory (外部の参加者一覧) の同期 ---
async function syncDirectory(ev, errors) {
  const d = ev.directory;
  if (!d?.url) return { rows: [], syncedAt: null };
  const cacheFile = `${CACHE}/directory-${ev.id}.json`;
  const cached = await readJson(cacheFile, null);
  if (cached && now - new Date(cached.syncedAt) < (d.syncMinutes ?? 10) * 60e3) return cached;
  try {
    const r = await fetch(d.url, { headers: { 'User-Agent': 'vcrstory-list (stream list bot)' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (text.length > 2_000_000) throw new Error('データが大きすぎます');
    const rows = [];
    const maxRows = d.maxRows ?? 400;
    // 外部のデータなので、形がおかしい物は取り込まない (乗っ取り・誤記の対策)
    for (const line of text.split('\n')) {
      if (rows.length >= maxRows) {
        errors.push(`参加者一覧が ${maxRows} 人を超えたため、それ以降は取り込んでいません`);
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
    await writeJson(cacheFile, result);
    return result;
  } catch (e) {
    errors.push(`参加者一覧の同期に失敗: ${e.message}。前回の内容と手元のリストを使います`);
    return cached || { rows: [], syncedAt: null };
  }
}

// --- 職業 (外部サイト) の同期 ---
// 規約を確認したサイトだけを、決めた頻度で読む。失敗したら前回の内容を使い、30分後に再挑戦
const ytIdOf = (v) => (String(v || '').match(/youtube\.com\/channel\/(UC[\w-]{22})/) || [])[1] || '';
const twOf = (v) => (String(v || '').match(/twitch\.tv\/(\w+)/i) || [])[1]?.toLowerCase() || '';
const unescapeHtml = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// vcr-story-list.pages.dev: ページ内の {"n": 名前, "f": 職業, "w": 配信先, "m": YouTube} を読む
function parsePagesDev(html) {
  const rows = [];
  for (const m of html.matchAll(/\{"n": ?"[^{}]*\}/g)) {
    try {
      const o = JSON.parse(m[0]);
      rows.push({ name: o.n, job: o.f, youtube: ytIdOf(o.m) || ytIdOf(o.w), twitch: twOf(o.w) || twOf(o.m) });
    } catch {
      /* 読めない物は飛ばす */
    }
  }
  return rows;
}

// FollowBoard: ページ内の EventBoard の props (Astro の [種類, 値] 形式) を読み、eventAffiliation を持つ人を集める
function parseFollowBoard(html) {
  const m = html.match(/component-export="EventBoard"[^>]*?\sprops="([^"]*)"/);
  if (!m) throw new Error('データの場所が見つかりません（ページの作りが変わった可能性）');
  const decode = (v) => {
    if (Array.isArray(v)) {
      if (v.length >= 1 && typeof v[0] === 'number') {
        if (v[0] === 0) return v.length > 1 ? decode(v[1]) : undefined;
        if (v[0] === 1) return (v[1] || []).map(decode);
        return v[1];
      }
      return v.map(decode);
    }
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
    return v;
  };
  const root = decode(JSON.parse(unescapeHtml(m[1])));
  const rows = new Map();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 12) return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
    if ('eventAffiliation' in o && typeof o.displayName === 'string') {
      const ch = Array.isArray(o.channels) ? o.channels : [];
      const pick = (p) => ch.find((c) => c?.platform === p && c.isPrimary) || ch.find((c) => c?.platform === p);
      const key = o.id || o.displayName;
      if (!rows.has(key)) {
        rows.set(key, {
          name: o.displayName,
          aliases: Array.isArray(o.aliases) ? o.aliases.filter((a) => typeof a === 'string' && !a.startsWith('@')) : [],
          job: typeof o.eventAffiliation === 'string' ? o.eventAffiliation : '',
          youtube: ytIdOf(pick('youtube')?.url),
          twitch: twOf(pick('twitch')?.url),
        });
      }
      return;
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(root, 0);
  return [...rows.values()];
}

const JOB_PARSERS = { pagesdev: parsePagesDev, followboard: parseFollowBoard };

// 前回取得した時刻から見て、今取りに行く時か
function jobSourceDue(src, cached) {
  if (!cached?.syncedAt) return true;
  const last = new Date(cached.syncedAt).getTime();
  if (Array.isArray(src.hoursJST) && src.hoursJST.length) {
    // 直近の「その時刻 (日本時間)」を過ぎた後にまだ取っていなければ取る
    const jst = new Date(now.getTime() + 9 * HOUR);
    const day0 = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()) - 9 * HOUR;
    let slot = 0;
    for (const d of [day0 - 24 * HOUR, day0]) {
      for (const h of src.hoursJST) {
        const t = d + Number(h) * HOUR;
        if (t <= now.getTime() && t > slot) slot = t;
      }
    }
    return last < slot;
  }
  return now - last >= (src.everyHours ?? 8) * HOUR;
}

async function syncJobs(ev, errors) {
  const out = [];
  for (const [i, src] of (ev.jobSources || []).entries()) {
    const parse = JOB_PARSERS[src.type];
    if (!parse || !src.url) continue;
    const cacheFile = `${CACHE}/jobs-${ev.id}-${src.type}.json`;
    const cached = await readJson(cacheFile, null);
    let result = cached;
    const retryOk = !cached?.triedAt || now - new Date(cached.triedAt) >= 30 * 60e3;
    if (jobSourceDue(src, cached) && retryOk) {
      try {
        const r = await fetch(src.url, { headers: { 'User-Agent': 'vcrstory-list (stream list bot)' } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const html = await r.text();
        if (html.length > 6_000_000) throw new Error('データが大きすぎます');
        const rows = parse(html)
          .map((x) => ({
            name: clean(x.name, 60),
            aliases: (x.aliases || []).map((a) => clean(a, 60)).filter(Boolean).slice(0, 5),
            job: clean(x.job, 40),
            youtube: /^UC[\w-]{22}$/.test(x.youtube) ? x.youtube : '',
            twitch: /^[a-z0-9_]{2,25}$/.test(x.twitch) ? x.twitch : '',
          }))
          .filter((x) => x.name && x.job)
          .slice(0, 600);
        if (rows.length < 10) throw new Error(`職業を読み取れませんでした (${rows.length}件)`);
        result = { syncedAt: now.toISOString(), rows };
        await writeJson(cacheFile, result);
      } catch (e) {
        errors.push(`職業の取得（${src.name || src.type}）に失敗: ${e.message}。前回の内容を使います`);
        await writeJson(cacheFile, { ...(cached || { rows: [] }), triedAt: now.toISOString() });
      }
    }
    if (result?.rows?.length) out.push({ order: i, name: src.name || src.type, page: src.page || src.url, syncedAt: result.syncedAt, rows: result.rows });
  }
  return out;
}

// --- YouTube: ライブ中・予定・アーカイブ ---
async function fetchYouTube(ev, participants, judge, archiveMs, errors) {
  const members = participants.filter((p) => p.youtube);
  const empty = { items: [], archives: [], icons: {}, channelIds: {} };
  if (!members.length) return empty;
  if (!YT_KEY) {
    errors.push('YOUTUBE_API_KEY が設定されていないため、YouTube を取得していません');
    return empty;
  }

  const channelOf = new Map();
  const channelIds = {};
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
    } catch {
      rssFailed++;
    }
  });
  if (rssFailed) errors.push(`YouTube: ${rssFailed} チャンネルの最新動画を取得できませんでした`);

  const items = [];
  const archives = [];
  const graceMs = (settings.upcomingGraceHours ?? 3) * HOUR;
  const withinMs = (settings.upcomingWithinHours ?? 168) * HOUR;
  for (const ids of chunk([...videoIds], 50)) {
    const j = await yt('videos', { part: 'snippet,liveStreamingDetails', id: ids.join(',') });
    for (const v of j.items || []) {
      const p = channelOf.get(v.snippet.channelId);
      if (!p) continue;
      const status = v.snippet.liveBroadcastContent;
      const lsd = v.liveStreamingDetails || {};
      const th = v.snippet.thumbnails || {};
      const base = {
        platform: 'youtube',
        member: p.name,
        group: p.group || '',
        channelName: v.snippet.channelTitle,
        title: v.snippet.title,
        url: `https://www.youtube.com/watch?v=${v.id}`,
        videoId: v.id,
        // 一番大きいサイズ (1280x720) はスマホで重いので、480x360 を使う
        thumbnail: (th.high || th.medium || th.default || {}).url || '',
        game: '',
        ...judge({ title: v.snippet.title, game: '' }),
      };
      if (status === 'live' || status === 'upcoming') {
        if (status === 'upcoming') {
          const t = new Date(lsd.scheduledStartTime || 0).getTime();
          // 予定時刻を大きく過ぎた枠・ずっと先の枠 (フリーチャット等) は除外
          if (!t || t < now.getTime() - graceMs || t > now.getTime() + withinMs) continue;
        }
        items.push({
          ...base,
          id: `yt:${v.id}`,
          status,
          startAt: lsd.actualStartTime || null,
          scheduledAt: lsd.scheduledStartTime || null,
          viewers: lsd.concurrentViewers ? Number(lsd.concurrentViewers) : null,
        });
      } else if (lsd.actualEndTime && base.matched && now - new Date(lsd.actualEndTime) < archiveMs) {
        // 終わったライブ配信 = アーカイブ
        archives.push({
          ...base,
          id: `yta:${v.id}`,
          status: 'archive',
          startAt: lsd.actualStartTime || lsd.actualEndTime,
          endAt: lsd.actualEndTime,
          viewers: null,
        });
      }
    }
  }

  // アイコンは1日1回だけ取り直す (YouTube の無料枠の節約)
  const need = [...channelOf.keys()].filter((id) => !ytIcons[id] || now - new Date(ytIcons[id].at) >= 24 * HOUR);
  for (const ids of chunk(need, 50)) {
    try {
      const j = await yt('channels', { part: 'snippet', id: ids.join(',') });
      for (const id of ids) ytIcons[id] = { url: '', at: now.toISOString() };
      for (const c of j.items || []) ytIcons[c.id] = { url: c.snippet.thumbnails?.default?.url || '', at: now.toISOString() };
    } catch (e) {
      errors.push(`YouTube アイコンの取得に失敗: ${e.message}`);
    }
  }
  const icons = {};
  for (const [id, p] of channelOf) if (ytIcons[id]?.url) icons[p.name] = ytIcons[id].url;
  return { items, archives, icons, channelIds };
}

// --- Twitch: ライブ中・アーカイブ (VOD)・クリップ ---
async function fetchTwitch(ev, participants, judge, archiveMs, inEvent, prevData, errors) {
  const members = participants.filter((p) => p.twitch);
  const empty = { items: [], archives: [], clips: prevData?.clips || [], icons: {} };
  if (!members.length) return empty;
  if (!TW_ID || !TW_SECRET) {
    errors.push('TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET が設定されていないため、Twitch を取得していません');
    return empty;
  }

  const byLogin = new Map(members.map((p) => [p.twitch, p]));
  const items = [];
  const icons = {};
  const userIds = new Map(); // login -> user id
  const liveStreamIds = new Set();
  const gtaGameIds = new Set();
  const twitchGames = (ev.twitchGames || []).map(norm);
  const now_t = now.getTime();

  for (const logins of chunk([...byLogin.keys()], 100)) {
    const j = await helix(`streams?first=100&${logins.map((l) => `user_login=${encodeURIComponent(l)}`).join('&')}`);
    for (const s of j.data || []) {
      const p = byLogin.get(s.user_login.toLowerCase());
      if (!p) continue;
      liveStreamIds.add(s.id);
      if (s.game_id && twitchGames.includes(norm(s.game_name))) gtaGameIds.add(s.game_id);
      items.push({ ...twitchLiveItem(s, p.name, p.group), ...judge({ title: s.title, game: s.game_name }) });
    }
    const ju = await helix(`users?${logins.map((l) => `login=${encodeURIComponent(l)}`).join('&')}`);
    for (const u of ju.data || []) {
      const p = byLogin.get(u.login.toLowerCase());
      if (!p) continue;
      icons[p.name] = u.profile_image_url;
      userIds.set(u.login.toLowerCase(), u.id);
    }
  }

  // アーカイブ (VOD)。配信中の回は除く
  const archives = [];
  let vodFailed = 0;
  await pool([...userIds], 8, async ([login, uid]) => {
    try {
      const j = await helix(`videos?user_id=${uid}&type=archive&first=3`);
      const p = byLogin.get(login);
      for (const v of j.data || []) {
        if (v.stream_id && liveStreamIds.has(v.stream_id)) continue;
        const startAt = v.created_at;
        const endAt = new Date(new Date(startAt).getTime() + twitchDuration(v.duration)).toISOString();
        if (now - new Date(endAt) >= archiveMs) continue;
        const jg = judge({ title: v.title, game: '' });
        if (!jg.matched) continue;
        archives.push({
          id: `twv:${v.id}`,
          platform: 'twitch',
          status: 'archive',
          member: p.name,
          group: p.group || '',
          channelName: v.user_name,
          title: v.title,
          url: v.url,
          thumbnail: v.thumbnail_url && !v.thumbnail_url.includes('404_processing')
            ? v.thumbnail_url.replace('%{width}', '480').replace('%{height}', '270')
            : '',
          startAt,
          endAt,
          viewers: v.view_count,
          game: '',
          ...jg,
        });
      }
    } catch {
      vodFailed++;
    }
  });
  if (vodFailed) errors.push(`Twitch: ${vodFailed} 人のアーカイブを取得できませんでした`);

  // クリップ (一定間隔ごと。参加者のクリップのうち、VCR 判定かイベント中の GTA の物)
  let clips = prevData?.clips || [];
  const clipsAt = prevData?.clipsAt ? new Date(prevData.clipsAt) : null;
  const refresh = (settings.clipsRefreshMinutes ?? 60) * 60e3;
  if (!clipsAt || now - clipsAt >= refresh) {
    const since = new Date(now_t - (ev.clipsHours ?? 48) * HOUR).toISOString();
    const got = [];
    let clipFailed = 0;
    await pool([...userIds], 8, async ([login, uid]) => {
      try {
        const j = await helix(`clips?broadcaster_id=${uid}&started_at=${encodeURIComponent(since)}&first=5`);
        const p = byLogin.get(login);
        for (const c of j.data || []) {
          const jg = judge({ title: c.title, game: '' });
          const gta = inEvent && gtaGameIds.has(c.game_id);
          if (!jg.matched && !gta) continue;
          got.push({
            id: `twc:${c.id}`,
            platform: 'twitch',
            status: 'clip',
            member: p.name,
            group: p.group || '',
            channelName: c.broadcaster_name,
            title: c.title,
            url: c.url,
            thumbnail: c.thumbnail_url || '',
            startAt: c.created_at,
            viewers: c.view_count,
            duration: c.duration,
            creator: c.creator_name,
            matched: true,
            reason: jg.matched ? jg.reason : 'GTA のクリップ（開催期間中）',
          });
        }
      } catch {
        clipFailed++;
      }
    });
    if (clipFailed) errors.push(`Twitch: ${clipFailed} 人のクリップを取得できませんでした`);
    clips = got.sort((a, b) => b.viewers - a.viewers).slice(0, 200);
    clipsUpdated.set(ev.id, now.toISOString());
  }
  return { items, archives, clips, icons };
}
const clipsUpdated = new Map();

// Twitch の配信 (helix streams の1件) を一覧の形にする
function twitchLiveItem(s, member, group) {
  const item = {
    id: `tw:${s.id}`,
    platform: 'twitch',
    status: 'live',
    member,
    group: group || '',
    channelName: s.user_name,
    title: s.title,
    url: `https://www.twitch.tv/${s.user_login}`,
    login: s.user_login,
    thumbnail: s.thumbnail_url.replace('{width}', '480').replace('{height}', '270') + `?t=${now.getTime()}`,
    startAt: s.started_at,
    scheduledAt: null,
    viewers: s.viewer_count,
    game: s.game_name || '',
  };
  orgText.set(item, (s.tags || []).join(' ')); // 組織の推測にタグも使う (サイトのデータには入れない)
  return item;
}

// --- 一覧に未登録の参加者の配信を見つける (YouTube / Twitch の公式 API だけを使う) ---
// strong(title) は「VCR」などイベント名そのもののキーワードに当たった時だけ、その言葉を返す
async function twitchGameId(name) {
  const key = `game:${norm(name)}`;
  if (discoverCache[key]) return discoverCache[key];
  const j = await helix(`games?name=${encodeURIComponent(name)}`);
  const id = j.data?.[0]?.id || null;
  if (id) discoverCache[key] = id;
  return id;
}

async function discoverTwitch(ev, knownLogins, nameOf, strong) {
  if (!TW_ID || !TW_SECRET) return [];
  const pages = settings.discoverTwitchPages ?? 3; // 1ページ = 視聴者の多い順に100配信
  const out = [];
  for (const game of ev.twitchGames || []) {
    const gid = await twitchGameId(game);
    if (!gid) continue;
    let after = '';
    for (let i = 0; i < pages; i++) {
      const j = await helix(`streams?game_id=${gid}&language=ja&first=100${after ? `&after=${encodeURIComponent(after)}` : ''}`);
      for (const s of j.data || []) {
        const login = s.user_login.toLowerCase();
        const kw = strong(s.title);
        if (knownLogins.has(login) || !kw) continue;
        knownLogins.add(login);
        out.push({
          ...twitchLiveItem(s, nameOf(s.user_name), ''),
          discovered: true,
          matched: true,
          reason: `タイトルに「${kw}」（参加者一覧に未登録）`,
        });
      }
      after = j.pagination?.cursor;
      if (!after) break;
    }
  }
  return out;
}

async function discoverYouTube(ev, knownChannels, knownVideos, nameOf, strong) {
  if (!YT_KEY || !(ev.keywords || []).length) return [];
  const key = `yt:${ev.id}`;
  const c = discoverCache[key] || { at: null, ids: [] };
  let ids = c.ids || [];
  // 検索は1回で無料枠を100使うので間隔をあける。見つけた動画は毎回 videos.list (50件で1) で状態を確認する
  const every = (settings.discoverYouTubeMinutes ?? 120) * 60e3;
  if (!c.at || now - new Date(c.at) >= every) {
    const j = await yt('search', {
      part: 'id', type: 'video', eventType: 'live', maxResults: 50,
      q: ev.keywords.join('|'), regionCode: 'JP', relevanceLanguage: 'ja',
    });
    ytUnits += 99; // search は1回100 (yt() は1と数えている)
    ids = [...new Set([...ids, ...(j.items || []).map((i) => i.id?.videoId).filter(Boolean)])];
    c.at = now.toISOString();
  }
  ids = ids.filter((id) => !knownVideos.has(id));
  const out = [];
  const keep = [];
  for (const part of chunk(ids, 50)) {
    const j = await yt('videos', { part: 'snippet,liveStreamingDetails', id: part.join(',') });
    for (const v of j.items || []) {
      if (v.snippet.liveBroadcastContent !== 'live' || knownChannels.has(v.snippet.channelId)) continue;
      const kw = strong(v.snippet.title);
      if (!kw) continue;
      keep.push(v.id);
      const lsd = v.liveStreamingDetails || {};
      const th = v.snippet.thumbnails || {};
      out.push({
        id: `yt:${v.id}`,
        platform: 'youtube',
        status: 'live',
        member: nameOf(v.snippet.channelTitle),
        group: '',
        channelName: v.snippet.channelTitle,
        title: v.snippet.title,
        url: `https://www.youtube.com/watch?v=${v.id}`,
        videoId: v.id,
        thumbnail: (th.high || th.medium || th.default || {}).url || '',
        startAt: lsd.actualStartTime || null,
        scheduledAt: lsd.scheduledStartTime || null,
        viewers: lsd.concurrentViewers ? Number(lsd.concurrentViewers) : null,
        game: '',
        discovered: true,
        matched: true,
        reason: `タイトルに「${kw}」（参加者一覧に未登録）`,
      });
    }
  }
  c.ids = keep.slice(0, 100); // 配信が終わった物は次から確認しない
  discoverCache[key] = c;
  return out;
}

// ---------- 新着動画 (config/feeds.json の各セクション = 1タブ) ----------
async function fetchFeeds() {
  const cfg = await readJson(settings.feedsFile || 'config/feeds.json', { sections: [] });
  const errors = [];
  const sections = [];
  for (const sec of (cfg.sections || []).filter((s) => s?.id && s?.title)) {
    const kws = (sec.keywords || []).map(norm).filter(Boolean);
    const items = [];
    await pool(sec.channels || [], 6, async (ch) => {
      try {
        const cid = await resolveChannelId(ch);
        if (!cid) return errors.push(`${sec.title}: チャンネルが見つかりません (${ch})`);
        for (const e of await readRss(cid)) {
          if (kws.length && !kws.some((k) => norm(e.title).includes(k))) continue;
          items.push({
            id: `feed:${e.videoId}`,
            platform: 'youtube',
            status: 'video',
            member: e.author,
            group: '',
            title: e.title,
            url: `https://www.youtube.com/watch?v=${e.videoId}`,
            videoId: e.videoId,
            thumbnail: `https://i.ytimg.com/vi/${e.videoId}/hqdefault.jpg`,
            startAt: e.published,
          });
        }
      } catch (e) {
        errors.push(`${sec.title}: 取得に失敗 (${ch}): ${e.message}`);
      }
    });
    items.sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
    sections.push({
      id: sec.id,
      title: sec.title,
      description: sec.description || '',
      empty: !(sec.channels || []).length,
      items: items.slice(0, sec.maxItems ?? 30),
    });
  }
  return { updatedAt: now.toISOString(), sections, errors };
}

// ---------- 通知 (Discord / ntfy) ----------
const DISCORD = env.DISCORD_WEBHOOK_URL;
const NTFY_TOPIC = env.NTFY_TOPIC;
const NTFY_SERVER = (env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');

// Discord: 名前やタイトルに @everyone などが入っていてもメンションを飛ばさない
const NO_MENTIONS = { allowed_mentions: { parse: [] } };

async function postJson(url, body, label) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${label} ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
const sendDiscord = (item) =>
  postJson(DISCORD, {
    ...NO_MENTIONS,
    username: settings.siteTitle || 'VCR 配信通知',
    embeds: [{
      title: `🔴 ${item.member} が配信開始`.slice(0, 256),
      url: item.url,
      description: item.title.slice(0, 2000),
      color: item.platform === 'twitch' ? 0x9b5cff : 0xff3b3b,
      image: item.thumbnail ? { url: item.thumbnail } : undefined,
      thumbnail: item.icon ? { url: item.icon } : undefined,
      footer: { text: `${item.eventTitle} ・ ${item.platform === 'twitch' ? 'Twitch' : 'YouTube'}${item.game ? ' / ' + item.game : ''}` },
      timestamp: item.startAt || now.toISOString(),
    }],
  }, 'Discord');
const sendDiscordText = (content) =>
  postJson(DISCORD, { ...NO_MENTIONS, username: settings.siteTitle || 'VCR 配信通知', content: content.slice(0, 2000) }, 'Discord');
const sendNtfy = (msg) => postJson(NTFY_SERVER, { topic: NTFY_TOPIC, tags: ['red_circle'], ...msg }, 'ntfy');

async function notifyNewLives(liveAll) {
  if (!DISCORD && !NTFY_TOPIC) return 0;
  // 前回の状況が無い (初回やキャッシュ切れ) 時は、一斉通知を避けるため送らない
  if (!prevState?.liveIds) return 0;
  const prev = new Set(prevState.liveIds);
  const wanted = new Set((notifyCfg.members || []).map(normName));
  const seen = new Set();
  const targets = liveAll.filter((i) => {
    if (prev.has(i.id) || seen.has(i.id)) return false;
    seen.add(i.id);
    return (i.matched || notifyCfg.includeUnmatched) && (notifyCfg.all || wanted.has(normName(i.member)));
  });
  if (!targets.length) return 0;
  const max = settings.notifyMaxPerRun ?? 8;
  const fail = (e) => globalErrors.push(`通知に失敗: ${e.message}`);
  for (const item of targets.slice(0, max)) {
    if (DISCORD) await sendDiscord(item).catch(fail);
    // 通知を押すとその配信 (YouTube / Twitch) が開く。サイトを開くボタンも付ける
    if (NTFY_TOPIC) {
      await sendNtfy({
        title: `${item.member} が配信開始`,
        message: item.title,
        click: item.url,
        actions: settings.siteUrl ? [{ action: 'view', label: 'サイトを開く', url: settings.siteUrl }] : undefined,
      }).catch(fail);
    }
    await sleep(700);
  }
  const rest = targets.slice(max);
  if (rest.length) {
    const text = `ほか ${rest.length} 人も配信開始: ${rest.map((i) => i.member).join('、')}`;
    if (DISCORD) await sendDiscordText(text).catch(fail);
    if (NTFY_TOPIC) await sendNtfy({ title: '配信開始', message: text, click: settings.siteUrl || undefined }).catch(fail);
  }
  return targets.length;
}

// ---------- 実行 ----------
const results = [];
for (const ev of events) {
  try {
    const r = await processEvent(ev);
    if (clipsUpdated.has(ev.id)) r.data.clipsAt = clipsUpdated.get(ev.id);
    await writeJson(`${CACHE}/data/${ev.id}.json`, r.data);
    for (const i of r.liveAll) i.eventTitle = ev.title;
    results.push({ ev, ...r });
  } catch (e) {
    globalErrors.push(`${ev.title || ev.id} の処理に失敗: ${e.message}`);
  }
}

const feeds = await fetchFeeds().catch((e) => {
  globalErrors.push(`新着動画の取得に失敗: ${e.message}`);
  return { updatedAt: now.toISOString(), sections: [], errors: [] };
});

const liveAll = results.flatMap((r) => r.liveAll);
const notified = await notifyNewLives(liveAll);

// 出力
for (const r of results) {
  r.data.errors = [...r.data.errors, ...globalErrors];
  await writeJson(`${OUT}/data/${r.ev.id}.json`, r.data);
}
await writeJson(`${OUT}/data/feeds.json`, feeds);
const defaultEvent =
  (settings.defaultEvent && results.find((r) => r.ev.id === settings.defaultEvent)?.ev.id) || results[0]?.ev.id || '';
await writeJson(`${OUT}/events.json`, {
  updatedAt: now.toISOString(),
  defaultEvent,
  events: results
    .map((r) => r.data.event)
    .sort((a, b) => new Date(b.start) - new Date(a.start)),
});
// サイトの版 (index.html の app.js?v=…)。変わるとページが自分で再読み込みする
const appVersion = await readFile(join(OUT, 'index.html'), 'utf8')
  .then((t) => t.match(/app\.js\?v=([\w.-]+)/)?.[1] || null)
  .catch(() => null);
// ページが1分ごとに確認する小さなファイル (更新時刻だけ。変わった時だけ本体を読む)
await writeJson(`${OUT}/version.json`, {
  updatedAt: now.toISOString(),
  app: appVersion,
  events: Object.fromEntries(results.map((r) => [r.ev.id, r.data.updatedAt])),
  feeds: feeds.updatedAt,
});
// 古い版のページ用 (data.json = 既定のイベント)
const def = results.find((r) => r.ev.id === defaultEvent);
if (def) await writeJson(`${OUT}/data.json`, def.data);

await writeJson(`${CACHE}/channel-ids.json`, channelCache);
await writeJson(`${CACHE}/yt-icons.json`, ytIcons);
await writeJson(`${CACHE}/discover.json`, discoverCache);
// どこかの取得に丸ごと失敗した時は、次回の一斉通知を避けるため前回のライブIDも残す
const failed = results.some((r) => r.data.errors.some((e) => /^(YouTube|Twitch) の取得に失敗/.test(e)));
const keepIds = failed && prevState?.liveIds ? prevState.liveIds : [];
await writeJson(`${CACHE}/state.json`, {
  updatedAt: now.toISOString(),
  liveIds: [...new Set([...liveAll.map((i) => i.id), ...keepIds])].slice(-3000),
});

for (const r of results) {
  const d = r.data;
  console.log(
    `[${r.ev.id}] active=${d.event.active} members=${d.members.length} live=${d.live.length} upcoming=${d.upcoming.length} ` +
      `otherLive=${d.otherLive.length} archives=${d.archives.length} clips=${d.clips.length} errors=${d.errors.length}`
  );
  for (const e of d.errors) console.warn('  ! ' + e);
}
console.log(`feeds=${feeds.sections.map((s) => `${s.id}:${s.items.length}`).join(',')} notified=${notified} ytUnits≈${ytUnits}`);
for (const e of feeds.errors) console.warn('  ! ' + e);
