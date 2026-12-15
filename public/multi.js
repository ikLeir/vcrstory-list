'use strict';
// まとめて見る (マルチビュー): multi.html?m=名前1,名前2,...

const params = new URLSearchParams(location.search);
const names = (params.get('m') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .slice(0, maxMulti());

const shown = new Map(); // 名前 -> 表示中の配信ID ('' = オフライン表示)

function embedUrl(item) {
  if (item.platform === 'youtube' && item.videoId) {
    return `https://www.youtube.com/embed/${encodeURIComponent(item.videoId)}?autoplay=1&mute=1&playsinline=1`;
  }
  if (item.platform === 'twitch' && item.login) {
    return `https://player.twitch.tv/?channel=${encodeURIComponent(item.login)}&parent=${encodeURIComponent(location.hostname)}&muted=true&autoplay=true`;
  }
  return '';
}

function tile(name, item, member) {
  if (item) {
    return h('div', { class: 'mv-tile', 'data-name': name },
      h('div', { class: 'mv-frame' },
        h('iframe', { src: embedUrl(item), allow: 'autoplay; fullscreen; picture-in-picture', allowfullscreen: true, title: `${name} の配信` }),
      ),
      h('div', { class: 'mv-label' },
        h('span', { class: `mini ${item.platform}` }, item.platform === 'youtube' ? 'YT' : 'TW'),
        ' ', name, ' ',
        h('a', { href: item.url, target: '_blank', rel: 'noopener' }, '開く'),
      ),
    );
  }
  const link = member?.youtube || member?.twitch;
  return h('div', { class: 'mv-tile', 'data-name': name },
    h('div', { class: 'mv-frame mv-off' }, h('div', {}, h('b', {}, name), h('p', {}, '今は配信していません'),
      link ? h('a', { href: link, target: '_blank', rel: 'noopener' }, 'チャンネルを開く') : null)),
    h('div', { class: 'mv-label' }, name),
  );
}

// 並べ方: 縦長のスマホは1列 (スクロール)。横画面・パソコンは、画面に全員が収まって映像がいちばん大きくなる列数にする
const GAP = 4; // .multi-grid の gap
const LABEL_H = 24; // 映像の下の名前の行の高さ

function layout() {
  const n = names.length;
  const grid = $('#multi-grid');
  const cs = getComputedStyle(grid);
  const W = document.documentElement.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const H = window.innerHeight - $('.multi-top').offsetHeight - 4;
  const portraitPhone = W < 900 && H > W;
  if (portraitPhone || n <= 0) {
    grid.style.setProperty('--cols', 1);
    grid.style.maxWidth = '';
    return;
  }
  let best = { cols: 1, w: 0 };
  for (let c = 1; c <= n; c++) {
    const rows = Math.ceil(n / c);
    const byWidth = (W - GAP * (c - 1)) / c;
    const byHeight = (((H - GAP * (rows - 1)) / rows) - LABEL_H) * 16 / 9;
    const w = Math.min(byWidth, byHeight);
    if (w > best.w + 1) best = { cols: c, w };
  }
  grid.style.setProperty('--cols', best.cols);
  // 高さで決まった時は横に余るので、全体の幅を詰めて真ん中に寄せる
  const total = Math.floor(best.w * best.cols + GAP * (best.cols - 1) + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight));
  grid.style.maxWidth = `${total}px`;
}

let eventId = '';

// 中継役からその場の最新 (Twitch の配信中・YouTube の開始/終了) を取って合わせる。一覧ページの mergeLatest と同じ考え方
async function withLatest(d) {
  if (typeof RELAY_URL === 'undefined' || !RELAY_URL || !eventId) return d;
  let latest;
  try {
    const r = await fetch(`${RELAY_URL}/api/live?event=${encodeURIComponent(eventId)}`);
    if (!r.ok) throw new Error(r.status);
    latest = await r.json();
    if (!latest.at) throw new Error('bad');
  } catch {
    return d; // 取れない時は data.json だけで表示する
  }
  const yt = latest.youtube || {};
  const live = [];
  for (const i of [...d.live, ...d.otherLive]) {
    // Twitch は最新の物に入れ替える。ただし参加者一覧に未登録の人 (中継役は見ていない) はそのまま残す
    if (i.platform !== 'youtube' && !i.discovered) continue;
    const y = yt[i.videoId];
    if (!y || y.status === 'live') live.push(i);
  }
  for (const i of [...d.upcoming, ...d.otherUpcoming]) {
    if (yt[i.videoId]?.status === 'live') live.push({ ...i, status: 'live' });
  }
  live.push(...(latest.twitch || []));
  return { ...d, live: live.filter((i) => i.matched), otherLive: live.filter((i) => !i.matched) };
}

async function update() {
  let d;
  try {
    d = await withLatest(await loadData(eventId));
  } catch {
    return;
  }
  const live = liveByMember(d);
  const members = new Map(d.members.map((m) => [m.name, m]));
  const grid = $('#multi-grid');
  for (const name of names) {
    const item = live.get(name) || null;
    const id = item?.id || '';
    if (shown.has(name) && shown.get(name) === id) continue; // 変化なしなら再読み込みしない
    shown.set(name, id);
    const el = tile(name, item, members.get(name));
    const old = grid.querySelector(`[data-name="${CSS.escape(name)}"]`);
    if (old) old.replaceWith(el);
    else grid.append(el);
  }
}

if (!names.length) {
  $('#multi-grid').append(h('p', { class: 'empty' }, '配信者が選ばれていません。一覧の ＋ で選んでください。'));
} else {
  $('#multi-title').textContent = `まとめて見る（${names.length}人）`;
  layout();
  window.addEventListener('resize', layout);
  window.addEventListener('orientationchange', () => setTimeout(layout, 200)); // iPhone は回転直後の大きさが古いことがある
  (async () => {
    eventId = eventIdFrom(await loadEvents());
    if (eventId) $('.back').href = `./?event=${encodeURIComponent(eventId)}`;
    update();
    setInterval(update, 2 * 60 * 1000);
  })();
}
