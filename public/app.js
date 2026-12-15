'use strict';

const REFRESH_MS = 60 * 1000;
// このページの版 (index.html の app.js?v=…)。version.json の app と違えば新しい版が出ている
const APP_VERSION = new URL(document.currentScript.src).searchParams.get('v') || '';
const MAIN_VIEWS = ['live', 'fav', 'upcoming', 'members']; // 上のタブに出る画面
const VIEW_TITLES = { archive: 'アーカイブ', clips: '切り抜き（Twitch クリップ）', notify: '通知設定' };
const LS_ORG_DETAIL = 'vcr.orgDetail'; // 「組織の詳細を表示」 (この端末だけに保存)

const state = {
  events: { defaultEvent: '', events: [] },
  eventId: '',
  data: null, // 画面に表示中のデータ
  pending: null, // 取得済みだがまだ画面に反映していない新しいデータ
  feeds: null,
  itemsById: new Map(),
  orgOf: new Map(), // 名前 -> { org, orgInferred }
  prevLiveIds: null, // 前回取得時のライブ中ID (初回は null = 通知しない)
  fav: store.getSet(LS.fav),
  multi: store.getSet(LS.multi),
  notifyOther: localStorage.getItem(LS.other) === '1',
  notifyAll: localStorage.getItem(LS.all) === '1',
  sort: 'live',
  org: '', // 組織の絞り込み ('' = すべて)
  orgSub: '', // 組織の中の細かい分類の絞り込み ('' = すべて)
  orgDetail: localStorage.getItem(LS_ORG_DETAIL) === '1', // ネタバレになる組織の詳細 (ギャングのチーム名) を見せるか
  favOnly: false,
  view: 'live',
};

// ---------- ☆ / ＋ ----------
// 押した時は画面全体を作り直さず、ボタンの見た目と関係する小さな部分だけ変える
// ☆ が変わった後の共通の処理 (保存・ボタンの見た目・通知設定・ロック画面の通知の登録内容)
function saveFav() {
  store.setSet(LS.fav, state.fav);
  syncButtons();
  renderNotify();
  fillGroupFilter();
  schedulePushSync();
}

function toggleFav(name) {
  if (state.fav.has(name)) state.fav.delete(name);
  else state.fav.add(name);
  saveFav();
  if ($('#group-filter').value === '__fav') memberRows();
  if ($('#live-group').value === '__fav') renderLiveLists();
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
  btn.setAttribute('aria-label', on ? `${name} の☆を外す` : `${name} に☆を付ける`);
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
  $('#multi-go').href = multiUrl(names, state.eventId);
}

// ---------- 組織 ----------
function orgName(id) {
  return state.data?.orgs?.find((o) => o.id === id)?.name || '';
}

// 細かい分類 (店の種類・ギャングのチーム名) を見せてよいか。ネタバレの組織は「組織の詳細を表示」がオンの時だけ
function showSub(orgId) {
  const o = state.data?.orgs?.find((x) => x.id === orgId);
  return !o?.spoiler || state.orgDetail;
}
function subOf(name) {
  const o = state.orgOf.get(name);
  return o?.org && o.orgSub && showSub(o.org) ? o.orgSub : '';
}

function orgTag(name) {
  const o = state.orgOf.get(name);
  if (!o?.org) return null;
  const title = o.orgInferred ? '配信タイトルからの推測' : o.orgSource ? `出典: ${o.orgSource}` : '';
  const sub = subOf(name);
  return h('span', { class: `org-tag${o.orgInferred ? ' guess' : ''}`, title },
    orgName(o.org) + (sub ? `・${sub}` : '') + (o.orgInferred ? '?' : ''));
}

function passOrg(name) {
  if (!state.org) return true;
  const o = state.orgOf.get(name);
  if (state.org === '__none') return !o?.org;
  if (o?.org !== state.org) return false;
  return !state.orgSub || !showSub(state.org) || o.orgSub === state.orgSub;
}

function renderOrgChips() {
  const d = state.data;
  const orgs = d.orgs || [];
  const counts = new Map();
  const subCounts = new Map(); // 組織ID -> Map(分類 -> 人数)
  let none = 0;
  for (const m of d.members) {
    if (!m.org) { none++; continue; }
    counts.set(m.org, (counts.get(m.org) || 0) + 1);
    const sub = state.orgOf.get(m.name)?.orgSub;
    if (sub) {
      if (!subCounts.has(m.org)) subCounts.set(m.org, new Map());
      const sc = subCounts.get(m.org);
      sc.set(sub, (sc.get(sub) || 0) + 1);
    }
  }
  const chip = (id, label) =>
    h('button', {
      type: 'button', class: `chip${state.org === id ? ' on' : ''}`, 'aria-pressed': state.org === id ? 'true' : 'false',
      onclick: () => { state.org = state.org === id && id ? '' : id; state.orgSub = ''; renderLists(); },
    }, label);
  const subChip = (sub, label) =>
    h('button', {
      type: 'button', class: `chip${state.orgSub === sub ? ' on' : ''}`, 'aria-pressed': state.orgSub === sub ? 'true' : 'false',
      onclick: () => { state.orgSub = state.orgSub === sub && sub ? '' : sub; renderLists(); },
    }, label);
  // ネタバレの組織に細かい分類がある時だけ、表示の切り替えを出す
  const hasSpoiler = orgs.some((o) => o.spoiler && subCounts.has(o.id));
  const detailBtn = () => hasSpoiler
    ? h('button', {
        type: 'button', class: `chip detail${state.orgDetail ? ' on' : ''}`, 'aria-pressed': state.orgDetail ? 'true' : 'false',
        title: 'ギャングのチーム名など、ネタバレになる組織の詳細を表示します',
        onclick: () => {
          state.orgDetail = !state.orgDetail;
          localStorage.setItem(LS_ORG_DETAIL, state.orgDetail ? '1' : '0');
          renderLists();
        },
      }, state.orgDetail ? '組織の詳細を表示中' : '組織の詳細を表示')
    : null;
  const subs = state.org && showSub(state.org) ? [...(subCounts.get(state.org) || new Map())].sort((a, b) => b[1] - a[1]) : [];
  for (const box of document.querySelectorAll('[data-org-chips]')) {
    box.hidden = !orgs.length;
    box.replaceChildren(
      chip('', 'すべて'),
      ...orgs.map((o) => chip(o.id, `${o.name} ${counts.get(o.id) || 0}`)),
      chip('__none', `未判明 ${none}`),
      ...(hasSpoiler ? [detailBtn()] : []),
    );
    // 2段目: 選んだ組織の細かい分類
    let row = box.nextElementSibling?.classList.contains('org-sub') ? box.nextElementSibling : null;
    if (!row) {
      row = h('div', { class: 'org-chips org-sub' });
      box.after(row);
    }
    row.hidden = box.hidden || !subs.length;
    row.replaceChildren(...(subs.length ? [subChip('', 'すべて'), ...subs.map(([s, n]) => subChip(s, `${s} ${n}`))] : []));
  }
}

// ---------- カード ----------
function timeText(item) {
  const now = Date.now();
  const s = item.startAt ? new Date(item.startAt) : null;
  switch (item.status) {
    case 'live':
      return s ? `${fmtClock.format(s)} 開始（${duration(now - s)}経過）` : '';
    case 'upcoming': {
      if (!item.scheduledAt) return '';
      const t = new Date(item.scheduledAt);
      const diff = t - now;
      return `${fmtTime.format(t)}（${diff > 0 ? `あと${duration(diff)}` : '開始待ち'}）`;
    }
    case 'archive':
      return s ? `${fmtTime.format(s)}〜${item.endAt ? `（${duration(new Date(item.endAt) - s)}）` : ''}` : '';
    case 'clip':
      return s ? `${fmtTime.format(s)} ・ ${Math.round(item.duration || 0)}秒${item.creator ? ` ・ 作成 ${item.creator}` : ''}` : '';
    default:
      return s ? fmtTime.format(s) : '';
  }
}

const BADGE = { live: 'LIVE', upcoming: '予定', archive: 'アーカイブ', clip: 'クリップ', video: '動画' };

function card(item, { actions = true } = {}) {
  const platLabel = item.platform === 'youtube' ? 'YouTube' : 'Twitch';
  const views = item.viewers != null
    ? `${item.status === 'live' ? '👁' : '▶'} ${item.viewers.toLocaleString()}` : null;
  return h('article', { class: 'card' },
    h('a', { class: 'thumb', href: item.url, target: '_blank', rel: 'noopener' },
      item.thumbnail ? h('img', { src: item.thumbnail, alt: '', loading: 'lazy' }) : null,
      h('span', { class: `badge ${item.status}` }, BADGE[item.status] || ''),
      h('span', { class: `plat ${item.platform}` }, platLabel),
      item.discovered ? h('span', { class: 'new-member', title: '参加者一覧にまだ載っていない人の配信です（タイトルから見つけました）' }, '一覧に未登録') : null,
      views ? h('span', { class: 'viewers' }, views) : null,
    ),
    h('div', { class: 'body' },
      item.icon ? h('img', { class: 'icon', src: item.icon, alt: '', loading: 'lazy' }) : h('span', { class: 'icon' }),
      h('div', { class: 'info' },
        h('a', { class: 'title', href: item.url, target: '_blank', rel: 'noopener' }, item.title),
        h('div', { class: 'who' }, item.member, item.group ? h('span', { class: 'group' }, item.group) : null, orgTag(item.member)),
        h('div', { class: 'time', 'data-id': item.id }, timeText(item), item.game ? ` ・ ${item.game}` : ''),
        item.reason && item.status !== 'clip' ? h('div', { class: 'reason' }, `判定: ${item.reason}`) : null,
      ),
      actions ? h('div', { class: 'actions' }, favBtn(item.member), item.status === 'live' ? multiBtn(item.member) : null) : null,
    ),
  );
}

function fillCards(container, items, emptyText, opts) {
  container.replaceChildren(...(items.length ? items.map((i) => card(i, opts)) : [h('p', { class: 'empty' }, emptyText)]));
}

// ---------- 参加者の行 ----------
function memberRow(m, live, upcoming) {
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
  return h('li', { class: `member${l ? ' is-live' : ''}` },
    m.icon ? h('img', { class: 'icon', src: m.icon, alt: '', loading: 'lazy' }) : h('span', { class: 'icon initial' }, m.name.slice(0, 1)),
    h('div', { class: 'm-main' },
      h('div', { class: 'm-name' }, m.name),
      h('div', { class: 'm-sub' }, m.group ? h('span', { class: 'group' }, m.group) : null, orgTag(m.name), status),
    ),
    h('div', { class: 'm-links' },
      m.youtube ? h('a', { class: 'mini youtube', href: m.youtube, target: '_blank', rel: 'noopener', 'aria-label': 'YouTube' }, 'YT') : null,
      m.twitch ? h('a', { class: 'mini twitch', href: m.twitch, target: '_blank', rel: 'noopener', 'aria-label': 'Twitch' }, 'TW') : null,
    ),
    favBtn(m.name),
    multiBtn(m.name),
  );
}

function upcomingByMember(d) {
  const map = new Map();
  for (const i of [...d.upcoming, ...d.otherUpcoming]) if (!map.has(i.member)) map.set(i.member, i);
  return map;
}

function memberRows() {
  const d = state.data;
  const live = liveByMember(d);
  const upcoming = upcomingByMember(d);
  const q = $('#member-search').value.trim().toLowerCase();
  const g = $('#group-filter').value;
  let list = d.members.filter((m) => {
    if (!passOrg(m.name)) return false;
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
    rows.push(memberRow(m, live, upcoming));
  }
  if (!rows.length) rows.push(h('li', { class: 'empty' }, '該当する参加者はいません'));
  $('#member-list').replaceChildren(...rows);
}

// 事務所の絞り込み (参加者タブ・配信中タブ共通)
function fillGroupFilter() {
  const counts = new Map();
  let none = 0;
  for (const m of state.data.members) {
    if (m.group) counts.set(m.group, (counts.get(m.group) || 0) + 1);
    else none++;
  }
  for (const sel of [$('#group-filter'), $('#live-group')]) {
    const cur = sel.value;
    const opts = [
      h('option', { value: '' }, `事務所：すべて（${state.data.members.length}）`),
      h('option', { value: '__fav' }, `☆ のみ（${state.fav.size}）`),
      ...[...counts].sort((a, b) => b[1] - a[1]).map(([g, n]) => h('option', { value: g }, `${g}（${n}）`)),
    ];
    if (none) opts.push(h('option', { value: '__none' }, `所属なし・不明（${none}）`));
    sel.replaceChildren(...opts);
    sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
  }
}

// 配信中タブの検索・事務所の絞り込み
function passLive(i) {
  const q = $('#live-search').value.trim().toLowerCase();
  const g = $('#live-group').value;
  if (q && ![i.member, i.group, i.title, i.channelName].some((s) => (s || '').toLowerCase().includes(q))) return false;
  if (g === '__fav') return state.fav.has(i.member);
  if (g === '__none') return !i.group;
  if (g) return i.group === g;
  return true;
}

function renderLiveLists() {
  const d = state.data;
  const ok = (i) => passOrg(i.member) && passLive(i);
  fillCards($('#live-list'), d.live.filter(ok), '条件に合うライブ中の配信はありません');
  fillCards($('#other-live-list'), d.otherLive.filter(ok), 'ありません');
}

// ---------- ☆ 優先表示 ----------
function renderFav() {
  const d = state.data;
  const live = liveByMember(d);
  const upcoming = upcomingByMember(d);
  const isFav = (i) => state.fav.has(i.member);
  const favLive = [...d.live, ...d.otherLive].filter(isFav).sort((a, b) => (b.viewers ?? 0) - (a.viewers ?? 0));
  const favUp = [...d.upcoming, ...d.otherUpcoming].filter(isFav).sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
  const busy = new Set([...favLive, ...favUp].map((i) => i.member));
  const off = d.members.filter((m) => state.fav.has(m.name) && !busy.has(m.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'));

  $('#fav-empty').hidden = state.fav.size > 0;
  $('#c-fav-live').textContent = favLive.length;
  $('#c-fav-upcoming').textContent = favUp.length;
  $('#c-fav-off').textContent = off.length;
  fillCards($('#fav-live'), favLive, '☆ の人は今は配信していません');
  fillCards($('#fav-upcoming'), favUp, '☆ の人の予定はありません');
  $('#fav-off').replaceChildren(...(off.length ? off.map((m) => memberRow(m, live, upcoming)) : [h('li', { class: 'empty' }, 'ありません')]));
}

// ---------- 通知タブ ----------
function renderNotify() {
  const favs = [...state.fav];
  $('#c-fav').textContent = favs.length;
  $('#c-fav2').textContent = favs.length;
  $('#fav-chips').replaceChildren(
    ...(favs.length
      ? favs.map((n) => h('button', { type: 'button', class: 'chip on', onclick: () => toggleFav(n), 'aria-label': `${n} を外す` }, n, ' ×'))
      : [h('span', { class: 'hint' }, 'まだありません')]),
  );
  $('#notify-json').value = JSON.stringify({ all: state.notifyAll, includeUnmatched: state.notifyOther, members: favs }, null, 2);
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

// ---------- 新着動画 ----------
function renderFeed(id) {
  const sec = state.feeds?.sections?.find((s) => s.id === id);
  $('#view-title').textContent = sec?.title || '新着動画';
  $('#feed-desc').textContent = sec
    ? (sec.empty ? 'まだチャンネルが登録されていません（config/feeds.json に追加すると表示されます）。' : sec.description)
    : '読み込み中…';
  fillCards($('#feed-list'), sec?.items || [], sec ? '動画はありません' : '', { actions: false });
}

async function loadFeeds() {
  try {
    state.feeds = await noCache('data/feeds.json');
  } catch {
    state.feeds = { sections: [] };
  }
  $('#feed-menu').replaceChildren(
    ...(state.feeds.sections.length
      ? state.feeds.sections.map((s) => h('li', {}, h('button', { type: 'button', 'data-view': `feed:${s.id}`, onclick: () => setView(`feed:${s.id}`) }, s.title)))
      : [h('li', { class: 'hint' }, 'ありません')]),
  );
  if (state.view.startsWith('feed:')) renderFeed(state.view.slice(5));
}

// ---------- 画面の切り替え ----------
function setView(view) {
  state.view = view;
  const panelId = view.startsWith('feed:') ? 'view-feed' : `view-${view}`;
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b.dataset.view === view ? 'true' : 'false');
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== panelId;
  const title = $('#view-title');
  title.hidden = MAIN_VIEWS.includes(view);
  if (!view.startsWith('feed:')) title.textContent = VIEW_TITLES[view] || '';
  closeMenu();
  window.scrollTo({ top: 0 });
  // 切り替えた時に新しい情報を反映する (YouTube と同じ考え方)
  if (view.startsWith('feed:')) {
    renderFeed(view.slice(5));
    loadFeeds();
  } else if (state.pending) applyPending();
  else load({ apply: true });
}

function openMenu() {
  $('#drawer').hidden = false;
  $('#menu-open').setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => $('#drawer').classList.add('open'));
}
function closeMenu() {
  const dr = $('#drawer');
  if (dr.hidden) return;
  dr.classList.remove('open');
  $('#menu-open').setAttribute('aria-expanded', 'false');
  setTimeout(() => (dr.hidden = true), 200);
}

function renderEventMenu() {
  const evs = state.events.events;
  $('#event-menu').replaceChildren(
    ...(evs.length
      ? evs.map((e) => h('li', {},
        h('a', { href: `./?event=${encodeURIComponent(e.id)}`, class: e.id === state.eventId ? 'current' : '' },
          e.title, h('span', { class: 'ev-sub' }, ` ${fmtDate.format(new Date(e.start))}〜${e.active ? '' : '（終了）'}`))))
      : [h('li', { class: 'hint' }, 'ありません')]),
  );
}

// ---------- 全体の描画 ----------
// 右上の「更新 12/13(日) 20:54」 (表示中の情報を取得した時刻。中継役で最新を取った時はその時刻)
function updatedText() {
  if (!state.data) return;
  $('#updated').textContent = `更新 ${fmtTime.format(new Date(state.data.freshAt || state.data.updatedAt))}`;
}

// ---------- その場で最新を取る (中継役) ----------
// GitHub のデータに、中継役が取った最新の配信状況 (Twitch 全員・YouTube の配信中/予約枠の状態) を重ねる
// その場の最新タイトルからも所属組織を推測する (設定ファイルで決めた人はそのまま)
function guessOrgs(d, items) {
  const low = (s) => (s || '').normalize('NFKC').toLowerCase();
  const orgKw = (d.orgs || []).map((o) => [o.id, (o.keywords || []).map(low).filter(Boolean)]);
  const guess = new Map();
  for (const i of items) {
    const t = low(i.title);
    const hit = orgKw.find(([, kws]) => kws.some((k) => t.includes(k)));
    if (hit) guess.set(i.member, hit[0]);
  }
  if (!guess.size) return d.members;
  return d.members.map((m) => (guess.has(m.name) && (!m.org || m.orgInferred) ? { ...m, org: guess.get(m.name), orgInferred: true } : m));
}

function mergeLatest(d, latest) {
  const yt = latest.youtube || {};
  const live = [];
  const up = [];
  for (const i of [...d.live, ...d.otherLive]) {
    // Twitch は最新の物に入れ替える。ただし参加者一覧に未登録の人 (中継役は見ていない) はそのまま残す
    if (i.platform !== 'youtube' && !i.discovered) continue;
    const y = yt[i.videoId];
    if (!y) live.push(i);
    else if (y.status === 'live') live.push({ ...i, title: y.title || i.title, viewers: y.viewers ?? i.viewers });
  }
  for (const i of [...d.upcoming, ...d.otherUpcoming]) {
    const y = yt[i.videoId];
    if (y?.status === 'live') live.push({ ...i, status: 'live', startAt: y.startAt || i.startAt, viewers: y.viewers });
    else if (!y || y.status === 'upcoming') up.push(i);
  }
  const icons = new Map(d.members.map((m) => [m.name, m.icon]));
  for (const t of latest.twitch || []) live.push({ ...t, icon: t.icon || icons.get(t.member) || '' });
  const byStart = (a, b) => new Date(b.startAt || 0) - new Date(a.startAt || 0);
  const bySched = (a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0);
  return {
    ...d,
    members: guessOrgs(d, [...live, ...up]),
    freshAt: latest.at,
    live: live.filter((i) => i.matched).sort(byStart),
    otherLive: live.filter((i) => !i.matched).sort(byStart),
    upcoming: up.filter((i) => i.matched).sort(bySched),
    otherUpcoming: up.filter((i) => !i.matched).sort(bySched),
    errors: [...(d.errors || []).filter((e) => !String(e).startsWith('中継役:')), ...(latest.warnings || [])],
  };
}

async function fetchLatest() {
  if (!RELAY_URL || !state.data || !state.eventId) return false;
  try {
    const r = await fetch(`${RELAY_URL}/api/live?event=${encodeURIComponent(state.eventId)}`);
    if (!r.ok) throw new Error(r.status);
    const latest = await r.json();
    if (!latest.at) throw new Error('bad');
    state.data = mergeLatest(state.data, latest);
    render();
    checkNewLives(state.data);
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
}

// ---------- ロック画面の通知 (Web プッシュ・中継役) ----------
const LS_PUSH = 'vcr.push';
const pushSupported = () =>
  !!RELAY_URL && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function b64ToBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function relayPost(path, body) {
  const r = await fetch(`${RELAY_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

async function syncPushPrefs(sub) {
  await relayPost('/api/subscribe', {
    subscription: sub.toJSON(),
    members: [...state.fav],
    all: state.notifyAll,
    other: state.notifyOther,
  });
}

async function enablePush() {
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('通知が許可されませんでした');
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch(`${RELAY_URL}/api/vapid`)).json();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
  await syncPushPrefs(sub);
  localStorage.setItem(LS_PUSH, '1');
}

async function disablePush() {
  localStorage.removeItem(LS_PUSH);
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) {
    await relayPost('/api/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
  }
}

async function updatePushUI(msg) {
  const box = $('#push-box');
  const st = $('#push-status');
  const cb = $('#push-toggle');
  if (!RELAY_URL) {
    box.hidden = true;
    return;
  }
  if (!pushSupported()) {
    cb.disabled = true;
    st.textContent = 'このブラウザではプッシュ通知を使えません。iPhone はホーム画面に追加したアプリで開いてください。';
    return;
  }
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription().catch(() => null);
  cb.checked = !!sub && localStorage.getItem(LS_PUSH) === '1';
  st.textContent = msg || (cb.checked ? `オン（☆ ${state.fav.size}人${state.notifyAll ? '・全員' : ''}）` : 'オフ');
}

// ☆ や通知の設定を変えたら、少し待ってから中継役に伝える
let pushSyncTimer;
function schedulePushSync() {
  if (!pushSupported() || localStorage.getItem(LS_PUSH) !== '1') return;
  clearTimeout(pushSyncTimer);
  pushSyncTimer = setTimeout(async () => {
    try {
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (sub) await syncPushPrefs(sub);
      updatePushUI();
    } catch (e) {
      updatePushUI(`設定を送れませんでした: ${e.message}`);
    }
  }, 1500);
}

// 「○分経過」「あと○分」の文字だけを書き換える (画像などは触らない)
function updateTimes() {
  updatedText();
  for (const el of document.querySelectorAll('.time[data-id]')) {
    const item = state.itemsById.get(el.dataset.id);
    if (item) el.textContent = timeText(item) + (item.game ? ` ・ ${item.game}` : '');
  }
}

// 組織の絞り込みに関係する一覧だけ描き直す
function renderLists() {
  const d = state.data;
  const byOrg = (i) => passOrg(i.member);
  const favOnly = (i) => !state.favOnly || state.fav.has(i.member);
  renderOrgChips();
  renderLiveLists();
  fillCards($('#upcoming-list'), d.upcoming.filter(byOrg), '配信予定の枠はありません');
  fillCards($('#other-upcoming-list'), d.otherUpcoming.filter(byOrg), 'ありません');
  fillCards($('#archive-list'), (d.archives || []).filter(byOrg).filter(favOnly), 'アーカイブはありません');
  fillCards($('#clip-list'), (d.clips || []).filter(favOnly), 'クリップはありません');
  memberRows();
}

function render() {
  const d = state.data;
  if (!d) return;
  const ev = d.event || { title: d.siteTitle };
  $('#site-title').textContent = ev.title || 'VCR 配信一覧';
  document.title = `${ev.title || ''} 配信一覧`.trim();
  const endText = d.eventEnd ? fmtDate.format(new Date(new Date(d.eventEnd) - 1)) : '（終了日未定）';
  $('#period').textContent = `${ev.subtitle ? ev.subtitle + ' ・ ' : ''}${fmtDate.format(new Date(d.eventStart))} 〜 ${endText}`;
  updatedText();
  $('#s-live').textContent = d.live.length;
  $('#s-upcoming').textContent = d.upcoming.length;
  $('#s-members').textContent = d.members.length;
  $('#c-other-live').textContent = d.otherLive.length;
  $('#c-other-upcoming').textContent = d.otherUpcoming.length;

  state.orgOf = new Map(d.members.map((m) => [m.name, { org: m.org || '', orgInferred: !!m.orgInferred, orgSource: m.orgSource || '', orgSub: m.orgSub || '' }]));
  state.itemsById = new Map(
    [...d.live, ...d.otherLive, ...d.upcoming, ...d.otherUpcoming, ...(d.archives || []), ...(d.clips || [])].map((i) => [i.id, i]),
  );
  fillGroupFilter();
  renderLists();
  renderFav();
  renderNotify();
  updateMultiBar();

  const src = [];
  if (d.source) {
    src.push('参加者データ: ', h('a', { href: d.source.url, target: '_blank', rel: 'noopener' }, d.source.name),
      `（${fmtTime.format(new Date(d.source.syncedAt))} 同期）`);
  }
  const jobs = (d.jobSources || []).filter((s) => /^https:\/\//.test(s.url || ''));
  if (jobs.length) {
    if (src.length) src.push(h('br'));
    src.push('職業: ');
    jobs.forEach((s, i) => {
      if (i) src.push('・');
      src.push(h('a', { href: s.url, target: '_blank', rel: 'noopener' }, s.name), `（${fmtTime.format(new Date(s.syncedAt))} 取得）`);
    });
  }
  if (src.length) $('#source').replaceChildren(...src);
  const errs = d.errors || [];
  $('#errors').hidden = !errs.length;
  $('#error-list').replaceChildren(...errs.map((e) => h('li', {}, e)));
}

// ---------- 読み込み ----------
// - 画面を新しくするのは: 初回 / 画面の切り替え / ブラウザのタブに戻った時 / ↻ / 引っ張って更新 / お知らせボタン
// - それ以外 (1分ごとの裏の確認) は画面を変えず、通知と「新しい情報があります」の表示だけ
// - データが変わっていなければ、どの場合も作り直さない
// - 裏の確認は、まず小さな version.json (更新時刻だけ) を読み、変わっていた時だけ本体を読む (通信量を軽く)
// 新しい版のページに切り替える。URL を少し変えて、ブラウザに残った古いページを使わせない
function reloadToNewVersion(ver) {
  sessionStorage.setItem('vcr.reloadedFor', ver);
  const u = new URL(location.href);
  u.searchParams.set('v', ver);
  u.hash = '';
  location.replace(u.href);
}
// 新しい版が出ていたら: アプリに戻ってきた時は自動で切り替え、見ている最中はお知らせを出す
function checkAppVersion(ver, resume) {
  if (!ver || !APP_VERSION || ver === APP_VERSION) return false;
  // 同じ版で一度切り替えたのに古いままなら、何度も読み直さずお知らせだけにする
  if (resume && sessionStorage.getItem('vcr.reloadedFor') !== ver) {
    reloadToNewVersion(ver);
    return true;
  }
  const b = $('#app-update-banner');
  b.hidden = false;
  b.onclick = () => reloadToNewVersion(ver);
  return false;
}

let loading = null;
async function load({ apply = false, manual = false, resume = false } = {}) {
  if (loading) return loading; // 同時に何度も取りに行かない
  loading = (async () => {
    let d;
    try {
      if (state.data && !manual) {
        const v = await noCache('version.json').catch(() => null);
        if (checkAppVersion(v?.app, resume)) return;
        const latestAt = v?.events?.[state.eventId];
        const known = (state.pending || state.data).updatedAt;
        if (latestAt && latestAt === known) {
          if (apply && state.pending) applyPending();
          return;
        }
      }
      d = await loadData(state.eventId);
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

// 更新操作 (↻・引っ張る・タブのダブルタップ): GitHub の最新データ + 中継役でその場の最新
async function refreshNow() {
  if (state.view.startsWith('feed:')) return loadFeeds().then(() => showToast('新着動画を読み込み直しました'));
  if (!RELAY_URL) return state.pending ? applyPending() : load({ apply: true, manual: true });
  if (state.pending) applyPending();
  else await load({ apply: true });
  const ok = await fetchLatest();
  showToast(ok ? '最新の配信状況を取得しました' : '最新の取得に失敗しました（表示は数分前の情報です）');
}

// ---------- 初期化 ----------
for (const btn of document.querySelectorAll('[data-view]')) {
  btn.addEventListener('click', () => setView(btn.dataset.view));
}
// 上のタブをダブルタップ (ダブルクリック) すると、その場で最新を取る
for (const btn of document.querySelectorAll('.tabs button')) {
  let last = 0;
  btn.addEventListener('click', () => {
    const now = Date.now();
    if (now - last < 400) refreshNow();
    last = now;
  });
}
for (const btn of document.querySelectorAll('#sort button')) {
  btn.addEventListener('click', () => {
    state.sort = btn.dataset.sort;
    for (const b of document.querySelectorAll('#sort button')) b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
    memberRows();
  });
}
for (const cb of document.querySelectorAll('.fav-only')) {
  cb.addEventListener('change', (e) => {
    state.favOnly = e.target.checked;
    for (const c of document.querySelectorAll('.fav-only')) c.checked = state.favOnly;
    renderLists();
  });
}

$('#menu-open').addEventListener('click', openMenu);
$('#menu-close').addEventListener('click', closeMenu);
$('#drawer-backdrop').addEventListener('click', closeMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
$('#reload').addEventListener('click', refreshNow);
$('#update-banner').addEventListener('click', applyPending);
$('#member-search').addEventListener('input', memberRows);
$('#live-search').addEventListener('input', renderLiveLists);
$('#live-group').addEventListener('change', renderLiveLists);
$('#group-filter').addEventListener('change', memberRows);
$('#watch-top').addEventListener('click', () => {
  const names = [...new Set((state.data?.live || []).filter((i) => passOrg(i.member))
    .slice().sort((a, b) => (b.viewers ?? 0) - (a.viewers ?? 0)).map((i) => i.member))].slice(0, maxMulti());
  if (!names.length) return showToast('今ライブ中の配信がありません');
  location.href = multiUrl(names, state.eventId);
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
  schedulePushSync();
});
$('#notify-all').checked = state.notifyAll;
$('#notify-all').addEventListener('change', (e) => {
  state.notifyAll = e.target.checked;
  localStorage.setItem(LS.all, state.notifyAll ? '1' : '0');
  renderNotify();
  schedulePushSync();
});
$('#push-toggle').addEventListener('change', async (e) => {
  const on = e.target.checked;
  e.target.disabled = true;
  try {
    if (on) await enablePush();
    else await disablePush();
    await updatePushUI();
  } catch (err) {
    e.target.checked = !on;
    await updatePushUI(`切り替えられませんでした: ${err.message}`);
  } finally {
    e.target.disabled = false;
  }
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

// ---------- ☆ の引き継ぎ (URL の # の後ろに入れる。# 以降はサーバーに送られない) ----------
const HANDOFF_KEY = 'fav=';
function toBase64Url(text) {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromBase64Url(code) {
  const bin = atob(code.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
function handoffUrl() {
  return `${location.origin}${location.pathname}#${HANDOFF_KEY}${toBase64Url(JSON.stringify([...state.fav]))}`;
}
// 開いた URL に引き継ぎがあれば、確認してから ☆ を入れ替える
function importHandoff() {
  const hash = location.hash.slice(1);
  if (!hash.startsWith(HANDOFF_KEY)) return;
  history.replaceState(null, '', location.pathname + location.search); // 読んだら URL から消す
  applyHandoff(hash.slice(HANDOFF_KEY.length));
}
// 引き継ぎの中身 (fav= の後ろ) を確認して ☆ を入れ替える。入れ替えたら true
function applyHandoff(code) {
  let names;
  try {
    names = JSON.parse(fromBase64Url(code.trim()));
  } catch {
    names = null;
  }
  if (!Array.isArray(names) || names.length > 500 || !names.every((n) => typeof n === 'string' && n.length && n.length <= 100)) {
    showToast('引き継ぎURLを読み込めませんでした（URL が途中で切れていないか確認してください）');
    return false;
  }
  if (!confirm(`☆ を引き継ぎます。\n今の ☆ ${state.fav.size} 人 → 引き継ぎの ☆ ${names.length} 人 に入れ替えますか？`)) return false;
  state.fav = new Set(names);
  saveFav();
  if (state.data) renderLists(); // まとめて変わるので一覧も作り直す
  showToast(`☆ を ${names.length} 人 引き継ぎました`);
  return true;
}
window.addEventListener('hashchange', importHandoff);
// 通知設定の欄に貼った引き継ぎURL を読み込む (URL 全体でも fav= の後ろだけでもよい)
$('#handoff-apply').addEventListener('click', () => {
  const input = $('#handoff-input');
  const text = input.value.trim();
  const i = text.indexOf('#' + HANDOFF_KEY);
  const code = i >= 0 ? text.slice(i + 1 + HANDOFF_KEY.length) : text.replace(/^fav=/, '');
  if (!code) return showToast('引き継ぎURLを貼り付けてください');
  if (applyHandoff(code)) input.value = '';
});
$('#copy-handoff').addEventListener('click', async () => {
  if (!state.fav.size) return showToast('まだ ☆ がありません');
  const url = handoffUrl();
  try {
    await navigator.clipboard.writeText(url);
    showToast(`引き継ぎURLをコピーしました（☆ ${state.fav.size} 人）。スマホなどに送って開いてください`);
  } catch {
    window.prompt('この URL をコピーしてください', url);
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
updateNotifyStatus();
updatePushUI();

(async () => {
  state.events = await loadEvents();
  state.eventId = eventIdFrom(state.events);
  renderEventMenu();
  await load();
  importHandoff();
  load({ resume: true }); // 開いたページが古い版 (ブラウザに残った物) なら新しい版に切り替える
  loadFeeds();
})();

setInterval(() => load(), REFRESH_MS);
// ブラウザのタブ・アプリに戻ってきた時に新しい情報を反映する
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (state.view.startsWith('feed:')) loadFeeds();
  if (state.pending) applyPending();
  load({ apply: true, resume: true }); // 新しい版が出ていればここで切り替わる
});
// 経過時間の文字だけを1分ごとに更新
setInterval(updateTimes, 60 * 1000);

// ---------- 引っ張って更新 (スマホ) ----------
// 画面の一番上で下に引っ張って離すと、↻ ボタンと同じ更新をする
(() => {
  const THRESHOLD = 70;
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
    if (busy || !$('#drawer').hidden || window.scrollY > 0 || e.touches.length !== 1) return;
    startY = e.touches[0].clientY;
    dist = 0;
    ind.classList.add('dragging');
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (startY == null) return;
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0 || window.scrollY > 0) { setPull(0); return; }
    setPull(dy * 0.5);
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
      await refreshNow();
    } finally {
      ind.classList.remove('loading');
      busy = false;
    }
  });
  window.addEventListener('touchcancel', reset);
})();
