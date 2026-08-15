#!/usr/bin/env node
/**
 * Is this .glb rigged, and can WebXR hand tracking drive it?
 *
 *   node tools/inspect-glb.mjs path/to/hand.glb
 *
 * "Rigged" for our purposes means three specific things, and a model can have
 * the first without the others:
 *
 *   1. A `skins` array — a skeleton exists.
 *   2. Mesh primitives carrying JOINTS_0 / WEIGHTS_0 — the geometry is actually
 *      bound to that skeleton rather than sitting next to it.
 *   3. Joint names matching the WebXR hand spec — otherwise the bones are real
 *      but nothing in this project knows which is which, and you need a
 *      retarget map from their names to the 25 the spec defines.
 *
 * Most "Spider-Man hand" models on asset sites are static sculpts: a posed mesh
 * with no skeleton at all. Those look right standing still and cannot move a
 * finger. This tells you which you have before you wire anything up.
 *
 * Zero dependencies — a .glb is a tiny binary container around a JSON chunk.
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

/** The 25 joints WebXR defines, in spec spelling. */
const WEBXR_JOINTS = [
  'wrist',
  'thumb-metacarpal',
  'thumb-phalanx-proximal',
  'thumb-phalanx-distal',
  'thumb-tip',
  'index-finger-metacarpal',
  'index-finger-phalanx-proximal',
  'index-finger-phalanx-intermediate',
  'index-finger-phalanx-distal',
  'index-finger-tip',
  'middle-finger-metacarpal',
  'middle-finger-phalanx-proximal',
  'middle-finger-phalanx-intermediate',
  'middle-finger-phalanx-distal',
  'middle-finger-tip',
  'ring-finger-metacarpal',
  'ring-finger-phalanx-proximal',
  'ring-finger-phalanx-intermediate',
  'ring-finger-phalanx-distal',
  'ring-finger-tip',
  'pinky-finger-metacarpal',
  'pinky-finger-phalanx-proximal',
  'pinky-finger-phalanx-intermediate',
  'pinky-finger-phalanx-distal',
  'pinky-finger-tip',
];

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/inspect-glb.mjs <file.glb|file.gltf>');
  process.exit(1);
}

const buffer = readFileSync(file);

/** Pull the JSON chunk out of a GLB container, or parse a plain .gltf. */
function readGltf(buf) {
  const magic = buf.length >= 4 ? buf.readUInt32LE(0) : 0;
  if (magic !== 0x46546c67) return JSON.parse(buf.toString('utf8')); // 'glTF'

  let offset = 12; // magic, version, total length
  while (offset + 8 <= buf.length) {
    const chunkLength = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (chunkType === 0x4e4f534a) return JSON.parse(buf.toString('utf8', start, start + chunkLength)); // 'JSON'
    offset = start + chunkLength + ((4 - (chunkLength % 4)) % 4);
  }
  throw new Error('no JSON chunk found — not a valid GLB');
}

const gltf = readGltf(buffer);
const nodes = gltf.nodes || [];
const skins = gltf.skins || [];
const meshes = gltf.meshes || [];

const jointIndices = new Set(skins.flatMap((skin) => skin.joints || []));
const jointNames = [...jointIndices].map((i) => nodes[i]?.name ?? `node${i}`);

const skinnedPrimitives = meshes.flatMap((mesh) =>
  (mesh.primitives || []).filter((p) => p.attributes && 'JOINTS_0' in p.attributes && 'WEIGHTS_0' in p.attributes)
);

const normalise = (name) => name.toLowerCase().replace(/[\s_.]+/g, '-');
const present = new Set(jointNames.map(normalise));
const matched = WEBXR_JOINTS.filter((j) => present.has(j));

const mb = (buffer.length / 1024 / 1024).toFixed(1);

console.log(`\n  ${basename(file)}  ${mb} MB`);
console.log(`  generator: ${gltf.asset?.generator ?? 'unknown'}\n`);

console.log(`  meshes            ${meshes.length}`);
console.log(`  nodes             ${nodes.length}`);
console.log(`  skins             ${skins.length}`);
console.log(`  skinned prims     ${skinnedPrimitives.length}`);
console.log(`  joints            ${jointNames.length}`);
console.log(`  animations        ${(gltf.animations || []).length}`);
console.log(`  morph targets     ${meshes.reduce((n, m) => n + (m.primitives || []).reduce((k, p) => k + (p.targets?.length || 0), 0), 0)}`);

if (jointNames.length) {
  console.log(`\n  joint names (first 30):`);
  for (const name of jointNames.slice(0, 30)) console.log(`    ${name}`);
  if (jointNames.length > 30) console.log(`    … ${jointNames.length - 30} more`);
}

console.log(`\n  WebXR joints matched by name   ${matched.length} / 25`);
if (matched.length && matched.length < 25) {
  const missing = WEBXR_JOINTS.filter((j) => !present.has(j));
  console.log(`  missing: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` … +${missing.length - 8}` : ''}`);
}

console.log('');
if (skins.length === 0 || skinnedPrimitives.length === 0) {
  console.log('  VERDICT  Not rigged — a static sculpt.');
  console.log('           Fingers cannot move. Usable as a fixed prop attached to the');
  console.log('           wrist, but not as a tracked hand. Rig it in Blender first.');
} else if (matched.length === 25) {
  console.log('  VERDICT  Rigged, and named to the WebXR spec. Drop-in.');
} else if (matched.length > 0) {
  console.log(`  VERDICT  Rigged, partially WebXR-named (${matched.length}/25).`);
  console.log('           Needs a retarget map for the rest.');
} else {
  console.log(`  VERDICT  Rigged with ${jointNames.length} bones, but none use WebXR names.`);
  console.log('           Usable — write a map from these bone names to the 25 spec');
  console.log('           joints listed in src/hands.js FINGER_CHAINS.');
}
console.log('');
