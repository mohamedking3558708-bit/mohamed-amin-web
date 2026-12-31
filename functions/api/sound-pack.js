// Admin-only endpoint for the sound pack draft (sound-pack.html).
// Settings and sound files live in the private R2 bucket and are never public:
// every action needs the admin password, except GET, which returns only the texts,
// prices and buy links that the page shows. JSON body = { action }, raw audio body = upload.

const DATA_KEY = 'sound-pack/data.json';
const FILES = 'sound-pack/files/';
const MAX_FILE = 30 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg' };
const FID_RE = /^[0-9a-f-]{36}\.(?:mp3|wav|m4a|ogg)$/;
const DIR_RE = /^(?:reels|cinematic)(?:-[a-z0-9-]{1,100})?$/;

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const encoder = new TextEncoder();

async function passwordMatches(given, expected) {
  if (typeof given !== 'string' || !expected) return false;
  const [a, b] = await Promise.all([given, expected].map(async v => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(v)))));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// The owner's own browser: after a login with the password it keeps a signed cookie
// for six months, which can only read (load, file). Saving always needs the password.
const COOKIE = 'sp_view';
const REMEMBER = 180 * DAY;
async function viewSignature(until, password) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`sound-pack-view:${until}`)));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
async function viewCookie(password) {
  const until = Date.now() + REMEMBER;
  return `${COOKIE}=${until}.${await viewSignature(until, password)}; Path=/api/sound-pack; Max-Age=${REMEMBER / 1000}; HttpOnly; Secure; SameSite=Strict`;
}
async function canView(request, env) {
  const found = /(?:^|;\s*)sp_view=(\d{13})\.([0-9a-f]{64})(?:;|$)/.exec(request.headers.get('Cookie') || '');
  if (!found || !env.ADMIN_UPLOAD_PASSWORD || Number(found[1]) < Date.now()) return false;
  return passwordMatches(found[2], await viewSignature(found[1], env.ADMIN_UPLOAD_PASSWORD));
}

const str = (value, max) => String(value ?? '').slice(0, max);
const num = value => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.min(n, 1e6) : 0; };
const list = value => (Array.isArray(value) ? value : []);

function normalize(input) {
  const txt = {};
  for (const [k, v] of Object.entries(input?.txt || {})) if (/^(?:c?price|c?link|buy|faq\d(?:_en)?)$/.test(k) && typeof v === 'string') txt[k] = str(v, 1000);
  const dirs = {};
  for (const [k, folders] of Object.entries(input?.dirs || {}).slice(0, 300)) {
    if (!DIR_RE.test(k)) continue;
    dirs[k] = list(folders).slice(0, 60).filter(f => /^[a-z0-9-]{1,40}$/.test(f?.id)).map(f => ({
      id: f.id, name: str(f.name, 60), tot: num(f.tot), mb: num(f.mb),
      // left out until it is typed once, so the page can fill in the first price
      ...(typeof f.price === 'string' && { price: str(f.price, 20) }),
      ...(typeof f.link === 'string' && { link: str(f.link, 500) }),
      sounds: list(f.sounds).slice(0, 500).map(s => {
        const fid = FID_RE.test(s?.fid) ? s.fid : '';
        return { name: str(s?.name, 120), on: Boolean(s?.on && fid), fid };
      }),
    }));
  }
  return { txt, dirs };
}

// Files that no folder uses any more are removed a day later.
async function cleanUp(bucket, data) {
  const used = new Set(Object.values(data.dirs).flat().flatMap(f => f.sounds.map(s => FILES + s.fid)));
  let cursor;
  do {
    const page = await bucket.list({ prefix: FILES, cursor });
    const old = page.objects.filter(o => !used.has(o.key) && Date.now() - o.uploaded.getTime() > DAY).map(o => o.key);
    if (old.length) await bucket.delete(old);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

async function upload(request, bucket) {
  const ext = str(new URL(request.url).searchParams.get('ext'), 5).toLowerCase();
  if (!Object.hasOwn(TYPES, ext)) return json({ error: 'الصيغ المسموح بها: MP3 وWAV وM4A وOGG.' }, 400);
  const size = Number(request.headers.get('Content-Length'));
  if (size > MAX_FILE) return json({ error: 'أقصى حجم للملف 30 ميجابايت.' }, 413);
  const bytes = await request.arrayBuffer();
  if (!bytes.byteLength) return json({ error: 'الملف فارغ.' }, 400);
  if (bytes.byteLength > MAX_FILE) return json({ error: 'أقصى حجم للملف 30 ميجابايت.' }, 413);
  const fid = `${crypto.randomUUID()}.${ext}`;
  await bucket.put(FILES + fid, bytes, { httpMetadata: { contentType: TYPES[ext] } });
  return json({ fid });
}

export async function onRequestPost({ request, env, waitUntil }) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Origin not allowed.' }, 403);
  if (!env.ADMIN_UPLOAD_PASSWORD) return json({ error: 'لم يتم ضبط كلمة مرور الأدمن في Cloudflare.' }, 503);
  const owner = await passwordMatches(request.headers.get('X-Admin-Password'), env.ADMIN_UPLOAD_PASSWORD);
  if (!owner && !(await canView(request, env))) return json({ error: 'كلمة المرور غير صحيحة.' }, 401);
  const bucket = env.PORTFOLIO_R2;
  if (!bucket) return json({ error: 'ربط PORTFOLIO_R2 غير موجود في Cloudflare.' }, 503);

  try {
    if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) return owner ? await upload(request, bucket) : json({ error: 'كلمة المرور غير صحيحة.' }, 401);

    const text = await request.text();
    if (text.length > MAX_JSON) return json({ error: 'البيانات أكبر من المسموح.' }, 413);
    let body;
    try { body = JSON.parse(text); } catch { return json({ error: 'طلب غير صالح.' }, 400); }

    if (!owner && body.action !== 'load' && body.action !== 'file') return json({ error: 'كلمة المرور غير صحيحة.' }, 401);

    if (body.action === 'load') {
      const object = await bucket.get(DATA_KEY);
      const reply = json(object ? { data: await object.json(), rev: object.etag } : { data: null, rev: '' });
      if (owner) reply.headers.append('Set-Cookie', await viewCookie(env.ADMIN_UPLOAD_PASSWORD));
      return reply;
    }
    if (body.action === 'save') {
      const data = normalize(body.data);
      // Saved only if nobody else (another device) saved in between.
      const onlyIf = body.rev ? { etagMatches: str(body.rev, 100) } : { etagDoesNotMatch: '*' };
      const saved = await bucket.put(DATA_KEY, JSON.stringify(data), { onlyIf, httpMetadata: { contentType: 'application/json' } });
      if (!saved) return json({ error: 'عُدّلت اللوحة من جهاز آخر. حدّث الصفحة أولًا.' }, 409);
      waitUntil(cleanUp(bucket, data).catch(error => console.error('Sound cleanup failed', error)));
      return json({ rev: saved.etag });
    }
    if (body.action === 'file') {
      const object = FID_RE.test(body.fid) ? await bucket.get(FILES + body.fid) : null;
      if (!object) return json({ error: 'الملف غير موجود.' }, 404);
      return new Response(object.body, { headers: { 'Content-Type': TYPES[body.fid.split('.').pop()], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    return json({ error: 'إجراء غير معروف.' }, 400);
  } catch (error) {
    console.error('Sound pack request failed', error);
    return json({ error: 'حدث خطأ غير متوقع.' }, 500);
  }
}

// What visitors may read: shown prices, buy links, answers and the state of the
// buy buttons. Never sound names or files.
export async function onRequestGet({ request, env }) {
  try {
    const object = await env.PORTFOLIO_R2?.get(DATA_KEY);
    const data = object ? normalize(await object.json()) : { txt: {}, dirs: {} };
    const txt = Object.fromEntries(Object.entries(data.txt).filter(([k]) => /^(?:price|link|buy|faq\d(?:_en)?)$/.test(k)));
    const prices = Object.fromEntries(list(data.dirs.reels).filter(f => typeof f.price === 'string').map(f => [f.id, f.price]));
    const links = Object.fromEntries(list(data.dirs.reels).filter(f => f.link).map(f => [f.id, f.link]));
    return json({ txt, prices, links, ...(await canView(request, env) && { mine: true }) });
  } catch (error) {
    console.error('Sound pack public read failed', error);
    return json({ error: 'unavailable' }, 500);
  }
}

export async function onRequest(context) {
  if (context.request.method === 'GET') return onRequestGet(context);
  if (context.request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  return onRequestPost(context);
}
