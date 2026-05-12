import fs from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHATS_DIR = path.join(ROOT, 'chats');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(ROOT, 'dist');
const MEDIA_DIR = path.join(DIST_DIR, 'media');
const CACHE_DIR = path.join(ROOT, '.cache');
const MEDIA_CACHE_DIR = path.join(CACHE_DIR, 'media');
const CACHE_FILE = path.join(CACHE_DIR, 'og-cache.json');

const URL_RE = /https?:\/\/[^\s<>"]+/gi;
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif']);
const VID_EXT = new Set(['.mp4', '.mov', '.webm', '.m4v']);

const BOT_UA_TG = 'TelegramBot (like TwitterBot)';
const UA_BROWSER = 'Mozilla/5.0 (compatible; IdeasBoard/1.0)';

async function main() {
  await fs.rm(DIST_DIR, { recursive: true, force: true });
  await fs.mkdir(MEDIA_DIR, { recursive: true });
  await fs.mkdir(MEDIA_CACHE_DIR, { recursive: true });

  const cache = await loadCache();
  const items = [];
  const referencedCacheFiles = new Set();

  const chatDirs = await listChatDirs();
  if (chatDirs.length === 0) {
    console.warn('No chat exports found in chats/. Extract a WhatsApp export there and re-run.');
  }

  for (const dir of chatDirs) {
    const txtPath = await findChatTxt(dir);
    if (!txtPath) {
      console.warn(`Skipping ${dir} — no _chat.txt found`);
      continue;
    }
    const raw = await fs.readFile(txtPath, 'utf8');
    const messages = parseChat(raw);
    for (const m of messages) {
      const itemsFromMsg = await processMessage(m, dir, cache, referencedCacheFiles);
      items.push(...itemsFromMsg);
    }
  }

  // dedupe link items by canonical URL — keep the most recent
  const seen = new Map();
  const deduped = [];
  for (const it of items) {
    if (it.type !== 'link') { deduped.push(it); continue; }
    const key = canonicalUrl(it.url);
    const prev = seen.get(key);
    if (!prev || (it.ts || 0) > (prev.ts || 0)) {
      if (prev) deduped.splice(deduped.indexOf(prev), 1);
      seen.set(key, it);
      deduped.push(it);
    }
  }

  // copy referenced cache media → dist/media (only those still referenced after dedupe)
  const stillRef = new Set();
  for (const it of deduped) {
    for (const v of [it.image, it.video, it.src]) {
      if (v && typeof v === 'string' && v.startsWith('media/')) {
        stillRef.add(v.slice('media/'.length));
      }
    }
  }
  for (const filename of stillRef) {
    const src = path.join(MEDIA_CACHE_DIR, filename);
    const dst = path.join(MEDIA_DIR, filename);
    if (existsSync(src)) await fs.copyFile(src, dst);
  }

  // newest first
  deduped.sort((a, b) => (b.ts || 0) - (a.ts || 0));

  await fs.writeFile(path.join(DIST_DIR, 'manifest.json'), JSON.stringify(deduped, null, 2));
  await copyDir(PUBLIC_DIR, DIST_DIR);
  await saveCache(cache);

  console.log(`Built ${deduped.length} items into dist/ (deduped from ${items.length})`);
}

function canonicalUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '').replace(/^mobile\./, '');
    // YouTube → youtu.be/<id>
    if (host === 'youtube.com' || host === 'youtu.be') {
      let id = null;
      if (host === 'youtu.be') id = u.pathname.slice(1);
      else if (u.pathname === '/watch') id = u.searchParams.get('v');
      else if (u.pathname.startsWith('/embed/')) id = u.pathname.split('/')[2];
      else if (u.pathname.startsWith('/shorts/')) id = u.pathname.split('/')[2];
      if (id) return `youtube:${id}`;
    }
    // Twitter/X → user/status/id
    if (host === 'x.com' || host === 'twitter.com') {
      const m = u.pathname.match(/\/([^/]+)\/status\/(\d+)/);
      if (m) return `tweet:${m[2]}`;
    }
    // Instagram → /p/ or /reel/ or /tv/ id
    if (host === 'instagram.com') {
      const m = u.pathname.match(/\/(p|reel|tv)\/([^/]+)/);
      if (m) return `ig:${m[2]}`;
    }
    // Generic: strip tracking params
    const stripped = new URL(url);
    for (const k of [...stripped.searchParams.keys()]) {
      if (/^utm_|^igsh|^si$|^s$|^ref$|^source$|^fbclid$|^gclid$/i.test(k)) {
        stripped.searchParams.delete(k);
      }
    }
    stripped.hash = '';
    return stripped.toString();
  } catch {
    return url;
  }
}

async function listChatDirs() {
  if (!existsSync(CHATS_DIR)) return [];
  const entries = await fs.readdir(CHATS_DIR, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => path.join(CHATS_DIR, e.name));
}

async function findChatTxt(dir) {
  const entries = await fs.readdir(dir);
  const candidates = entries.filter(
    (n) => n === '_chat.txt' || /^WhatsApp Chat.*\.txt$/i.test(n)
  );
  return candidates.length ? path.join(dir, candidates[0]) : null;
}

function parseChat(raw) {
  raw = raw.replace(/^﻿/, '').replace(/[‎‏]/g, '');
  const lines = raw.split(/\r?\n/);
  const startRe =
    /^(?:\[)?(\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?)\s*([APap][Mm])?(?:\])?\s*[-–]?\s*([^:]+?):\s?(.*)$/;
  const messages = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(startRe);
    if (m) {
      if (current) messages.push(current);
      const [, date, time, ampm, sender, text] = m;
      current = { ts: parseTs(date, time, ampm), sender: sender.trim(), text };
    } else if (current) {
      current.text += '\n' + line;
    }
  }
  if (current) messages.push(current);
  return messages;
}

function parseTs(date, time, ampm) {
  const parts = date.split(/[\/.\-]/).map(Number);
  let [a, b, y] = parts;
  if (y < 100) y += 2000;
  let day, month;
  if (a > 12) { day = a; month = b; } else { month = a; day = b; }
  const [h, mi, s = 0] = time.split(':').map(Number);
  let hour = h;
  if (ampm) {
    const isPm = /p/i.test(ampm);
    if (isPm && hour < 12) hour += 12;
    if (!isPm && hour === 12) hour = 0;
  }
  return new Date(y, month - 1, day, hour, mi, Number(s)).getTime();
}

async function processMessage(msg, chatDir, cache, refSet) {
  const items = [];
  let body = msg.text || '';

  const iosAttach = /<attached:\s*([^>]+)>/g;
  const androidAttach = /^(.+?)\s*\(file attached\)\s*$/gm;

  const attached = [];
  for (const m of body.matchAll(iosAttach)) attached.push(m[1].trim());
  for (const m of body.matchAll(androidAttach)) attached.push(m[1].trim());

  for (const filename of attached) {
    const src = path.join(chatDir, filename);
    if (!existsSync(src)) continue;
    const ext = path.extname(filename).toLowerCase();
    const safeName = `${path.basename(chatDir)}__${filename}`.replace(/[^\w.\-]/g, '_');
    const dest = path.join(MEDIA_DIR, safeName);
    await fs.copyFile(src, dest);
    const rel = `media/${safeName}`;
    if (IMG_EXT.has(ext)) items.push({ type: 'image', src: rel, href: rel, ts: msg.ts });
    else if (VID_EXT.has(ext)) items.push({ type: 'video', src: rel, href: rel, ts: msg.ts });
  }

  body = body.replace(iosAttach, '').replace(androidAttach, '').trim();

  const urls = body.match(URL_RE) || [];
  let noteText = body;
  for (const u of urls) noteText = noteText.replace(u, '');
  noteText = noteText.replace(/\s+/g, ' ').trim();

  for (const url of urls) {
    const cleaned = url.replace(/[),.!?]+$/, '');
    const meta = await getOG(cleaned, cache, refSet);
    items.push({
      type: 'link',
      url: cleaned,
      href: cleaned,
      title: meta?.title || null,
      description: meta?.description || '',
      image: meta?.image || null,
      video: meta?.video || null,
      site: meta?.site || safeHost(cleaned),
      note: noteText && urls.length === 1 ? noteText : '',
      ts: msg.ts,
    });
  }

  if (!urls.length && !attached.length) {
    const t = body.trim();
    if (t && !isSystemMessage(t) && t.length < 500) {
      items.push({ type: 'text', text: t, ts: msg.ts });
    }
  }

  return items;
}

function safeHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function isSystemMessage(text) {
  return /messages and calls are end-to-end|created group|added|left|removed|changed the subject|changed this group's icon|This message was deleted|<Media omitted>/i.test(text);
}

async function getOG(url, cache, refSet) {
  const cached = cache[url];
  const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
  if (cached && Date.now() - cached.fetchedAt < THIRTY_DAYS && cached.data) {
    trackRefs(cached.data, refSet);
    return cached.data;
  }

  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');

    if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com') {
      const data = await fetchTwitterOG(u);
      if (data) {
        cache[url] = { fetchedAt: Date.now(), data };
        trackRefs(data, refSet);
        console.log(`OG ✓ ${url}`);
        return data;
      }
    } else if (host === 'instagram.com') {
      const data = await fetchInstagramOG(u);
      if (data) {
        cache[url] = { fetchedAt: Date.now(), data };
        trackRefs(data, refSet);
        console.log(`OG ✓ ${url}`);
        return data;
      }
    }

    // generic OG
    const data = await fetchGenericOG(url);
    cache[url] = { fetchedAt: Date.now(), data };
    if (data) trackRefs(data, refSet);
    console.log(data ? `OG ✓ ${url}` : `OG ∅ ${url}`);
    return data;
  } catch (e) {
    console.warn(`OG ✗ ${url}: ${e.message}`);
    cache[url] = { fetchedAt: Date.now(), data: null };
    return null;
  }
}

function trackRefs(data, refSet) {
  for (const v of [data.image, data.video]) {
    if (v && v.startsWith('media/')) refSet.add(v.slice('media/'.length));
  }
}

async function fetchTwitterOG(u) {
  const apiUrl = `https://api.fxtwitter.com${u.pathname}`;
  const res = await fetch(apiUrl, { headers: { 'User-Agent': UA_BROWSER } });
  if (!res.ok) return null;
  const json = await res.json();
  const tw = json?.tweet;
  if (!tw) return null;

  let image = null;
  let video = null;

  const photoUrl = tw.media?.photos?.[0]?.url;
  const videoObj = tw.media?.videos?.[0];
  const videoUrl = videoObj?.url;
  const videoThumb = videoObj?.thumbnail_url;

  if (videoUrl) {
    const dl = await downloadToCacheMedia(videoUrl, 'tw', UA_BROWSER);
    if (dl) video = dl.path;
    if (videoThumb) {
      const thumb = await downloadToCacheMedia(videoThumb, 'tw', UA_BROWSER);
      if (thumb) image = thumb.path;
    }
  } else if (photoUrl) {
    const dl = await downloadToCacheMedia(photoUrl, 'tw', UA_BROWSER);
    if (dl) image = dl.path;
  }

  return {
    title: tw.author?.name ? `${tw.author.name} (@${tw.author.screen_name})` : null,
    description: (tw.text || '').slice(0, 280),
    image,
    video,
    site: 'twitter',
  };
}

async function fetchInstagramOG(u) {
  const mirror = `https://kkinstagram.com${u.pathname}`;
  const dl = await downloadToCacheMedia(mirror, 'ig', BOT_UA_TG);
  if (!dl) return null;
  const isVideo = dl.contentType.startsWith('video/');
  return {
    title: null,
    description: '',
    image: isVideo ? null : dl.path,
    video: isVideo ? dl.path : null,
    site: 'instagram',
  };
}

async function fetchGenericOG(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA_BROWSER },
    redirect: 'follow',
  });
  if (!res.ok) return null;
  const html = await res.text();
  return {
    title: meta(html, 'og:title') || meta(html, 'twitter:title') || titleTag(html),
    description: meta(html, 'og:description') || meta(html, 'twitter:description') || '',
    image: absUrl(meta(html, 'og:image') || meta(html, 'twitter:image'), url),
    video: absUrl(meta(html, 'og:video') || meta(html, 'og:video:url') || meta(html, 'twitter:player:stream'), url),
    site: meta(html, 'og:site_name') || safeHost(url),
  };
}

async function downloadToCacheMedia(url, prefix, ua) {
  const key = sha10(url);
  // check existing cached file (any extension)
  const existing = await findCacheFile(key);
  if (existing) {
    return { path: `media/${existing}`, contentType: contentTypeFromExt(existing) };
  }
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': ua, Accept: '*/*' },
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    let ext;
    if (ct.startsWith('image/jpeg')) ext = '.jpg';
    else if (ct.startsWith('image/png')) ext = '.png';
    else if (ct.startsWith('image/webp')) ext = '.webp';
    else if (ct.startsWith('image/gif')) ext = '.gif';
    else if (ct.startsWith('video/mp4')) ext = '.mp4';
    else if (ct.startsWith('video/webm')) ext = '.webm';
    else if (ct.startsWith('video/quicktime')) ext = '.mov';
    else return null;
    const filename = `${prefix}-${key}${ext}`;
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(path.join(MEDIA_CACHE_DIR, filename), buf);
    return { path: `media/${filename}`, contentType: ct };
  } catch (e) {
    console.warn(`media ✗ ${url}: ${e.message}`);
    return null;
  }
}

async function findCacheFile(key) {
  try {
    const files = await fs.readdir(MEDIA_CACHE_DIR);
    return files.find((f) => f.includes(key)) || null;
  } catch {
    return null;
  }
}

function contentTypeFromExt(filename) {
  const ext = path.extname(filename).toLowerCase();
  return {
    '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  }[ext] || 'application/octet-stream';
}

function sha10(s) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);
}

function meta(html, name) {
  const patterns = [
    new RegExp(`<meta[^>]+property=["']${escapeRe(name)}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+name=["']${escapeRe(name)}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${escapeRe(name)}["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+name=["']${escapeRe(name)}["']`, 'i'),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return decodeEntities(m[1]);
  }
  return null;
}

function titleTag(html) {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m ? decodeEntities(m[1].trim()) : null;
}

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'");
}

function absUrl(maybe, base) {
  if (!maybe) return null;
  try { return new URL(maybe, base).toString(); } catch { return maybe; }
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function loadCache() {
  try { return JSON.parse(await fs.readFile(CACHE_FILE, 'utf8')); } catch { return {}; }
}

async function saveCache(cache) {
  await fs.writeFile(CACHE_FILE, JSON.stringify(cache, null, 2));
}

async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else await fs.copyFile(s, d);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
