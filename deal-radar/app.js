'use strict';

/* All data comes from ./data/history.json. The browser never calls a paid API. */

// Deal rules: change these to tune the badges.
const RULES = {
  windowDays: 30,
  minHistoryDays: 7,   // fewer prior days than this: no verdict
  crazyPct: 20,        // % below the 30-day average, plus beating the next store
  goodPct: 7,
  trueLowPct: 5,
  staleDays: 3,
};
const FAV_KEY = 'dealRadar.favorites';
const DAY = 86400000;
const BADGES = {
  low: 'True Low',
  good: 'Good Drop',
  normal: 'Normal Price',
  fake: 'Inflated / Fake Sale',
};

const $ = (sel) => document.querySelector(sel);
const state = { data: null, items: [], filter: 'all', query: '', favorites: loadFavorites(), openId: null };

/* ---------- helpers ---------- */

/** Builds DOM nodes with textContent only, so scraped titles can never inject HTML. */
function el(tag, attrs = {}, ...children) {
  const svg = ['svg', 'path', 'line', 'circle', 'text'].includes(tag);
  const node = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) node.setAttribute(k, v);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
const money = (n) => (n == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: state.data?.currency || 'USD' }).format(n));
const shortDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayNumber = (iso) => Math.floor(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / DAY);
const storeById = (id) => state.data.stores.find((s) => s.id === id);

function loadFavorites() {
  try { return new Set(JSON.parse(localStorage.getItem(FAV_KEY)) || []); } catch { return new Set(); }
}
function saveFavorites() {
  try { localStorage.setItem(FAV_KEY, JSON.stringify([...state.favorites])); } catch { /* private mode */ }
}

/* ---------- analysis ---------- */

function analyze(product) {
  const history = product.history.filter((d) => Object.keys(d.offers).some(storeById));
  const item = { ...product, history, offers: [], best: null, badge: 'normal', crazy: false, atLow: false, note: 'No credible offers yet.' };
  const latest = history.at(-1);
  if (!latest) return item;

  item.offers = Object.entries(latest.offers)
    .filter(([id]) => storeById(id))
    .map(([storeId, o]) => ({ storeId, ...o }))
    .sort((a, b) => a.price - b.price);
  const best = item.offers[0];
  const next = item.offers[1];
  item.best = best;
  item.next = next;
  item.asOf = latest.date;

  const today = dayNumber(latest.date);
  const dayLow = (d) => d.low ?? Math.min(...Object.values(d.offers).map((o) => o.price));
  // Baselines exclude the latest day, so today's drop can't pull down its own average.
  const prior = history.slice(0, -1);
  const window = prior.filter((d) => today - dayNumber(d.date) <= RULES.windowDays).map(dayLow);
  item.avg30 = window.length ? window.reduce((a, b) => a + b, 0) / window.length : null;
  const priorLows = prior.map(dayLow);
  if (product.allTimeLow && product.allTimeLow.date < latest.date) priorLows.push(product.allTimeLow.price);
  const priorLow = priorLows.length ? Math.min(...priorLows) : null;
  item.allTimeLow = Math.min(...priorLows, dayLow(latest));
  item.pctBelow = item.avg30 ? ((item.avg30 - best.price) / item.avg30) * 100 : null;
  item.claimedPct = best.listPrice ? ((best.listPrice - best.price) / best.listPrice) * 100 : null;
  item.stale = dayNumber(state.data.generatedAt) - today > RULES.staleDays;

  if (item.stale) {
    item.note = `Last seen ${shortDate(latest.date)}. No verdict on old prices.`;
    return item;
  }
  if (window.length < RULES.minHistoryDays) {
    item.note = `Still building history (${window.length} of ${RULES.minHistoryDays} days).`;
    return item;
  }

  const pct = item.pctBelow;
  const claimsSale = best.saleTag || item.claimedPct >= 10;
  item.atLow = best.price <= priorLow && pct >= 1;
  item.crazy = pct >= RULES.crazyPct && !!next && best.price < next.price;

  if (claimsSale && pct < 3) {
    item.badge = 'fake';
    item.note = `Advertised as a sale, but ${pct <= 0 ? 'it is no cheaper than' : 'it is barely below'} the 30-day average.`;
  } else if (best.price <= priorLow * 1.01 && pct >= RULES.trueLowPct) {
    item.badge = 'low';
    item.note = 'At or within 1% of the lowest price tracked.';
  } else if (pct >= RULES.goodPct) {
    item.badge = 'good';
    item.note = 'A real drop, though it has been cheaper.';
  } else {
    item.note = 'Close to what it usually costs.';
  }

  // 0–100: depth of the real discount, bonus for a record low and for beating other stores.
  const gap = next ? ((next.price - best.price) / next.price) * 100 : 0;
  item.score = Math.round(Math.max(0, Math.min(100, pct * 3 + (item.atLow ? 10 : 0) + (pct > 0 ? Math.min(gap, 10) : 0))));
  return item;
}

/* ---------- list ---------- */

function renderPills() {
  const pills = [
    ['all', 'All'], ['crazy', 'Crazy Discounts'], ['atl', 'All-Time Lows'], ['fav', '★ Favorites'],
    ...state.data.stores.map((s) => [`store:${s.id}`, s.name]),
  ];
  $('#pills').replaceChildren(...pills.map(([id, label]) => {
    const b = el('button', { type: 'button', class: 'pill', 'data-filter': id, 'aria-pressed': String(state.filter === id) }, label);
    b.addEventListener('click', () => {
      state.filter = id;
      for (const other of $('#pills').children) other.setAttribute('aria-pressed', String(other === b));
      renderList();
    });
    return b;
  }));
}

function visibleItems() {
  const words = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  return state.items
    .filter((i) => {
      const haystack = `${i.name} ${i.model} ${i.gtin} ${i.upc} ${i.category}`.toLowerCase();
      if (!words.every((w) => haystack.includes(w))) return false;
      if (state.filter === 'crazy') return i.crazy;
      if (state.filter === 'atl') return i.atLow;
      if (state.filter === 'fav') return state.favorites.has(i.id);
      // A store filter means "this store currently has the best price".
      if (state.filter.startsWith('store:')) {
        const id = state.filter.slice(6);
        return i.best && !i.stale && i.offers.some((o) => o.storeId === id && o.price === i.best.price);
      }
      return true;
    })
    .sort((a, b) =>
      state.favorites.has(b.id) - state.favorites.has(a.id) ||
      b.crazy - a.crazy ||
      (b.score ?? -1) - (a.score ?? -1));
}

function badgesFor(i) {
  return el('span', { class: 'badges' },
    i.crazy && el('span', { class: 'badge hot' }, 'Crazy Discount'),
    el('span', { class: `badge ${i.badge}` }, BADGES[i.badge]));
}

function comparison(i) {
  if (i.pctBelow == null) return i.note;
  const p = Math.round(i.pctBelow);
  return p === 0 ? 'Same as 30-day average' : `${Math.abs(p)}% ${p > 0 ? 'below' : 'above'} 30-day average`;
}

function starButton(i, extra = '') {
  const on = state.favorites.has(i.id);
  const b = el('button', { type: 'button', class: `icon-btn ${extra}`, 'aria-pressed': String(on), 'aria-label': `Favorite ${i.name}` }, on ? '★' : '☆');
  b.classList.add('star-btn');
  b.addEventListener('click', () => {
    state.favorites.has(i.id) ? state.favorites.delete(i.id) : state.favorites.add(i.id);
    saveFavorites();
    renderList();
    document.querySelector(`[data-id="${CSS.escape(i.id)}"] .star`)?.focus();
  });
  return b;
}

function renderList() {
  const items = visibleItems();
  $('#list').replaceChildren(...items.map((i) => {
    const open = el('button', { type: 'button', class: 'card-open' },
      el('span', { class: 'card-name' }, i.name),
      el('span', { class: 'price-row' },
        el('span', { class: 'price' }, money(i.best?.price)),
        i.best && el('span', { class: 'muted' }, `at ${storeById(i.best.storeId).name}`)),
      badgesFor(i),
      el('span', { class: 'muted' }, comparison(i) + (i.score != null ? ` · Deal score ${i.score}` : '') + (i.stale ? ` · last seen ${shortDate(i.asOf)}` : '')));
    open.addEventListener('click', () => openDetail(i.id));
    return el('li', { class: `card${i.crazy ? ' crazy' : ''}`, 'data-id': i.id }, open, starButton(i, 'star'));
  }));
  $('#empty').hidden = items.length > 0;
  $('#empty').textContent = state.filter === 'fav' ? 'No favorites yet. Tap ☆ on a product.' : 'Nothing matches this filter right now.';
}

/* ---------- detail ---------- */

function outboundUrl(item, offer) {
  const store = storeById(offer.storeId);
  try {
    const u = new URL(offer.url);
    if (u.protocol === 'https:' && (u.hostname === store.domain || u.hostname.endsWith(`.${store.domain}`))) {
      return { href: u.href, label: 'View' };
    }
  } catch { /* no direct link: fall back to the store's search page */ }
  return { href: store.searchUrl.replace('{q}', encodeURIComponent(item.model || item.name)), label: 'Search' };
}

function chart(item) {
  const points = item.history.map((d) => ({ date: d.date, day: dayNumber(d.date), price: d.low ?? Math.min(...Object.values(d.offers).map((o) => o.price)) }));
  if (points.length < 2) return el('p', { class: 'muted' }, 'The chart appears after two days of data.');
  const W = 360, H = 200, L = 8, R = 8, T = 22, B = 26;
  const prices = points.map((p) => p.price).concat(item.avg30 ?? []);
  const min = Math.min(...prices), max = Math.max(...prices), span = max - min || 1;
  const first = points[0].day, days = points.at(-1).day - first || 1;
  const x = (d) => L + ((d - first) / days) * (W - L - R);
  const y = (v) => T + (1 - (v - min) / span) * (H - T - B);
  const path = points.map((p, n) => `${n ? 'L' : 'M'}${x(p.day).toFixed(1)},${y(p.price).toFixed(1)}`).join('');
  const last = points.at(-1);

  const marker = el('circle', { class: 'dot', r: 5, cx: x(last.day), cy: y(last.price) });
  const readout = el('p', { class: 'muted', 'aria-live': 'polite' }, `Touch the chart to see a day. Latest: ${money(last.price)}. Dashed line: 30-day average.`);
  const svg = el('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Daily lowest price from ${shortDate(points[0].date)} to ${shortDate(last.date)}, between ${money(Math.min(...points.map((p) => p.price)))} and ${money(Math.max(...points.map((p) => p.price)))}` },
    item.avg30 && el('line', { class: 'avg', x1: L, x2: W - R, y1: y(item.avg30), y2: y(item.avg30) }),
    el('path', { class: 'line', d: path }),
    marker,
    el('text', { x: L, y: 14 }, `High ${money(max)}`),
    el('text', { x: W - R, y: 14, 'text-anchor': 'end' }, `Low ${money(min)}`),
    el('text', { x: L, y: H - 6 }, shortDate(points[0].date)),
    el('text', { x: W - R, y: H - 6, 'text-anchor': 'end' }, shortDate(last.date)));

  const scrub = (event) => {
    const box = svg.getBoundingClientRect();
    const day = first + (((event.clientX - box.left) / box.width) * W - L) / (W - L - R) * days;
    const p = points.reduce((a, b) => (Math.abs(b.day - day) < Math.abs(a.day - day) ? b : a));
    marker.setAttribute('cx', x(p.day));
    marker.setAttribute('cy', y(p.price));
    readout.textContent = `${shortDate(p.date)}: ${money(p.price)}`;
  };
  svg.addEventListener('pointerdown', scrub);
  svg.addEventListener('pointermove', scrub);
  return el('div', {}, svg, readout);
}

function openDetail(id) {
  const i = state.items.find((x) => x.id === id);
  if (!i) return;
  state.openId = id;
  $('#detail-title').textContent = i.name;
  const stat = (label, value) => el('div', {}, el('dt', {}, label), el('dd', {}, value));

  const rows = i.offers.map((o) => {
    const link = outboundUrl(i, o);
    return el('tr', { class: o.price === i.best.price ? 'best' : null },
      el('td', {}, storeById(o.storeId).name),
      el('td', {}, money(o.price)),
      el('td', {}, o.listPrice ? `was ${money(o.listPrice)}` : '—'),
      el('td', {}, el('a', { class: 'go', href: link.href, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `${link.label} at ${storeById(o.storeId).name}` }, `${link.label} ↗`)));
  });

  $('#detail-body').replaceChildren(
    el('p', { class: 'muted' }, `Model ${i.model || '—'}${i.gtin ? ` · GTIN ${i.gtin}` : ''}`),
    badgesFor(i),
    el('p', {}, i.note),
    el('dl', { class: 'stats' },
      stat('Current best', money(i.best?.price)),
      stat('30-day average', money(i.avg30)),
      stat('Tracked all-time low', money(i.best ? i.allTimeLow : null)),
      stat('Vs 30-day average', i.pctBelow == null ? '—' : comparison(i).replace(' 30-day average', '')),
      stat('Store claims', i.claimedPct ? `${Math.round(i.claimedPct)}% off` : 'No discount'),
      stat('Deal score', i.score == null ? '—' : `${i.score} / 100`)),
    chart(i),
    rows.length
      ? el('table', {},
          el('thead', {}, el('tr', {}, ...['Store', 'Price', 'List', ''].map((h) => el('th', {}, h)))),
          el('tbody', {}, ...rows))
      : el('p', { class: 'muted' }, 'No credible offers recorded.'),
    el('p', { class: 'muted' }, `Prices checked ${i.asOf ? shortDate(i.asOf) : '—'}; confirm at the store before buying.`));

  const dialog = $('#detail');
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}

/* ---------- boot ---------- */

async function load() {
  try {
    const res = await fetch('./data/history.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.data = data;
    state.items = data.products.map(analyze);
    const when = new Date(data.generatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    $('#updated').textContent = `Updated ${when}`;

    const notices = [];
    if (data.sample) notices.push('Sample data: these prices are made up. Real ones appear after your first workflow run.');
    if (!navigator.onLine) notices.push('You are offline. Showing saved prices.');
    else if (!data.sample && Date.now() - Date.parse(data.generatedAt) > 2 * DAY) notices.push('Prices are more than 2 days old. Check the GitHub Actions run.');
    $('#banner').textContent = notices.join(' ');
    $('#banner').hidden = !notices.length;

    renderPills();
    renderList();
    if (state.openId && $('#detail').open) openDetail(state.openId);
  } catch (err) {
    console.error(err);
    if (!state.data) {
      $('#updated').textContent = 'Not loaded';
      $('#empty').textContent = 'Could not load price data. Connect to the internet and reload.';
      $('#empty').hidden = false;
    }
  }
}

$('#search').addEventListener('input', (e) => {
  state.query = e.target.value;
  if (state.data) renderList();
});
$('#close').addEventListener('click', () => $('#detail').close());
$('#detail').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
window.addEventListener('online', load);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker not registered', err));
}
load();
