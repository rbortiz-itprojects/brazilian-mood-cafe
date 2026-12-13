// ============================================================
// Square helpers: talk to the Square Catalog API and turn Square
// items into rows for the app's `menu_items` table.
// Used by api/square-sync.js (runs on Vercel, never in the browser).
// ============================================================

const SQUARE_HOSTS = {
  production: 'https://connect.squareup.com',
  sandbox: 'https://connect.squareupsandbox.com',
};

export function squareConfig(env = process.env) {
  const sandbox = String(env.SQUARE_ENVIRONMENT || 'production').toLowerCase() === 'sandbox';
  return {
    token: env.SQUARE_ACCESS_TOKEN,
    locationId: env.SQUARE_LOCATION_ID,
    base: sandbox ? SQUARE_HOSTS.sandbox : SQUARE_HOSTS.production,
    version: env.SQUARE_VERSION || '2024-10-17',
  };
}

export function createSquareClient(cfg, fetchImpl = fetch) {
  async function call(path, { method = 'GET', body } = {}) {
    const res = await fetchImpl(cfg.base + path, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Square-Version': cfg.version,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = (json.errors || []).map(e => e.detail || e.code).join('; ') || res.statusText;
      throw new Error(`Square ${res.status}: ${detail}`);
    }
    return json;
  }

  // All catalogue categories (used to let the admin tick the café ones)
  async function listCategories() {
    const out = [];
    let cursor;
    do {
      const q = '/v2/catalog/list?types=CATEGORY' + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      const json = await call(q);
      for (const o of json.objects || []) {
        if (o.is_deleted) continue;
        out.push({ id: o.id, name: o.category_data?.name || '(unnamed)' });
      }
      cursor = json.cursor;
    } while (cursor);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // All items in the given categories
  async function searchItems(categoryIds) {
    const out = [];
    let cursor;
    do {
      const json = await call('/v2/catalog/search-catalog-items', {
        method: 'POST',
        body: { category_ids: categoryIds, limit: 100, ...(cursor ? { cursor } : {}) },
      });
      out.push(...(json.items || []));
      cursor = json.cursor;
    } while (cursor);
    return out;
  }

  // image id -> public image URL
  async function fetchImageUrls(imageIds) {
    const map = {};
    const ids = [...new Set(imageIds)];
    for (let i = 0; i < ids.length; i += 100) {
      const json = await call('/v2/catalog/batch-retrieve', {
        method: 'POST',
        body: { object_ids: ids.slice(i, i + 100) },
      });
      for (const o of json.objects || []) {
        if (o.image_data?.url) map[o.id] = o.image_data.url;
      }
    }
    return map;
  }

  return { call, listCategories, searchItems, fetchImageUrls };
}

// Is this catalogue object switched on at our location?
export function isAvailableAt(obj, locationId) {
  if (!obj || obj.is_deleted) return false;
  if (obj.item_data?.is_archived) return false;
  if (obj.present_at_all_locations === false) {
    return (obj.present_at_location_ids || []).includes(locationId);
  }
  return !(obj.absent_at_location_ids || []).includes(locationId);
}

// Square items -> one app menu row per variation (size, flavour, etc.)
export function mapItems(items, { locationId, selectedCategoryIds, imageUrls = {} }) {
  const rows = [];
  const skipped = [];
  for (const item of items) {
    const data = item.item_data || {};
    const cats = (data.categories || []).map(c => c.id);
    if (!cats.length && data.category_id) cats.push(data.category_id);
    const categoryId = selectedCategoryIds.find(id => cats.includes(id));
    if (!categoryId) continue; // not in a café category

    const variations = (data.variations || []).filter(v => !v.is_deleted);
    const itemAvailable = isAvailableAt(item, locationId);
    const imageId = (data.image_ids || [])[0];

    for (const v of variations) {
      const vd = v.item_variation_data || {};
      const amount = vd.price_money?.amount;
      if (amount === undefined || amount === null) {
        skipped.push(`${data.name} (${vd.name || 'variation'}): no fixed price`);
        continue;
      }
      rows.push({
        square_variation_id: v.id,
        square_item_id: item.id,
        square_category_id: categoryId,
        name: variations.length > 1 ? `${data.name} (${vd.name})` : (data.name || '(unnamed)'),
        description: data.description_plaintext || data.description || '',
        price_cents: Number(amount),
        image_url: imageId ? (imageUrls[imageId] || null) : null,
        available: itemAvailable && isAvailableAt(v, locationId),
      });
    }
  }
  return { rows, skipped };
}
