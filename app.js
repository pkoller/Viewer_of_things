import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { parse3MF } from './threemf.js';

// ---------- DOM ----------
const $ = (sel) => document.querySelector(sel);
const viewportEl = $('#viewport');
const fileInput = $('#file-input');
const fileNameEl = $('#file-name');
const fileInfoEl = $('#file-info');
const loadingEl = $('#loading');
const toastEl = $('#toast');
const installBtn = $('#install-btn');

// ---------- Scene ----------
// 3D-printing files use millimetres with Z pointing up, so the whole scene is Z-up.
THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
viewportEl.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100000);
camera.up.set(0, 0, 1);
camera.position.set(120, -160, 120);

scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.6));
const keyLight = new THREE.DirectionalLight(0xffffff, 1.6);
keyLight.position.set(0.6, -0.4, 1); // relative to camera, see below
camera.add(keyLight);
camera.add(keyLight.target);
scene.add(camera);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
controls.screenSpacePanning = true;

let grid = makeGrid(200);
scene.add(grid);

const modelRoot = new THREE.Group();
scene.add(modelRoot);

let needsRender = true;
controls.addEventListener('change', () => { needsRender = true; });

function resize() {
  const w = viewportEl.clientWidth;
  const h = viewportEl.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  needsRender = true;
}
window.addEventListener('resize', resize);
resize();

renderer.setAnimationLoop(() => {
  controls.update();
  if (needsRender) {
    renderer.render(scene, camera);
    needsRender = false;
  }
});

function makeGrid(size) {
  const cell = size > 1000 ? 100 : size > 40 ? 10 : 1;
  const extent = Math.ceil(size / cell) * cell;
  const g = new THREE.GridHelper(extent, extent / cell, 0x888888, 0x888888);
  g.rotation.x = Math.PI / 2; // GridHelper is XZ; lay it flat on XY
  g.material.transparent = true;
  g.material.opacity = 0.25;
  g.material.depthWrite = false;
  return g;
}

// ---------- State ----------
const COLORS = [null, 0xe8590c, 0x4c8bf5, 0x3fb46a, 0xd6d6d6, 0x333438];
let colorIndex = 0;
let wireframe = false;
let hasOriginalColors = false;
let currentBox = null;
let modelInfo = '';
let hiddenPart = null;

// ---------- Loading ----------
async function openFile(file) {
  if (!file) return;
  showLoading(true);
  try {
    const buffer = await file.arrayBuffer();
    const kind = detectKind(file.name, buffer);
    const object = kind === '3mf' ? load3MF(buffer) : loadSTL(buffer);
    setModel(object, file.name);
  } catch (err) {
    console.error(err);
    toast(`Couldn't open "${file.name}": ${err.message || err}`);
  } finally {
    showLoading(false);
  }
}

function detectKind(name, buffer) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext === '3mf') return '3mf';
  if (ext === 'stl') return 'stl';
  // Unknown name (e.g. shared without one): 3MF files are ZIPs, which start with "PK".
  const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  return head[0] === 0x50 && head[1] === 0x4b ? '3mf' : 'stl';
}

function loadSTL(buffer) {
  const geometry = new STLLoader().parse(buffer);
  if (!geometry.attributes.position || geometry.attributes.position.count === 0) {
    throw new Error('no triangles found');
  }
  // Some exporters write zero normals; recompute so lighting always works.
  geometry.computeVertexNormals();
  const material = new THREE.MeshStandardMaterial({
    color: geometry.hasColors ? 0xffffff : 0xe8590c,
    vertexColors: !!geometry.hasColors,
    roughness: 0.55,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  hasOriginalColors = !!geometry.hasColors;
  return new THREE.Mesh(geometry, material);
}

function load3MF(buffer) {
  const { group, hasColors } = parse3MF(buffer);
  hasOriginalColors = hasColors;
  return group;
}

function setModel(object, name) {
  clearModel();
  modelRoot.add(object);

  // Sit the model on the grid, centred.
  object.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(object);
  const center = box.getCenter(new THREE.Vector3());
  object.position.x -= center.x;
  object.position.y -= center.y;
  object.position.z -= box.min.z;
  object.updateMatrixWorld(true);
  currentBox = new THREE.Box3().setFromObject(object);

  // Remember each mesh's own material so the colour button can return to it.
  object.traverse((o) => {
    if (o.isMesh) o.userData.originalMaterial = o.material;
  });
  colorIndex = hasOriginalColors ? 0 : 1;
  applyMaterials();

  // Grid sized to the model's footprint (mm).
  const size = currentBox.getSize(new THREE.Vector3());
  scene.remove(grid);
  grid.geometry.dispose();
  grid = makeGrid(Math.max(size.x, size.y) * 1.6 + 20);
  grid.visible = gridButton().getAttribute('aria-pressed') === 'true';
  scene.add(grid);

  let triangles = 0;
  object.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry;
    triangles += (g.index ? g.index.count : g.attributes.position.count) / 3;
  });

  let partNo = 0;
  object.traverse((o) => {
    if (o.isMesh) o.userData.partName = o.name || `Part ${++partNo}`;
  });

  fileNameEl.textContent = name;
  modelInfo =
    `${fmt(size.x)} × ${fmt(size.y)} × ${fmt(size.z)} mm · ${Math.round(triangles).toLocaleString()} triangles`;
  updateInfo();
  document.title = `${name} – Viewer of Things`;
  document.body.classList.add('has-model');
  resetView();
}

function clearModel() {
  hiddenPart = null;
  for (const child of [...modelRoot.children]) {
    modelRoot.remove(child);
    child.traverse((o) => {
      if (!o.isMesh) return;
      o.geometry.dispose();
      const mats = new Set([o.material, o.userData.originalMaterial].flat());
      mats.forEach((m) => m && m.dispose());
    });
  }
}

function applyMaterials() {
  const color = COLORS[colorIndex];
  modelRoot.traverse((o) => {
    if (!o.isMesh) return;
    let mat;
    if (color === null) {
      mat = o.userData.originalMaterial;
    } else {
      if (!o.userData.overrideMaterial) {
        o.userData.overrideMaterial = new THREE.MeshStandardMaterial({
          roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide,
        });
      }
      mat = o.userData.overrideMaterial;
      mat.color.setHex(color);
    }
    (Array.isArray(mat) ? mat : [mat]).forEach((m) => { m.wireframe = wireframe; });
    o.material = mat;
  });
  needsRender = true;
}

function resetView() {
  if (!currentBox) return;
  const sphere = currentBox.getBoundingSphere(new THREE.Sphere());
  const r = Math.max(sphere.radius, 0.5);
  const fov = THREE.MathUtils.degToRad(camera.fov);
  const dist = (r / Math.sin(fov / 2)) * (camera.aspect < 1 ? 1.15 / camera.aspect : 1.15);
  const dir = new THREE.Vector3(0.75, -1, 0.7).normalize();
  controls.target.copy(sphere.center);
  camera.position.copy(sphere.center).addScaledVector(dir, dist);
  camera.near = dist / 1000;
  camera.far = dist * 100;
  camera.updateProjectionMatrix();
  controls.update();
  needsRender = true;
}

function fmt(n) {
  return n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
}

// ---------- Tap a part to hide it ----------
// Tap a part: it disappears (and any previously hidden part comes back).
// Tap empty space: everything is visible again.
const raycaster = new THREE.Raycaster();
const tapStart = new Map(); // pointerId -> {x, y, t}
let multiTouch = false;

renderer.domElement.addEventListener('pointerdown', (e) => {
  tapStart.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now() });
  if (tapStart.size > 1) multiTouch = true;
});
const endPointer = (e) => {
  const start = tapStart.get(e.pointerId);
  tapStart.delete(e.pointerId);
  const wasMulti = multiTouch;
  if (tapStart.size === 0) multiTouch = false;
  if (e.type !== 'pointerup' || !start || wasMulti || e.button > 0) return;
  const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y);
  if (moved > 6 || performance.now() - start.t > 500) return; // that was a drag, not a tap
  handleTap(e.clientX, e.clientY);
};
renderer.domElement.addEventListener('pointerup', endPointer);
renderer.domElement.addEventListener('pointercancel', endPointer);

function handleTap(clientX, clientY) {
  if (!currentBox) return;
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1,
  );
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(modelRoot, true).find((h) => h.object.visible);
  setHiddenPart(hit ? hit.object : null);
}

function setHiddenPart(part) {
  if (hiddenPart) hiddenPart.visible = true;
  hiddenPart = part;
  if (part) part.visible = false;
  updateInfo();
  needsRender = true;
}

function updateInfo() {
  fileInfoEl.textContent = hiddenPart
    ? `Hidden: ${hiddenPart.userData.partName} · tap empty space to show`
    : modelInfo;
}

// ---------- UI ----------
const gridButton = () => document.querySelector('[data-action="grid"]');

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  switch (btn.dataset.action) {
    case 'open':
      fileInput.click();
      break;
    case 'reset':
      setHiddenPart(null);
      resetView();
      break;
    case 'wireframe':
      wireframe = !wireframe;
      btn.setAttribute('aria-pressed', String(wireframe));
      applyMaterials();
      break;
    case 'grid': {
      const on = btn.getAttribute('aria-pressed') !== 'true';
      btn.setAttribute('aria-pressed', String(on));
      grid.visible = on;
      needsRender = true;
      break;
    }
    case 'color':
      do { colorIndex = (colorIndex + 1) % COLORS.length; }
      while (COLORS[colorIndex] === null && !hasOriginalColors);
      applyMaterials();
      break;
  }
});

fileInput.addEventListener('change', () => {
  openFile(fileInput.files[0]);
  fileInput.value = '';
});

// Drag & drop (desktop)
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  openFile(e.dataTransfer.files[0]);
});

function showLoading(on) { loadingEl.hidden = !on; }

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 5000);
}

// ---------- "Open with" (File Handling API) ----------
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files || !params.files.length) return;
    const file = await params.files[0].getFile();
    openFile(file);
  });
}

// ---------- "Share to" (Web Share Target) ----------
async function openSharedFile() {
  const url = new URL(location.href);
  if (!url.searchParams.has('shared')) return;
  history.replaceState(null, '', url.pathname);
  if (url.searchParams.get('shared') === 'error') {
    toast('Nothing usable was shared.');
    return;
  }
  try {
    const cache = await caches.open('share-target');
    const res = await cache.match('shared-file');
    if (!res) return;
    const name = decodeURIComponent(res.headers.get('X-File-Name') || 'shared-file');
    const blob = await res.blob();
    await cache.delete('shared-file');
    openFile(new File([blob], name));
  } catch (err) {
    console.error(err);
    toast('Could not read the shared file.');
  }
}
openSharedFile();

// ---------- Install / offline ----------
let deferredPrompt;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  installBtn.hidden = false;
});
installBtn.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  installBtn.hidden = true;
});

// Inside the Android app the files are bundled, so no service worker is needed.
const inAndroidApp = navigator.userAgent.includes('ViewerOfThingsAndroid');

// The Android app hands over files from "Open with" / "Share" through this.
window.openFromUrl = async (url, name) => {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    openFile(new File([await res.blob()], name || 'model'));
  } catch (err) {
    console.error(err);
    toast(`Couldn't read "${name}".`);
  }
};

if ('serviceWorker' in navigator && !inAndroidApp) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW registration failed', err));
}
