function response(message, status = 404) {
  return new Response(message, {
    status,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

function cleanHostname(value) {
  const host = String(value || '').trim().replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  return /^[a-z0-9.-]+$/.test(host) && host.includes('.') && !host.startsWith('.') && !host.endsWith('.') ? host : '';
}

// Draft (preview) deployments have no Bunny settings, so they use the public address of the live library.
const PREVIEW_HOST = 'vz-f30ec6ca-f61.b-cdn.net';
const QUALITIES = new Set(['240', '360', '480', '720', '1080']);

export async function onRequest({ request, env, params }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return response('Method not allowed', 405);

  // New video URLs are UUID-based aliases that redirect to Bunny Stream.
  //   video-<guid>.mp4          one file, 720p (add ?q=240|360|480|720|1080 for another size)
  //   video-<guid>.m3u8         adaptive stream: the player changes quality with the connection
  //   video-<guid>.jpg          still picture of the video
  const key = String(params.key || '');
  const match = /^video-([0-9a-f-]{36})\.([a-z0-9]{1,8})$/i.exec(key);
  if (!match) {
    return response('This media file is not hosted here anymore. Re-upload the image from the admin panel.', 410);
  }

  const url = new URL(request.url);
  const host = cleanHostname(env.BUNNY_CDN_HOSTNAME) || (url.hostname.endsWith('.pages.dev') ? PREVIEW_HOST : '');
  if (!host) return response('BUNNY_CDN_HOSTNAME is not configured.', 503);

  const [, guid, ext] = match;
  const wanted = url.searchParams.get('q');
  const quality = QUALITIES.has(wanted) ? wanted : '720';
  const kind = ext.toLowerCase();
  const file = kind === 'm3u8' ? 'playlist.m3u8' : kind === 'jpg' ? 'thumbnail.jpg' : `play_${quality}p.mp4`;
  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://${host}/${guid}/${file}`,
      // The target of a video never changes, so the browser may remember this answer for a day.
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    },
  });
}
