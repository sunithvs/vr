import * as THREE from 'three';

import { TUNING } from './tuning.js';

/**
 * The world, such as it is: sky, ground, a grid, and airborne grit.
 *
 * The grid and the grit are not scenery, they are instrumentation. With no
 * buildings there is nothing at close range to sweep past you, and speed you
 * cannot see is speed you cannot time a web release against. A ground grid gives
 * you altitude and heading; a cloud of streaks that stretch along your velocity
 * gives you speed. Take them both out and a 55 m/s swing feels like hovering.
 */

const SKY_TOP = new THREE.Color('#1d3b7a');
const SKY_HORIZON = new THREE.Color('#a8c6e8');
const GROUND_COLOR = new THREE.Color('#151a24');

const GRID_STEP = 10;
const STREAK_COUNT = 900;
const STREAK_RANGE = 45;

const _d = new THREE.Vector3();

export function buildWorld(scene) {
  scene.fog = new THREE.FogExp2(SKY_HORIZON.getHex(), 0.0022);

  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(900, 32, 20),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        top: { value: SKY_TOP },
        horizon: { value: SKY_HORIZON },
      },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 top;
        uniform vec3 horizon;
        varying vec3 vDir;
        void main() {
          // Bias toward the horizon so the sky reads as sky in peripheral vision
          // rather than as a flat blue ceiling.
          float t = clamp(vDir.y * 1.4 + 0.15, 0.0, 1.0);
          gl_FragColor = vec4(mix(horizon, top, pow(t, 0.75)), 1.0);
        }
      `,
    })
  );
  sky.frustumCulled = false;
  scene.add(sky);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(4000, 4000),
    new THREE.MeshBasicMaterial({ color: GROUND_COLOR, fog: true })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.2;
  scene.add(ground);

  const grid = new THREE.GridHelper(1400, 1400 / GRID_STEP, 0x64d2ff, 0x2f4a72);
  grid.material.transparent = true;
  grid.material.opacity = 0.5;
  grid.material.depthWrite = false;
  scene.add(grid);

  scene.add(new THREE.HemisphereLight(0xbcd8ff, 0x1a1f2b, 1.5));
  const sun = new THREE.DirectionalLight(0xfff2dd, 1.6);
  sun.position.set(60, 120, 40);
  scene.add(sun);

  const streaks = buildStreaks(scene);

  return {
    sky,
    grid,
    streaks,
    /**
     * @param {THREE.Vector3} playerPos
     * @param {THREE.Vector3} velocity
     */
    update(playerPos, velocity) {
      sky.position.set(playerPos.x, 0, playerPos.z);
      ground.position.set(playerPos.x, -0.2, playerPos.z);
      // Snap to the grid step, otherwise the lines slide with you and the one
      // cue you had for horizontal speed disappears.
      grid.position.set(
        Math.round(playerPos.x / GRID_STEP) * GRID_STEP,
        0,
        Math.round(playerPos.z / GRID_STEP) * GRID_STEP
      );
      streaks.update(playerPos, velocity);
    },
  };
}

function buildStreaks(scene) {
  const positions = new Float32Array(STREAK_COUNT * 2 * 3);
  const base = new Float32Array(STREAK_COUNT * 3);

  for (let i = 0; i < STREAK_COUNT; i++) {
    base[i * 3] = (Math.random() * 2 - 1) * STREAK_RANGE;
    base[i * 3 + 1] = (Math.random() * 2 - 1) * STREAK_RANGE;
    base[i * 3 + 2] = (Math.random() * 2 - 1) * STREAK_RANGE;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

  const material = new THREE.LineBasicMaterial({
    color: 0xdbe9ff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });

  const lines = new THREE.LineSegments(geometry, material);
  lines.frustumCulled = false;
  lines.renderOrder = 2;
  scene.add(lines);

  const span = STREAK_RANGE * 2;

  return {
    object: lines,
    update(playerPos, velocity) {
      const speed = velocity.length();
      // Below walking pace there is nothing to convey and the streaks just look
      // like dirt on the lens.
      const opacity = Math.min(0.5, Math.max(0, (speed - 7) / 45));
      material.opacity = opacity;
      lines.visible = opacity > 0.01;
      if (!lines.visible) return;

      _d.copy(velocity).divideScalar(speed || 1);
      const length = Math.min(6, 0.6 + speed * 0.09);

      for (let i = 0; i < STREAK_COUNT; i++) {
        // Wrap each axis into a box centred on the player, so the same 900
        // points serve forever without ever being respawned.
        let x = base[i * 3] - playerPos.x;
        let y = base[i * 3 + 1] - playerPos.y;
        let z = base[i * 3 + 2] - playerPos.z;
        x -= span * Math.round(x / span);
        y -= span * Math.round(y / span);
        z -= span * Math.round(z / span);
        x += playerPos.x;
        y += playerPos.y;
        z += playerPos.z;

        const o = i * 6;
        positions[o] = x;
        positions[o + 1] = y;
        positions[o + 2] = z;
        positions[o + 3] = x - _d.x * length;
        positions[o + 4] = y - _d.y * length;
        positions[o + 5] = z - _d.z * length;
      }

      geometry.attributes.position.needsUpdate = true;
    },
  };
}
