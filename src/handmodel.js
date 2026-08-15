import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

import { createSpideyMaterial } from './spidey-material.js';

/**
 * Drives a rigged hand mesh from WebXR hand joints.
 *
 * The model ("Rigged hand" by Elena FF, CC-BY-SA-4.0) is rigged, but to nobody's
 * convention but its own: 69 bones named things like `index_02.R_018`, half of
 * them IK controls, and a right hand only.
 *
 * Three things about this asset were only discoverable by measuring it, and all
 * three produced visibly broken hands first:
 *
 *  1. **The node transforms are not the bind pose.** The exported pose has the
 *     index distal bone at x = -0.63 while the mesh's entire thin axis spans
 *     -0.26 to 0.16 — the skeleton as posed in the file is nowhere near the
 *     geometry. The authoritative rest reference is `inverse(boneInverse)`, the
 *     pose the mesh is actually bound in. Corrections computed against the node
 *     pose put a permanent twist in every finger.
 *
 *  2. **The `_tip` bones are not bound at all.** Their inverse bind matrices are
 *     identity, so they bind at the origin. They are unusable as direction
 *     targets and as a measuring stick — measuring the hand to a tip gave 2.07
 *     against a true 1.35, and the hand rendered a fifth too small. Tips are
 *     ignored on the model side and synthesised by extending the last phalanx.
 *
 *  3. **The four `_base` bones are zero-length** and share one palm point, so
 *     index and pinky metacarpals return identical positions and any palm
 *     normal taken across them is exactly zero.
 *
 * **Orientation.** Rotations are derived, not copied: the two skeletons do not
 * agree on which way a bone's axes point and nothing declares the model's. For
 * each bone we build an orthonormal frame from the direction to its child joint
 * plus a reference "up", do the same in the bind pose, and store the difference
 * once. At runtime, live frame times that stored correction is the bone's world
 * rotation — no knowledge of either convention required.
 *
 * The up reference is *propagated along each finger* rather than taken from the
 * palm for every bone. A single global up fails exactly when it matters: curl a
 * finger far enough and its direction lines up with the palm normal, the cross
 * product collapses, and the bone spins. Carrying each bone's frame down to the
 * next keeps consecutive bones near-parallel and the basis well conditioned.
 *
 * **Handedness.** The left hand is the right one inside a group scaled -1 in X.
 * A reflection is not a rotation, so quaternion maths in world space would be
 * quietly wrong. Every calculation instead happens in that group's local space,
 * reached through the inverse of its world matrix, which cancels the reflection
 * exactly. Live joints converted into that space arrive pre-mirrored — precisely
 * the target a right-hand model needs — so one code path drives both hands.
 */

const MODEL_URL = './rigged_hand/scene.gltf';

/**
 * WebXR joint → bone. Tips are deliberately absent: this rig's `_tip` bones are
 * unbound and bind at the origin.
 */
export const BONE_MAP = {
  wrist: 'pulse.R_01',

  // The thumb has a bone spare — WebXR gives it no intermediate phalanx — so
  // its chain shifts up one and `thumb_base` is left at its rest pose.
  'thumb-metacarpal': 'thumb_01.R_08',
  'thumb-phalanx-proximal': 'thumb_02.R_09',
  'thumb-phalanx-distal': 'thumb_03.R_010',

  'index-finger-metacarpal': 'index_base.R_012',
  'index-finger-phalanx-proximal': 'index_01.R_017',
  'index-finger-phalanx-intermediate': 'index_02.R_018',
  'index-finger-phalanx-distal': 'index_03.R_019',

  'middle-finger-metacarpal': 'middle_base.R_020',
  'middle-finger-phalanx-proximal': 'middle_01.R_025',
  'middle-finger-phalanx-intermediate': 'middle_02.R_026',
  'middle-finger-phalanx-distal': 'middle_03.R_027',

  'ring-finger-metacarpal': 'ring_base.R_028',
  'ring-finger-phalanx-proximal': 'ring_01.R_033',
  'ring-finger-phalanx-intermediate': 'ring_02.R_034',
  'ring-finger-phalanx-distal': 'ring_03.R_035',

  'pinky-finger-metacarpal': 'pinky_base.R_036',
  'pinky-finger-phalanx-proximal': 'pinky_01.R_041',
  'pinky-finger-phalanx-intermediate': 'pinky_02.R_042',
  'pinky-finger-phalanx-distal': 'pinky_03.R_043',
};

const FINGERS = [
  {
    chain: ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal'],
    tip: 'thumb-tip',
  },
  ...['index', 'middle', 'ring', 'pinky'].map((f) => ({
    chain: [
      `${f}-finger-metacarpal`,
      `${f}-finger-phalanx-proximal`,
      `${f}-finger-phalanx-intermediate`,
      `${f}-finger-phalanx-distal`,
    ],
    tip: `${f}-finger-tip`,
  })),
];

/** The wrist points at the middle knuckle. */
const WRIST_TARGET = 'middle-finger-metacarpal';

/**
 * Landmarks used to size the model to the wearer. Deliberately the distal
 * phalanx and not the fingertip — see note 2 above.
 */
const SPAN_FROM = 'wrist';
const SPAN_TO = 'middle-finger-phalanx-distal';

export const normalise = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

const _m = new THREE.Matrix4();
const _mInv = new THREE.Matrix4();
const _parent = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _scl = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qParent = new THREE.Quaternion();
const _axisX = new THREE.Vector3();
const _axisY = new THREE.Vector3();
const _axisZ = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _up = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _basis = new THREE.Matrix4();

/**
 * Orthonormal frame from a direction plus an up hint, and the transported up
 * for the next bone down the chain written back into `up`.
 *
 * The bone's roll is not observable from joint positions alone, so the up hint
 * supplies it — the same hint at bind time and at runtime, so any error cancels.
 */
function frameFrom(dir, up, out) {
  _axisZ.copy(dir);
  if (_axisZ.lengthSq() < 1e-12) return false;
  _axisZ.normalize();

  _axisX.crossVectors(up, _axisZ);
  if (_axisX.lengthSq() < 1e-9) {
    // Bone parallel to the hint. Should not happen once the up is propagated,
    // but pick any perpendicular rather than emit a basis full of NaNs.
    _axisX.set(1, 0, 0).cross(_axisZ);
    if (_axisX.lengthSq() < 1e-9) _axisX.set(0, 1, 0).cross(_axisZ);
  }
  _axisX.normalize();
  _axisY.crossVectors(_axisZ, _axisX);

  _basis.makeBasis(_axisX, _axisY, _axisZ);
  out.setFromRotationMatrix(_basis);

  // Carry this bone's up down the chain, so a curled finger never lines its
  // direction up with the reference.
  up.copy(_axisY);
  return true;
}

let loadPromise = null;

/** Load once; every hand is a skeleton-aware clone of the same asset. */
export function loadHandAsset() {
  if (!loadPromise) {
    loadPromise = new GLTFLoader().loadAsync(MODEL_URL).then((gltf) => {
      gltf.scene.updateMatrixWorld(true);
      return gltf.scene;
    });
  }
  return loadPromise;
}

export class RiggedHand {
  /**
   * @param {THREE.Object3D} parent typically the per-hand group on the rig
   * @param {'left'|'right'} handedness
   */
  constructor(parent, handedness) {
    this.handedness = handedness;
    this.ready = false;
    this.scaled = false;

    // The reflection for the left hand lives here and nowhere else.
    this.wrapper = new THREE.Group();
    this.wrapper.visible = false;
    parent.add(this.wrapper);

    /** joint name → { bone, correction } */
    this.bones = new Map();
    /** joint name → position, in wrapper space, refreshed per frame. */
    this.live = new Map();
    /** Preallocated frames and position slots, so a 90 Hz loop allocates nothing. */
    this.frames = new Map();
    this.spare = new Map();
    this.modelSpan = 0;

    loadHandAsset()
      .then((template) => this.build(template))
      .catch((err) => {
        console.warn('[web-slinger] hand model unavailable, using joint spheres:', err?.message ?? err);
      });
  }

  build(template) {
    const root = cloneSkinned(template);

    const material = createSpideyMaterial();
    let skinned = null;
    root.traverse((obj) => {
      if (!obj.isMesh && !obj.isSkinnedMesh) return;
      if (obj.isSkinnedMesh && !skinned) skinned = obj;
      // The asset ships a 2.2 MB skin-tone texture set we are about to cover
      // entirely; drop it rather than keep it resident.
      const old = obj.material;
      for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'specularMap']) old?.[key]?.dispose();
      old?.dispose?.();
      obj.material = material;
      // A hand fills the view from 30 cm; culling it by a stale bounding sphere
      // makes it vanish exactly when you look at it.
      obj.frustumCulled = false;
    });

    this.wrapper.add(root);
    this.root = root;
    this.wrapper.updateMatrixWorld(true);

    if (!skinned) {
      console.warn('[web-slinger] hand asset has no skinned mesh');
      return;
    }

    // Index every bone by a normalised name — GLTFLoader strips dots, so
    // `thumb_01.R_08` arrives as `thumb_01R_08`.
    const byName = new Map();
    const bindByName = new Map();
    const skeleton = skinned.skeleton;
    skeleton.bones.forEach((bone, i) => {
      const key = normalise(bone.name);
      byName.set(key, bone);
      // The pose the mesh is bound in — the only rest reference that agrees
      // with the geometry. The node transforms in this file do not.
      bindByName.set(key, new THREE.Matrix4().copy(skeleton.boneInverses[i]).invert());
    });

    const bone = (joint) => byName.get(normalise(BONE_MAP[joint] ?? ''));
    const bind = (joint) => bindByName.get(normalise(BONE_MAP[joint] ?? ''));

    const restPos = new Map();
    for (const joint of Object.keys(BONE_MAP)) {
      const matrix = bind(joint);
      if (matrix) restPos.set(joint, new THREE.Vector3().setFromMatrixPosition(matrix));
    }

    // Tips are unbound in this rig, so extend the last phalanx instead. At the
    // bind pose the fingers are straight, which makes this a good stand-in for
    // the direction the distal bone actually points.
    for (const { chain, tip } of FINGERS) {
      const last = restPos.get(chain[chain.length - 1]);
      const previous = restPos.get(chain[chain.length - 2]);
      if (!last || !previous) continue;
      restPos.set(tip, last.clone().add(_a.subVectors(last, previous).multiplyScalar(0.6)));
    }

    const missing = Object.keys(BONE_MAP).filter((j) => !bone(j));
    if (missing.length) {
      console.warn(`[web-slinger] ${missing.length} bones unmatched, e.g. ${missing.slice(0, 3).join(', ')}`);
    }

    const restFrames = new Map();
    if (!this.computeFrames(restPos, restFrames)) {
      console.warn('[web-slinger] could not build the bind-pose frames');
      return;
    }

    for (const [joint, frame] of restFrames) {
      const target = bone(joint);
      const matrix = bind(joint);
      if (!target || !matrix) continue;

      matrix.decompose(_pos, _q, _scl);
      // The fixed difference between "where this bone points in the bind pose"
      // and "the frame our rule builds for it". Applied at runtime it
      // reproduces the model's own convention without us ever naming it.
      // correction = restFrame⁻¹ · boneBind, so that liveFrame · correction
      // reproduces the bone. Order matters: the mirrored form is a different
      // rotation entirely.
      this.bones.set(joint, { bone: target, correction: frame.clone().invert().multiply(_q) });
    }

    const from = restPos.get(SPAN_FROM);
    const to = restPos.get(SPAN_TO);
    this.modelSpan = from && to ? from.distanceTo(to) : 0;

    this.ready = this.bones.size > 0 && this.modelSpan > 0;
  }

  /**
   * Palm normal across the hand. Supplies the roll that bone directions alone
   * cannot, and its sign follows the hand automatically because bind pose and
   * runtime are measured in the same space.
   *
   * Tried in order, because this rig's four `_base` bones are zero-length and
   * share a point, so the metacarpals alone give a zero cross product.
   */
  palmNormal(positions, out) {
    const wrist = positions.get('wrist');
    if (!wrist) return false;

    const pairs = [
      ['index-finger-phalanx-proximal', 'pinky-finger-phalanx-proximal'],
      ['index-finger-metacarpal', 'pinky-finger-metacarpal'],
      ['index-finger-phalanx-distal', 'pinky-finger-phalanx-distal'],
    ];

    for (const [indexName, pinkyName] of pairs) {
      const index = positions.get(indexName);
      const pinky = positions.get(pinkyName);
      if (!index || !pinky) continue;

      _a.subVectors(index, wrist);
      _b.subVectors(pinky, wrist);
      out.crossVectors(_a, _b);
      if (out.lengthSq() > 1e-10) {
        out.normalize();
        return true;
      }
    }
    return false;
  }

  /**
   * Frame for every driven bone, from a set of joint positions. Used unchanged
   * for the bind pose and for each live frame — that symmetry is what lets the
   * stored correction cancel out both conventions.
   */
  computeFrames(positions, out) {
    if (!this.palmNormal(positions, _up)) return false;

    const frameFor = (joint) => {
      let frame = out.get(joint);
      if (!frame) out.set(joint, (frame = new THREE.Quaternion()));
      return frame;
    };

    const wrist = positions.get('wrist');
    const wristTarget = positions.get(WRIST_TARGET);
    if (!wrist || !wristTarget) return false;

    _dir.subVectors(wristTarget, wrist);
    if (!frameFrom(_dir, _up, frameFor('wrist'))) return false;
    // `_up` now holds the wrist's own up, which seeds every finger so the whole
    // hand's roll is anchored to the wrist and turns with it.
    const seed = _up.clone();

    for (const { chain, tip } of FINGERS) {
      _up.copy(seed);
      for (let i = 0; i < chain.length; i++) {
        const joint = chain[i];
        const from = positions.get(joint);
        const to = positions.get(chain[i + 1] ?? tip);
        if (!from || !to) break;

        _dir.subVectors(to, from);
        if (!frameFrom(_dir, _up, frameFor(joint))) break;
      }
    }
    return true;
  }

  hide() {
    this.wrapper.visible = false;
  }

  /**
   * @param {Object} joints three.js `hand.joints`, keyed by WebXR joint name
   * @returns {boolean} whether the model was posed this frame
   */
  update(joints) {
    if (!this.ready || !joints || !joints['wrist']) return false;

    // Size the model to the wearer, once. Measured in world metres against the
    // model's own span, so it lands right whatever the asset's unit scale is —
    // this one arrives as a two-metre hand.
    if (!this.scaled) {
      const from = joints[SPAN_FROM];
      const to = joints[SPAN_TO];
      if (!from || !to) return false;
      const liveSpan = from.getWorldPosition(_a).distanceTo(to.getWorldPosition(_b));
      if (!(liveSpan > 0.02)) return false;

      const scale = liveSpan / this.modelSpan;
      this.wrapper.scale.set(this.handedness === 'left' ? -scale : scale, scale, scale);
      this.scaled = true;
    }

    this.wrapper.updateWorldMatrix(true, true);
    _mInv.copy(this.wrapper.matrixWorld).invert();

    // Every live joint, in wrapper space. For the left hand the inverse carries
    // the -1 in X, so these arrive already mirrored — exactly the target a
    // right-hand model needs.
    this.live.clear();
    for (const { chain, tip } of FINGERS) for (const joint of [...chain, tip]) this.sample(joints, joint);
    this.sample(joints, 'wrist');

    if (!this.computeFrames(this.live, this.frames)) return false;

    // Parents strictly before children: each bone reads its parent's world
    // matrix, which the previous iteration has already refreshed.
    for (const joint of ['wrist', ...FINGERS.flatMap((f) => f.chain)]) {
      const entry = this.bones.get(joint);
      const frame = this.frames.get(joint);
      if (!entry || !frame) continue;

      const bone = entry.bone;
      _q.copy(frame).multiply(entry.correction); // desired rotation, wrapper space

      _parent.multiplyMatrices(_mInv, bone.parent.matrixWorld);
      _parent.decompose(_pos, _qParent, _scl);
      bone.quaternion.copy(_qParent.invert()).multiply(_q);

      // Only the wrist is positioned; every other bone keeps the model's own
      // length, so the mesh is never stretched to the wearer's proportions.
      if (joint === 'wrist') {
        const target = this.live.get('wrist');
        if (target) {
          _parent.multiplyMatrices(_mInv, bone.parent.matrixWorld).invert();
          bone.position.copy(target).applyMatrix4(_parent);
        }
      }

      bone.updateMatrix();
      bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
    }

    this.wrapper.visible = true;
    return true;
  }

  sample(joints, joint) {
    const object = joints[joint];
    if (!object) return;
    object.getWorldPosition(_a).applyMatrix4(_mInv);
    let slot = this.spare.get(joint);
    if (!slot) this.spare.set(joint, (slot = new THREE.Vector3()));
    this.live.set(joint, slot.copy(_a));
  }
}
