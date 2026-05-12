const grid = document.getElementById('grid');
const empty = document.getElementById('empty');
const filterBtns = document.querySelectorAll('.filters button');

let allItems = [];
let currentFilter = 'all';

fetch('manifest.json')
  .then((r) => (r.ok ? r.json() : []))
  .then((items) => {
    allItems = items;
    render();
  })
  .catch(() => render());

filterBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    filterBtns.forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentFilter = btn.dataset.filter;
    render();
  });
});

function render() {
  grid.innerHTML = '';
  const items =
    currentFilter === 'all'
      ? allItems
      : allItems.filter((i) => i.type === currentFilter);

  if (!items.length) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  for (const item of items) {
    const tile = renderTile(item);
    if (tile) grid.appendChild(tile);
  }
}

function renderTile(item) {
  if (item.type === 'image') {
    return tileLink(item.href, [imgEl(item.src)]);
  }
  if (item.type === 'video') {
    const v = document.createElement('video');
    v.src = item.src;
    v.controls = true;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    return tileLink(item.href, [v]);
  }
  if (item.type === 'link') {
    const children = [];
    const playable = isPlayableVideo(item.video);
    if (playable) {
      const v = document.createElement('video');
      v.src = item.video;
      v.controls = true;
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      if (item.image) v.poster = item.image;
      children.push(v);
    } else if (item.image) {
      children.push(imgEl(item.image));
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    if (item.site) {
      const s = document.createElement('div');
      s.className = 'site';
      s.textContent = item.site;
      meta.appendChild(s);
    }
    if (item.note) {
      const n = document.createElement('div');
      n.className = 'note';
      n.textContent = item.note;
      meta.appendChild(n);
    }
    if (item.title) {
      const t = document.createElement('div');
      t.className = 'title';
      t.textContent = item.title;
      meta.appendChild(t);
    }
    if (item.description && !item.note) {
      const d = document.createElement('div');
      d.className = 'desc';
      d.textContent = item.description;
      meta.appendChild(d);
    }
    children.push(meta);
    return tileLink(item.href, children);
  }
  if (item.type === 'text') {
    const a = document.createElement('div');
    a.className = 'tile text-only';
    const body = document.createElement('div');
    body.className = 'body';
    body.textContent = item.text;
    a.appendChild(body);
    return a;
  }
  return null;
}

function tileLink(href, children) {
  const a = document.createElement('a');
  a.className = 'tile';
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  for (const c of children) a.appendChild(c);
  return a;
}

function isPlayableVideo(src) {
  if (!src) return false;
  if (src.startsWith('media/')) return /\.(mp4|webm|mov|m4v)$/i.test(src);
  return /\.(mp4|webm|mov|m4v)(\?|$)/i.test(src);
}

function imgEl(src) {
  const img = document.createElement('img');
  img.src = src;
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer';
  return img;
}
