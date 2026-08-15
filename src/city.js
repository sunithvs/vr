import * as THREE from 'three';

import { TUNING } from './tuning.js';

/**
 * An endless procedural city, and the web anchors that live on it.
 *
 * Same trick as the anchor field it replaces: a deterministic hash grid. Cell
 * (i, j) always yields the same building, so flying four kilometres out and back
 * gives you the same skyline, and nothing is ever stored. Only the blocks near
 * you exist as instances.
 *
 * Gaps are the point, not an accident. A solid grid of towers is a corridor
 * maze — you cannot see a line through it and every swing ends in a wall. Two
 * separate mechanisms open it up: the block pitch is wider than the largest
 * footprint, so there is always a street, and a fraction of cells are simply
 * empty, which produces plazas big enough to build speed across.
 *
 * Anchors sit on rooftop corners rather than floating in space. That single
 * change is what makes the swing legible: a web that lands on a visible edge of
 * a solid object reads as a grapple, where one that lands on a glowing dot in
 * mid-air reads as a magic trick, and you cannot judge the distance to a dot.
 */

const MAX_BUILDINGS = 512;
/** Three heights x four corners per building, so this fills faster than it looks. */
const MAX_ANCHORS = 2048;

const _v = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _mat = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _pos = new THREE.Vector3();

/** Integer hash → [0, 1). Cheap, stable, good enough for scatter. */
function hash(x, y, salt) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(salt | 0, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export class City {
  constructor(scene) {
    this.cell = TUNING.blockSize;
    this.radius = TUNING.cityRadius;

    /** Live buildings around the player: {x, z, w, d, h}. */
    this.buildings = [];
    /** Rooftop-corner web points: {pos, key}. */
    this.anchors = [];
    this.centerX = NaN;
    this.centerZ = NaN;

    this.group = new THREE.Group();
    scene.add(this.group);

    // Unit box with its base on the ground, so an instance scales straight up.
    const box = new THREE.BoxGeometry(1, 1, 1);
    box.translate(0, 0.5, 0);

    this.mesh = new THREE.InstancedMesh(box, this.facadeMaterial(), MAX_BUILDINGS);
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.mesh);

    // Small markers on the anchor points. The building gives you the distance;
    // the marker tells you which exact corner the assist will grab.
    const marker = new THREE.OctahedronGeometry(0.75, 0);
    this.markers = new THREE.InstancedMesh(
      marker,
      new THREE.MeshBasicMaterial({
        color: 0x8fe8ff,
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
      MAX_ANCHORS
    );
    this.markers.frustumCulled = false;
    this.markers.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.markers.visible = TUNING.showAnchors;
    this.group.add(this.markers);

    this.highlight = new THREE.Mesh(
      new THREE.RingGeometry(2.6, 3.4, 28),
      new THREE.MeshBasicMaterial({
        color: 0xffd166,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
        toneMapped: false,
      })
    );
    this.highlight.visible = false;
    this.highlight.renderOrder = 5;
    scene.add(this.highlight);
  }

  /**
   * Dark facade with lit windows, straight from world position — no UVs and no
   * texture. Rows are metres apart in world space, so every building agrees on
   * floor height however it is scaled, which a per-instance UV would not.
   */
  facadeMaterial() {
    const material = new THREE.MeshStandardMaterial({ color: 0x1a2130, roughness: 0.82, metalness: 0.08 });

    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorld;\nvarying vec3 vLocal;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           vLocal = position;
           vWorld = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorld;\nvarying vec3 vLocal;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          {
            // Roofs get no windows — vLocal.y is 1.0 on the top face of the
            // unit box, whatever the building was scaled to.
            float wall = step(vLocal.y, 0.999);

            float floors = fract(vWorld.y / 3.6);

            // Columns have to run along the axis this face actually varies in.
            // On an X-facing wall the world X is constant across the whole face,
            // so keying columns off it (or off max of both) switches the entire
            // wall on or off at once and the tower ends up in giant slabs.
            // |vLocal.x| is 0.5 exactly on the X faces of the unit box.
            float facingX = step(0.49, abs(vLocal.x));
            float axis = mix(vWorld.x, vWorld.z, facingX);
            float col = fract(axis / 3.1);
            float lit = step(0.22, floors) * step(floors, 0.74)
                      * step(0.18, col) * step(col, 0.72) * wall;

            // Not every window is on. Keyed on the window's own cell so the
            // pattern is stable in world space and never flickers; the constant
            // across-face coordinate is included so opposite walls of the same
            // tower do not come out identically lit.
            float across = mix(vWorld.z, vWorld.x, facingX);
            vec3 cellId = floor(vec3(axis / 3.1, vWorld.y / 3.6, across / 3.1));
            float r = fract(sin(dot(cellId, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
            lit *= step(0.45, r);

            // Fade the grid out with distance or it turns into moire.
            float fade = 1.0 - smoothstep(120.0, 300.0, length(vWorld - cameraPosition));
            vec3 window = mix(vec3(0.98, 0.86, 0.62), vec3(0.55, 0.78, 1.0), step(0.75, r));
            diffuseColor.rgb += window * lit * 0.55 * fade;
          }`
        );
    };

    material.customProgramCacheKey = () => 'city-facade-v1';
    return material;
  }

  /** Deterministic building for a block, or null where the block is a gap. */
  buildingAt(ix, iz) {
    // Empty blocks: plazas wide enough to cross at speed.
    if (hash(ix, iz, 11) < TUNING.cityGapChance) return null;

    const jx = hash(ix, iz, 1);
    const jz = hash(ix, iz, 2);
    const jh = hash(ix, iz, 3);
    // A coarse second hash so heights come in districts rather than white
    // noise — it reads as a skyline instead of a bar chart.
    const district = hash(Math.floor(ix / 5), Math.floor(iz / 5), 7);

    const w = TUNING.buildingMin + jx * (TUNING.buildingMax - TUNING.buildingMin);
    const d = TUNING.buildingMin + jz * (TUNING.buildingMax - TUNING.buildingMin);

    const span = TUNING.towerMax - TUNING.towerMin;
    // Skewed low: a city of uniformly tall towers has no readable horizon.
    const h = TUNING.towerMin + span * Math.pow(0.35 * jh + 0.65 * district, 1.5);

    // Jitter inside whatever the street leaves over, so the grid is not rigid.
    const slackX = (this.cell - w) * 0.5;
    const slackZ = (this.cell - d) * 0.5;
    return {
      x: (ix + 0.5) * this.cell + (jz - 0.5) * slackX,
      z: (iz + 0.5) * this.cell + (jx - 0.5) * slackZ,
      w,
      d,
      h,
      key: `${ix}:${iz}`,
    };
  }

  /** Rebuild the live set when the player crosses into a new block. */
  update(playerPos) {
    const cx = Math.round(playerPos.x / this.cell);
    const cz = Math.round(playerPos.z / this.cell);
    if (cx === this.centerX && cz === this.centerZ) return;

    this.centerX = cx;
    this.centerZ = cz;
    this.buildings.length = 0;
    this.anchors.length = 0;

    for (let ix = cx - this.radius; ix <= cx + this.radius; ix++) {
      for (let iz = cz - this.radius; iz <= cz + this.radius; iz++) {
        const building = this.buildingAt(ix, iz);
        if (!building) continue;
        this.buildings.push(building);

        const corners = [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ];

        // Rooftops alone put every anchor in the city at one height per block,
        // which leaves the air between towers empty: aim hit rate fell to 47%
        // and the only swing available was a slow 60 m arc from roof to roof,
        // never descending. Ledges down each corner fill that volume, and
        // webbing the face of a building is the more familiar move anyway.
        for (const [level, height] of [building.h, ...TUNING.ledgeFractions.map((f) => building.h * f)].entries()) {
          if (height < TUNING.ledgeMinHeight) continue;

          // Rooftop anchors sit *on* the roof, so they are inset. Ledge anchors
          // must sit just *outside* the face: inset at mid-height puts the point
          // inside the solid, where the line-of-sight test correctly reports it
          // as blocked by its own building and no ledge is ever pickable.
          const inset = level === 0 ? -1.2 : 0.5;
          const hx = building.w * 0.5 + inset;
          const hz = building.d * 0.5 + inset;

          for (const [sx, sz] of corners) {
            this.anchors.push({
              pos: new THREE.Vector3(building.x + sx * hx, height, building.z + sz * hz),
              key: `${building.key}:${sx}${sz}:${height.toFixed(0)}`,
            });
          }
        }
      }
    }

    this.writeInstances();
  }

  writeInstances() {
    const count = Math.min(this.buildings.length, MAX_BUILDINGS);
    _quat.identity();
    for (let i = 0; i < count; i++) {
      const b = this.buildings[i];
      _pos.set(b.x, 0, b.z);
      _scale.set(b.w, b.h, b.d);
      _mat.compose(_pos, _quat, _scale);
      this.mesh.setMatrixAt(i, _mat);
    }
    this.mesh.count = count;
    this.mesh.instanceMatrix.needsUpdate = true;

    const markers = Math.min(this.anchors.length, MAX_ANCHORS);
    for (let i = 0; i < markers; i++) {
      _mat.makeTranslation(this.anchors[i].pos.x, this.anchors[i].pos.y, this.anchors[i].pos.z);
      this.markers.setMatrixAt(i, _mat);
    }
    this.markers.count = markers;
    this.markers.instanceMatrix.needsUpdate = true;
  }

  /**
   * Aim assist: the anchor closest to the ray in *angle*, inside a cone.
   *
   * A 1 m target at 55 m subtends about a degree, so an unassisted ray misses
   * almost every time and the game reads as broken rather than hard. The pick
   * is still whichever anchor is nearest your sightline, so a wide cone forgives
   * aim without overriding intent.
   */
  pick(origin, dir, maxRange = TUNING.maxRope) {
    const coneCos = Math.cos((TUNING.aimCone * Math.PI) / 180);
    let best = null;
    let bestScore = Infinity;

    for (const anchor of this.anchors) {
      _dir.subVectors(anchor.pos, origin);
      const dist = _dir.length();
      if (dist < TUNING.minRange || dist > maxRange) continue;

      _dir.divideScalar(dist);
      const cos = _dir.dot(dir);
      if (cos < coneCos) continue;

      let score = Math.acos(Math.min(1, cos)) + dist * 0.002;
      // Anchors below you still work — you fall, then swing up — but they are
      // rarely what you meant, so they lose ties.
      if (anchor.pos.y < origin.y) score += 0.25;
      if (score >= bestScore) continue;

      // Cheapest test last: a web must not pass through a tower to reach its
      // anchor. Without this the assist happily grabs the far side of a
      // building and swings you straight into the near one.
      if (!this.hasLineOfSight(origin, anchor.pos)) continue;

      bestScore = score;
      best = anchor;
    }
    return best;
  }

  /**
   * Segment against every live building, by the slab method.
   *
   * The endpoints are nudged in from both ends: the shooter is usually standing
   * on or beside a building, and the anchor is by definition *on* one, so an
   * exact segment always reports a hit against the very thing it is attached to.
   */
  hasLineOfSight(from, to) {
    _dir.subVectors(to, from);
    const length = _dir.length();
    if (length < 1e-4) return true;
    _dir.divideScalar(length);

    const skin = 1.5;
    const near = Math.min(skin, length * 0.25);
    const far = length - Math.min(skin, length * 0.25);
    if (far <= near) return true;

    for (const b of this.buildings) {
      // Slab test per axis; y is bounded below by the street.
      let tMin = near;
      let tMax = far;
      let blocked = true;

      const bounds = [
        [b.x - b.w * 0.5, b.x + b.w * 0.5, from.x, _dir.x],
        [0, b.h, from.y, _dir.y],
        [b.z - b.d * 0.5, b.z + b.d * 0.5, from.z, _dir.z],
      ];

      for (const [lo, hi, origin, d] of bounds) {
        if (Math.abs(d) < 1e-8) {
          if (origin < lo || origin > hi) {
            blocked = false;
            break;
          }
          continue;
        }
        let t1 = (lo - origin) / d;
        let t2 = (hi - origin) / d;
        if (t1 > t2) [t1, t2] = [t2, t1];
        tMin = Math.max(tMin, t1);
        tMax = Math.min(tMax, t2);
        if (tMin > tMax) {
          blocked = false;
          break;
        }
      }
      if (blocked) return false;
    }
    return true;
  }

  setHighlight(anchor, cameraPos) {
    if (!anchor) {
      this.highlight.visible = false;
      return;
    }
    this.highlight.visible = true;
    this.highlight.position.copy(anchor.pos);
    this.highlight.lookAt(cameraPos);
    // Constant angular size, so a lock at 70 m is as legible as one at 15.
    const dist = this.highlight.position.distanceTo(cameraPos);
    this.highlight.scale.setScalar(Math.max(0.5, dist / 45));
  }

  /**
   * Keep the player out of the buildings.
   *
   * Resolved on the shallowest axis, which for a box is the correct
   * separating direction, and the tangential velocity is kept so a graze turns
   * into a slide down the glass rather than a dead stop. Only the normal
   * component is removed — killing all velocity on contact makes every clipped
   * corner feel like a crash.
   *
   * @returns {number} penetration depth resolved, 0 if untouched
   */
  resolveCollision(pos, vel, radius = 0.6) {
    let resolved = 0;

    for (const b of this.buildings) {
      const hx = b.w * 0.5 + radius;
      const hz = b.d * 0.5 + radius;

      const dx = pos.x - b.x;
      const dz = pos.z - b.z;
      if (dx < -hx || dx > hx || dz < -hz || dz > hz) continue;
      if (pos.y > b.h + radius || pos.y < -radius) continue;

      // Depth to escape along each axis; the smallest is the real surface.
      const penX = hx - Math.abs(dx);
      const penZ = hz - Math.abs(dz);
      const penY = b.h + radius - pos.y;

      if (penY <= penX && penY <= penZ) {
        pos.y = b.h + radius;
        if (vel.y < 0) vel.y = 0;
        resolved = Math.max(resolved, penY);
      } else if (penX <= penZ) {
        const sign = dx < 0 ? -1 : 1;
        pos.x = b.x + sign * hx;
        if (vel.x * sign < 0) vel.x = 0;
        resolved = Math.max(resolved, penX);
      } else {
        const sign = dz < 0 ? -1 : 1;
        pos.z = b.z + sign * hz;
        if (vel.z * sign < 0) vel.z = 0;
        resolved = Math.max(resolved, penZ);
      }
    }
    return resolved;
  }

  /** True if this point is inside a building — used to pick a safe spawn. */
  isInside(pos, margin = 1) {
    for (const b of this.buildings) {
      if (pos.y > b.h + margin) continue;
      if (Math.abs(pos.x - b.x) < b.w * 0.5 + margin && Math.abs(pos.z - b.z) < b.d * 0.5 + margin) return true;
    }
    return false;
  }

  /** Roof height under a point, or 0 for open ground. */
  groundHeightAt(x, z) {
    let top = 0;
    for (const b of this.buildings) {
      if (Math.abs(x - b.x) < b.w * 0.5 && Math.abs(z - b.z) < b.d * 0.5) top = Math.max(top, b.h);
    }
    return top;
  }
}
