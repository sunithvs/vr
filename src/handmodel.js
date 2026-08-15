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
 * agree on which way a bone's axes point and nothing declares the model's.
 *
 * The wrist gets a constructed frame — direction to the middle knuckle, plus the
 * palm normal for roll — matched against the same frame in the bind pose. It is
 * the only bone whose roll is genuinely observable, because the palm is a plane.
 *
 * Every finger bone is then driven by a **shortest-arc** rotation: take the
 * direction it points in the bind pose, carry it through whatever rotation its
 * parents have already undergone, and rotate that onto the direction the live
 * joints demand. Shortest arc is the whole point — it is the unique rotation
 * with no twist about the bone's own axis, so nothing invents a roll, and each
 * finger simply inherits the wrist's.
 *
 * The earlier version built a frame per bone from a propagated up vector, and it
 * was subtly wrong in a way that only showed on a real hand. Any synthesised up
 * is exact only while the live pose matches the model's; once the wearer's
 * proportions differ — and this rig's metacarpals are all stacked on one palm
 * point, so they differ a lot — the invented roll drifts per bone and the
 * fingers splay and cross. Fingers have no independent roll to solve for, so
 * solving for one could only ever add error.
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
const _qTmp = new THREE.Quaternion();
const _delta = new THREE.Quaternion();
const _chainDelta = new THREE.Quaternion();
const _swing = new THREE.Quaternion();
const _predicted = new THREE.Vector3();
const _axisX = new THREE.Vector3();
const _axisY = new THREE.Vector3();
const _axisZ = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _up = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _basis = new THREE.Matrix4();

/**
 * Orthonormal frame from a direction plus an up hint. Used for the wrist only —
 * see the note above on why no finger gets one.
 *
 * Overwrites `up` with the orthogonalised axis, which the caller does not need.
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

const _identity = new THREE.Matrix4();

/** An identity inverse bind means the bone was never bound to the mesh. */
function isIdentity(matrix) {
  const a = matrix.elements;
  const b = _identity.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(a[i] - b[i]) > 1e-6) return false;
  return true;
}

let loadPromise = null;

const MODEL_BASE = MODEL_URL.slice(0, MODEL_URL.lastIndexOf('/') + 1);

/**
 * Load once; every hand is a skeleton-aware clone of the same asset.
 *
 * The glTF is edited before parsing to drop its images, textures and materials.
 * They amount to 2.2 MB of skin-tone maps that the procedural glove covers
 * completely — previously they were fetched, decoded, and then disposed on the
 * next line. Stripping the references means the browser never requests them,
 * which takes the download from 3.7 MB to about 1.5 MB.
 */
export function loadHandAsset() {
  if (loadPromise) return loadPromise;

  loadPromise = fetch(MODEL_URL)
    .then((response) => {
      if (!response.ok) throw new Error(`${response.status} fetching ${MODEL_URL}`);
      return response.json();
    })
    .then((json) => {
      delete json.images;
      delete json.textures;
      delete json.samplers;
      delete json.materials;
      for (const mesh of json.meshes ?? []) {
        for (const primitive of mesh.primitives ?? []) delete primitive.material;
      }

      return new Promise((resolve, reject) => {
        new GLTFLoader().parse(JSON.stringify(json), MODEL_BASE, resolve, reject);
      });
    })
    .then((gltf) => {
      gltf.scene.updateMatrixWorld(true);
      return gltf.scene;
    });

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

    /** joint name → { bone, bindQuat, bindDir } */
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

    // Put every bone back into its bind pose before anything else.
    //
    // Only 20 of the 69 bones are driven. The rest keep whatever the glTF node
    // data gave them — which for this asset is not the bind pose — and several
    // of the undriven ones are skinned: `hand.R_02` and `hand.R.001_011` are the
    // palm, `thumb_base.R_03` is the root of the thumb. Left alone they deform
    // the mesh permanently, which reads as a swollen thumb and a collapsed
    // knuckle line no matter how well the driven bones are retargeted.
    //
    // Depth-first, so a parent is already correct when its child is computed.
    _mInv.copy(this.wrapper.matrixWorld).invert();
    root.traverse((obj) => {
      if (!obj.isBone) return;
      const target = bindByName.get(normalise(obj.name));
      // Unbound helpers — the `_tip` bones — have identity inverse binds and no
      // skin weight. Leave them where they are rather than fold them onto the
      // origin.
      if (!target || isIdentity(target)) return;

      _parent.multiplyMatrices(_mInv, obj.parent.matrixWorld).invert();
      _m.multiplyMatrices(_parent, target);
      _m.decompose(obj.position, obj.quaternion, obj.scale);
      obj.updateMatrix();
      obj.matrixWorld.multiplyMatrices(obj.parent.matrixWorld, obj.matrix);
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

    // The wrist is the one bone whose roll is genuinely observable — the palm is
    // a plane — so it is the only one that gets a constructed frame.
    if (!this.palmNormal(restPos, _up)) {
      console.warn('[web-slinger] could not derive a bind-pose palm normal');
      return;
    }
    const wristBind = bind('wrist');
    const wristFrom = restPos.get('wrist');
    const wristTo = restPos.get(WRIST_TARGET);
    if (!wristBind || !wristFrom || !wristTo) return;

    _dir.subVectors(wristTo, wristFrom);
    const wristFrame = new THREE.Quaternion();
    if (!frameFrom(_dir, _up, wristFrame)) return;
    wristBind.decompose(_pos, _q, _scl);
    this.wrist = {
      bone: bone('wrist'),
      // correction = frame⁻¹ · bind, so liveFrame · correction reproduces it.
      correction: wristFrame.clone().invert().multiply(_q),
      bindQuat: _q.clone(),
    };
    if (!this.wrist.bone) return;

    // Every other bone stores only its bind rotation and the direction it points
    // in the bind pose. No frame, and so no invented roll.
    for (const { chain, tip } of FINGERS) {
      for (let i = 0; i < chain.length; i++) {
        const joint = chain[i];
        const target = bone(joint);
        const matrix = bind(joint);
        const from = restPos.get(joint);
        const to = restPos.get(chain[i + 1] ?? tip);
        if (!target || !matrix || !from || !to) continue;

        _dir.subVectors(to, from);
        if (_dir.lengthSq() < 1e-12) continue;

        matrix.decompose(_pos, _q, _scl);
        this.bones.set(joint, {
          bone: target,
          bindQuat: _q.clone(),
          bindDir: _dir.clone().normalize(),
        });
      }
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

    if (!this.palmNormal(this.live, _up)) return false;

    // --- the wrist ---------------------------------------------------
    const wristFrom = this.live.get('wrist');
    const wristTo = this.live.get(WRIST_TARGET);
    if (!wristFrom || !wristTo) return false;

    _dir.subVectors(wristTo, wristFrom);
    if (!frameFrom(_dir, _up, _q)) return false;
    _q.multiply(this.wrist.correction); // desired wrist rotation, wrapper space

    this.applyBone(this.wrist.bone, _q, wristFrom);

    // The rotation the wrist underwent relative to its bind pose. Every finger
    // inherits it, which is how the hand's roll reaches the fingers without any
    // of them having to invent one.
    _delta.copy(_q).multiply(_qTmp.copy(this.wrist.bindQuat).invert());

    // --- the fingers -------------------------------------------------
    for (const { chain, tip } of FINGERS) {
      _chainDelta.copy(_delta);

      for (let i = 0; i < chain.length; i++) {
        const joint = chain[i];
        const entry = this.bones.get(joint);
        const from = this.live.get(joint);
        const to = this.live.get(chain[i + 1] ?? tip);
        if (!entry || !from || !to) break;

        _dir.subVectors(to, from);
        if (_dir.lengthSq() < 1e-12) break;
        _dir.normalize();

        // Where this bone would point if it only inherited its parents' motion.
        _predicted.copy(entry.bindDir).applyQuaternion(_chainDelta);

        // Shortest arc onto where it must actually point. Shortest arc is the
        // whole trick: it is the unique rotation with no twist about the bone's
        // own axis, so nothing invents a roll. Constructing a frame instead
        // needs an up vector, and any up vector we can synthesise drifts as soon
        // as the live hand's proportions differ from the model's — which is
        // exactly when fingers splay and cross over.
        _swing.setFromUnitVectors(_predicted, _dir);
        _chainDelta.premultiply(_swing);

        _q.copy(_chainDelta).multiply(entry.bindQuat);
        this.applyBone(entry.bone, _q, null);
      }
    }

    this.wrapper.visible = true;
    return true;
  }

  /**
   * Write a bone's world-space rotation, converted through its parent, and
   * refresh its world matrix so the next bone down the chain reads it.
   *
   * @param {THREE.Vector3|null} position wrapper-space position; only the wrist
   *   gets one. Every other bone keeps the model's own bone length, so the mesh
   *   is never stretched to the wearer's proportions.
   */
  applyBone(bone, worldQuat, position) {
    _parent.multiplyMatrices(_mInv, bone.parent.matrixWorld);
    _parent.decompose(_pos, _qParent, _scl);
    bone.quaternion.copy(_qParent.invert()).multiply(worldQuat);

    if (position) {
      _parent.multiplyMatrices(_mInv, bone.parent.matrixWorld).invert();
      bone.position.copy(position).applyMatrix4(_parent);
    }

    bone.updateMatrix();
    bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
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
