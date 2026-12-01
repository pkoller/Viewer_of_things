// Turns the bytes of an STL or 3MF file into a three.js object.
// Shared by the main 3D view and the thumbnail renderer.
import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { parse3MF } from './threemf.js';

// 3D-printing files use millimetres with Z pointing up, so the whole app is Z-up.
THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

export const MODEL_EXTENSIONS = ['stl', '3mf'];
export const isModelName = (name) => MODEL_EXTENSIONS.includes(extOf(name));
const extOf = (name) => ((name || '').split('.').pop() || '').toLowerCase();

export function detectKind(name, buffer) {
  const ext = extOf(name);
  if (ext === '3mf' || ext === 'stl') return ext;
  // Unknown name (e.g. shared without one): 3MF files are ZIPs, which start with "PK".
  const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  return head[0] === 0x50 && head[1] === 0x4b ? '3mf' : 'stl';
}

/** @returns {{object: THREE.Object3D, hasColors: boolean}} */
export function parseModel(buffer, name) {
  return detectKind(name, buffer) === '3mf' ? to3MF(buffer) : parseSTL(buffer);
}

function to3MF(buffer) {
  const { group, hasColors } = parse3MF(buffer);
  return { object: group, hasColors };
}

function parseSTL(buffer) {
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
  return { object: new THREE.Mesh(geometry, material), hasColors: !!geometry.hasColors };
}

/** Free the GPU/CPU memory held by an object returned from parseModel. */
export function disposeObject(object) {
  object.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry.dispose();
    const mats = new Set([o.material, o.userData.originalMaterial, o.userData.overrideMaterial].flat());
    mats.forEach((m) => m && m.dispose());
  });
}
