// Run with: node test/sync.test.mjs
import assert from 'node:assert/strict';
import { createSquareClient, mapItems, isAvailableAt } from '../lib/square.js';
import { runSync } from '../lib/sync.js';

const LOC = 'LOC1';
// ---- sample Square data ----
const sqCategories = [
  { id: 'CAT_CAFE', type: 'CATEGORY', category_data: { name: 'Salgados' } },
  { id: 'CAT_DRINK', type: 'CATEGORY', category_data: { name: 'Drinks' } },
  { id: 'CAT_GROC', type: 'CATEGORY', category_data: { name: 'Grocery' } },
];
const sqItems = [
  { id: 'I1', type: 'ITEM', present_at_all_locations: true,
    item_data: { name: 'Coxinha', description_plaintext: 'Chicken croquette', categories: [{ id: 'CAT_CAFE' }], image_ids: ['IMG1'],
      variations: [{ id: 'V1', item_variation_data: { name: 'Regular', price_money: { amount: 700, currency: 'AUD' } } }] } },
  { id: 'I2', type: 'ITEM', present_at_all_locations: true,
    item_data: { name: 'Guaraná', categories: [{ id: 'CAT_DRINK' }],
      variations: [
        { id: 'V2a', item_variation_data: { name: 'Can', price_money: { amount: 500, currency: 'AUD' } } },
        { id: 'V2b', item_variation_data: { name: 'Bottle', price_money: { amount: 650, currency: 'AUD' } } },
      ] } },
  { id: 'I3', type: 'ITEM', present_at_all_locations: false, present_at_location_ids: ['OTHER'],
    item_data: { name: 'Disabled at our location', categories: [{ id: 'CAT_CAFE' }],
      variations: [{ id: 'V3', item_variation_data: { name: 'Regular', price_money: { amount: 900, currency: 'AUD' } } }] } },
  { id: 'I4', type: 'ITEM', present_at_all_locations: true,
    item_data: { name: 'Open price item', categories: [{ id: 'CAT_CAFE' }],
      variations: [{ id: 'V4', item_variation_data: { name: 'Regular', pricing_type: 'VARIABLE_PRICING' } }] } },
];
const calls = [];
const fakeFetch = async (url, opts) => {
  const u = new URL(url); const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ path: u.pathname + u.search, body, auth: opts.headers.Authorization });
  const ok = (json) => ({ ok: true, status: 200, json: async () => json });
  if (u.pathname === '/v2/catalog/list') return ok({ objects: sqCategories });
  if (u.pathname === '/v2/catalog/search-catalog-items') {
    return body.cursor ? ok({ items: [sqItems[3]] }) : ok({ items: sqItems.slice(0, 3), cursor: 'next' }); // tests paging
  }
  if (u.pathname === '/v2/catalog/batch-retrieve') return ok({ objects: [{ id: 'IMG1', image_data: { url: 'https://img/coxinha.jpg' } }] });
  return { ok: false, status: 404, statusText: 'nope', json: async () => ({ errors: [{ detail: 'bad path' }] }) };
};

// ---- tiny in-memory stand-in for the Supabase client ----
function fakeDb(seed) {
  const t = JSON.parse(JSON.stringify(seed)); let n = 100;
  const from = (name) => {
    const st = { op: 'select', filters: [], payload: null, wantRows: false };
    const run = () => {
      let rows = t[name] || (t[name] = []);
      const match = r => st.filters.every(f => f(r));
      if (st.op === 'select') return { data: rows.filter(match), error: null };
      if (st.op === 'insert') { const add = st.payload.map(p => ({ id: 'n' + n++, ...p })); rows.push(...add); return { data: add, error: null }; }
      if (st.op === 'update') { rows.filter(match).forEach(r => Object.assign(r, st.payload)); return { data: null, error: null }; }
      if (st.op === 'upsert') { const i = rows.findIndex(r => r.key === st.payload.key); i >= 0 ? Object.assign(rows[i], st.payload) : rows.push(st.payload); return { data: null, error: null }; }
    };
    const b = {
      select() { if (st.op !== 'select') st.wantRows = true; return b; },
      insert(p) { st.op = 'insert'; st.payload = Array.isArray(p) ? p : [p]; return b; },
      update(p) { st.op = 'update'; st.payload = p; return b; },
      upsert(p) { st.op = 'upsert'; st.payload = p; return b; },
      eq(k, v) { st.filters.push(r => r[k] === v); return b; },
      in(k, vs) { st.filters.push(r => vs.includes(r[k])); return b; },
      not(k, op, v) { st.filters.push(r => op === 'is' ? r[k] !== v : true); return b; },
      maybeSingle() { const r = run(); return Promise.resolve({ data: r.data[0] || null, error: null }); },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    return b;
  };
  return { from, _t: t };
}

const square = createSquareClient({ token: 'tok', base: 'https://connect.squareup.com', version: 'X' }, fakeFetch);

// 1. availability rules
assert.equal(isAvailableAt(sqItems[0], LOC), true);
assert.equal(isAvailableAt(sqItems[2], LOC), false, 'disabled at location');
assert.equal(isAvailableAt({ ...sqItems[0], is_deleted: true }, LOC), false);
assert.equal(isAvailableAt({ ...sqItems[0], present_at_all_locations: true, absent_at_location_ids: [LOC] }, LOC), false);

// 2. mapping
const all = await square.searchItems(['CAT_CAFE', 'CAT_DRINK']);
assert.equal(all.length, 4, 'paging collects every page');
const { rows, skipped } = mapItems(all, { locationId: LOC, selectedCategoryIds: ['CAT_CAFE', 'CAT_DRINK'], imageUrls: { IMG1: 'https://img/coxinha.jpg' } });
assert.equal(rows.length, 4); // Coxinha, Guaraná x2, Disabled
assert.equal(skipped.length, 1);
assert.equal(rows.find(r => r.square_variation_id === 'V2a').name, 'Guaraná (Can)');
assert.equal(rows.find(r => r.square_variation_id === 'V1').image_url, 'https://img/coxinha.jpg');
assert.equal(rows.find(r => r.square_variation_id === 'V3').available, false);

// 3. full sync, first run: nothing selected -> friendly error
const db = fakeDb({
  app_settings: [],
  categories: [{ id: 'c-old', name: 'Salgados', sort_order: 1, active: true, square_category_id: null }],
  menu_items: [
    { id: 'seed1', name: 'Seed item (not from Square)', square_variation_id: null, notes: 'keep me' },
    { id: 'old', name: 'Removed from Square', square_variation_id: 'V_OLD', square_available: true, notes: 'my note', active: true },
    { id: 'm1', name: 'Coxinha OLD NAME', price_cents: 1, square_variation_id: 'V1', notes: 'Contains gluten', active: false, image_url: 'my-photo.jpg' },
  ],
});
await assert.rejects(runSync({ square, db, locationId: LOC }), /Choose which Square categories/);

// 4. full sync with categories chosen
db._t.app_settings.push({ key: 'square_category_ids', value: ['CAT_CAFE', 'CAT_DRINK'] });
const r = await runSync({ square, db, locationId: LOC });
const items = db._t.menu_items;
const m1 = items.find(i => i.id === 'm1');
assert.equal(m1.name, 'Coxinha'); assert.equal(m1.price_cents, 700);                       // Square wins
assert.equal(m1.notes, 'Contains gluten'); assert.equal(m1.active, false);                 // app-owned fields survive
assert.equal(m1.image_url, 'https://img/coxinha.jpg');                                     // Square photo used
assert.equal(items.find(i => i.id === 'old').square_available, false);                     // vanished -> hidden, kept
assert.equal(items.find(i => i.id === 'seed1').notes, 'keep me');                          // manual items untouched
assert.equal(items.find(i => i.square_variation_id === 'V3').square_available, false);     // disabled in Square
assert.equal(items.find(i => i.square_variation_id === 'V2b').price_cents, 650);
assert.equal(db._t.categories.filter(c => c.square_category_id).length, 2);                // 2 categories created
assert.equal(r.added, 3); assert.equal(r.updated, 1); assert.equal(r.hidden, 1); assert.equal(r.skipped.length, 1);

// 5. running again is idempotent
const r2 = await runSync({ square, db, locationId: LOC });
assert.equal(r2.added, 0); assert.equal(r2.updated, 4); assert.equal(items.length, 6);
assert.ok(calls.every(c => c.auth === 'Bearer tok'));
console.log('All Square sync tests passed ✔', JSON.stringify(r));
