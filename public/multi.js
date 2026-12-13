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

function layout() {
  const n = names.length;
  const grid = $('#multi-grid');
  const wide = window.matchMedia('(min-width: 900px)').matches;
  const cols = wide ? (n <= 1 ? 1 : n <= 4 ? 2 : 3) : 1;
  grid.style.setProperty('--cols', cols);
}

let eventId = '';

async function update() {
  let d;
  try {
    d = await loadData(eventId);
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
  (async () => {
    eventId = eventIdFrom(await loadEvents());
    if (eventId) $('.back').href = `./?event=${encodeURIComponent(eventId)}`;
    update();
    setInterval(update, 2 * 60 * 1000);
  })();
}
