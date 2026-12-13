// ============================================================
// Pull the café menu from Square into Supabase.
//  - Square owns: name, description, price, category, photo, on/off
//  - The app owns: notes, sort order, and the "active" switch
// Items that disappear from Square are hidden, never deleted.
// ============================================================
import { mapItems } from './square.js';

export async function getSetting(db, key, fallback) {
  const { data } = await db.from('app_settings').select('value').eq('key', key).maybeSingle();
  return data ? data.value : fallback;
}
export async function setSetting(db, key, value) {
  const { error } = await db.from('app_settings')
    .upsert({ key, value, updated_at: new Date().toISOString() });
  if (error) throw new Error('Could not save setting: ' + error.message);
}

async function inBatches(list, size, fn) {
  for (let i = 0; i < list.length; i += size) {
    await Promise.all(list.slice(i, i + size).map(fn));
  }
}

export async function runSync({ square, db, locationId }) {
  const selected = await getSetting(db, 'square_category_ids', []);
  if (!Array.isArray(selected) || !selected.length) {
    throw new Error('Choose which Square categories are café items first.');
  }

  const squareCats = await square.listCategories();
  const catName = Object.fromEntries(squareCats.map(c => [c.id, c.name]));

  const items = await square.searchItems(selected);
  const imageIds = items.map(i => (i.item_data?.image_ids || [])[0]).filter(Boolean);
  const imageUrls = imageIds.length ? await square.fetchImageUrls(imageIds) : {};
  const { rows, skipped } = mapItems(items, { locationId, selectedCategoryIds: selected, imageUrls });

  // ---- categories ----
  const { data: existingCats, error: ce } = await db.from('categories')
    .select('id, square_category_id, sort_order').not('square_category_id', 'is', null);
  if (ce) throw new Error('Database error (categories): ' + ce.message);
  const catByTag = Object.fromEntries((existingCats || []).map(c => [c.square_category_id, c]));
  let nextOrder = Math.max(0, ...(existingCats || []).map(c => c.sort_order || 0)) + 1;

  const usedCats = [...new Set(rows.map(r => r.square_category_id))];
  const toCreate = [];
  for (const id of usedCats) {
    if (catByTag[id]) {
      await db.from('categories').update({ name: catName[id] || '(unnamed)' }).eq('id', catByTag[id].id);
    } else {
      toCreate.push({ square_category_id: id, name: catName[id] || '(unnamed)', sort_order: nextOrder++, active: true });
    }
  }
  if (toCreate.length) {
    const { data: created, error } = await db.from('categories').insert(toCreate).select('id, square_category_id');
    if (error) throw new Error('Database error (new categories): ' + error.message);
    for (const c of created) catByTag[c.square_category_id] = c;
  }

  // ---- items ----
  const { data: existingItems, error: ie } = await db.from('menu_items')
    .select('id, square_variation_id').not('square_variation_id', 'is', null);
  if (ie) throw new Error('Database error (items): ' + ie.message);
  const itemByVar = Object.fromEntries((existingItems || []).map(i => [i.square_variation_id, i]));

  const stats = { added: 0, updated: 0, hidden: 0, available: 0 };
  const inserts = [];
  const updates = [];
  rows.forEach((r, idx) => {
    const base = {
      square_item_id: r.square_item_id,
      category_id: catByTag[r.square_category_id].id,
      name: r.name,
      description: r.description,
      price_cents: r.price_cents,
      square_available: r.available,
      updated_at: new Date().toISOString(),
    };
    if (r.image_url) base.image_url = r.image_url; // keep our own photo if Square has none
    if (r.available) stats.available++;
    const existing = itemByVar[r.square_variation_id];
    if (existing) updates.push({ id: existing.id, patch: base });
    else inserts.push({ ...base, square_variation_id: r.square_variation_id, sort_order: idx + 1, active: true, notes: '' });
  });

  if (inserts.length) {
    const { error } = await db.from('menu_items').insert(inserts);
    if (error) throw new Error('Database error (adding items): ' + error.message);
    stats.added = inserts.length;
  }
  await inBatches(updates, 10, async u => {
    const { error } = await db.from('menu_items').update(u.patch).eq('id', u.id);
    if (error) throw new Error('Database error (updating items): ' + error.message);
  });
  stats.updated = updates.length;

  // Items that have vanished from Square (or left the café categories): hide, don't delete
  const seen = new Set(rows.map(r => r.square_variation_id));
  const gone = (existingItems || []).filter(i => !seen.has(i.square_variation_id)).map(i => i.id);
  if (gone.length) {
    const { error } = await db.from('menu_items').update({ square_available: false }).in('id', gone);
    if (error) throw new Error('Database error (hiding items): ' + error.message);
    stats.hidden = gone.length;
  }

  const result = { at: new Date().toISOString(), ...stats, total: rows.length, skipped };
  await setSetting(db, 'square_last_sync', result);
  return result;
}
