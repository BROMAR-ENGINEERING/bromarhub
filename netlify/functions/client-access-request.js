// V1.00 — 11 Dec 2026 — netlify/functions/client-access-request.js
// Public endpoint for the client portal "Request access" form
// (clients/<slug>/compliance/index.html). Saves the request to
// client_access_requests (status 'pending') and emails Bromar admin.
// Approval is done separately with client-user-admin.js (approve_request).
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_KEY),
//      RESEND_API_KEY, RESEND_FROM, ACCESS_REQUEST_TO (optional, defaults to ashleys@bromar.com.au),
//      TEST_TO (optional — sends all mail there instead)

const { createClient } = require('@supabase/supabase-js');

const SB_URL = process.env.SUPABASE_URL || 'https://iwtvlpfprxqwveqadlwl.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;
const RESEND_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM = process.env.RESEND_FROM || 'Bromar Hub <noreply@bromar.com.au>';
const NOTIFY_TO = process.env.TEST_TO || process.env.ACCESS_REQUEST_TO || 'ashleys@bromar.com.au';

const ALLOWED_ORIGINS = ['https://bromarhub.netlify.app', 'https://bromar-engineering.github.io'];
const VALID_SECTIONS = ['emergency_lighting', 'rcd_testing', 'test_tagging'];
const VALID_CLIENTS = { tyrecycle: 'Tyrecycle Somerton' };
const MAX_PER_HOUR = 5; // per IP

const sb = createClient(SB_URL, SB_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

function headers(event) {
  const origin = event?.headers?.origin || '';
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
}
const reply = (h, statusCode, body) => ({ statusCode, headers: h, body: JSON.stringify(body) });
const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

exports.handler = async (event) => {
  const h = headers(event);
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: h };
  if (event.httpMethod !== 'POST') return reply(h, 405, { error: 'Method not allowed' });

  let p;
  try { p = JSON.parse(event.body || '{}'); } catch { return reply(h, 400, { error: 'Invalid request.' }); }

  // Honeypot: real users never fill the hidden "website" field. Pretend success.
  if (clean(p.website, 200)) return reply(h, 200, { ok: true });

  const row = {
    client_slug: clean(p.client_slug, 40).toLowerCase(),
    full_name: clean(p.full_name, 120),
    position: clean(p.position, 120) || null,
    company: clean(p.company, 120),
    phone: clean(p.phone, 40) || null,
    email: clean(p.email, 200).toLowerCase(),
    reason: clean(p.reason, 1000) || null,
    sections: Array.isArray(p.sections) ? [...new Set(p.sections.filter(s => VALID_SECTIONS.includes(s)))] : [],
    source_ip: clean(event.headers['x-nf-client-connection-ip'] || event.headers['client-ip'] || '', 64) || null,
    user_agent: clean(event.headers['user-agent'], 300) || null,
  };

  if (!VALID_CLIENTS[row.client_slug]) return reply(h, 400, { error: 'Unknown client portal.' });
  if (!row.full_name || !row.company) return reply(h, 400, { error: 'Enter your full name and company.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) return reply(h, 400, { error: 'Enter a valid work email address.' });
  if (!row.sections.length) return reply(h, 400, { error: 'Select at least one type of record.' });
  if (!SB_KEY) { console.error('Supabase service key not set'); return reply(h, 500, { error: 'The request didn\'t send. Email ashleys@bromar.com.au.' }); }

  // Rate limit by IP
  if (row.source_ip) {
    const since = new Date(Date.now() - 3600e3).toISOString();
    const { count } = await sb.from('client_access_requests').select('id', { count: 'exact', head: true })
      .eq('source_ip', row.source_ip).gte('created_at', since);
    if ((count || 0) >= MAX_PER_HOUR) return reply(h, 429, { error: 'Too many requests from this connection. Try again in an hour.' });
  }

  // One open request per email per portal: refresh it instead of duplicating
  const { data: open } = await sb.from('client_access_requests').select('id')
    .eq('client_slug', row.client_slug).eq('email', row.email).eq('status', 'pending').limit(1);
  const q = open && open.length
    ? sb.from('client_access_requests').update(row).eq('id', open[0].id)
    : sb.from('client_access_requests').insert([row]);
  const { error } = await q;
  if (error) { console.error('Insert failed:', error); return reply(h, 500, { error: 'The request didn\'t send. Try again, or email ashleys@bromar.com.au.' }); }

  // Email Bromar admin. A failed email does not fail the request — it is already saved.
  if (RESEND_KEY) {
    const site = VALID_CLIENTS[row.client_slug];
    const lines = [
      ['Name', row.full_name], ['Position', row.position || '-'], ['Company', row.company],
      ['Email', row.email], ['Phone', row.phone || '-'], ['Records', row.sections.join(', ')], ['Reason', row.reason || '-'],
    ];
    const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:20px">
      <div style="background:#ea580c;padding:16px 24px;border-radius:8px 8px 0 0"><h1 style="color:#fff;margin:0;font-size:18px">Client portal access request</h1></div>
      <div style="background:#fff;border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 8px 8px">
        <p>A new access request has been made for the <strong>${esc(site)}</strong> client portal.</p>
        <table style="border-collapse:collapse;width:100%;font-size:14px">${lines.map(([k, v]) =>
          `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee;color:#555;width:110px">${esc(k)}</td><td style="padding:6px 8px;border-bottom:1px solid #eee">${esc(v)}</td></tr>`).join('')}</table>
        <p style="margin-top:16px">Review and approve it in Bromar Ops.</p>
      </div></div>`;
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: RESEND_FROM, to: [NOTIFY_TO], reply_to: row.email, subject: `Portal access request — ${row.full_name} (${site})`, html }),
      });
      if (!r.ok) console.error('Resend error:', await r.text());
    } catch (e) { console.error('Email failed:', e); }
  } else {
    console.warn('RESEND_API_KEY not set, request saved without email');
  }

  return reply(h, 200, { ok: true });
};
