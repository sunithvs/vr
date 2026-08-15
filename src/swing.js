import * as THREE from 'three';

import { TUNING } from './tuning.js';

/**
 * The swing simulation.
 *
 * A point mass with up to two inextensible ropes. The three decisions that make
 * or break the feel, all of them made here:
 *
 *   1. The rope is a *constraint*, not a spring. A spring — even a stiff, damped
 *      one — visibly stretches, and the recoil reads as bungee rather than silk.
 *      Instead the position is projected back onto the sphere of radius
 *      `restLength` and the outward component of velocity is deleted. Nothing to
 *      oscillate, so nothing to feel rubbery.
 *
 *   2. The rope ratchets. It shortens as you swing in and never pays back out.
 *      A plain pendulum is symmetric and therefore boring; a ratchet makes every
 *      arc tighter and faster than the last, which is the actual sensation
 *      people mean by "web swinging".
 *
 *   3. Reeling in conserves angular momentum. Pulling a metre of slack through
 *      your hand while rotating scales tangential speed by r_before/r_after —
 *      the ice-skater effect. That is real physics, it is free, and it is where
 *      the acceleration out of the bottom of an arc comes from.
 *
 * Everything runs on a fixed 240 Hz substep. A taut rope at 60 m/s moves 0.7 m
 * per frame at 90 fps, which a single-step solver cannot hold onto.
 */

const _d = new THREE.Vector3();
const _n = new THREE.Vector3();
const _t = new THREE.Vector3();
const _tmp = new THREE.Vector3();

export class Web {
  constructor(owner, anchor, restLength) {
    this.owner = owner;
    this.anchor = anchor.clone();
    this.restLength = restLength;
    /** Set false the moment the pinch opens; the body then drops it. */
    this.attached = true;
    /** Metres of rope taken up so far — the HUD and audio both read this. */
    this.reeledIn = 0;
    /** Metres of hand-hauled rope waiting to be applied, drained across substeps. */
    this.pullQueue = 0;
    this.taut = false;
    this.age = 0;
  }
}

export class SwingBody {
  constructor() {
    this.pos = new THREE.Vector3(0, TUNING.spawnY, 0);
    this.vel = new THREE.Vector3(0, 0, -TUNING.spawnSpeed);
    /** owner id ('left' | 'right' | 'mouse') → Web */
    this.webs = new Map();
    this.grounded = false;
    this.accumulator = 0;
    /** Rises on a hard rope catch — drives the vignette and the audio thump. */
    this.jolt = 0;
    this.distance = 0;
    this.topSpeed = 0;
    /**
     * Anything with `resolveCollision(pos, vel, radius)`. Run inside the fixed
     * substep rather than once a frame: at 45 m/s the player crosses 0.5 m per
     * frame, which is most of a wall, and a once-a-frame test lets you tunnel
     * clean through a building between two samples.
     */
    this.collider = null;
    this.impact = 0;
    /** Bumped on every respawn so listeners can reset trails. */
    this.epoch = 0;
  }

  get speed() {
    return this.vel.length();
  }

  get attachedCount() {
    return this.webs.size;
  }

  /* --------------------------------------------------------------- *
   * Web lifecycle
   * --------------------------------------------------------------- */

  attach(owner, anchor) {
    const dist = this.pos.distanceTo(anchor);
    if (dist > TUNING.maxRope) return null;

    // Rest length starts at exactly the current distance: the rope is neither
    // slack nor taut on the frame it lands, so there is no snap.
    const web = new Web(owner, anchor, Math.max(dist, TUNING.minRope));
    this.webs.set(owner, web);
    return web;
  }

  detach(owner) {
    const web = this.webs.get(owner);
    if (!web) return null;
    web.attached = false;
    this.webs.delete(owner);

    // Letting go at the top of an arc should vault you, not just drop the rope.
    // Scaled by how much you were already rising so it never feels like a jetpack.
    if (this.vel.y > 0) {
      const rise = Math.min(1, this.vel.y / 12);
      this.vel.y += TUNING.releaseBoost * rise;
    }
    return web;
  }

  detachAll() {
    for (const owner of [...this.webs.keys()]) this.detach(owner);
  }

  isAttached(owner) {
    return this.webs.has(owner);
  }

  /**
   * Haul on the rope by hand.
   *
   * Queued rather than applied, because this arrives once per rendered frame
   * while the rope is solved at 240 Hz. Dumping a whole frame's worth of pull
   * into one substep is a discontinuity the constraint solver answers with a
   * jerk; draining it at a bounded rate across the substeps does not.
   *
   * @param {number} metres of rope to take in, already amplified by pullGain
   */
  requestPull(owner, metres) {
    const web = this.webs.get(owner);
    if (!web || !(metres > 0)) return;
    // Cap the backlog at a tenth of a second of hauling. Without this a stalled
    // frame banks a metre of pull and spends it as a lurch once you resume.
    web.pullQueue = Math.min(web.pullQueue + metres, TUNING.pullMaxRate * 0.1);
  }

  /* --------------------------------------------------------------- *
   * Integration
   * --------------------------------------------------------------- */

  /**
   * @param {number} frameDt seconds since the last frame
   * @param {THREE.Vector3} aimDir unit gaze direction, for air control
   */
  update(frameDt, aimDir) {
    if (!Number.isFinite(this.pos.x + this.pos.y + this.pos.z)) this.respawn();

    const h = TUNING.subStep;
    this.accumulator += frameDt;

    let steps = 0;
    while (this.accumulator >= h && steps < TUNING.maxSubSteps) {
      this.step(h, aimDir);
      this.accumulator -= h;
      steps++;
    }
    // Ran out of substeps — throw the backlog away rather than build a debt we
    // will never pay off, which is what turns a hitch into a death spiral.
    if (steps >= TUNING.maxSubSteps) this.accumulator = 0;

    this.jolt = Math.max(0, this.jolt - frameDt * 3);
    this.impact = Math.max(0, this.impact - frameDt * 4);
  }

  step(h, aimDir) {
    const T = TUNING;
    const attached = this.webs;

    this.vel.y -= T.gravity * h;

    // Drag: linear term settles the tail end of a motion, quadratic term sets
    // terminal velocity at sqrt(gravity / dragQuad).
    const speed = this.vel.length();
    if (speed > 1e-4) {
      const decel = T.dragLinear * speed + T.dragQuad * speed * speed;
      this.vel.multiplyScalar(Math.max(0, 1 - (decel * h) / speed));
    }

    if (aimDir) {
      // Full authority in free fall, a third of it mid-swing — enough to shape
      // the arc toward the next anchor without cancelling the pendulum.
      const authority = attached.size ? 0.35 : 1;
      this.vel.addScaledVector(aimDir, T.airControl * authority * h);
    }

    for (const web of attached.values()) {
      web.age += h;
      this.pump(web, h);
    }

    this.pos.addScaledVector(this.vel, h);

    if (attached.size) {
      this.solveRopes(h);
      this.reel(h);
    }

    if (this.collider) {
      const speedBefore = this.vel.length();
      if (this.collider.resolveCollision(this.pos, this.vel, TUNING.bodyRadius) > 0) {
        // Hitting a wall at speed is worth a vignette pulse, the same as a hard
        // rope catch — it is the same kind of sudden acceleration.
        this.impact = Math.max(this.impact, Math.min(1, (speedBefore - this.vel.length()) / 25));
        this.jolt = Math.min(1, this.jolt + this.impact * 0.5);
      }
    }

    this.collideGround(h);

    const finalSpeed = this.vel.length();
    this.distance += finalSpeed * h;
    this.topSpeed = Math.max(this.topSpeed, finalSpeed);
  }

  /**
   * Tangential push near the bottom of the arc — the game equivalent of kicking
   * your legs out on a playground swing. Gated to the lower part of the arc so
   * it adds energy where a real pump would, instead of acting as a thruster.
   */
  pump(web, h) {
    _d.subVectors(this.pos, web.anchor);
    const L = _d.length();
    if (L < 1e-3) return;

    _n.copy(_d).divideScalar(L);

    // depth: 0 level with the anchor, 1 hanging straight below it.
    const depth = -_n.y;
    if (depth <= TUNING.pumpBelow) return;

    _t.copy(this.vel).addScaledVector(_n, -this.vel.dot(_n));
    const tangentialSpeed = _t.length();
    if (tangentialSpeed < 0.5) return; // no direction to pump toward yet

    const ramp = (depth - TUNING.pumpBelow) / (1 - TUNING.pumpBelow);
    _t.divideScalar(tangentialSpeed);
    this.vel.addScaledVector(_t, TUNING.pumpAccel * ramp * h);
  }

  solveRopes(h) {
    const webs = [...this.webs.values()];

    // Position pass. Several iterations because two taut ropes pull the point in
    // different directions and each correction breaks the other one slightly.
    for (let i = 0; i < TUNING.iterations; i++) {
      let moved = false;
      for (const web of webs) {
        _d.subVectors(this.pos, web.anchor);
        const L = _d.length();
        if (L <= web.restLength || L < 1e-5) continue;
        _n.copy(_d).divideScalar(L);
        this.pos.copy(web.anchor).addScaledVector(_n, web.restLength);
        moved = true;
      }
      if (!moved) break;
    }

    // Velocity pass. Delete the outward component on every taut rope — this is
    // what stops the bungee bounce a spring solver gives you.
    for (const web of webs) {
      _d.subVectors(this.pos, web.anchor);
      const L = _d.length();
      web.taut = L >= web.restLength - 0.02;
      if (!web.taut || L < 1e-5) continue;

      _n.copy(_d).divideScalar(L);
      const radial = this.vel.dot(_n);
      if (radial <= 0) continue; // moving inward: the rope is going slack, leave it

      this.vel.addScaledVector(_n, -radial * (1 + TUNING.ropeRestitution));
      // A big radial kill is a hard catch. Worth a vignette pulse and a thump.
      if (radial > 12) this.jolt = Math.min(1, this.jolt + radial / 40);
    }
  }

  reel(h) {
    const T = TUNING;

    for (const web of this.webs.values()) {
      _d.subVectors(this.pos, web.anchor);
      const L = _d.length();
      const before = web.restLength;

      // The position solve has already run, so if we are still outside the
      // rope it could not satisfy this constraint — which happens whenever two
      // ropes have been reeled shorter than half the gap between their anchors.
      // There is no point 10 m from both ends of a 50 m span, and a solver
      // fighting an impossible pair leaves one rope claiming 10 m while
      // actually spanning 40. Let the rope pay out to its real length instead:
      // you cannot winch yourself somewhere you cannot physically be.
      if (L > web.restLength + 0.05) {
        web.restLength = Math.min(L, T.maxRope);
        // Hauling cannot help against an impossible constraint, and a queue
        // left standing here would fire as a lurch once the ropes agree again.
        web.pullQueue = 0;
        continue;
      }

      // Ratchet: take up any slack permanently.
      if (T.ratchet) web.restLength = Math.min(web.restLength, L);

      // This substep's share of whatever the hand hauled in this frame.
      const hauled = Math.min(web.pullQueue, T.pullMaxRate * h);
      web.pullQueue -= hauled;

      // Passive reel only bites when the rope is actually taut — you cannot
      // winch yourself along a slack line.
      const taut = L >= web.restLength - 0.05;
      if (taut) {
        web.restLength -= T.reelSpeed * h + hauled;
      } else if (hauled > 0) {
        // Slack rope (only reachable with the ratchet off): shortening does
        // nothing until it comes tight, so the pull has to move you instead —
        // otherwise hauling on a loose line feels dead in the hand.
        web.restLength -= hauled;
        _n.copy(_d).divideScalar(L || 1);
        this.vel.addScaledVector(_n, -hauled * T.pullSlackGain);
      }

      web.restLength = Math.max(T.minRope, Math.min(T.maxRope, web.restLength));
      const after = web.restLength;
      if (after >= before - 1e-6) continue;

      web.reeledIn += before - after;
      if (!taut) continue;

      // Conservation of angular momentum: v_t * r stays put, so shortening the
      // rope speeds you up. Capped per substep — an uncapped ratio near minRope
      // is how you get a physics explosion.
      const ratio = Math.min(before / after, 1.02);
      if (L < 1e-5) continue;
      _n.copy(_d).divideScalar(L);
      const radial = this.vel.dot(_n);
      _t.copy(this.vel).addScaledVector(_n, -radial).multiplyScalar(ratio);
      this.vel.copy(_t).addScaledVector(_n, radial);
    }
  }

  collideGround(h) {
    // A rooftop is ground too. Without this you can stand on a tower and still
    // be "airborne", so the standing leap does nothing and the stuck-on-the-deck
    // respawn never fires — you are simply marooned up there.
    const roof = this.collider ? this.collider.groundHeightAt(this.pos.x, this.pos.z) : 0;
    if (roof > 0 && this.pos.y <= roof + TUNING.bodyRadius + 0.06 && Math.abs(this.vel.y) < 2) {
      this.pos.y = roof + TUNING.bodyRadius;
      if (this.vel.y < 0) this.vel.y = 0;
      this.skid(h);
      this.grounded = true;
      return;
    }

    const floor = TUNING.groundY;
    if (this.pos.y > floor) {
      this.grounded = false;
      return;
    }

    this.pos.y = floor;
    if (this.vel.y < 0) this.vel.y *= -0.15; // a scuff, not a trampoline
    if (Math.abs(this.vel.y) < 1.2) this.vel.y = 0;

    this.skid(h);
    this.grounded = true;
  }

  /** Slide rather than stop dead — a crash at 50 m/s should carry. */
  skid(h) {
    _tmp.set(this.vel.x, 0, this.vel.z);
    const ground = _tmp.length();
    if (ground < 1e-4) return;
    const friction = Math.min(ground, (4 + ground * 0.6) * h);
    _tmp.multiplyScalar(1 - friction / ground);
    this.vel.x = _tmp.x;
    this.vel.z = _tmp.z;
  }

  /* --------------------------------------------------------------- *
   * Recovery
   * --------------------------------------------------------------- */

  /** Standing leap, so a crash landing isn't a dead end. */
  jump(aimDir) {
    if (!this.grounded) return false;
    this.vel.y = 17;
    if (aimDir) {
      _tmp.set(aimDir.x, 0, aimDir.z);
      if (_tmp.lengthSq() > 1e-4) this.vel.addScaledVector(_tmp.normalize(), 12);
    }
    this.grounded = false;
    return true;
  }

  respawn(aimDir) {
    this.detachAll();
    this.pos.set(0, TUNING.spawnY, 0);
    // Never respawn inside a tower. Rising until clear is enough — the tallest
    // is bounded, so this always terminates.
    if (this.collider) {
      let guard = 0;
      while (this.collider.isInside(this.pos, 2) && guard++ < 60) this.pos.y += 5;
    }
    this.vel.set(0, 0, -TUNING.spawnSpeed);
    if (aimDir) {
      _tmp.set(aimDir.x, 0, aimDir.z);
      if (_tmp.lengthSq() > 1e-4) this.vel.copy(_tmp.normalize()).multiplyScalar(TUNING.spawnSpeed);
    }
    this.accumulator = 0;
    this.jolt = 0;
    this.grounded = false;
    this.epoch++;
  }
}
