const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
const supabaseKey = (process.env.SUPABASE_KEY || '').trim();

function detectKeyKind(key) {
  if (!key) return 'none';
  if (key.startsWith('sb_secret_')) return 'sb_secret';
  if (key.startsWith('sb_publishable_')) return 'sb_publishable';
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      if (payload && payload.role) return `jwt:${payload.role}`;
    } catch (_) {}
  }
  return 'unknown';
}

let supabase = null;

if (supabaseUrl && supabaseKey && !supabaseUrl.includes('YOUR_')) {
  try {
    supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const kind = detectKeyKind(supabaseKey);
    if (kind === 'sb_publishable' || kind === 'jwt:anon') {
      console.warn(`[DB] ⚠️ SUPABASE_KEY is a ${kind} key — RLS policies will hide rows (e.g. public.users). Use sb_secret_... or service_role on the server.`);
    } else {
      console.log(`[DB] ✅ Supabase client initialised (${kind})`);
    }
  } catch (err) {
    console.warn('[DB] Supabase Client initialization warning:', err.message);
  }
} else {
  console.log('[DB] Running with local mock data fallback.');
}

module.exports = {
  supabase,
  hasSupabase: () => !!supabase,
};
