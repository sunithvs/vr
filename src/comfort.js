import * as THREE from 'three';

import { TUNING } from './tuning.js';

/**
 * Speed vignette.
 *
 * This is the single highest-leverage thing in the project for keeping the swing
 * wearable. Peripheral optical flow is what triggers vestibular conflict — the
 * middle of your field of view can move as fast as it likes, but the edges
 * streaming past while your inner ear reports sitting still is what makes people
 * take the headset off. Masking the periphery in proportion to speed removes the
 * conflicting signal and leaves the sensation of speed intact.
 *
 * A quad parented to the camera rather than a post-processing pass: no extra
 * render target, no resolve, and nothing that stops the runtime from applying
 * fixed foveated rendering.
 */

export class Comfort {
  constructor(camera) {
    this.strength = 0;

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { strength: { value: 0 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          // Straight to clip space, ignoring both matrices. A quad placed in
          // front of the camera in world units cannot work here: the device
          // picks the field of view, per eye, and a quad sized for a 75-degree
          // desktop frustum leaves its darkened edges entirely off-screen at
          // the ~100 degrees a headset actually renders — the vignette is there
          // in the scene graph and invisible in the eye. Emitting clip space
          // makes it exactly full-viewport on both eyes, and at zero disparity,
          // so it never fights convergence the way a floating plane would.
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: `
        uniform float strength;
        varying vec2 vUv;
        void main() {
          // 0 at centre, 1 at the edge midpoints, 1.41 in the corners.
          float r = length(vUv - 0.5) * 2.0;
          // Inner edge closes in as strength rises; the falloff stays wide so
          // the boundary itself never becomes a visible ring. At rest the inner
          // edge sits past the corners, so nothing shows at all.
          float inner = mix(1.55, 0.34, strength);
          float outer = inner + 0.55;
          float a = smoothstep(inner, outer, r);
          if (a < 0.002) discard;
          gl_FragColor = vec4(0.0, 0.0, 0.0, a);
        }
      `,
    });

    // Spans -1..1 in x and y, which is exactly clip space.
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.mesh.renderOrder = 900;
    this.mesh.frustumCulled = false;
    this.mesh.visible = TUNING.vignette;
    camera.add(this.mesh);
  }

  /**
   * @param {number} dt
   * @param {number} speed m/s
   * @param {number} jolt 0..1 spike from a hard rope catch
   */
  update(dt, speed, jolt = 0) {
    if (!TUNING.vignette) return;

    const bySpeed = Math.min(1, speed / TUNING.vignetteFullAt);
    const target = Math.min(1, bySpeed * TUNING.vignetteStrength + jolt * 0.25);

    // Asymmetric smoothing: close fast, because the reason to close is a sudden
    // acceleration; open slowly, so it does not pump on every arc.
    const rate = target > this.strength ? 6 : 1.6;
    this.strength += (target - this.strength) * Math.min(1, rate * dt);
    this.material.uniforms.strength.value = this.strength;
  }
}
