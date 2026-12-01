// Folder tree on the left: add folders, expand them, tap a 3D file to open it.
// Works inside the Android app (through its native bridge) and in desktop
// browsers that support the File System Access API (Chrome, Edge).
import { isModelName } from './models.js';
import { getThumbnail } from './thumbs.js';

// ---------- storage providers ----------

function androidProvider() {
  const bridge = window.AndroidBridge;
  if (!bridge) return null;
  const pending = new Map();
  let seq = 0;
  window.__androidReply = (id, result, error) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    error ? p.reject(new Error(error)) : p.resolve(result);
  };
  const call = (method, args = {}) => new Promise((resolve, reject) => {
    const id = String(++seq);
    pending.set(id, { resolve, reject });
    bridge.call(id, method, JSON.stringify(args));
  });
  const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const rootNode = (r) => ({ key: r.tree, name: r.name, dir: true, root: true, tree: r.tree, docId: r.docId });

  return {
    async roots() { return (await call('roots')).map(rootNode); },
    async addRoot() {
      const r = await call('addRoot');
      return r ? rootNode(r) : null;
    },
    removeRoot(node) { return call('removeRoot', { tree: node.tree }); },
    async list(node) {
      const items = await call('list', { tree: node.tree, docId: node.docId });
      return items.map((it) => ({
        key: `${node.tree}|${it.docId}`,
        name: it.name,
        dir: it.dir,
        size: it.size,
        mtime: it.mtime,
        tree: node.tree,
        docId: it.docId,
      }));
    },
    async getFile(node) {
      const res = await fetch(`${location.origin}/doc/${b64(node.tree)}/${b64(node.docId)}`);
      if (!res.ok) throw new Error(`could not read ${node.name}`);
      return new File([await res.blob()], node.name, { lastModified: node.mtime || Date.now() });
    },
  };
}

function browserProvider() {
  if (!('showDirectoryPicker' in window)) return null;
  const store = idbStore('viewer-folders', 'roots');
  const rootNode = (id, handle) => ({ key: `fs:${id}`, id, name: handle.name, dir: true, root: true, handle });

  async function ensurePermission(handle) {
    if ((await handle.queryPermission({ mode: 'read' })) === 'granted') return;
    if ((await handle.requestPermission({ mode: 'read' })) !== 'granted') {
      throw new Error('permission to read this folder was not given');
    }
  }

  return {
    async roots() {
      return (await store.all()).map(([id, handle]) => rootNode(id, handle));
    },
    async addRoot() {
      let handle;
      try {
        handle = await window.showDirectoryPicker({ mode: 'read', id: 'viewer-models' });
      } catch (err) {
        if (err.name === 'AbortError') return null;
        throw err;
      }
      const id = `${Date.now()}`;
      await store.put(id, handle);
      return rootNode(id, handle);
    },
    removeRoot(node) { return store.delete(node.id); },
    async list(node) {
      await ensurePermission(node.handle);
      const out = [];
      for await (const [name, handle] of node.handle.entries()) {
        const key = `${node.key}/${name}`;
        if (handle.kind === 'directory') {
          if (!name.startsWith('.')) out.push({ key, name, dir: true, handle });
        } else if (isModelName(name)) {
          const f = await handle.getFile();
          out.push({ key, name, dir: false, size: f.size, mtime: f.lastModified, handle });
        }
      }
      return out;
    },
    getFile(node) { return node.handle.getFile(); },
  };
}

// ---------- tree UI ----------

const ICONS = {
  chevron: '<svg viewBox="0 0 24 24" class="chev"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  folder: '<svg viewBox="0 0 24 24" class="ico"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11Z"/></svg>',
  cube: '<svg viewBox="0 0 24 24" class="ph"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M12 2.5 3.5 7v10L12 21.5 20.5 17V7L12 2.5Zm0 0v9m0 0L3.5 7m8.5 4.5L20.5 7M12 11.5v10"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};

export function initFileBrowser({ openFile, toast }) {
  const provider = androidProvider() || browserProvider();
  const filesBtn = document.getElementById('files-btn');
  const sidebar = document.getElementById('sidebar');
  const treeEl = document.getElementById('tree');
  const emptyEl = document.getElementById('tree-empty');
  const addBtn = document.getElementById('add-folder');
  if (!provider) return; // e.g. Chrome on Android without the app: no folder access

  filesBtn.hidden = false;
  document.getElementById('empty-files').hidden = false;
  const wide = matchMedia('(min-width: 900px)');
  const expanded = new Set(readJSON('viewer-expanded', []));
  let selectedKey = null;

  const setOpen = (open) => {
    document.body.classList.toggle('sidebar-open', open);
    filesBtn.setAttribute('aria-pressed', String(open));
    sidebar.setAttribute('aria-hidden', String(!open));
    try { localStorage.setItem('viewer-sidebar', open ? '1' : '0'); } catch {}
  };
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="files"]')) setOpen(!document.body.classList.contains('sidebar-open'));
  });
  let saved = null;
  try { saved = localStorage.getItem('viewer-sidebar'); } catch {}
  setOpen(saved === '1' && wide.matches);

  // Thumbnails load only once their row scrolls into view.
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      entry.target.__loadThumb?.();
    }
  }, { root: treeEl, rootMargin: '200px' });

  addBtn.addEventListener('click', async () => {
    try {
      const root = await provider.addRoot();
      if (!root) return;
      expanded.add(root.key);
      saveExpanded();
      await renderRoots();
    } catch (err) {
      toast(`Couldn't add folder: ${err.message || err}`);
    }
  });

  async function renderRoots() {
    let roots = [];
    try {
      roots = await provider.roots();
    } catch (err) {
      toast(`Couldn't load folders: ${err.message || err}`);
    }
    treeEl.replaceChildren(...roots.map((r) => dirItem(r, 0)));
    emptyEl.hidden = roots.length > 0;
  }

  function dirItem(node, depth) {
    const li = document.createElement('div');
    li.className = 'tree-item';
    li.setAttribute('role', 'treeitem');
    const row = document.createElement('div');
    row.className = 'tree-row dir' + (node.root ? ' root' : '');
    row.style.setProperty('--depth', depth);
    row.tabIndex = 0;
    row.innerHTML = `${ICONS.chevron}${ICONS.folder}<span class="name"></span>`;
    row.querySelector('.name').textContent = node.name;
    const kids = document.createElement('div');
    kids.className = 'tree-children';
    kids.setAttribute('role', 'group');
    li.append(row, kids);

    if (node.root) {
      const rm = document.createElement('button');
      rm.className = 'row-btn';
      rm.title = 'Remove folder from list';
      rm.setAttribute('aria-label', `Remove ${node.name} from list`);
      rm.innerHTML = ICONS.remove;
      rm.addEventListener('click', async (e) => {
        e.stopPropagation();
        await provider.removeRoot(node);
        expanded.delete(node.key);
        saveExpanded();
        renderRoots();
      });
      row.append(rm);
    }

    let loaded = false;
    const toggle = async (open) => {
      li.setAttribute('aria-expanded', String(open));
      open ? expanded.add(node.key) : expanded.delete(node.key);
      saveExpanded();
      if (!open || loaded) return;
      loaded = true;
      kids.replaceChildren(message('Loading…', depth + 1));
      try {
        const items = (await provider.list(node))
          .filter((n) => n.dir || isModelName(n.name))
          .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        kids.replaceChildren(...(items.length
          ? items.map((n) => (n.dir ? dirItem(n, depth + 1) : fileItem(n, depth + 1)))
          : [message('No 3D files here', depth + 1)]));
      } catch (err) {
        loaded = false;
        kids.replaceChildren(message(`Couldn't open: ${err.message || err}`, depth + 1));
      }
    };
    const onActivate = () => toggle(li.getAttribute('aria-expanded') !== 'true');
    row.addEventListener('click', onActivate);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onActivate(); }
    });
    toggle(expanded.has(node.key));
    return li;
  }

  function fileItem(node, depth) {
    const row = document.createElement('div');
    row.className = 'tree-row file';
    row.setAttribute('role', 'treeitem');
    row.style.setProperty('--depth', depth);
    row.tabIndex = 0;
    row.innerHTML = `<span class="thumb">${ICONS.cube}</span><span class="text"><span class="name"></span><span class="meta"></span></span>`;
    row.querySelector('.name').textContent = node.name;
    row.querySelector('.meta').textContent = [formatSize(node.size), formatDate(node.mtime)].filter(Boolean).join(' · ');
    if (node.key === selectedKey) row.setAttribute('aria-selected', 'true');

    row.__loadThumb = () => {
      getThumbnail(`${node.key}|${node.size}|${node.mtime}`, () => provider.getFile(node)).then((url) => {
        if (!url) return;
        const img = new Image();
        img.alt = '';
        img.src = url;
        row.querySelector('.thumb').replaceChildren(img);
      });
    };
    observer.observe(row);

    const open = async () => {
      treeEl.querySelectorAll('[aria-selected="true"]').forEach((el) => el.removeAttribute('aria-selected'));
      row.setAttribute('aria-selected', 'true');
      selectedKey = node.key;
      if (!wide.matches) setOpen(false);
      try {
        await openFile(await provider.getFile(node));
      } catch (err) {
        toast(`Couldn't open "${node.name}": ${err.message || err}`);
      }
    };
    row.addEventListener('click', open);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
    return row;
  }

  function message(text, depth) {
    const el = document.createElement('div');
    el.className = 'tree-msg';
    el.style.setProperty('--depth', depth);
    el.textContent = text;
    return el;
  }

  function saveExpanded() {
    try { localStorage.setItem('viewer-expanded', JSON.stringify([...expanded])); } catch {}
  }

  renderRoots();
}

// ---------- small helpers ----------

function formatSize(bytes) {
  if (bytes == null || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function formatDate(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

function idbStore(dbName, storeName) {
  const open = () => new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(storeName);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const run = async (mode, fn) => {
    const d = await open();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(storeName, mode);
      const result = fn(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(result.result ?? result.value);
      tx.onerror = () => reject(tx.error);
    });
  };
  return {
    async all() {
      const d = await open();
      return new Promise((resolve, reject) => {
        const out = [];
        const req = d.transaction(storeName).objectStore(storeName).openCursor();
        req.onsuccess = () => {
          const c = req.result;
          if (!c) return resolve(out);
          out.push([c.key, c.value]);
          c.continue();
        };
        req.onerror = () => reject(req.error);
      });
    },
    put: (key, value) => run('readwrite', (s) => s.put(value, key)),
    delete: (key) => run('readwrite', (s) => s.delete(key)),
  };
}
