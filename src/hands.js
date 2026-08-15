import * as THREE from 'three';

import { RiggedHand } from './handmodel.js';
import { TUNING } from './tuning.js';

/**
 * Hands, and nothing else — no suit, no body, no legs.
 *
 * When the runtime gives us articulated joints we draw the real thing: 25 joint
 * spheres and 24 bones between them, sized from each joint's own radius so the
 * hand matches the wearer's. When it doesn't (hand tracking denied, or a
 * controller runtime), we fall back to a blocky glove at the grip pose so there
 * is still something anchored in front of you.
 *
 * Having *some* stable geometry attached to your own motion matters more than it
 * looks: it gives the vestibular system a reference that moves with you while
 * the world flies past, which measurably takes the edge off the swing.
 */

const FINGER_CHAINS = [
  ['wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'],
  [
    'wrist',
    'index-finger-metacarpal',
    'index-finger-phalanx-proximal',
    'index-finger-phalanx-intermediate',
    'index-finger-phalanx-distal',
    'index-finger-tip',
  ],
  [
    'wrist',
    'middle-finger-metacarpal',
    'middle-finger-phalanx-proximal',
    'middle-finger-phalanx-intermediate',
    'middle-finger-phalanx-distal',
    'middle-finger-tip',
  ],
  [
    'wrist',
    'ring-finger-metacarpal',
    'ring-finger-phalanx-proximal',
    'ring-finger-phalanx-intermediate',
    'ring-finger-phalanx-distal',
    'ring-finger-tip',
  ],
  [
    'wrist',
    'pinky-finger-metacarpal',
    'pinky-finger-phalanx-proximal',
    'pinky-finger-phalanx-intermediate',
    'pinky-finger-phalanx-distal',
    'pinky-finger-tip',
  ],
];

const JOINT_NAMES = [...new Set(FINGER_CHAINS.flat())];
const BONES = FINGER_CHAINS.flatMap((chain) => chain.slice(0, -1).map((a, i) => [a, chain[i + 1]]));

const MAX_JOINTS = 32;
const MAX_BONES = 32;

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _mid = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _mat = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

export class HandVisual {
  /**
   * @param {THREE.Object3D} parent the player rig, so hands inherit swing motion
   */
  constructor(parent, handedness = 'right', tint = 0xd4232c) {
    this.group = new THREE.Group();
    this.group.visible = false;
    parent.add(this.group);

    /**
     * The gloved mesh. Loads asynchronously, so the joint spheres below are not
     * merely a fallback for failure — they are what you see for the first
     * second of every session, and whenever hand tracking is denied.
     */
    this.rigged = TUNING.handModel ? new RiggedHand(this.group, handedness) : null;

    const skin = new THREE.MeshStandardMaterial({
      color: tint,
      roughness: 0.45,
      metalness: 0.05,
      emissive: new THREE.Color(tint).multiplyScalar(0.12),
    });

    const jointGeo = new THREE.SphereGeometry(1, 8, 6);
    this.joints = new THREE.InstancedMesh(jointGeo, skin, MAX_JOINTS);

    // Unit cylinder along +Y, base at origin — scale Y to the bone length.
    const boneGeo = new THREE.CylinderGeometry(1, 1, 1, 6, 1);
    boneGeo.translate(0, 0.5, 0);
    this.bones = new THREE.InstancedMesh(boneGeo, skin, MAX_BONES);

    for (const mesh of [this.joints, this.bones]) {
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      this.group.add(mesh);
    }

    // The web-shooter: a cuff at the wrist with a lens that lights on firing.
    this.cuff = new THREE.Mesh(
      new THREE.TorusGeometry(0.035, 0.012, 6, 14),
      new THREE.MeshStandardMaterial({ color: 0x1b3fb5, roughness: 0.3, metalness: 0.5 })
    );
    this.lens = new THREE.Mesh(
      new THREE.SphereGeometry(0.011, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false })
    );
    this.cuff.add(this.lens);
    this.lens.position.set(0, 0.035, 0);
    this.group.add(this.cuff);

    /** Blocky stand-in used when there are no joints to draw. */
    this.proxy = new THREE.Group();
    const palm = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.03, 0.1), skin);
    const thumb = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.026, 0.06), skin);
    thumb.position.set(0.05, 0, -0.02);
    thumb.rotation.y = 0.5;
    const fist = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.055, 0.05), skin);
    fist.position.set(0, 0.005, -0.07);
    this.proxy.add(palm, thumb, fist);
    this.proxy.visible = false;
    this.group.add(this.proxy);

    /** World position the web leaves from. */
    this.shooter = new THREE.Vector3();
    /** Geometric aim, used only when there is no gaze ray to prefer. */
    this.aim = new THREE.Vector3(0, 0, -1);
    this.tracked = false;
    this.flash = 0;
  }

  hide() {
    this.group.visible = false;
    this.tracked = false;
    this.rigged?.hide();
  }

  /** @param {number} dt seconds, for the muzzle flash decay */
  tick(dt) {
    this.flash = Math.max(0, this.flash - dt * 6);
    this.lens.material.color.setRGB(1, 1 - this.flash * 0.4, 1 - this.flash * 0.9);
    this.lens.scale.setScalar(1 + this.flash * 2.2);
  }

  pulse() {
    this.flash = 1;
  }

  /**
   * Draw from articulated joints.
   * @param {THREE.Group} hand three.js hand object from `renderer.xr.getHand(i)`
   * @returns {boolean} whether anything was drawn
   */
  updateFromJoints(hand) {
    const joints = hand?.joints;
    const wrist = joints?.['wrist'];
    if (!wrist || wrist.position.lengthSq() === 0) return false;

    // Gloved mesh if it has loaded and posed successfully; the joint spheres
    // stand in until then, and permanently if the model failed to load.
    const gloved = this.rigged?.update(joints) ?? false;

    // Positions come through in the rig's own space, which is what we want:
    // the group is parented to the rig, so no world round-trip is needed.
    let jointCount = 0;
    for (const name of JOINT_NAMES) {
      const joint = joints[name];
      if (!joint) continue;
      const radius = joint.jointRadius || 0.008;
      _scale.setScalar(radius * 1.15);
      _mat.compose(joint.position, joint.quaternion, _scale);
      this.joints.setMatrixAt(jointCount++, _mat);
    }
    if (jointCount === 0) return false;

    let boneCount = 0;
    for (const [from, to] of BONES) {
      const a = joints[from];
      const b = joints[to];
      if (!a || !b) continue;

      _a.copy(a.position);
      _b.copy(b.position);
      _dir.subVectors(_b, _a);
      const len = _dir.length();
      if (len < 1e-5) continue;

      _quat.setFromUnitVectors(UP, _dir.divideScalar(len));
      const radius = ((a.jointRadius || 0.008) + (b.jointRadius || 0.008)) * 0.42;
      _scale.set(radius, len, radius);
      _mat.compose(_a, _quat, _scale);
      this.bones.setMatrixAt(boneCount++, _mat);
    }

    this.joints.count = gloved ? 0 : jointCount;
    this.bones.count = gloved ? 0 : boneCount;
    this.joints.instanceMatrix.needsUpdate = true;
    this.bones.instanceMatrix.needsUpdate = true;

    this.cuff.position.copy(wrist.position);
    this.cuff.quaternion.copy(wrist.quaternion);
    this.cuff.rotation.x += Math.PI / 2;
    this.cuff.visible = true;
    this.proxy.visible = false;
    this.group.visible = true;
    this.tracked = true;

    // The rig moves every frame and three only refreshes matrices at render
    // time, so force it here or the shooter position lags a frame behind.
    this.group.updateWorldMatrix(true, false);
    this.shooter.copy(wrist.position);
    this.group.localToWorld(this.shooter);

    // Aim along the palm: wrist → middle metacarpal is stable even when the
    // fingers are curled into the pinch that fired the web.
    const guide = joints['middle-finger-phalanx-proximal'] || joints['middle-finger-metacarpal'];
    if (guide) {
      _dir.subVectors(guide.position, wrist.position);
      if (_dir.lengthSq() > 1e-6) {
        this.aim.copy(_dir).normalize();
        this.aim.transformDirection(this.group.matrixWorld);
      }
    }
    return true;
  }

  /** Draw the stand-in glove at a controller / grip pose. */
  updateFromGrip(grip) {
    if (!grip) return false;
    this.joints.count = 0;
    this.bones.count = 0;
    this.proxy.visible = true;
    this.proxy.position.copy(grip.position);
    this.proxy.quaternion.copy(grip.quaternion);
    this.cuff.visible = false;
    this.group.visible = true;
    this.tracked = true;

    this.group.updateWorldMatrix(true, false);
    this.shooter.copy(grip.position);
    this.group.localToWorld(this.shooter);
    this.aim.set(0, 0, -1).applyQuaternion(grip.quaternion).transformDirection(this.group.matrixWorld);
    return true;
  }
}
