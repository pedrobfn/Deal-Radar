#!/usr/bin/env node
/**
 * Reads watchlist.json, asks Bright Data's SERP API for Google Shopping results,
 * keeps only new-condition offers from allowlisted retailers that match the exact
 * product, and merges today's observations into data/history.json.
 *
 * Env:  BRIGHT_DATA_API_KEY  (required)
 *       BRIGHT_DATA_ZONE     (SERP API zone name, default "serp_api1")
 * Flag: --dry-run            print accepted/rejected listings, write nothing
 *
 * Needs Node 18+ (built-in fetch). No npm dependencies.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WATCHLIST = path.join(ROOT, 'watchlist.json');
const HISTORY = path.join(ROOT, 'data', 'history.json');
const ENDPOINT = 'https://api.brightdata.com/request';
// Bright Data refuses a failed query that is repeated within 15 seconds.
const RETRY_WAIT_MS = Number(process.env.RETRY_WAIT_MS ?? 20000);

const USED_RE = /\b(refurb(ished)?|renewed|pre[\s-]?owned|used|open[\s-]?box|restored|reconditioned|scratch (and|&) dent|for parts)\b/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- matching and filtering ---------- */

const norm = (s) => String(s || '').toLowerCase().replace(/[\u2010-\u2015]/g, '-').replace(/\s+/g, ' ').trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-token match, so "1tb" never matches "11tb" and "AF101" never matches "AF1010". */
function hasTerm(title, term) {
  return new RegExp(`(^|[^a-z0-9])${escapeRe(norm(term))}($|[^a-z0-9])`).test(norm(title));
}

function matchesProduct(title, product) {
  const m = product.match || {};
  if ((m.noneOf || []).some((t) => hasTerm(title, t))) return false;
  const ids = [...(m.models || []), product.gtin, product.upc].filter(Boolean);
  if (ids.some((id) => hasTerm(title, id))) return true;
  const groups = m.allOf || [];
  // Every group needs at least one of its alternatives in the title.
  return groups.length > 0 && groups.every((g) => g.some((t) => hasTerm(title, t)));
}

/**
 * Exact seller-name match only. "Walmart - SomeSeller" is a third-party
 * marketplace listing and is deliberately NOT accepted.
 */
function findStore(shop, stores) {
  const s = norm(shop);
  return stores.find((st) => st.enabled !== false && st.sellerNames.some((n) => norm(n) === s)) || null;
}

/** Accepts "$1,299.99". Rejects "$45/mo", price ranges, and anything else. */
function parsePrice(raw) {
  const m = /^\s*\$\s?(\d{1,3}(,\d{3})*|\d+)(\.\d{1,2})?\s*$/.exec(String(raw ?? ''));
  return m ? Number((m[1] + (m[3] || '')).replace(/,/g, '')) : null;
}

/** Keep a listing link only if it really points at the retailer. */
function retailerUrl(link, store) {
  try {
    const u = new URL(link);
    const ok = u.protocol === 'https:' && (u.hostname === store.domain || u.hostname.endsWith(`.${store.domain}`));
    return ok ? u.href : null;
  } catch {
    return null;
  }
}

function evaluateListing(item, product, stores) {
  const title = item.title || '';
  const store = findStore(item.shop, stores);
  if (!store) return { reason: 'seller not on allowlist' };
  const flags = [title, item.tag, item.second_hand_condition, item.condition].filter(Boolean).join(' ');
  if (item.second_hand_condition || USED_RE.test(flags)) return { reason: 'used or refurbished' };
  if (!matchesProduct(title, product)) return { reason: 'title does not match product' };
  const price = parsePrice(item.price);
  if (price === null) return { reason: 'unreadable price' };
  if (product.minPrice && price < product.minPrice) return { reason: 'below minPrice (accessory or scam?)' };
  if (product.maxPrice && price > product.maxPrice) return { reason: 'above maxPrice' };
  const listPrice = parsePrice(item.old_price);
  const offer = { price, title: title.slice(0, 160) };
  if (listPrice && listPrice > price) offer.listPrice = listPrice;
  if (/sale|off|deal|drop/i.test(item.tag || '')) offer.saleTag = true;
  const url = retailerUrl(item.link, store);
  if (url) offer.url = url;
  return { storeId: store.id, offer };
}

/** Cheapest accepted offer per store. */
function pickOffers(listings, product, stores, log) {
  const offers = {};
  for (const item of listings) {
    const result = evaluateListing(item, product, stores);
    log?.(item, result);
    if (!result.offer) continue;
    if (!offers[result.storeId] || result.offer.price < offers[result.storeId].price) {
      offers[result.storeId] = result.offer;
    }
  }
  return offers;
}

/* ---------- Bright Data ---------- */

async function searchShopping(query, { key, zone, country, language, budget }, mode = { udm: '28' }) {
  const url = 'https://www.google.com/search?' + new URLSearchParams({
    q: query, ...mode, gl: country, hl: language, brd_json: '1',
  });
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (budget.left <= 0) throw new Error('request budget for this run is used up');
    budget.left--;
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ zone, url, format: 'raw' }),
        signal: AbortSignal.timeout(90_000),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        err.fatal = [400, 401, 403].includes(res.status); // bad key or zone: retrying will not help
        throw err;
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        // Bright Data sometimes answers with a plain-text explanation. Show all of it.
        throw new Error(`Bright Data said: ${text.slice(0, 300)} ${res.headers?.get('x-brd-error') || ''}`);
      }
      if (!Array.isArray(data.shopping)) {
        throw new Error(`no "shopping" array in response (keys: ${Object.keys(data).join(', ')})`);
      }
      return data;
    } catch (err) {
      lastError = err;
      if (err.fatal) break;
      if (attempt < 3) {
        console.log(`   attempt ${attempt} failed (${err.message}); retrying`);
        await sleep(RETRY_WAIT_MS);
      }
    }
  }
  throw lastError;
}

/** Dry-run diagnostics: did Google search what we asked, and are the results about it? */
function describeSearch(label, data, product) {
  const g = data.general || {};
  const related = data.shopping.filter((i) => matchesProduct(i.title || '', product)).length;
  console.log(`   [${label}] asked: "${product.query}" | searched: "${g.query ?? '?'}" | detected: "${g.detected_query ?? '-'}" | page: "${g.page_title ?? '?'}"`);
  console.log(`   [${label}] ${related} of ${data.shopping.length} titles match the product (any seller)`);
  return related;
}

/* ---------- history ---------- */

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error(`Cannot read ${path.basename(file)}: ${err.message}`);
  }
}

function mergeHistory(previous, watchlist, observed, now) {
  const today = now.toISOString().slice(0, 10);
  // The bundled sample prices are invented. Never average them with real ones.
  const old = previous.sample ? { products: [] } : previous;
  const cutoff = new Date(now.getTime() - (watchlist.settings.retentionDays || 400) * 86400000)
    .toISOString().slice(0, 10);

  const products = watchlist.products.map((p) => {
    const before = (old.products || []).find((x) => x.id === p.id);
    // If the identity of the product changed, its old prices belong to something else.
    const sameItem = before && before.model === p.model;
    const history = sameItem ? before.history.filter((d) => d.date >= cutoff) : [];
    let allTimeLow = sameItem ? before.allTimeLow || null : null;
    const offers = observed[p.id];

    if (offers && Object.keys(offers).length) {
      let day = history.find((d) => d.date === today);
      if (!day) history.push((day = { date: today, offers: {} }));
      for (const [storeId, offer] of Object.entries(offers)) {
        day.offers[storeId] = { ...offer, checkedAt: now.toISOString() };
        // "low" is the cheapest verified price seen at any run today.
        day.low = Math.min(day.low ?? Infinity, offer.price);
        if (!allTimeLow || offer.price < allTimeLow.price) {
          allTimeLow = { price: offer.price, date: today, store: storeId };
        }
      }
    }
    history.sort((a, b) => a.date.localeCompare(b.date));
    return {
      id: p.id, name: p.name, category: p.category, model: p.model,
      gtin: p.gtin || '', upc: p.upc || '', query: p.query, allTimeLow, history,
    };
  });

  return {
    schemaVersion: 1,
    sample: false,
    currency: 'USD',
    generatedAt: now.toISOString(),
    stores: watchlist.stores.filter((s) => s.enabled !== false)
      .map(({ id, name, domain, searchUrl }) => ({ id, name, domain, searchUrl })),
    products,
  };
}

/* ---------- main ---------- */

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const key = process.env.BRIGHT_DATA_API_KEY;
  if (!key) throw new Error('BRIGHT_DATA_API_KEY is not set');

  const watchlist = readJson(WATCHLIST);
  const previous = readJson(HISTORY, { products: [] });
  const settings = watchlist.settings || {};
  const stores = watchlist.stores;
  const options = {
    key,
    zone: process.env.BRIGHT_DATA_ZONE || 'serp_api1',
    country: settings.country || 'us',
    language: settings.language || 'en',
    budget: { left: settings.maxRequestsPerRun || 40 },
  };

  const observed = {};
  let succeeded = 0;
  let compared = false;
  for (const product of watchlist.products) {
    try {
      const data = await searchShopping(product.query, options);
      const listings = data.shopping;
      succeeded++;
      const log = dryRun
        ? (item, r) => console.log(`   ${r.offer ? 'KEEP' : 'skip'} | ${item.shop} | ${item.price} | ${item.title}${r.reason ? ` | ${r.reason}` : ''}`)
        : null;
      if (dryRun) {
        console.log(`\n== ${product.name}`);
        // Once per dry run, if results are off-topic, try Google's other shopping address (1 extra credit).
        if (!describeSearch('udm=28', data, product) && !compared) {
          compared = true;
          try {
            const other = await searchShopping(product.query, options, { tbm: 'shop' });
            describeSearch('tbm=shop', other, product);
            other.shopping.slice(0, 8).forEach((i) => console.log(`      ${i.shop} | ${i.price} | ${i.title}`));
          } catch (err) {
            console.log(`   [tbm=shop] failed: ${err.message}`);
          }
        }
      }
      observed[product.id] = pickOffers(listings, product, stores, log);
      console.log(`${product.id}: ${listings.length} listings, ${Object.keys(observed[product.id]).length} credible stores`);
    } catch (err) {
      console.error(`::warning::${product.id}: ${err.message}`);
      if (err.fatal) throw new Error('Bright Data rejected the request. Check the API key and zone name.');
    }
  }

  if (!succeeded) throw new Error('Every request failed; history.json left unchanged');
  const matched = Object.values(observed).filter((o) => Object.keys(o).length).length;
  if (!matched) {
    console.log('::warning::No credible offers matched; history.json left unchanged. Run with --dry-run to see why.');
    return;
  }
  if (dryRun) return console.log('\nDry run: nothing written.');

  const next = mergeHistory(previous, watchlist, observed, new Date());
  fs.mkdirSync(path.dirname(HISTORY), { recursive: true });
  fs.writeFileSync(HISTORY + '.tmp', JSON.stringify(next, null, 1) + '\n');
  fs.renameSync(HISTORY + '.tmp', HISTORY);
  console.log(`Saved ${matched}/${watchlist.products.length} products. Requests used: ${(settings.maxRequestsPerRun || 40) - options.budget.left}`);
}

module.exports = { main, matchesProduct, findStore, parsePrice, evaluateListing, pickOffers, mergeHistory };

if (require.main === module) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
