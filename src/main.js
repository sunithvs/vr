import * as THREE from 'three';

import { TUNING, describe } from './tuning.js';
import { buildWorld } from './world.js';
import { City } from './city.js';
import { SwingBody } from './swing.js';
import { WebStrand, WebLine } from './webline.js';
import { XRInput } from './input.js';
import { Comfort } from './comfort.js';
import { Hud } from './hud.js';
import { initAudio, resumeAudio, setWind, playFire, playAttach, playCatch, playRelease, playImpact } from './audio.js';

/* ------------------------------------------------------------------ *
 * Renderer, scene, rig
 * ------------------------------------------------------------------ */

const canvas = document.getElementById('scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.xr.enabled = true;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.05, 1400);

/**
 * The rig is the body. The headset pose is applied on top of it, so moving the
 * rig moves the player and leaves the head free — which is the whole comfort
 * story here. Yaw is never applied artificially; if you want to look somewhere,
 * you turn your head. Every documented case of "VR made me sick" that we can
 * design our way out of starts with rotating the camera for the user.
 */
const rig = new THREE.Group();
rig.add(camera);
scene.add(rig);
camera.position.set(0, 1.6, 0);
camera.rotation.order = 'YXZ';

const world = buildWorld(scene);
const city = new City(scene);
const body = new SwingBody();
// Buildings have to exist before the first respawn, or it cannot tell whether
// the spawn point is inside a tower.
city.update(body.pos);
body.collider = city;
body.respawn(null);
const input = new XRInput(renderer, rig);
const comfort = new Comfort(camera);
const hud = new Hud(camera);

/** One strand per logical hand. Two webs at once, no more. */
const strands = {
  left: new WebStrand(scene),
  right: new WebStrand(scene),
};

/**
 * The aim ray, drawn from just in front of your eyes to the anchor that a pinch
 * would actually grab.
 *
 * Both halves of that sentence matter. Before this, the lock ring was computed
 * from where your *head* pointed while the web was fired along the transient
 * pointer's *eye* ray, so the ring and the web disagreed and the web looked
 * like it went somewhere you had not aimed. Now one pick per frame feeds both
 * the ray you see and the web you get, so they cannot drift apart.
 */
const aimLines = {
  left: new WebLine(scene, 0x64d2ff),
  right: new WebLine(scene, 0x64d2ff),
};
for (const line of Object.values(aimLines)) line.material.blending = THREE.AdditiveBlending;

/** The anchor a pinch would grab right now. */
let aimPick = null;

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

const state = {
  running: false,
  flat: false,
  groundedFor: 0,
};

const eye = new THREE.Vector3();
const gaze = new THREE.Vector3(0, 0, -1);
const _headLocal = new THREE.Matrix4();
const _headWorld = new THREE.Matrix4();
const _tmp = new THREE.Vector3();
const _right = new THREE.Vector3();

let havePose = false;

/**
 * Head pose, read straight from the XRFrame rather than from `camera`.
 *
 * three only syncs the user camera's world matrix inside `render()`, so reading
 * it during the animation callback gives you last frame's head — half a swing
 * behind at 50 m/s, and every web would leave from where you used to be.
 */
function readHead(frame) {
  if (renderer.xr.isPresenting && frame) {
    const refSpace = renderer.xr.getReferenceSpace();
    const pose = refSpace ? frame.getViewerPose(refSpace) : null;
    if (pose) {
      _headLocal.fromArray(pose.transform.matrix);
      havePose = true;
    }
    if (!havePose) return;
    _headWorld.multiplyMatrices(rig.matrixWorld, _headLocal);
    eye.setFromMatrixPosition(_headWorld);
    gaze.set(0, 0, -1).transformDirection(_headWorld);
    return;
  }

  camera.updateMatrixWorld(true);
  eye.setFromMatrixPosition(camera.matrixWorld);
  gaze.set(0, 0, -1).transformDirection(camera.matrixWorld);
}

/* ------------------------------------------------------------------ *
 * Desktop hands — the tuning harness
 * ------------------------------------------------------------------ */

/**
 * Retuning the swing by putting the headset on for every number change is not a
 * workflow. Mouse-look plus click-to-web runs the identical physics, so the feel
 * can be dialled in at a desk and only confirmed in the headset.
 */
const desktop = {
  left: { shooter: new THREE.Vector3(), dir: new THREE.Vector3(), down: false },
  right: { shooter: new THREE.Vector3(), dir: new THREE.Vector3(), down: false },
  yaw: 0,
  pitch: 0,
};

function updateDesktopHands() {
  _right.set(1, 0, 0).applyQuaternion(camera.quaternion);
  for (const id of ['left', 'right']) {
    const hand = desktop[id];
    hand.dir.copy(gaze);
    hand.shooter
      .copy(eye)
      .addScaledVector(_right, id === 'right' ? 0.26 : -0.26)
      .addScaledVector(gaze, 0.2);
    hand.shooter.y -= 0.18;
  }
}

/** Unified accessor: XR hands in a session, mouse hands otherwise. */
function handState(id) {
  if (renderer.xr.isPresenting) {
    const hand = input.hands[id];
    return { shooter: hand.shooter, dir: hand.dir };
  }
  return desktop[id];
}

/* ------------------------------------------------------------------ *
 * Webs
 * ------------------------------------------------------------------ */

/**
 * Pinch. Fires a web, or drops the one this hand is already holding.
 *
 * Toggling rather than holding: keeping a pinch closed for a whole arc is
 * tiring within a minute, and any blink in hand tracking reads as "let go" and
 * drops you mid-swing.
 */
function pinchStart(id) {
  if (TUNING.toggleWebs && (body.isAttached(id) || strands[id].state === 'flying')) {
    releaseWeb(id);
    return;
  }
  fireWeb(id);
}

function pinchEnd(id) {
  if (TUNING.toggleWebs) return; // release is the next pinch, not this one ending
  releaseWeb(id);
}

function fireWeb(id) {
  const hand = handState(id);
  const strand = strands[id];

  // Standing start: a pinch on the ground is a leap, and the web fires anyway
  // so you can convert the jump straight into a swing.
  if (body.grounded) body.jump(gaze);

  // The anchor the ray was already pointing at. Deliberately *not* re-picked
  // from the hand here: re-picking is what let the web disagree with the ring.
  // Only if nothing was locked do we fall back to the hand's own ray, so a
  // pinch aimed somewhere the preview could not see is not simply wasted.
  const anchor = aimPick || city.pick(hand.shooter, hand.dir);

  if (anchor) {
    strand.fire(id, hand.shooter, anchor.pos, true);
  } else {
    // Nothing in the cone — throw the web anyway. A miss you can see is how you
    // learn the range; a pinch that does nothing just reads as broken tracking.
    _tmp.copy(hand.shooter).addScaledVector(hand.dir, TUNING.maxRope);
    strand.fire(id, hand.shooter, _tmp, false);
  }

  input.hands[id]?.visual.pulse();
  if (TUNING.audio) playFire();
}

function releaseWeb(id) {
  const had = body.isAttached(id);
  body.detach(id);
  strands[id].release();
  if (had && TUNING.audio) playRelease();
}

/* ------------------------------------------------------------------ *
 * Hauling on the rope by hand
 * ------------------------------------------------------------------ */

const pullTrack = {
  left: { smooth: new THREE.Vector3(), prev: new THREE.Vector3(), primed: false },
  right: { smooth: new THREE.Vector3(), prev: new THREE.Vector3(), primed: false },
};

const _handLocal = new THREE.Vector3();
const _handDelta = new THREE.Vector3();
const _rope = new THREE.Vector3();

/** Desktop stand-in for an arm pull, so this is tunable without a headset. */
let keyPull = false;

/**
 * Turn hand motion into rope taken in.
 *
 * Measured in rig space — hand world position minus body position. The rig
 * never rotates (all yaw is your neck), so subtracting the body position leaves
 * pure room-space hand motion with the swing subtracted out. Without that the
 * body's own 40 m/s would swamp the half-metre of signal we care about.
 *
 * The useful component is motion *away from the anchor*: reaching up the rope
 * and hauling down is what shortens it. Reaching toward the anchor pays nothing
 * back out — the rope is a ratchet, and letting it out on demand would undo the
 * thing that makes each arc tighter than the last.
 */
function updateHandPull(dt) {
  for (const id of ['left', 'right']) {
    const track = pullTrack[id];
    const tracked = renderer.xr.isPresenting ? input.hands[id].tracked : true;

    if (!tracked) {
      track.primed = false;
      continue;
    }

    _handLocal.subVectors(handState(id).shooter, body.pos);

    if (!track.primed) {
      track.smooth.copy(_handLocal);
      track.prev.copy(_handLocal);
      track.primed = true;
      continue;
    }

    // Low-pass the position, then difference the smoothed value. Differencing
    // raw joint positions amplifies exactly the millimetre-scale noise we least
    // want multiplied by pullGain.
    track.smooth.lerp(_handLocal, TUNING.pullSmooth);
    _handDelta.subVectors(track.smooth, track.prev);
    track.prev.copy(track.smooth);

    if (!body.isAttached(id)) continue;

    const web = body.webs.get(id);
    _rope.subVectors(web.anchor, body.pos);
    if (_rope.lengthSq() < 1e-6) continue;
    _rope.normalize();

    // Negative because hauling in means the hand travels *against* the rope.
    const pull = -_handDelta.dot(_rope);
    if (pull <= TUNING.pullDeadzone) continue;

    body.requestPull(id, pull * TUNING.pullGain);
    input.hands[id]?.visual.pulse();
  }

  // Desktop: one key stands in for both arms.
  if (!renderer.xr.isPresenting && keyPull) {
    for (const id of ['left', 'right']) {
      if (body.isAttached(id)) body.requestPull(id, TUNING.pullKeyRate * TUNING.pullGain * dt);
    }
  }
}

/**
 * Preview line from each free hand to the anchor a pinch would grab.
 *
 * Drawn from the hands rather than from the eye, which is not a stylistic
 * choice: a ray cast along your own sightline projects to a point. Look
 * straight at the target — which is exactly what you do when aiming — and an
 * eyeline ray collapses to a few pixels and tells you nothing. From the hand it
 * is well off-axis, stays legible, and traces the path the web will actually
 * take, because it ends on the same pick that `fireWeb` will use.
 */
function updateAimRay() {
  for (const id of ['left', 'right']) {
    const line = aimLines[id];

    // Nothing locked, hand already busy, or the hand isn't there to fire from.
    if (
      !TUNING.aimRay ||
      !aimPick ||
      body.isAttached(id) ||
      strands[id].state !== 'idle' ||
      (renderer.xr.isPresenting && !input.hands[id].tracked)
    ) {
      line.hide();
      continue;
    }

    line.set(handState(id).shooter, aimPick.pos, eye, 0, 0.3);
  }
}

function updateStrands(dt) {
  for (const id of ['left', 'right']) {
    const strand = strands[id];
    if (strand.state === 'idle') continue;

    const hand = handState(id);
    const web = body.webs.get(id);
    const landed = strand.update(dt, hand.shooter, eye, web ? web.restLength : 0);

    if (!landed) continue;
    if (strand.attaches && body.attach(id, strand.target)) {
      strand.land();
      if (TUNING.audio) playAttach();
    } else {
      strand.release();
    }
  }
}

/* ------------------------------------------------------------------ *
 * Frame
 * ------------------------------------------------------------------ */

const clock = new THREE.Clock();
let lastJolt = 0;
let wasGrounded = false;

renderer.setAnimationLoop((time, frame) => {
  // Clamped: a long stall must not be integrated as one enormous step, or you
  // wake up 400 m underground.
  const dt = Math.min(clock.getDelta(), 0.05);

  if (!state.running) {
    readHead(frame);
    renderer.render(scene, camera);
    return;
  }

  readHead(frame);

  // Simulate, then move the rig, then refresh matrices — so everything drawn
  // this frame (hands, strands, vignette) is consistent with the new position.
  body.update(dt, gaze);
  rig.position.copy(body.pos);
  rig.updateMatrixWorld(true);
  readHead(frame);

  if (renderer.xr.isPresenting) {
    input.update(dt, camera);
  } else {
    updateDesktopHands();
  }

  // Queues rope for the next integration step. One frame of latency is the
  // price of reading hand poses after the body has already moved, and 11 ms is
  // well under what anyone can feel in their own arm.
  updateHandPull(dt);

  // Pick before handling the pinch, so a web fired this frame goes exactly
  // where the ray was pointing on the frame you saw it.
  city.update(body.pos);
  aimPick = city.pick(eye, gaze);
  city.setHighlight(aimPick, eye);
  updateAimRay();

  if (renderer.xr.isPresenting) {
    for (const event of input.drainEvents()) {
      if (event.type === 'start') pinchStart(event.hand);
      else pinchEnd(event.hand);
    }
  }

  updateStrands(dt);
  world.update(body.pos, body.vel);

  const speed = body.speed;
  comfort.update(dt, speed, Math.max(body.jolt, body.impact));

  // A rope catch and a ground impact both want a sound exactly once.
  if (body.jolt > lastJolt + 0.05 && TUNING.audio) playCatch(Math.min(1, body.jolt));
  lastJolt = body.jolt;

  if (body.grounded && !wasGrounded && TUNING.audio) playImpact(Math.min(1, speed / 40));
  wasGrounded = body.grounded;

  // Stuck on the deck with no momentum: put the player back in the air rather
  // than leave them staring at a grid.
  state.groundedFor = body.grounded && speed < 3 ? state.groundedFor + dt : 0;
  if (state.groundedFor > 4) {
    body.respawn(gaze);
    state.groundedFor = 0;
  }

  if (TUNING.audio) setWind(speed);

  hud.update(dt, {
    speed,
    altitude: body.pos.y,
    webs: body.attachedCount,
    best: body.topSpeed,
  });
  if (!renderer.xr.isPresenting) updateFlatHud(speed);

  renderer.render(scene, camera);
});

/* ------------------------------------------------------------------ *
 * Desktop controls
 * ------------------------------------------------------------------ */

function lockPointer() {
  // Returns a promise in current browsers and rejects outright when the page is
  // framed. Desktop mode still works without the lock — you just have to hold
  // the button to look — so swallow it rather than throw.
  try {
    canvas.requestPointerLock?.()?.catch?.(() => {});
  } catch {
    /* pointer lock unavailable */
  }
}

canvas.addEventListener('mousedown', (event) => {
  if (renderer.xr.isPresenting || !state.running) return;
  if (document.pointerLockElement !== canvas) {
    lockPointer();
    return;
  }
  event.preventDefault();
  const id = event.button === 2 || event.shiftKey ? 'left' : 'right';
  if (desktop[id].down) return;
  desktop[id].down = true;
  updateDesktopHands();
  pinchStart(id);
});

window.addEventListener('mouseup', (event) => {
  if (renderer.xr.isPresenting) return;
  const id = event.button === 2 || event.shiftKey ? 'left' : 'right';
  if (!desktop[id].down) return;
  desktop[id].down = false;
  pinchEnd(id);
});

canvas.addEventListener('contextmenu', (event) => event.preventDefault());

window.addEventListener('mousemove', (event) => {
  if (document.pointerLockElement !== canvas) return;
  desktop.yaw -= event.movementX * 0.0022;
  desktop.pitch -= event.movementY * 0.0022;
  desktop.pitch = Math.max(-1.5, Math.min(1.5, desktop.pitch));
  camera.rotation.set(desktop.pitch, desktop.yaw, 0);
});

window.addEventListener('keydown', (event) => {
  if (event.code === 'Space') {
    event.preventDefault();
    body.jump(gaze);
  }
  if (event.code === 'KeyE') keyPull = true;
  if (event.code === 'KeyR') body.respawn(gaze);
  if (event.code === 'Escape') pause();
});

window.addEventListener('keyup', (event) => {
  if (event.code === 'KeyE') keyPull = false;
});

/* ------------------------------------------------------------------ *
 * Overlay / session
 * ------------------------------------------------------------------ */

const overlay = document.getElementById('overlay');
const btnXR = document.getElementById('btn-xr');
const btnFlat = document.getElementById('btn-flat');
const note = document.getElementById('note');
const flatHud = document.getElementById('flat-hud');

describe();

if (navigator.xr) {
  navigator.xr.isSessionSupported('immersive-vr').then(setXRSupport, () => setXRSupport(false));
} else {
  setXRSupport(false);
}

function setXRSupport(supported) {
  if (supported) {
    btnXR.disabled = false;
    btnXR.textContent = 'Enter immersive mode';
    note.textContent = 'Allow hand tracking when Safari asks — the aim ray follows your eyes.';
  } else {
    btnXR.textContent = 'No headset detected';
    note.textContent = 'Immersive VR is unavailable here. Desktop mode runs the same physics.';
  }
}

btnXR.addEventListener('click', async () => {
  if (TUNING.audio) resumeAudio();
  btnXR.disabled = true;
  try {
    const session = await requestSession();
    await renderer.xr.setSession(session);
    session.addEventListener('end', onSessionEnd);
    start(false);
  } catch (err) {
    note.textContent = `Could not start immersive session: ${err?.message ?? err}`;
  } finally {
    btnXR.disabled = false;
  }
});

async function requestSession() {
  const optional = ['hand-tracking', 'bounded-floor', 'layers'];
  try {
    renderer.xr.setReferenceSpaceType('local-floor');
    return await navigator.xr.requestSession('immersive-vr', {
      requiredFeatures: ['local-floor'],
      optionalFeatures: optional,
    });
  } catch {
    renderer.xr.setReferenceSpaceType('local');
    return navigator.xr.requestSession('immersive-vr', { optionalFeatures: [...optional, 'local-floor'] });
  }
}

btnFlat.addEventListener('click', () => {
  if (TUNING.audio) resumeAudio();
  start(true);
  lockPointer();
});

function start(flat) {
  state.flat = flat;
  state.running = true;
  overlay.hidden = true;
  flatHud.hidden = !flat;
  hud.setVisible(!flat);
  if (body.pos.y < TUNING.groundY + 0.5) body.respawn(gaze);
  clock.getDelta();
}

function pause() {
  state.running = false;
  overlay.hidden = false;
  flatHud.hidden = true;
  document.exitPointerLock?.();
  btnFlat.textContent = 'Resume desktop mode';
  note.textContent = `Top speed ${Math.round(body.topSpeed)} m/s · ${Math.round(body.distance)} m travelled`;
}

function onSessionEnd() {
  state.running = false;
  overlay.hidden = false;
  hud.setVisible(false);
  input.reset();
  body.detachAll();
  for (const strand of Object.values(strands)) strand.clear();
  for (const line of Object.values(aimLines)) line.hide();
  city.setHighlight(null, eye);
  desktop.left.down = desktop.right.down = false;
  keyPull = false;
  pullTrack.left.primed = pullTrack.right.primed = false;
  btnXR.textContent = 'Enter immersive mode';
  note.textContent = `Top speed ${Math.round(body.topSpeed)} m/s · ${Math.round(body.distance)} m travelled`;
}

renderer.xr.addEventListener('sessionstart', () => {
  camera.position.set(0, 0, 0);
  camera.rotation.set(0, 0, 0);
  renderer.xr.setFoveation(1);
  hud.setVisible(true);
  flatHud.hidden = true;
  havePose = false;
  body.respawn(null);
});

/* ------------------------------------------------------------------ *
 * Flat-mode readout
 * ------------------------------------------------------------------ */

let flatTimer = 0;
function updateFlatHud(speed) {
  flatTimer -= 1;
  if (flatTimer > 0) return;
  flatTimer = 6;
  flatHud.textContent = `${Math.round(speed)} m/s   ·   alt ${Math.round(body.pos.y)} m   ·   webs ${body.attachedCount}   ·   top ${Math.round(body.topSpeed)}`;
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

if (TUNING.audio) initAudio();
if (TUNING.flatStart) start(true);

/**
 * Dev handle. Retuning by feel means changing a number and swinging again, and
 * doing that through a rebuild-and-redeploy cycle is how prototypes die.
 * `slinger.TUNING.pump = 12` takes effect on the next substep.
 */
window.slinger = { body, city, anchors: city, strands, input, world, TUNING, fire: fireWeb, release: releaseWeb, pinch: pinchStart, start, pause };
