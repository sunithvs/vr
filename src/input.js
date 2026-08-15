import * as THREE from 'three';

import { HandVisual } from './hands.js';

/**
 * XR input, reduced to the only two questions the game asks:
 * is this hand pinching, and where is it pointing?
 *
 * Getting there is fiddlier than it sounds on visionOS. A pinch shows up twice —
 * once as hand-joint motion, and once as a short-lived `transient-pointer` input
 * source that exists only for the duration of the pinch and whose target ray is
 * driven by your *eyes*, not your hand. That gaze ray is by far the best aim
 * signal available on the device, so when one appears we use it and ignore the
 * geometry. When hand tracking is denied the transient pointer is all we get,
 * and it arrives with `handedness: 'none'`, so it has to be matched to a hand by
 * proximity — or, failing that, assigned to whichever hand is free.
 *
 * On Quest and desktop-tethered runtimes none of that applies and the ordinary
 * `selectstart` / grip pose path handles it.
 */

const MAX_SOURCES = 4;

/** Thumb-tip to index-tip, metres. Hysteresis so a jittery frame can't chatter. */
const PINCH_ON = 0.028;
const PINCH_OFF = 0.045;
/** A grip further than this from a wrist did not come from that hand. */
const MATCH_RADIUS = 0.25;

const _pos = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _grip = new THREE.Vector3();
const _thumb = new THREE.Vector3();
const _index = new THREE.Vector3();

function makeHand(id, rig, tint) {
  return {
    id,
    visual: new HandVisual(rig, id, tint),
    tracked: false,
    pinched: false,
    /** True when `dir` came from a gaze ray rather than hand geometry. */
    gazeAimed: false,
    origin: new THREE.Vector3(),
    dir: new THREE.Vector3(0, 0, -1),
    shooter: new THREE.Vector3(),
    wrist: new THREE.Vector3(),
    hasWrist: false,
  };
}

export class XRInput {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Group} rig the player rig; input spaces are relative to it
   */
  constructor(renderer, rig) {
    this.renderer = renderer;
    this.rig = rig;
    this.slots = [];

    for (let i = 0; i < MAX_SOURCES; i++) {
      const controller = renderer.xr.getController(i);
      const grip = renderer.xr.getControllerGrip(i);
      const hand = renderer.xr.getHand(i);
      rig.add(controller, grip, hand);

      const slot = {
        index: i,
        controller,
        grip,
        hand,
        source: null,
        connected: false,
        selecting: false,
        /**
         * Which hand this source was decided to belong to. Resolved once, when
         * the pinch starts, and then held for the life of that pinch — a
         * proximity test re-run every frame will flip mid-swing the moment your
         * hands pass each other, and drop the web you were hanging from.
         */
        boundHand: null,
      };

      controller.addEventListener('connected', (event) => {
        slot.connected = true;
        slot.source = event.data;
        if (event.data?.targetRayMode === 'transient-pointer') this.sawTransient = true;
      });
      controller.addEventListener('disconnected', () => {
        slot.connected = false;
        slot.selecting = false;
        slot.source = null;
        slot.boundHand = null;
      });
      controller.addEventListener('selectstart', () => {
        slot.selecting = true;
      });
      controller.addEventListener('selectend', () => {
        slot.selecting = false;
        slot.boundHand = null;
      });

      this.slots.push(slot);
    }

    this.hands = {
      left: makeHand('left', rig, 0xd4232c),
      right: makeHand('right', rig, 0xd4232c),
    };

    /** Once true, the OS pinch signal is authoritative and geometry is ignored. */
    this.sawTransient = false;
    /** Queue of {hand, type} drained by the game each frame. */
    this.events = [];
    this._geoPinch = { left: false, right: false };
  }

  reset() {
    for (const hand of Object.values(this.hands)) {
      hand.tracked = false;
      hand.pinched = false;
      hand.visual.hide();
    }
    this._geoPinch.left = this._geoPinch.right = false;
    this.events.length = 0;
    for (const slot of this.slots) {
      slot.selecting = false;
      slot.boundHand = null;
    }
  }

  /**
   * @param {number} dt
   * @param {THREE.Camera} camera used as the fallback aim when nothing is tracked
   */
  update(dt, camera) {
    const hands = this.hands;
    const osPinch = { left: false, right: false };

    for (const hand of Object.values(hands)) {
      hand.tracked = false;
      hand.hasWrist = false;
      hand.gazeAimed = false;
    }

    // Pass 1 — articulated hands. Establishes wrist positions, which pass 2
    // needs in order to match an anonymous transient pointer to a hand.
    for (const slot of this.slots) {
      if (!slot.connected || !slot.source?.hand) continue;
      const id = slot.source.handedness;
      const hand = hands[id];
      if (!hand) continue;

      if (!hand.visual.updateFromJoints(slot.hand)) continue;

      hand.tracked = true;
      hand.shooter.copy(hand.visual.shooter);
      hand.origin.copy(hand.visual.shooter);
      hand.dir.copy(hand.visual.aim);

      const wrist = slot.hand.joints?.['wrist'];
      if (wrist) {
        hand.wrist.copy(wrist.position);
        this.rig.localToWorld(hand.wrist);
        hand.hasWrist = true;
      }

      this._geoPinch[id] = this.geometricPinch(slot.hand, this._geoPinch[id]);
      if (slot.selecting) osPinch[id] = true;
    }

    // Pass 2 — rays. A transient pointer wins over hand geometry for aim, and
    // is the only source of truth for whether a pinch is happening.
    for (const slot of this.slots) {
      if (!slot.connected || !slot.source) continue;
      const mode = slot.source.targetRayMode;
      const isRay = mode === 'transient-pointer' || mode === 'tracked-pointer' || mode === 'gaze';
      if (!isRay) continue;

      slot.controller.updateWorldMatrix(true, false);
      _pos.setFromMatrixPosition(slot.controller.matrixWorld);
      _dir.set(0, 0, -1).transformDirection(slot.controller.matrixWorld);

      const id = this.resolveHand(slot);
      if (!id) continue;
      const hand = hands[id];

      if (slot.selecting) osPinch[id] = true;

      // A transient pointer's own position sits near the pinch, not at a wrist,
      // so keep the tracked shooter position if we have one — the web should
      // still leave from the cuff.
      hand.origin.copy(_pos);
      hand.dir.copy(_dir);
      hand.gazeAimed = mode === 'transient-pointer' || mode === 'gaze';

      if (!hand.tracked) {
        hand.tracked = true;
        hand.shooter.copy(_pos);
        if (!hand.visual.updateFromGrip(slot.grip)) hand.visual.hide();
      }
    }

    // Settle pinch state and emit edges.
    for (const id of ['left', 'right']) {
      const hand = hands[id];
      const pinched = this.sawTransient ? osPinch[id] : osPinch[id] || this._geoPinch[id];

      if (pinched !== hand.pinched) {
        hand.pinched = pinched;
        this.events.push({ hand: id, type: pinched ? 'start' : 'end' });
      }

      if (!hand.tracked) {
        hand.visual.hide();
        // Keep a sane ray so anything reading it mid-dropout gets gaze, not zero.
        camera.getWorldPosition(hand.origin);
        camera.getWorldDirection(hand.dir);
        hand.shooter.copy(hand.origin);
      }

      hand.visual.tick(dt);
    }
  }

  /**
   * Which logical hand does this input source belong to?
   *
   * The trap here, and the cause of a right-hand pinch firing a web out of the
   * left hand: on visionOS a transient pointer's `targetRaySpace` is the *gaze*
   * ray. It originates between your eyes, not at your hand. Matching it to the
   * nearest wrist therefore compares two wrists that are both roughly half a
   * metre from your face, and picks whichever happens to be a centimetre
   * closer — a coin flip that lands differently every pinch.
   *
   * `gripSpace` is the one that actually sits at the hand, so match on that.
   * Then hold the answer for the whole pinch rather than re-deciding per frame.
   */
  resolveHand(slot) {
    if (slot.boundHand) return slot.boundHand;

    const bind = (id) => {
      if (id && slot.selecting) slot.boundHand = id;
      return id;
    };

    const handedness = slot.source?.handedness;
    if (handedness === 'left' || handedness === 'right') return bind(handedness);

    // Grip pose — at the hand, unlike the target ray.
    slot.grip.updateWorldMatrix(true, false);
    _grip.setFromMatrixPosition(slot.grip.matrixWorld);
    const gripTracked = slot.grip.visible && _grip.lengthSq() > 1e-4;

    if (gripTracked) {
      let best = null;
      let bestDist = MATCH_RADIUS;
      for (const id of ['left', 'right']) {
        const hand = this.hands[id];
        if (!hand.hasWrist) continue;
        const d = hand.wrist.distanceTo(_grip);
        if (d < bestDist) {
          bestDist = d;
          best = id;
        }
      }
      if (best) return bind(best);
    }

    // No usable grip. The fingers themselves are still a strong signal: if one
    // hand is geometrically pinching and the other is not, that is the one.
    const geoLeft = this._geoPinch.left;
    const geoRight = this._geoPinch.right;
    if (geoLeft !== geoRight) return bind(geoLeft ? 'left' : 'right');

    // Nothing to go on — hand tracking is off entirely. Hand out whichever
    // logical hand is idle, so two simultaneous pinches still give two webs.
    if (!this.hands.right.pinched && !this.isBound('right')) return bind('right');
    if (!this.hands.left.pinched && !this.isBound('left')) return bind('left');
    return bind('right');
  }

  /** Is another live input source already claiming this hand? */
  isBound(id) {
    return this.slots.some((slot) => slot.boundHand === id);
  }

  geometricPinch(hand, previous) {
    const thumb = hand.joints?.['thumb-tip'];
    const index = hand.joints?.['index-finger-tip'];
    if (!thumb || !index) return previous;

    _thumb.copy(thumb.position);
    _index.copy(index.position);
    const gap = _thumb.distanceTo(_index);
    if (gap === 0) return previous;

    const threshold = previous ? PINCH_OFF : PINCH_ON;
    return gap < threshold;
  }

  drainEvents() {
    const events = this.events.slice();
    this.events.length = 0;
    return events;
  }
}
