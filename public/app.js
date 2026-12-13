'use strict';

const REFRESH_MS = 60 * 1000;

const state = {
  data: null, // 画面に表示中のデータ
  pending: null, // 取得済みだがまだ画面に反映していない新しいデータ
  itemsById: new Map(),
  prevLiveIds: null, // 前回取得時のライブ中ID (初回は null = 通知しない)
  fav: store.getSet(LS.fav),
  multi: store.getSet(LS.multi),
  notifyOther: localStorage.getItem(LS.other) === '1',
  notifyAll: localStorage.getItem(LS.all) === '1',
  sort: 'live',
};

// ---------- ☆ / ＋ ----------
// 押した時は画面全体を作り直さず、ボタンの見た目と関係する小さな部分だけ変える
function toggleFav(name) {
  if (state.fav.has(name)) state.fav.delete(name);
  else state.fav.add(name);
  store.setSet(LS.fav, state.fav);
  syncButtons();
  renderNotify();
  fillGroupFilter();
  if ($('#group-filter').value === '__fav') memberRows();
}

function toggleMulti(name) {
  if (state.multi.has(name)) state.multi.delete(name);
  else {
    if (state.multi.size >= maxMulti()) {
      showToast(`まとめて見るのは ${maxMulti()} 人までです`);
      return;
    }
    state.multi.add(name);
  }
  store.setSet(LS.multi, state.multi);
  syncButtons();
  updateMultiBar();
}

function setFavLook(btn, on) {
  const name = btn.dataset.name;
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.setAttribute('aria-label', on ? `${name} の通知を解除` : `${name} を通知`);
  btn.textContent = on ? '★' : '☆';
}

function setMultiLook(btn, on) {
  const name = btn.dataset.name;
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.setAttribute('aria-label', on ? `${name} をまとめて見るから外す` : `${name} をまとめて見るに追加`);
  btn.textContent = on ? '✓' : '＋';
}

function syncButtons() {
  for (const b of document.querySelectorAll('.icon-btn.fav')) setFavLook(b, state.fav.has(b.dataset.name));
  for (const b of document.querySelectorAll('.icon-btn.multi')) setMultiLook(b, state.multi.has(b.dataset.name));
}

function favBtn(name) {
  const b = h('button', { type: 'button', class: 'icon-btn fav', 'data-name': name, onclick: () => toggleFav(name) });
  setFavLook(b, state.fav.has(name));
  return b;
}

function multiBtn(name) {
  const b = h('button', { type: 'button', class: 'icon-btn multi', 'data-name': name, onclick: () => toggleMulti(name) });
  setMultiLook(b, state.multi.has(name));
  return b;
}

function updateMultiBar() {
  const names = [...state.multi];
  $('#multi-bar').hidden = !names.length;
  $('#multi-count').textContent = `${names.length}人を選択中`;
  $('#multi-go').href = multiUrl(names);
}

// 右上の「更新 19:49（3分前の情報）」
function updatedText() {
  if (!state.data) return;
  const t = new Date(state.data.updatedAt);
  const m = Math.max(0, Math.floor((Date.now() - t) / 60000));
  $('#updated').textContent = `更新 ${fmtClock.format(t)}（${m ? `${m}分前` : 'たった今'}の情報）`;
}

// 「○分経過」「あと○分」の文字だけを書き換える (画像などは触らない)
function updateTimes() {
  updatedText();
  for (const el of document.querySelectorAll('.time[data-id]')) {
    const item = state.itemsById.get(el.dataset.id);
    if (item) el.textContent = timeText(item) + (item.game ? ` ・ ${item.game}` : '');
  }
}

// ---------- 配信カード ----------
function timeText(item) {
  const now = Date.now();
  if (item.status === 'live' && item.startAt) {
    return `${fmtClock.format(new Date(item.startAt))} 開始（${duration(now - new Date(item.startAt))}経過）`;
  }
  if (item.status === 'upcoming' && item.scheduledAt) {
    const t = new Date(item.scheduledAt);
    const diff = t - now;
    return `${fmtTime.format(t)}（${diff > 0 ? `あと${duration(diff)}` : '開始待ち'}）`;
  }
  return '';
}

function card(item) {
  const platLabel = item.platform === 'youtube' ? 'YouTube' : 'Twitch';
  return h('article', { class: 'card' },
    h('a', { class: 'thumb', href: item.url, target: '_blank', rel: 'noopener' },
      item.thumbnail ? h('img', { src: item.thumbnail, alt: '', loading: 'lazy' }) : null,
      h('span', { class: `badge ${item.status}` }, item.status === 'live' ? 'LIVE' : '予定'),
      h('span', { class: `plat ${item.platform}` }, platLabel),
      item.viewers != null ? h('span', { class: 'viewers' }, `👁 ${item.viewers.toLocaleString()}`) : null,
    ),
    h('div', { class: 'body' },
      item.icon ? h('img', { class: 'icon', src: item.icon, alt: '', loading: 'lazy' }) : h('span', { class: 'icon' }),
      h('div', { class: 'info' },
        h('a', { class: 'title', href: item.url, target: '_blank', rel: 'noopener' }, item.title),
        h('div', { class: 'who' }, item.member, item.group ? h('span', { class: 'group' }, item.group) : null),
        h('div', { class: 'time', 'data-id': item.id }, timeText(item), item.game ? ` ・ ${item.game}` : ''),
        item.reason ? h('div', { class: 'reason' }, `判定: ${item.reason}`) : null,
      ),
      h('div', { class: 'actions' }, favBtn(item.member), item.status === 'live' ? multiBtn(item.member) : null),
    ),
  );
}

function fillCards(container, items, emptyText) {
  container.replaceChildren(...(items.length ? items.map(card) : [h('p', { class: 'empty' }, emptyText)]));
}

// ---------- 参加者一覧 ----------
function memberRows() {
  const d = state.data;
  const live = liveByMember(d);
  const upcoming = new Map();
  for (const i of [...d.upcoming, ...d.otherUpcoming]) if (!upcoming.has(i.member)) upcoming.set(i.member, i);

  const q = $('#member-search').value.trim().toLowerCase();
  const g = $('#group-filter').value;
  let list = d.members.filter((m) => {
    if (q && !m.name.toLowerCase().includes(q) && !m.group.toLowerCase().includes(q)) return false;
    if (g === '__fav') return state.fav.has(m.name);
    if (g === '__none') return !m.group;
    if (g) return m.group === g;
    return true;
  });

  const ja = (a, b) => a.localeCompare(b, 'ja');
  const viewers = (m) => live.get(m.name)?.viewers ?? -1;
  const rank = (m) => {
    const l = live.get(m.name);
    if (l) return l.matched ? 0 : 1;
    return upcoming.has(m.name) ? 2 : 3;
  };
  const sorters = {
    live: (a, b) => rank(a) - rank(b) || viewers(b) - viewers(a) || ja(a.name, b.name),
    viewers: (a, b) => viewers(b) - viewers(a) || ja(a.name, b.name),
    name: (a, b) => ja(a.name, b.name),
    group: (a, b) => (!a.group - !b.group) || ja(a.group, b.group) || ja(a.name, b.name),
  };
  list = list.slice().sort(sorters[state.sort]);

  const rows = [];
  let lastGroup = null;
  for (const m of list) {
    if (state.sort === 'group' && m.group !== lastGroup) {
      lastGroup = m.group;
      rows.push(h('li', { class: 'group-h' }, m.group || '所属なし・不明'));
    }
    const l = live.get(m.name);
    const u = upcoming.get(m.name);
    let status;
    if (l) {
      status = h('a', { class: `st live${l.matched ? '' : ' other'}`, href: l.url, target: '_blank', rel: 'noopener', title: l.title },
        l.matched ? 'LIVE' : 'LIVE（他）', l.viewers != null ? ` ${l.viewers.toLocaleString()}` : '');
    } else if (u) {
      status = h('a', { class: 'st upcoming', href: u.url, target: '_blank', rel: 'noopener', title: u.title },
        `予定 ${fmtTime.format(new Date(u.scheduledAt))}`);
    } else {
      status = h('span', { class: 'st off' }, 'オフライン');
    }
    rows.push(
      h('li', { class: `member${l ? ' is-live' : ''}` },
        m.icon ? h('img', { class: 'icon', src: m.icon, alt: '', loading: 'lazy' }) : h('span', { class: 'icon initial' }, m.name.slice(0, 1)),
        h('div', { class: 'm-main' },
          h('div', { class: 'm-name' }, m.name),
          h('div', { class: 'm-sub' }, m.group ? h('span', { class: 'group' }, m.group) : null, status),
        ),
        h('div', { class: 'm-links' },
          m.youtube ? h('a', { class: 'mini youtube', href: m.youtube, target: '_blank', rel: 'noopener', 'aria-label': 'YouTube' }, 'YT') : null,
          m.twitch ? h('a', { class: 'mini twitch', href: m.twitch, target: '_blank', rel: 'noopener', 'aria-label': 'Twitch' }, 'TW') : null,
        ),
        favBtn(m.name),
        multiBtn(m.name),
      ),
    );
  }
  if (!rows.length) rows.push(h('li', { class: 'empty' }, '該当する参加者はいません'));
  $('#member-list').replaceChildren(...rows);
}

function fillGroupFilter() {
  const sel = $('#group-filter');
  const cur = sel.value;
  const counts = new Map();
  let none = 0;
  for (const m of state.data.members) {
    if (m.group) counts.set(m.group, (counts.get(m.group) || 0) + 1);
    else none++;
  }
  const opts = [
    h('option', { value: '' }, `すべて（${state.data.members.length}）`),
    h('option', { value: '__fav' }, `☆ のみ（${state.fav.size}）`),
    ...[...counts].sort((a, b) => b[1] - a[1]).map(([g, n]) => h('option', { value: g }, `${g}（${n}）`)),
  ];
  if (none) opts.push(h('option', { value: '__none' }, `所属なし・不明（${none}）`));
  sel.replaceChildren(...opts);
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
}

// ---------- 通知タブ ----------
function renderNotify() {
  const favs = [...state.fav];
  $('#c-fav').textContent = favs.length;
  $('#c-fav2').textContent = favs.length;
  $('#fav-chips').replaceChildren(
    ...(favs.length
      ? favs.map((n) => h('button', { type: 'button', class: 'chip', onclick: () => toggleFav(n), 'aria-label': `${n} を外す` }, n, ' ×'))
      : [h('span', { class: 'hint' }, 'まだありません')]),
  );
  $('#notify-json').value = JSON.stringify(
    { all: state.notifyAll, includeUnmatched: state.notifyOther, members: favs },
    null,
    2,
  );
  updateNotifyStatus();
}

function updateNotifyStatus() {
  const el = $('#notify-status');
  const btn = $('#notify-perm');
  if (!('Notification' in window)) {
    el.textContent = 'このブラウザは通知に対応していません（画面内のお知らせだけ出します）。';
    btn.hidden = true;
    return;
  }
  const p = Notification.permission;
  el.textContent =
    p === 'granted' ? '通知: 許可されています'
      : p === 'denied' ? '通知: ブロックされています（ブラウザの設定から許可してください）'
        : '通知: まだ許可されていません';
  btn.hidden = p !== 'default';
}

async function showNotification(item) {
  const title = `${item.member} が配信開始`;
  showToast(`🔴 ${title}: ${item.title}`, item.url);
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const opts = { body: item.title, icon: item.icon || undefined, tag: item.id, data: { url: item.url } };
  try {
    const reg = await navigator.serviceWorker?.ready;
    if (reg) return reg.showNotification(title, opts);
  } catch { /* 下へ */ }
  try {
    const n = new Notification(title, opts);
    n.onclick = () => window.open(item.url, '_blank');
  } catch { /* Android Chrome などは Service Worker 経由のみ */ }
}

let toastTimer;
function showToast(text, url) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  t.onclick = () => { if (url) window.open(url, '_blank'); t.hidden = true; };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 10000);
}

function checkNewLives(d) {
  const allLive = [...d.live, ...d.otherLive];
  if (state.prevLiveIds) {
    for (const item of allLive) {
      if (state.prevLiveIds.has(item.id)) continue;
      if (!item.matched && !state.notifyOther) continue;
      if (state.notifyAll || state.fav.has(item.member)) showNotification(item);
    }
  }
  state.prevLiveIds = new Set(allLive.map((i) => i.id));
}

// ---------- 全体 ----------
function render() {
  const d = state.data;
  if (!d) return;
  if (d.siteTitle) {
    $('#site-title').textContent = d.siteTitle;
    document.title = d.siteTitle;
  }
  $('#period').textContent = `${fmtDate.format(new Date(d.eventStart))} 〜 ${fmtDate.format(new Date(new Date(d.eventEnd) - 1))}`;
  updatedText();
  $('#s-live').textContent = d.live.length;
  $('#s-upcoming').textContent = d.upcoming.length;
  $('#s-members').textContent = d.members.length;
  $('#c-other-live').textContent = d.otherLive.length;
  $('#c-other-upcoming').textContent = d.otherUpcoming.length;

  fillCards($('#live-list'), d.live, '今ライブ中の VCR STORY 配信はありません');
  fillCards($('#other-live-list'), d.otherLive, 'ありません');
  fillCards($('#upcoming-list'), d.upcoming, '配信予定の枠はありません');
  fillCards($('#other-upcoming-list'), d.otherUpcoming, 'ありません');

  state.itemsById = new Map([...d.live, ...d.otherLive, ...d.upcoming, ...d.otherUpcoming].map((i) => [i.id, i]));
  fillGroupFilter();
  memberRows();
  renderNotify();
  updateMultiBar();

  if (d.source) {
    $('#source').replaceChildren('参加者データ: ', h('a', { href: d.source.url, target: '_blank', rel: 'noopener' }, d.source.name),
      `（${fmtTime.format(new Date(d.source.syncedAt))} 同期）`);
  }

  const errs = d.errors || [];
  $('#errors').hidden = !errs.length;
  $('#error-list').replaceChildren(...errs.map((e) => h('li', {}, e)));
}

// データの取得 (YouTube と同じ考え方)
// - 画面を新しくするのは: 初回 / ページ内のタブ切り替え / ブラウザのタブに戻った時 / ↻ ボタン / お知らせボタン
// - それ以外 (1分ごとの裏の確認) は画面を変えず、通知と「新しい情報があります」の表示だけ
// - データが変わっていなければ、どの場合も作り直さない
let loading = null;
async function load({ apply = false, manual = false } = {}) {
  if (loading) return loading; // 同時に何度も取りに行かない
  loading = (async () => {
    let d;
    try {
      d = await loadData();
    } catch (e) {
      console.error(e);
      if (!state.data) $('#updated').textContent = 'データを読み込めませんでした';
      else if (manual) showToast('最新のデータを確認できませんでした（表示中の情報はそのままです）');
      return;
    }
    const latest = state.pending || state.data;
    if (!latest || latest.updatedAt !== d.updatedAt) checkNewLives(d);

    const changed = !state.data || state.data.updatedAt !== d.updatedAt;
    if (!state.data || (apply && changed)) {
      state.data = d;
      state.pending = null;
      $('#update-banner').hidden = true;
      render();
    } else if (changed) {
      state.pending = d;
      $('#update-banner').hidden = false;
    } else if (manual) {
      updatedText();
      showToast('すでに最新の情報です（データは約10分ごとに更新されます）');
    }
  })();
  try {
    await loading;
  } finally {
    loading = null;
  }
}

function applyPending() {
  if (!state.pending) return;
  state.data = state.pending;
  state.pending = null;
  $('#update-banner').hidden = true;
  render();
}

// ---------- 初期化 ----------
for (const btn of document.querySelectorAll('.tabs button')) {
  btn.addEventListener('click', () => {
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
    for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== `tab-${btn.dataset.tab}`;
    // タブを切り替えた時に新しい情報を反映する
    if (state.pending) applyPending();
    else load({ apply: true });
  });
}
for (const btn of document.querySelectorAll('#sort button')) {
  btn.addEventListener('click', () => {
    state.sort = btn.dataset.sort;
    for (const b of document.querySelectorAll('#sort button')) b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
    memberRows();
  });
}

$('#reload').addEventListener('click', () => (state.pending ? applyPending() : load({ apply: true, manual: true })));
$('#update-banner').addEventListener('click', applyPending);
$('#member-search').addEventListener('input', memberRows);
$('#group-filter').addEventListener('change', memberRows);
$('#watch-top').addEventListener('click', () => {
  const names = [...new Set((state.data?.live || []).slice().sort((a, b) => (b.viewers ?? 0) - (a.viewers ?? 0)).map((i) => i.member))]
    .slice(0, maxMulti());
  if (!names.length) return showToast('今ライブ中の配信がありません');
  location.href = multiUrl(names);
});
$('#multi-clear').addEventListener('click', () => {
  state.multi.clear();
  store.setSet(LS.multi, state.multi);
  syncButtons();
  updateMultiBar();
});
$('#notify-other').checked = state.notifyOther;
$('#notify-other').addEventListener('change', (e) => {
  state.notifyOther = e.target.checked;
  localStorage.setItem(LS.other, state.notifyOther ? '1' : '0');
  renderNotify();
});
$('#notify-all').checked = state.notifyAll;
$('#notify-all').addEventListener('change', (e) => {
  state.notifyAll = e.target.checked;
  localStorage.setItem(LS.all, state.notifyAll ? '1' : '0');
  renderNotify();
});
$('#notify-perm').addEventListener('click', async () => {
  await Notification.requestPermission();
  updateNotifyStatus();
});
$('#copy-json').addEventListener('click', async () => {
  const text = $('#notify-json').value;
  try {
    await navigator.clipboard.writeText(text);
    showToast('コピーしました。GitHub の Secrets の NOTIFY_CONFIG に貼り付けてください');
  } catch {
    $('#notify-json').select();
    showToast('自動でコピーできませんでした。枠の中を長押ししてコピーしてください');
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
updateNotifyStatus();
load();
setInterval(load, REFRESH_MS);
// ブラウザのタブ・アプリに戻ってきた時に新しい情報を反映する
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (state.pending) applyPending();
  else load({ apply: true });
});
// 経過時間の文字だけを1分ごとに更新
setInterval(updateTimes, 60 * 1000);

// ---------- 引っ張って更新 (スマホ) ----------
// 画面の一番上で下に引っ張って離すと、↻ ボタンと同じ更新をする
(() => {
  const THRESHOLD = 70; // これ以上引っ張ったら更新
  const ind = h('div', { class: 'ptr', 'aria-hidden': 'true' }, '↓ 引っ張って更新');
  document.body.append(ind);
  let startY = null;
  let dist = 0;
  let busy = false;

  const setPull = (d) => {
    dist = d;
    ind.style.transform = `translate(-50%, ${Math.min(d, 110) - 50}px)`;
    ind.style.opacity = String(Math.min(1, d / THRESHOLD));
    ind.textContent = d >= THRESHOLD ? '↑ 離すと更新' : '↓ 引っ張って更新';
  };
  const reset = () => {
    startY = null;
    ind.classList.remove('dragging');
    ind.style.transform = '';
    ind.style.opacity = '';
  };

  window.addEventListener('touchstart', (e) => {
    if (busy || window.scrollY > 0 || e.touches.length !== 1) return;
    startY = e.touches[0].clientY;
    dist = 0;
    ind.classList.add('dragging');
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (startY == null) return;
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0 || window.scrollY > 0) { setPull(0); return; }
    setPull(dy * 0.5); // 指の動きの半分だけ動かして重さを出す
  }, { passive: true });

  window.addEventListener('touchend', async () => {
    if (startY == null) return;
    const go = dist >= THRESHOLD;
    reset();
    if (!go) return;
    busy = true;
    ind.textContent = '更新中…';
    ind.classList.add('loading');
    try {
      await (state.pending ? applyPending() : load({ apply: true, manual: true }));
    } finally {
      ind.classList.remove('loading');
      busy = false;
    }
  });
  window.addEventListener('touchcancel', reset);
})();
