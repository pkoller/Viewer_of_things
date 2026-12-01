// Preview pictures for the file browser.
// 3MF files from slicers usually carry a picture already; everything else is
// rendered once with a small off-screen 3D view and kept in IndexedDB.
import * as THREE from 'three';
import * as fflate from './vendor/three/examples/jsm/libs/fflate.module.js';
import { parseModel, detectKind, disposeObject } from './models.js';

const SIZE = 192;                       // px, enough for a 64px row on a 3x screen
const MAX_RENDER_BYTES = 40 * 1024 * 1024;  // bigger files would freeze the UI while rendering
const MAX_READ_BYTES = 200 * 1024 * 1024;

const memory = new Map(); // key -> Promise<string|null> (object URL)
const queue = [];
let running = false;

/**
 * Ask for a thumbnail. `key` must change when the file changes (include size/date).
 * `getFile` is only called if the picture is not cached yet.
 */
export function getThumbnail(key, getFile) {
  if (!memory.has(key)) {
    memory.set(key, new Promise((resolve) => {
      queue.push({ key, getFile, resolve });
      pump();
    }));
  }
  return memory.get(key);
}

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const job = queue.shift();
    let url = null;
    try {
      let blob = await cacheGet(job.key);
      if (!blob) {
        blob = await makeThumbnail(await job.getFile());
        if (blob) await cachePut(job.key, blob);
      }
      if (blob) url = URL.createObjectURL(blob);
    } catch (err) {
      console.warn('thumbnail failed', job.key, err);
    }
    job.resolve(url);
    await new Promise((r) => setTimeout(r, 0)); // let the UI breathe between files
  }
  running = false;
}

async function makeThumbnail(file) {
  if (!file || file.size > MAX_READ_BYTES) return null;
  const buffer = await file.arrayBuffer();
  if (detectKind(file.name, buffer) === '3mf') {
    const embedded = embeddedPicture(buffer);
    if (embedded) return embedded;
  }
  if (file.size > MAX_RENDER_BYTES) return null;
  return renderPreview(buffer, file.name);
}

// ---------- pictures stored inside 3MF files ----------
const PICTURE_PREFERENCE = [
  /^metadata\/plate_1\.png$/i,     // Bambu Studio / Orca Slicer
  /^metadata\/thumbnail\.png$/i,   // PrusaSlicer, Cura, SolidCraft, …
  /^metadata\/plate_\d+\.png$/i,
  /^metadata\/[^/]*thumbnail[^/]*\.(png|jpe?g)$/i,
];

function embeddedPicture(buffer) {
  let files;
  try {
    // Only inflate the pictures, not the (possibly huge) model data.
    files = fflate.unzipSync(new Uint8Array(buffer), {
      filter: (f) => /^\/?metadata\/[^/]+\.(png|jpe?g)$/i.test(f.name),
    });
  } catch {
    return null;
  }
  const names = Object.keys(files).map((n) => [n, n.replace(/^\//, '')]);
  for (const re of PICTURE_PREFERENCE) {
    const hit = names.find(([, clean]) => re.test(clean));
    if (hit && files[hit[0]].length > 100) {
      const type = /\.png$/i.test(hit[1]) ? 'image/png' : 'image/jpeg';
      return new Blob([files[hit[0]]], { type });
    }
  }
  return null;
}

// ---------- rendering our own preview ----------
let r3; // lazily created renderer, scene and camera
function renderer3D() {
  if (r3) return r3;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100000);
  camera.up.set(0, 0, 1);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.6));
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(0.6, -0.4, 1);
  camera.add(key);
  camera.add(key.target);
  scene.add(camera);
  r3 = { renderer, scene, camera };
  return r3;
}

async function renderPreview(buffer, name) {
  const { object } = parseModel(buffer, name);
  const { renderer, scene, camera } = renderer3D();
  scene.add(object);
  try {
    object.updateMatrixWorld(true);
    const sphere = new THREE.Box3().setFromObject(object).getBoundingSphere(new THREE.Sphere());
    const r = Math.max(sphere.radius, 0.5);
    const dist = (r / Math.sin(THREE.MathUtils.degToRad(camera.fov) / 2)) * 1.02;
    const dir = new THREE.Vector3(0.75, -1, 0.7).normalize();
    camera.position.copy(sphere.center).addScaledVector(dir, dist);
    camera.near = dist / 1000;
    camera.far = dist * 100;
    camera.lookAt(sphere.center);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
    return await new Promise((resolve) => renderer.domElement.toBlob(resolve, 'image/png'));
  } finally {
    scene.remove(object);
    disposeObject(object);
  }
}

// ---------- IndexedDB cache ----------
let dbPromise;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('viewer-thumbnails', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('thumbs');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch(() => null);
  }
  return dbPromise;
}

async function cacheGet(key) {
  try {
    const d = await db();
    if (!d) return null;
    return await new Promise((resolve) => {
      const req = d.transaction('thumbs').objectStore('thumbs').get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function cachePut(key, blob) {
  try {
    const d = await db();
    if (!d) return;
    d.transaction('thumbs', 'readwrite').objectStore('thumbs').put(blob, key);
  } catch { /* cache is optional */ }
}
