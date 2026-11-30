// A small 3MF reader that also understands the multi-file layout used by
// Bambu Studio / Orca Slicer (objects stored in 3D/Objects/*.model and pulled
// in through components with a p:path attribute), plus their filament colours.
import * as THREE from 'three';
import * as fflate from './vendor/three/examples/jsm/libs/fflate.module.js';

const UNITS = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

export function parse3MF(buffer) {
  let zip;
  try {
    zip = fflate.unzipSync(new Uint8Array(buffer));
  } catch {
    throw new Error('not a valid 3MF (could not unzip)');
  }

  // Case-insensitive file lookup; paths in 3MF may or may not start with "/".
  const files = new Map();
  for (const name of Object.keys(zip)) files.set(name.replace(/^\/+/, '').toLowerCase(), zip[name]);
  const decoder = new TextDecoder();
  const readText = (path) => {
    const data = files.get(path.replace(/^\/+/, '').toLowerCase());
    return data ? decoder.decode(data) : null;
  };
  const parseXML = (text) => new DOMParser().parseFromString(text, 'application/xml');

  const rootPath = findRootModel(readText, parseXML, files);
  if (!rootPath) {
    if ([...files.keys()].some((f) => f.endsWith('.gcode'))) {
      throw new Error('this is a sliced print file (G-code only) with no 3D model inside');
    }
    throw new Error('no 3D model found inside this 3MF');
  }

  const models = new Map();
  const loadModel = (path) => {
    const key = path.replace(/^\/+/, '').toLowerCase();
    if (models.has(key)) return models.get(key);
    const text = readText(key);
    if (text == null) throw new Error(`missing part ${path}`);
    const model = indexModel(parseXML(text));
    models.set(key, model);
    return model;
  };

  const root = loadModel(rootPath);
  const scale = UNITS[root.unit] ?? 1;
  const slicer = readSlicerColors(readText, parseXML);

  const group = new THREE.Group();
  let hasColors = false;

  // Walk an object (mesh or components) and add meshes to the group.
  const addObject = (path, id, matrix, ctx, depth) => {
    if (depth > 32) throw new Error('component nesting too deep');
    const model = loadModel(path);
    const el = model.objects.get(id);
    if (!el) throw new Error(`object ${id} not found in ${path}`);
    if (el.getAttribute('type') && !['model', 'solidsupport'].includes(el.getAttribute('type'))) return;

    const meshEl = child(el, 'mesh');
    if (meshEl) {
      const mesh = buildMesh(model, el, meshEl, matrix, ctx.fallbackColor);
      if (mesh) {
        if (mesh.userData.colored) hasColors = true;
        group.add(mesh);
      }
      return;
    }
    const comps = child(el, 'components');
    if (!comps) return;
    for (const c of children(comps, 'component')) {
      const objectId = c.getAttribute('objectid');
      const subPath = attrByLocalName(c, 'path') || path;
      let subCtx = ctx;
      if (depth === 0 && slicer) {
        const part = slicer.parts.get(`${ctx.topId}/${objectId}`);
        if (part && part.subtype && part.subtype !== 'normal_part') continue; // modifiers, blockers…
        if (part && part.color) subCtx = { ...ctx, fallbackColor: part.color };
      }
      const m = matrix.clone().multiply(parseTransform(c.getAttribute('transform')));
      addObject(subPath, objectId, m, subCtx, depth + 1);
    }
  };

  const items = root.build;
  if (!items.length) throw new Error('3MF has nothing in its build plate');
  for (const item of items) {
    const id = item.getAttribute('objectid');
    const m = new THREE.Matrix4().makeScale(scale, scale, scale)
      .multiply(parseTransform(item.getAttribute('transform')));
    const fallbackColor = slicer?.objects.get(id) ?? null;
    const itemPath = attrByLocalName(item, 'path') || rootPath;
    addObject(itemPath, id, m, { topId: id, fallbackColor }, 0);
  }

  if (!group.children.length) throw new Error('no printable objects found in this 3MF');
  return { group, hasColors };
}

// ---------- helpers ----------

function findRootModel(readText, parseXML, files) {
  const rels = readText('_rels/.rels');
  if (rels) {
    for (const r of parseXML(rels).getElementsByTagNameNS('*', 'Relationship')) {
      const type = r.getAttribute('Type') || '';
      const target = r.getAttribute('Target') || '';
      if (/3dmodel$/i.test(type) && files.has(target.replace(/^\/+/, '').toLowerCase())) return target;
    }
  }
  if (files.has('3d/3dmodel.model')) return '3D/3dmodel.model';
  return [...files.keys()].find((f) => f.startsWith('3d/') && f.endsWith('.model')) || null;
}

function indexModel(doc) {
  if (doc.getElementsByTagName('parsererror').length) throw new Error('3MF contains broken XML');
  const modelEl = doc.documentElement;
  const objects = new Map();
  const colors = new Map(); // resource id -> [THREE.Color]
  const resources = child(modelEl, 'resources');
  if (resources) {
    for (const el of resources.children) {
      const id = el.getAttribute('id');
      switch (el.localName) {
        case 'object':
          objects.set(id, el);
          break;
        case 'basematerials':
          colors.set(id, children(el, 'base').map((b) => parseColor(b.getAttribute('displaycolor'))));
          break;
        case 'colorgroup':
          colors.set(id, children(el, 'color').map((c) => parseColor(c.getAttribute('color'))));
          break;
      }
    }
  }
  const buildEl = child(modelEl, 'build');
  return {
    unit: (modelEl.getAttribute('unit') || 'millimeter').toLowerCase(),
    objects,
    colors,
    build: buildEl ? children(buildEl, 'item') : [],
  };
}

function buildMesh(model, objectEl, meshEl, matrix, fallbackColor) {
  const vertsEl = child(meshEl, 'vertices');
  const trisEl = child(meshEl, 'triangles');
  if (!vertsEl || !trisEl) return null;

  const vEls = vertsEl.children;
  const verts = new Float32Array(vEls.length * 3);
  for (let i = 0; i < vEls.length; i++) {
    const v = vEls[i];
    verts[i * 3] = +v.getAttribute('x');
    verts[i * 3 + 1] = +v.getAttribute('y');
    verts[i * 3 + 2] = +v.getAttribute('z');
  }

  const objPid = objectEl.getAttribute('pid');
  const objIndex = objectEl.getAttribute('pindex') ?? '0';
  const lookup = (pid, idx) => {
    const group = pid != null ? model.colors.get(pid) : null;
    return group ? group[+idx] || null : null;
  };
  const objColor = lookup(objPid, objIndex);

  const tEls = trisEl.children;
  const n = tEls.length;
  const pos = new Float32Array(n * 9);
  let col = null;
  let firstColor;
  let uniform = true;

  for (let t = 0; t < n; t++) {
    const tri = tEls[t];
    const a = +tri.getAttribute('v1'), b = +tri.getAttribute('v2'), c = +tri.getAttribute('v3');
    pos.set(verts.subarray(a * 3, a * 3 + 3), t * 9);
    pos.set(verts.subarray(b * 3, b * 3 + 3), t * 9 + 3);
    pos.set(verts.subarray(c * 3, c * 3 + 3), t * 9 + 6);

    const p1 = tri.getAttribute('p1');
    const pid = tri.getAttribute('pid') ?? objPid;
    const color = p1 != null ? lookup(pid, p1) : objColor;
    if (t === 0) firstColor = color;
    if (color !== firstColor && !(color && firstColor && color.equals(firstColor))) uniform = false;
    if (!uniform && !col) {
      // Colours differ per triangle: switch to vertex colours, back-filling earlier triangles.
      col = new Float32Array(n * 9);
      for (let k = 0; k < t; k++) writeColor(col, k, firstColor);
    }
    if (col) writeColor(col, t, color);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (col) geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geometry.applyMatrix4(matrix);
  if (matrix.determinant() < 0) flipWinding(geometry);
  geometry.computeVertexNormals();

  const ownColor = col ? null : firstColor;
  const color = ownColor || fallbackColor;
  const material = new THREE.MeshStandardMaterial({
    color: col ? 0xffffff : color || 0xe8590c,
    vertexColors: !!col,
    roughness: 0.55,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = objectEl.getAttribute('name') || '';
  mesh.userData.colored = !!(col || color);
  return mesh;
}

const GREY = new THREE.Color(0xb0b0b0);
function writeColor(arr, t, color) {
  const c = color || GREY;
  for (let k = 0; k < 3; k++) {
    arr[t * 9 + k * 3] = c.r;
    arr[t * 9 + k * 3 + 1] = c.g;
    arr[t * 9 + k * 3 + 2] = c.b;
  }
}

function flipWinding(geometry) {
  for (const name of ['position', 'color']) {
    const attr = geometry.getAttribute(name);
    if (!attr) continue;
    const a = attr.array;
    for (let i = 0; i < a.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const tmp = a[i + 3 + k];
        a[i + 3 + k] = a[i + 6 + k];
        a[i + 6 + k] = tmp;
      }
    }
  }
}

function parseTransform(str) {
  const m = new THREE.Matrix4();
  if (!str) return m;
  const v = str.trim().split(/\s+/).map(Number);
  if (v.length !== 12 || v.some(Number.isNaN)) return m;
  // 3MF stores the 3x4 matrix row-by-row for row vectors; three.js uses column vectors.
  m.set(
    v[0], v[3], v[6], v[9],
    v[1], v[4], v[7], v[10],
    v[2], v[5], v[8], v[11],
    0, 0, 0, 1,
  );
  return m;
}

function parseColor(str) {
  if (!str) return null;
  const hex = str.trim().replace('#', '');
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) return null;
  return new THREE.Color().setStyle('#' + hex.slice(0, 6), THREE.SRGBColorSpace);
}

// Bambu Studio / Orca Slicer keep filament colours in project_settings.config (JSON)
// and which filament each object/part uses in model_settings.config (XML).
function readSlicerColors(readText, parseXML) {
  const settingsText = readText('Metadata/model_settings.config');
  if (!settingsText) return null;
  let filaments = [];
  try {
    const proj = JSON.parse(readText('Metadata/project_settings.config') || '{}');
    filaments = (proj.filament_colour || []).map(parseColor);
  } catch { /* no colours, still use part types */ }

  const doc = parseXML(settingsText);
  const objects = new Map();
  const parts = new Map();
  const extruderColor = (el) => {
    const md = children(el, 'metadata').find((m) => m.getAttribute('key') === 'extruder');
    const n = md ? parseInt(md.getAttribute('value'), 10) : 0;
    return n > 0 ? filaments[n - 1] || null : null;
  };
  for (const obj of doc.getElementsByTagName('object')) {
    const id = obj.getAttribute('id');
    const objColor = extruderColor(obj);
    if (objColor) objects.set(id, objColor);
    for (const part of children(obj, 'part')) {
      parts.set(`${id}/${part.getAttribute('id')}`, {
        subtype: part.getAttribute('subtype'),
        color: extruderColor(part) || objColor,
      });
    }
  }
  return { objects, parts };
}

function child(el, name) {
  for (const c of el.children) if (c.localName === name) return c;
  return null;
}
function children(el, name) {
  return [...el.children].filter((c) => c.localName === name);
}
function attrByLocalName(el, name) {
  for (const a of el.attributes) if (a.localName === name && a.prefix) return a.value;
  return null;
}
