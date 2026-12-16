// Cloudflare Pages Function: يرفع صورة/فيديو إلى مجلد داخل مستودع GitHub
// متغيرات البيئة المطلوبة (نفس المستخدمة في portfolio-data إن وُجدت):
// ADMIN_PASSWORD, GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH (اختياري، الافتراضي main)

const ALLOWED_FOLDERS = ['images/reviews', 'videos'];
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

export async function onRequestPost({ request, env }) {
  if (request.headers.get('X-Admin-Password') !== env.ADMIN_PASSWORD) {
    return json({ error: 'كلمة المرور غير صحيحة.' }, 401);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'طلب غير صالح.' }, 400); }
  const { filename = '', contentType = '', folder = '', content = '' } = body;

  if (!ALLOWED_FOLDERS.includes(folder)) return json({ error: 'مجلد غير مسموح.' }, 400);
  if (!/^(image|video)\//.test(contentType)) return json({ error: 'نوع الملف غير مدعوم.' }, 400);
  if (!content) return json({ error: 'الملف فارغ.' }, 400);

  // اسم آمن + طابع زمني لتجنب التعارض
  const ext = (filename.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
  const base = filename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'file';
  const path = `${folder}/${Date.now()}-${base}.${ext}`;

  const owner = env.GITHUB_OWNER, repo = env.GITHUB_REPO, branch = env.GITHUB_BRANCH || 'main';
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'portfolio-admin',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: `Upload ${path}`, content, branch }),
  });

  if (!res.ok) {
    let msg = ''; try { msg = (await res.json()).message || ''; } catch {}
    return json({ error: `رفض GitHub الملف (${res.status}) ${msg}` }, 502);
  }
  return json({ ok: true, path, mediaUrl: `/${path}` });
}
