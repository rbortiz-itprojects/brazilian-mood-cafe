// ============================================================
// /api/square-sync  — Square menu sync
//
//  GET   (Vercel Cron, daily)       -> runs the sync
//  POST  { action: 'status' }       -> settings + Square category list   (admin)
//  POST  { action: 'save-categories', ids: [...] }                       (admin)
//  POST  { action: 'sync' }         -> runs the sync now                 (admin)
//
// "admin" = a logged-in Supabase user (the same login as admin.html).
//
// Vercel environment variables:
//   SQUARE_ACCESS_TOKEN, SQUARE_LOCATION_ID, SQUARE_ENVIRONMENT (production|sandbox)
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (service role = server only, never in the browser)
//   CRON_SECRET                                (any long random string)
// ============================================================
import { createClient } from '@supabase/supabase-js';
import { squareConfig, createSquareClient } from '../lib/square.js';
import { runSync, getSetting, setSetting } from '../lib/sync.js';

const MISSING = () => [
  'SQUARE_ACCESS_TOKEN', 'SQUARE_LOCATION_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY',
].filter(k => !process.env[k]);

async function isAdmin(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return false;
  try {
    const res = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: auth },
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

function isCron(req) {
  const secret = process.env.CRON_SECRET;
  return !!secret && req.headers.authorization === `Bearer ${secret}`;
}

export default async function handler(req, res) {
  const missing = MISSING();
  if (missing.length) {
    return res.status(500).json({ error: 'Missing Vercel environment variables: ' + missing.join(', ') });
  }

  const cron = req.method === 'GET' && isCron(req);
  if (!cron && !(req.method === 'POST' && await isAdmin(req))) {
    return res.status(401).json({ error: 'Not authorised. Log in on the admin page first.' });
  }

  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
  const cfg = squareConfig();
  const square = createSquareClient(cfg);
  const action = cron ? 'sync' : (req.body && req.body.action);

  try {
    if (action === 'status') {
      const [selected, last] = await Promise.all([
        getSetting(db, 'square_category_ids', []),
        getSetting(db, 'square_last_sync', null),
      ]);
      const categories = await square.listCategories();
      return res.status(200).json({ environment: cfg.base.includes('sandbox') ? 'sandbox' : 'production', selected, last, categories });
    }
    if (action === 'save-categories') {
      const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(x => typeof x === 'string') : [];
      await setSetting(db, 'square_category_ids', ids);
      return res.status(200).json({ ok: true });
    }
    if (action === 'sync') {
      const result = await runSync({ square, db, locationId: cfg.locationId });
      console.log('Square sync:', JSON.stringify(result));
      return res.status(200).json(result);
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('Square sync failed:', err);
    return res.status(502).json({ error: err.message });
  }
}
