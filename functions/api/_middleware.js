// Limits wrong admin passwords on every POST under /api/.
// A handler answers 401 only for a wrong password. After MAX_FAILURES of them from one address,
// that address gets 429 until its window ends. Counters live in the private R2 bucket.

const MAX_FAILURES = 8;
const WINDOW_MS = 15 * 60 * 1000;
const PREFIX = 'admin-attempts/';

const json = (data, status, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});

// One IPv6 customer usually holds a whole /64, so count the network and not the single address.
function clientNetwork(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  if (tail !== undefined) {
    const right = tail ? tail.split(':') : [];
    while (left.length + right.length < 8) left.push('0');
    left.push(...right);
  }
  return left.slice(0, 4).map(part => part.replace(/^0+(?=.)/, '')).join(':');
}

async function counterKey(request, env) {
  const network = clientNetwork(request.headers.get('CF-Connecting-IP') || 'unknown');
  const bytes = new TextEncoder().encode(`${env.ADMIN_UPLOAD_PASSWORD}|${network}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return PREFIX + Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

async function readCounter(bucket, key) {
  const object = await bucket.get(key);
  if (!object) return { etag: null, count: 0, resetAt: 0 };
  let value = {};
  try { value = await object.json(); } catch { /* an unreadable counter starts again */ }
  const active = Number(value.resetAt) > Date.now();
  return { etag: object.etag, count: active ? Number(value.count) || 0 : 0, resetAt: active ? Number(value.resetAt) : 0 };
}

async function addFailure(bucket, key) {
  // The write succeeds only if nobody changed the counter in between, so parallel guesses all count.
  for (let attempt = 0; attempt < 6; attempt++) {
    const { etag, count, resetAt } = await readCounter(bucket, key);
    if (count >= MAX_FAILURES) return;
    const next = JSON.stringify({ count: count + 1, resetAt: resetAt || Date.now() + WINDOW_MS });
    const onlyIf = etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' };
    if (await bucket.put(key, next, { onlyIf })) return;
  }
}

export async function onRequestPost({ request, env, next }) {
  const bucket = env.PORTFOLIO_R2;
  if (!bucket || !env.ADMIN_UPLOAD_PASSWORD) return next();

  const key = await counterKey(request, env);
  let counter = null;
  try { counter = await readCounter(bucket, key); } catch (error) { console.error('Attempt counter unavailable', error); }
  if (counter && counter.count >= MAX_FAILURES) {
    const seconds = Math.max(1, Math.ceil((counter.resetAt - Date.now()) / 1000));
    return json(
      { error: `محاولات كثيرة بكلمة مرور خاطئة. حاول مرة أخرى بعد ${Math.ceil(seconds / 60)} دقيقة.` },
      429,
      { 'Retry-After': String(seconds) },
    );
  }

  const response = await next();
  try {
    if (response.status === 401) await addFailure(bucket, key);
    else if (response.ok && counter && counter.count > 0) await bucket.delete(key);
  } catch (error) {
    console.error('Attempt counter not updated', error);
  }
  return response;
}
