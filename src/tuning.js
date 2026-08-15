/**
 * Every number that decides how the swing feels, in one place.
 *
 * All of them can be overridden from the query string, so you can retune on the
 * headset without a rebuild:
 *
 *   ?gravity=28&pump=12&reel=4&vignette=0
 *
 * Values are read once at load. `describe()` prints the current set to the console.
 */

const params = new URLSearchParams(location.search);

function num(key, fallback) {
  const raw = params.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function bool(key, fallback) {
  const raw = params.get(key);
  if (raw === null) return fallback;
  return raw !== '0' && raw !== 'false';
}

export const TUNING = {
  /* --- integrator ------------------------------------------------- */

  /** Physics substep. 240 Hz keeps a taut rope stable at 60 m/s. */
  subStep: 1 / num('hz', 240),
  /** Ceiling on substeps per frame, so a stall can't spiral into a freeze. */
  maxSubSteps: num('substeps', 12),
  /** Constraint solver passes. Two ropes at once need a few to agree. */
  iterations: num('iterations', 8),

  /* --- forces ----------------------------------------------------- */

  /**
   * Heavier than earth on purpose. Real 9.81 makes a 40 m rope feel like a
   * slow-motion parade balloon; games sit at 2–3x for weight and pace.
   */
  gravity: num('gravity', 24),
  /** Linear drag, 1/s. Bleeds off tiny residual motion so you settle. */
  dragLinear: num('drag', 0.05),
  /**
   * Quadratic drag. Free-fall terminal speed is sqrt(gravity / dragQuad) ≈ 49 m/s.
   *
   * This number is the brake on the whole system. Pumping and reeling both add
   * energy every arc, so without a speed-squared loss the swing has no
   * equilibrium and just accelerates forever — a 40-second run measured 72 m/s
   * and climbing, by which point arcs last 0.4 s and there is no time to aim.
   * Against the tuned pump and reel below this settles at roughly 37 m/s in
   * continuous swinging, and leaves a dive genuinely faster than a swing.
   */
  dragQuad: num('dragq', 0.010),

  /* --- the rope --------------------------------------------------- */

  /** Longest web you can attach. Beyond this the shot just misses. */
  maxRope: num('maxrope', 80),
  /**
   * Rope stops shortening here. Below about 10 m the arc is tight enough that
   * the whole world rotates around you in well under a second, which is the one
   * motion in the game that reliably makes people queasy.
   */
  minRope: num('minrope', 10),
  /**
   * The rope is a ratchet: it shortens as you swing in but never pays back out.
   * Without this a pendulum just oscillates; with it every arc tightens and
   * accelerates, which is most of what reads as "Spider-Man".
   */
  ratchet: bool('ratchet', true),
  /** Passive reel-in while you hang from a web, m/s. The baseline drift. */
  reelSpeed: num('reel', 3.0),

  /* --- hauling on the rope ---------------------------------------- */

  /**
   * Metres of rope taken in per metre your hand travels away from the anchor.
   *
   * Above 1 because your arm has about half a metre of travel and a swing rope
   * is thirty to fifty metres long — hand-for-hand would be imperceptible. At 9
   * a full arm pull takes in roughly four metres, which you feel immediately.
   */
  pullGain: num('pullgain', 9),
  /** Ceiling on rope taken in by hauling, m/s. Stops a tracking spike zipping you. */
  pullMaxRate: num('pullrate', 14),
  /**
   * Per-frame hand travel below this is ignored, metres.
   *
   * A pull-only mapping half-wave rectifies its input, so *any* tracking noise
   * turns into a one-way drift that slowly winches you in while you hold
   * perfectly still. Measured over 20 s of a stationary hand: at a 1.5 mm
   * deadzone, 2 mm of jitter drifts nothing but 4 mm of jitter takes in 1.27 m
   * of rope. At 3 mm, both are zero, and a genuine half-metre haul still takes
   * in 3.98 m instead of 4.27 — 7% off the signal to remove all of the noise.
   */
  pullDeadzone: num('pulldead', 0.003),
  /**
   * Low-pass on hand position before differencing, 0..1 per frame.
   * Lower is smoother. Differencing raw joint positions amplifies exactly the
   * millimetre noise that `pullGain` then multiplies by nine.
   */
  pullSmooth: num('pullsmooth', 0.2),
  /**
   * How hard a pull yanks you along a *slack* rope, per metre hauled.
   * Only reachable with `?ratchet=0`; with the ratchet on, slack is taken up
   * before a pull is ever evaluated.
   */
  pullSlackGain: num('pullslack', 2.2),
  /** Rate the desktop pull key hauls at, m/s of hand travel equivalent. */
  pullKeyRate: num('pullkey', 0.55),
  /** Restitution when the rope snaps taut. 0 = no bounce, which is what you want. */
  ropeRestitution: num('bounce', 0),

  /* --- pumping ---------------------------------------------------- */

  /**
   * Tangential push along the swing, m/s². Stands in for kicking your legs out
   * at the bottom of the arc. Only applies while below the anchor and moving.
   */
  pumpAccel: num('pump', 8),
  /** Pump only works below this fraction of the rope length. 1 = the whole lower half. */
  pumpBelow: num('pumpbelow', 0.55),

  /* --- air -------------------------------------------------------- */

  /** Steering while airborne, m/s², along your gaze. Enough to line up the next web. */
  airControl: num('aircontrol', 6),
  /** Upward kick on release while already rising. The vault out of a swing. */
  releaseBoost: num('boost', 2.6),

  /* --- shooting --------------------------------------------------- */

  /** How fast the web travels to its anchor, m/s. Pure showmanship. */
  webSpeed: num('webspeed', 240),
  /**
   * Aim-assist cone half-angle, degrees.
   *
   * Sounds far too generous until you measure it. A 1 m anchor at 55 m subtends
   * about one degree, so a tight cone means most pinches find nothing.
   *
   * In the old open-air anchor field, 9° hit 32% of aims and 18° hit 74%. Once
   * the anchors moved onto buildings and a line-of-sight test was added, 18°
   * fell to 43% — in a city many sightlines genuinely have nothing reachable.
   * Measured in the city: 18° = 43%, 22° = 52%, 26° = 59%, 30° = 68%.
   *
   * Wide is defensible here because the pick is still whichever anchor is
   * nearest your sightline, it must be in line of sight, and the aim line draws
   * exactly what a pinch would grab — so the assist never contradicts what you
   * can see.
   */
  aimCone: num('aimcone', 26),
  /** Anchors nearer than this are ignored — you can't web something in your face. */
  minRange: num('minrange', 9),

  /**
   * Pinch toggles the web instead of holding it.
   *
   * Off: pinch to fire, open your hand to let go — releasing by opening your
   * grip is the gesture the action already implies, and tried side by side it
   * beat click-on/click-off. Toggle is kept behind `?toggle=1` because it is
   * less tiring on a long session and survives a tracking blink.
   */
  toggleWebs: bool('toggle', false),

  /** Draw the aim ray from your eyeline to the locked anchor. */
  aimRay: bool('aimray', true),

  /* --- world ------------------------------------------------------ */

  /* --- the city --------------------------------------------------- */

  /**
   * Block pitch, metres. The gap between towers is this minus the footprint,
   * so it must stay comfortably above `buildingMax` or there are no streets to
   * swing down.
   */
  blockSize: num('block', 40),
  /**
   * Blocks sampled around you in each direction — 5 → 11x11 = 121 blocks, about
   * 100 towers and 1100 anchors once gaps are removed. Must cover `maxRope`
   * (5 x 40 = 200 m > 80 m) or anchors within reach fall outside the live set.
   */
  cityRadius: num('cityradius', 5),
  /**
   * Fraction of blocks left empty. Streets alone give you slots; plazas give
   * you room to build speed and to see a line through the city.
   */
  cityGapChance: num('gap', 0.18),

  buildingMin: num('bmin', 16),
  buildingMax: num('bmax', 28),
  towerMin: num('towermin', 22),
  towerMax: num('towermax', 95),

  /**
   * Heights, as fractions of each building, that also carry corner anchors.
   * Rooftops alone leave the air between towers empty and force a slow
   * roof-to-roof arc; ledges give you something to swing from at street level.
   */
  ledgeFractions: [0.72, 0.48],
  /** Ledges below this are too close to the street to be worth webbing. */
  ledgeMinHeight: num('ledgemin', 16),

  /** Player collision radius against building faces. */
  bodyRadius: num('bodyradius', 0.6),

  /** Below this you have crashed. */
  groundY: num('groundy', 1.6),
  /** Where a respawn drops you. */
  spawnY: num('spawny', 55),
  /** Forward speed you start with, so the first web is a swing not a standstill. */
  spawnSpeed: num('spawnspeed', 14),

  /* --- comfort ---------------------------------------------------- */

  /** Speed vignette. The single most important motion-sickness lever here. */
  vignette: bool('vignette', true),
  /** Speed at which the vignette is fully closed in, m/s. */
  vignetteFullAt: num('vigspeed', 45),
  /** How far the vignette closes at full speed. 0 = none, 1 = a keyhole. */
  vignetteStrength: num('vigstrength', 0.55),

  /* --- misc ------------------------------------------------------- */

  /** Use the rigged glove mesh. Off falls back to the joint spheres. */
  handModel: bool('handmodel', true),

  flatStart: bool('flat', false),
  showAnchors: bool('anchors', true),
  audio: bool('audio', true),
};

export function describe() {
  console.log('[web-slinger] tuning', { ...TUNING });
}
