import * as THREE from 'three';

/**
 * The glove: red, with black webbing, generated in the shader.
 *
 * No texture is authored or shipped. The pattern is computed from the mesh's
 * *rest-pose* object-space position — the raw `position` attribute, captured
 * into a varying before skinning touches it. That detail is the whole trick: a
 * pattern computed from the skinned position, or from world space, swims across
 * the surface as the fingers curl, because the coordinate it is sampled at
 * moves. Sampled at the rest position it is welded to the mesh, and curling a
 * finger carries the webbing with it exactly as printed fabric would.
 *
 * The layout is the comic-book one — spokes radiating from the back of the
 * hand, crossed by concentric rings. Spokes double past a radius so the cells
 * stay roughly square out along the fingers instead of fanning into wedges.
 */

/** Model-space centre of the web, on the back of the hand. */
const WEB_CENTRE = new THREE.Vector3(-0.05, 0.42, 0.23);

/**
 * Model units per metre for this mesh: it spans 1.48 units for what is about a
 * 0.19 m hand. Every distance below is quoted in millimetres of real hand and
 * converted, so the webbing keeps its scale if the model is ever swapped.
 */
const UNITS_PER_MM = 1.48 / 190;

const RED = new THREE.Color('#b2182b').convertSRGBToLinear();
const DARK = new THREE.Color('#0b0b10').convertSRGBToLinear();
const BLUE = new THREE.Color('#1b3fb5').convertSRGBToLinear();

export function createSpideyMaterial() {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.62,
    metalness: 0.04,
    // The left hand is the right one mirrored through a negative scale, which
    // reverses triangle winding. Two-sided costs nothing here and saves keeping
    // a separate flipped copy of the geometry.
    side: THREE.DoubleSide,
  });

  material.userData.uniforms = {
    webCentre: { value: WEB_CENTRE },
    webRed: { value: RED },
    webDark: { value: DARK },
    webBlue: { value: BLUE },
    /** Half-thickness of a web line, model units (≈0.75 mm of real hand). */
    webWidth: { value: 0.75 * UNITS_PER_MM },
    /** Cell size — spacing between rings, and the target spoke spacing (≈9 mm). */
    webRing: { value: 9 * UNITS_PER_MM },
    /** Floor on spoke count, so the palm centre does not collapse to a star. */
    webSpokes: { value: 8 },
  };

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, material.userData.uniforms);

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vRestPos;')
      // begin_vertex is where `transformed` is seeded from `position`, before
      // any skinning chunk rewrites it — the last point the rest pose exists.
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRestPos = position;');

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vRestPos;
        uniform vec3 webCentre;
        uniform vec3 webRed;
        uniform vec3 webDark;
        uniform vec3 webBlue;
        uniform float webWidth;
        uniform float webRing;
        uniform float webSpokes;

        float webbing(vec3 p) {
          // X is the thin axis of the hand, so the pattern lives in the ZY plane.
          vec2 q = vec2(p.z - webCentre.z, p.y - webCentre.y);
          float r = length(q);
          float a = atan(q.y, q.x);

          float ring = abs(fract(r / webRing + 0.5) - 0.5) * webRing;

          // Spoke count is chosen per ring band, from the circumference at that
          // radius, so a cell stays roughly square everywhere instead of fanning
          // into wedges out along the fingers. A fixed count reads as stripes:
          // by the fingertips neighbouring spokes are further apart than a
          // finger is wide, so only the rings ever land on the mesh.
          //
          // The count jumps between bands, but the jumps happen exactly at ring
          // radii, where a ring line already covers the seam.
          float band = floor(r / webRing);
          float midRadius = (band + 0.5) * webRing;
          float spokes = max(webSpokes, floor(6.2831853 * midRadius / webRing + 0.5));
          float step_ = 6.2831853 / spokes;
          // Angular distance to the nearest spoke, times r, so the measure is an
          // arc length and the lines keep a constant width.
          float spoke = abs(fract(a / step_ + 0.5) - 0.5) * step_ * r;

          float d = min(spoke, ring);
          float aa = fwidth(d) + 1e-5;
          return 1.0 - smoothstep(webWidth, webWidth + aa, d);
        }`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          // Blue cuff down at the wrist, where the web-shooter sits.
          vec3 base = mix(webRed, webBlue, smoothstep(0.46, 0.30, vRestPos.y));
          diffuseColor.rgb *= mix(base, webDark, webbing(vRestPos));
        }`
      );
  };

  // Anything sharing an onBeforeCompile must share a program key, or three
  // compiles a fresh shader per material and the cache stops working.
  material.customProgramCacheKey = () => 'spidey-glove-v1';

  return material;
}
