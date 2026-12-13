'use strict';
// index.html と multi.html で共通に使う物

const LS = {
  fav: 'vcr.notifyMembers', // ☆ (通知する配信者)
  other: 'vcr.notifyOther',
  all: 'vcr.notifyAll',
  multi: 'vcr.multi', // まとめて見る配信者
};

const store = {
  getSet(key) {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) || '[]'));
    } catch {
      return new Set();
    }
  },
  setSet(key, set) {
    localStorage.setItem(key, JSON.stringify([...set]));
  },
};

const $ = (s) => document.querySelector(s);

// 要素を作る小さなヘルパー (テキストは textContent で入れるので安全)
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

async function loadData() {
  const r = await fetch(`data.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`data.json ${r.status}`);
  return r.json();
}

// 配信者ごとの今の配信 (判定済みを優先)
function liveByMember(d) {
  const map = new Map();
  for (const i of [...d.live, ...d.otherLive]) if (!map.has(i.member)) map.set(i.member, i);
  return map;
}

function maxMulti() {
  return window.matchMedia('(min-width: 900px)').matches ? 9 : 4;
}

function multiUrl(names) {
  return `multi.html?m=${names.map(encodeURIComponent).join(',')}`;
}

const fmtTime = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit',
});
const fmtDate = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short' });
const fmtClock = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' });

function duration(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  const hh = Math.floor(m / 60);
  return hh ? `${hh}時間${m % 60}分` : `${m}分`;
}
