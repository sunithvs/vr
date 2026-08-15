import * as THREE from 'three';

import { TUNING } from './tuning.js';

/**
 * One strand of web, drawn as a camera-facing ribbon.
 *
 * A `THREE.Line` would be simpler, but GL line width is capped at 1 px on every
 * driver that matters, and one pixel across a 70 m strand is invisible on a
 * Vision Pro panel. So: a 16-segment ribbon that billboards toward the eye and
 * widens with distance to hold a constant *angular* thickness. A strand at 70 m
 * then reads exactly as solid as one at 5 m.
 *
 * The ribbon also droops. Slack is the only cue you get that a rope is about to
 * go taut, and a parabola through the midpoint is close enough to a catenary
 * that nobody will ever know the difference.
 */

const SEGMENTS = 16;
const VERTS = (SEGMENTS + 1) * 2;

/**
 * World-space half-width at the hand, before the distance correction.
 *
 * Keep this genuinely rope-sized. The strand starts about 40 cm from your eye,
 * where even 3 cm of half-width subtends ten degrees and the first metre of web
 * renders as a white wedge across the view.
 */
const BASE_HALF_WIDTH = 0.007;
/** Minimum angular half-width in radians — roughly 6 arcminutes. */
const MIN_ANGULAR = 0.0018;

const _p = new THREE.Vector3();
const _tangent = new THREE.Vector3();
const _view = new THREE.Vector3();
const _side = new THREE.Vector3();

export class WebLine {
  constructor(scene, color = 0xf4f8ff) {
    const geometry = new THREE.BufferGeometry();
    this.positions = new Float32Array(VERTS * 3);
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));

    const index = [];
    for (let i = 0; i < SEGMENTS; i++) {
      const a = i * 2;
      index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    geometry.setIndex(index);
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.material = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  hide() {
    this.mesh.visible = false;
  }

  /**
   * @param {THREE.Vector3} from  the web-shooter
   * @param {THREE.Vector3} to    the anchor, or the travelling tip
   * @param {THREE.Vector3} eye   camera world position, for the billboard
   * @param {number} slack        metres of rope beyond the straight-line gap
   * @param {number} opacity
   */
  set(from, to, eye, slack = 0, opacity = 0.95) {
    const pos = this.positions;
    _tangent.subVectors(to, from);
    const span = _tangent.length();
    if (span < 1e-4) {
      this.mesh.visible = false;
      return;
    }
    _tangent.divideScalar(span);

    const sag = Math.min(6, Math.max(0, slack) * 0.4);

    for (let i = 0; i <= SEGMENTS; i++) {
      const t = i / SEGMENTS;
      _p.lerpVectors(from, to, t);
      _p.y -= sag * 4 * t * (1 - t);

      _view.subVectors(eye, _p);
      const eyeDist = _view.length() || 1;
      _view.divideScalar(eyeDist);

      _side.crossVectors(_tangent, _view);
      const sideLen = _side.length();
      // Looking straight down the strand: no stable billboard axis, and the
      // ribbon is edge-on anyway. Collapse it rather than emit NaNs.
      if (sideLen < 1e-4) _side.set(0, 0, 0);
      else _side.divideScalar(sideLen);

      const taper = 0.8 + 0.2 * Math.sin(Math.PI * t);
      const half = Math.max(BASE_HALF_WIDTH, eyeDist * MIN_ANGULAR) * taper;

      const o = i * 6;
      pos[o] = _p.x + _side.x * half;
      pos[o + 1] = _p.y + _side.y * half;
      pos[o + 2] = _p.z + _side.z * half;
      pos[o + 3] = _p.x - _side.x * half;
      pos[o + 4] = _p.y - _side.y * half;
      pos[o + 5] = _p.z - _side.z * half;
    }

    this.mesh.geometry.attributes.position.needsUpdate = true;
    this.material.opacity = opacity;
    this.mesh.visible = true;
  }
}

/**
 * A web in flight, plus the strand that lands and holds.
 *
 * Split from `SwingBody` on purpose: the simulation only ever knows about ropes
 * that already exist. The travel time, the splat, and the fade after release are
 * presentation, and none of them should be able to perturb the physics.
 */
export class WebStrand {
  constructor(scene) {
    this.line = new WebLine(scene);
    this.state = 'idle'; // 'flying' | 'attached' | 'fading'
    this.owner = null;
    this.attaches = true;
    this.target = new THREE.Vector3();
    this.tip = new THREE.Vector3();
    this.travelled = 0;
    this.fade = 0;

    // The white splat where a web lands. Sells the hit far better than the
    // strand simply stopping does.
    this.splat = new THREE.Mesh(
      new THREE.CircleGeometry(0.85, 12),
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
        toneMapped: false,
      })
    );
    this.splat.visible = false;
    this.splat.renderOrder = 5;
    scene.add(this.splat);
  }

  /**
   * @param {boolean} attaches false for a miss — the web still flies, it just
   *   has nothing to hold on to. Showing the miss is what teaches you the range.
   */
  fire(owner, from, target, attaches = true) {
    this.owner = owner;
    this.state = 'flying';
    this.attaches = attaches;
    this.target.copy(target);
    this.tip.copy(from);
    this.travelled = 0;
    this.fade = 1;
  }

  land() {
    this.state = 'attached';
    this.tip.copy(this.target);
  }

  release() {
    if (this.state === 'idle') return;
    this.state = 'fading';
    this.fade = 1;
  }

  clear() {
    this.state = 'idle';
    this.owner = null;
    this.line.hide();
    this.splat.visible = false;
  }

  /**
   * @returns {boolean} true on the frame the web reaches its anchor
   */
  update(dt, from, eye, restLength) {
    if (this.state === 'idle') {
      this.line.hide();
      this.splat.visible = false;
      return false;
    }

    let landedThisFrame = false;

    if (this.state === 'flying') {
      this.travelled += TUNING.webSpeed * dt;
      const total = from.distanceTo(this.target);
      if (this.travelled >= total) {
        this.tip.copy(this.target);
        landedThisFrame = true;
      } else {
        this.tip.lerpVectors(from, this.target, this.travelled / Math.max(total, 1e-4));
      }
    }

    if (this.state === 'fading') {
      this.fade -= dt * 4;
      if (this.fade <= 0) {
        this.clear();
        return false;
      }
    }

    const attached = this.state === 'attached';
    const slack = attached ? restLength - from.distanceTo(this.tip) : 0;
    this.line.set(from, this.tip, eye, slack, (attached ? 0.95 : 0.85) * (this.state === 'fading' ? this.fade : 1));

    this.splat.visible = this.state !== 'flying';
    if (this.splat.visible) {
      this.splat.position.copy(this.target);
      this.splat.lookAt(eye);
      this.splat.material.opacity = 0.9 * (this.state === 'fading' ? this.fade : 1);
    }

    return landedThisFrame;
  }
}
