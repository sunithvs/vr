# Web-Slinger — WebXR web-swinging for Apple Vision Pro

First-person web swinging in the browser. Look at an anchor, pinch to fire a web,
hold to swing, open your hand to let go.

An endless procedural city to swing through, gloved hands driven by hand
tracking, and **no suit and no body** — everything is in service of getting the
rope to feel right.

Procedural throughout: the city, its lit windows, the sky, the webs, the glove
texturing and the audio are all generated in code. The only asset is one rigged
hand mesh; the only dependency is Three.js from a CDN via an import map. No
build step.

## Run it

### ngrok (recommended — real certificate, no Safari warning)

```bash
node server.js 8080 --http
```

then, in a second terminal:

```bash
ngrok http 8080
```

Open the `https://…ngrok-free.app` URL on the headset. WebXR needs a secure
context, and ngrok gives you a trusted certificate so there is no interstitial to
tap through. An ngrok URL is public while the tunnel is up — `pkill ngrok` when
you are done.

### Built-in HTTPS server (LAN only)

```bash
node server.js
```

Serves on port 8443 and prints a LAN URL. The certificate is self-signed (built
on first run with the `openssl` already on macOS), so Safari warns once: *Show
Details* → *visit this website*. Then **Enter immersive mode** and allow hand
tracking.

### Desktop, for tuning

```bash
node server.js 8791 --http
```

Open `http://localhost:8791/?flat=1`. Same physics, mouse-look instead of a head.

## Controls

**Vision Pro**

| Action | Input |
| --- | --- |
| Aim | Look at an anchor — a ring marks the lock, and a line from each hand shows where the web will go |
| Fire a web | Pinch and hold |
| Let go | Open your hand |
| Haul in the rope | Pull your hand down and back |
| Two-point swing | Pinch both hands |
| Jump | Pinch while standing on the ground |

`?toggle=1` switches to pinch-on / pinch-off if you would rather not hold a
pinch through the whole arc.

The rope also reels in slowly on its own, so a long swing builds speed. Let go
near the top of an arc to convert that into distance.

**Desktop**

| Action | Input |
| --- | --- |
| Look | Click to capture the mouse, then move it |
| Right-hand web | Hold left mouse |
| Left-hand web | Hold right mouse |
| Haul in the rope | Hold `E` |
| Jump / respawn / pause | `Space` / `R` / `Esc` |

## How the swing works

Three decisions do most of the work. All of them live in [`src/swing.js`](src/swing.js).

**The rope is a constraint, not a spring.** A stiff damped spring visibly
stretches and the recoil reads as bungee. Instead the position is projected back
onto the sphere of radius `restLength` and the outward component of velocity is
deleted outright. Nothing oscillates, so nothing feels rubbery.

**The rope ratchets.** It shortens as you swing in and never pays back out. A
symmetric pendulum is boring; a ratchet makes every arc tighter and faster than
the last, which is the actual sensation people mean by web swinging.

**Reeling in conserves angular momentum.** Pulling a metre of rope through your
hand while rotating scales tangential speed by `r_before / r_after` — the
ice-skater effect. That is where the acceleration out of the bottom of an arc
comes from, and it is real physics rather than a scripted boost.

### Hauling by hand

Your arm is an input. Hand motion is measured in rig space — world hand position
minus body position — which works because the rig never rotates, so subtracting
the body leaves pure room-space hand movement with the 40 m/s swing taken out.
The component pointing *away from the anchor* is what shortens the rope: reach
up the line and haul down, exactly as you would on a real rope.

Amplified 9x, because your arm has half a metre of travel and the rope is thirty
to fifty metres long — hand-for-hand would be imperceptible. One full arm pull
takes in about 4 m of rope and climbs you 4.3 m; four of them haul you 23 m up
to the anchor.

Reaching back toward the anchor pays nothing out. The rope is a ratchet, and
letting it out on demand would undo the thing that makes each arc tighter than
the last.

The pull is queued and drained across substeps rather than applied on the frame
it arrives: hand poses come in at 90 Hz and the rope is solved at 240, and
dumping a frame's worth of haul into a single substep is a discontinuity the
solver answers with a jerk.

Everything runs on a fixed 240 Hz substep with an 8-iteration solver. A taut
rope at 50 m/s covers 0.55 m per frame at 90 fps, which a single-step solver
cannot hold on to. Measured drift between 90 Hz, 45 Hz and 20 Hz update rates is
under 1% of position over 8 seconds.

### Numbers that were measured, not guessed

- **Quadratic drag `0.010`.** Pumping and reeling both add energy every arc, so
  without a speed-squared loss the swing has no equilibrium. An early build
  measured 72 m/s and still climbing after 40 seconds, at which point arcs last
  0.4 s and there is no time to aim. This settles at roughly **37 m/s** in
  continuous swinging, with a free-fall terminal of 49 m/s — so a dive is
  genuinely faster than a swing.
- **Aim cone `26°`.** A 1 m anchor at 55 m subtends about one degree, so a tight
  cone means most pinches find nothing — and below roughly two thirds hit rate
  the game stops reading as "I missed" and starts reading as "the tracking is
  broken". In the old open-air anchor field, 9° hit 32% of aims and 18° hit 74%.
  Once anchors moved onto buildings and line-of-sight was added, 18° fell to
  43%, because in a city many sightlines genuinely have nothing reachable.
  Measured in the city: 18° = 43%, 22° = 52%, 26° = 59%, 30° = 68%. Wide is
  defensible because the pick must be in line of sight and the aim line draws
  exactly what a pinch would grab.
- **Minimum rope `10 m`.** Below that the arc rotates the whole world around you
  in well under a second, which is the one motion here that reliably makes
  people queasy.
- **Pull deadzone `3 mm`.** Hauling only counts motion in one direction, which
  half-wave rectifies its own input — so any tracking noise becomes a one-way
  drift that winches you in while you hold still. Over 20 s of a stationary
  hand: at a 1.5 mm deadzone, 2 mm of jitter drifted nothing but 4 mm of jitter
  took in **1.27 m** of rope. At 3 mm both are zero, and a real half-metre haul
  still takes in 3.98 m rather than 4.27 — 7% of the signal to remove all of
  the noise.

## Comfort

Swinging is close to a worst case for simulator sickness, so:

- **No artificial rotation, ever.** Yaw comes only from your neck. The rig
  translates; the head is yours.
- **Speed vignette** ([`src/comfort.js`](src/comfort.js)). Peripheral optical
  flow is what triggers vestibular conflict, so the periphery is masked in
  proportion to speed and pulses on a hard rope catch. It closes fast and opens
  slowly, so it does not pump on every arc. Drawn straight to clip space — a
  quad placed in world units in front of the camera is sized for the wrong field
  of view and leaves its darkened edge off-screen on a headset.
- **Hands are always visible**, which gives a stable reference that moves with
  you while the world flies past.
- **Minimum rope length** and a capped reel rate, per above.

Turn the vignette off with `?vignette=0` if you are one of the people it annoys
more than it helps.

## Tuning without a rebuild

Every constant lives in [`src/tuning.js`](src/tuning.js) and every one of them is
overridable from the query string:

```
?gravity=28&pump=13&reel=4.5&maxrope=90&aimcone=14&vigstrength=0.4
```

In desktop mode there is also a live handle on the console — changes take effect
on the next substep:

```js
slinger.TUNING.pump = 12
slinger.TUNING.gravity = 30
slinger.body.respawn()
```

Useful knobs: `gravity`, `pump`, `reel`, `dragq`, `minrope`, `maxrope`,
`aimcone`, `block`, `gap`, `towermax`, `boost`, `aircontrol`, `vigstrength`, `vigspeed`,
`pullgain`, `pullrate`, `pulldead`, `pullsmooth`, `toggle=1` (pinch on/off),
`aimray=0`, `anchors=0`, `audio=0`, `flat=1`.

## Layout

| File | What it does |
| --- | --- |
| [`src/swing.js`](src/swing.js) | The simulation: point mass, rope constraints, pump, reel |
| [`src/city.js`](src/city.js) | Endless city: towers, gaps, anchors, collision, line of sight |
| [`src/input.js`](src/input.js) | Pinch and aim, across transient-pointer, hand joints and controllers |
| [`src/webline.js`](src/webline.js) | Billboarded web ribbon, travel, splat, fade |
| [`src/hands.js`](src/hands.js) | Hand rendering, and the joint-sphere fallback |
| [`src/handmodel.js`](src/handmodel.js) | Retargets the rigged glove mesh onto WebXR joints |
| [`src/spidey-material.js`](src/spidey-material.js) | The glove: red with black webbing, generated in-shader |
| [`src/world.js`](src/world.js) | Sky, ground grid, speed streaks |
| [`src/comfort.js`](src/comfort.js) | Speed vignette |
| [`src/tuning.js`](src/tuning.js) | Every constant, with query-string overrides |
| [`src/main.js`](src/main.js) | Session setup and the frame loop |

## Notes on the Vision Pro input path

visionOS reports a pinch twice: as hand-joint motion, and as a short-lived
`transient-pointer` input source that exists only while the pinch is held and
whose target ray is driven by your **eyes**.

**That transient pointer's `targetRaySpace` originates between your eyes, not at
your hand.** This is the trap, and it caused a real bug on device: a right-hand
pinch would sometimes fire a web out of the left hand. Matching an
anonymous pointer to a hand by proximity to the target ray compares two wrists
that are both roughly half a metre from your face, and picks whichever is a
centimetre closer — a coin flip that lands differently every pinch. `gripSpace`
is the pose that actually sits at the hand, so attribution matches on that, and
then holds the answer for the whole pinch rather than re-deciding per frame (a
per-frame test flips the moment your hands cross, and drops the web you are
hanging from).

The fallback chain, when `handedness` comes through as `'none'`: grip proximity
→ which hand is geometrically pinching → whichever logical hand is idle and
unclaimed. Two simultaneous pinches give two webs at every level of it.

One pick per frame feeds both the aim line you see and the web you get, so they
cannot disagree. An earlier build picked the lock ring from head direction and
fired along the eye ray, and the web visibly went somewhere you had not aimed.

Head pose is read from the `XRFrame` directly rather than from the Three.js
camera: Three only syncs the camera's world matrix inside `render()`, so reading
it during the animation callback gives you last frame's head — half a swing
behind at 50 m/s, with every web leaving from where you used to be.

## The city

An endless deterministic hash grid, same idea as the anchor field it replaced:
block (i, j) always yields the same tower, so flying four kilometres out and
back gives you the same skyline and nothing is ever stored. Only the blocks near
you exist as instances — about 100 towers and 1100 anchors live at a time.

**Gaps are the feature.** A solid grid is a corridor maze: you cannot see a line
through it and every swing ends in a wall. Two mechanisms open it up — the block
pitch is wider than the largest footprint, so there is always a street, and 18%
of blocks are simply empty, which gives plazas long enough to build speed
across.

**Anchors live on buildings**, not in mid-air: rooftop corners plus ledges at
72% and 48% of each tower's height. Rooftops alone were not enough — every
anchor in a block ends up at one height, which leaves the air between towers
empty, drops aim hit rate to 47%, and permits only a slow 60 m roof-to-roof arc
that never descends. Ledges fill that volume, and webbing the face of a building
is the more familiar move anyway.

Rooftop anchors are inset onto the roof; ledge anchors are offset just *outside*
the face. Insetting a ledge puts the point inside the solid, where line-of-sight
correctly reports it blocked by its own building and no ledge is ever pickable.

**You cannot web through a tower.** `pick()` runs a slab test against every live
building, with both endpoints nudged inward — the shooter is usually beside a
building and the anchor is by definition on one, so an exact segment always
reports a hit against the thing it is attached to.

**Collision runs inside the fixed substep**, not once per frame. At 45 m/s you
cross half a metre per frame, which is most of a wall; a once-a-frame test lets
you tunnel clean through. Verified: a body driven at a wall at 45 m/s stops
exactly on the face. Penetration resolves on the shallowest axis and keeps
tangential velocity, so a graze becomes a slide rather than a dead stop.

Rooftops count as ground, or you could stand on a tower and still be "airborne" —
the standing leap would do nothing and the stuck-on-the-deck respawn would never
fire, leaving you marooned up there.

## The hands

A rigged mesh in `rigged_hand/`, gloved by a procedural shader. No texture is
authored or shipped.

**Retargeting.** The model is rigged, but to nobody's convention but its own: 69
bones named things like `index_02.R_018`, half of them IK controls, and a right
hand only. So rotations are *derived*, not copied.

The wrist gets a constructed frame — direction to the middle knuckle plus the
palm normal for roll — matched against the same frame in the bind pose. It is
the only bone whose roll is genuinely observable, because the palm is a plane.

Every finger bone is driven by a **shortest-arc** rotation instead: take the
direction it points in the bind pose, carry it through whatever rotation its
parents have already undergone, and rotate that onto the direction the live
joints demand. Shortest arc is the whole point — it is the unique rotation with
no twist about the bone's own axis, so nothing invents a roll, and each finger
inherits the wrist's.

An earlier version built a frame per bone from a propagated up vector. It passed
every test where the input came from the model itself, and was visibly wrong on
a real hand: any synthesised up is exact only while the live pose matches the
model's, and once the wearer's proportions differ — this rig's metacarpals are
all stacked on one palm point, so they differ a lot — the invented roll drifts
per bone and the fingers splay and cross. Fingers have no independent roll to
solve for, so solving for one could only add error.

Only rotations are retargeted. Bone lengths stay the model's own — driving
positions too would stretch the mesh to the proportions of whoever is wearing
the headset, and hands are the one thing people notice being wrong. Overall size
is set once from the live wrist-to-fingertip span, which is also what rescues
this particular asset from arriving as a **two-metre hand**.

The up reference is *propagated along each finger* rather than taken from the
palm for every bone. A single global up fails exactly when it matters: curl a
finger far enough and its direction lines up with the palm normal, the cross
product collapses, and the bone spins.

Five things that were only findable by measuring the asset, each of which
produced visibly broken hands first:

- **The node transforms are not the bind pose.** The exported pose puts the
  index distal bone at x = −0.63 while the mesh's entire thin axis spans −0.26
  to 0.16 — the skeleton as posed in the file is nowhere near the geometry. The
  authoritative reference is `inverse(boneInverse)`. Corrections computed
  against the node pose put a permanent twist in every finger.
- **The `_tip` bones are not bound at all** — identity inverse bind matrices, so
  they bind at the origin. Unusable as direction targets, and measuring the hand
  to a tip gave 2.07 against a true 1.35, rendering the hand a fifth too small.
  Tips are ignored on the model side and synthesised by extending the last
  phalanx.
- **Driving 20 bones is not enough.** The rig has 69, of which 22 carry skin
  weight — and two of those are not WebXR joints: `hand.R_02`, the palm, which
  carries more weight than any other bone in the mesh, and `thumb_base.R_03`.
  Left on their node transforms they sat 12 mm and 25 mm from where the mesh
  expected them, permanently deforming the palm and swelling the thumb however
  well the driven bones were retargeted. The whole skeleton is now reset to its
  bind pose at load, and only the driven bones are overwritten per frame.
- **The four `_base` bones are zero-length** and share one palm point, so index
  and pinky metacarpals return identical positions and a palm normal taken
  across them is exactly zero. It is taken across the proximal phalanges.
- Lookups normalise names on both sides, because GLTFLoader strips dots:
  `thumb_01.R_08` arrives as `thumb_01R_08`.
- The thumb has a bone spare — WebXR gives it no intermediate phalanx — so its
  chain shifts up one and `thumb_base` is left at rest.

Verification: after load, all 68 bound bones sit on their bind matrices to
within 0 mm and 0.004°. Fed the bind pose back in as live joints, every driven
bone lands within a single *shared* rotation of its bind matrix — identical
across all 20, so it is one rigid transform and not per-bone twist.

**Handedness.** The left hand is the right one inside a group scaled -1 in X. A
reflection is not a rotation, so quaternion maths in world space would be quietly
wrong there. Every calculation instead happens in that group's local space,
reached through the inverse of its world matrix, which cancels the reflection
exactly. Live joints converted into that space arrive pre-mirrored — precisely
the target a right-hand model needs — so one code path drives both hands.

**The glove** is computed from the mesh's *rest-pose* object-space position, the
raw `position` attribute captured into a varying before skinning touches it.
That detail is the whole trick: a pattern computed from the skinned or world
position swims across the surface as the fingers curl, because the coordinate it
is sampled at moves. Sampled at the rest position it is welded to the mesh, and
curling a finger carries the webbing with it like printed fabric.

Spoke count is chosen per ring band from the circumference at that radius, so
cells stay roughly square. A fixed count reads as stripes — by the fingertips,
neighbouring spokes are further apart than a finger is wide, so only the rings
ever land on the mesh.

Falls back to the joint spheres whenever the model has not loaded yet, fails to
load, or hand tracking is unavailable. `?handmodel=0` forces that path.

## Credits

Hand model: ["Rigged hand"](https://sketchfab.com/3d-models/rigged-hand-eae97cc2a742413cb5338ab942b12c1e)
by [Elena FF](https://sketchfab.com/elenaferfor), licensed
[CC-BY-SA-4.0](http://creativecommons.org/licenses/by-sa/4.0/).

Note the **SA**: if you distribute this project, modified versions of that model
must carry the same licence, and the credit has to travel with the work — which
is why it is on the entry screen and not only here.

Spider-Man is a Marvel trademark. This is a personal prototype, not a
distributable product.

## What is not here yet

A suit or a body, wall crawling, web-zip to a point, any objective, and any
interior to the buildings. The autopilot used for benchmarking has no obstacle
avoidance, so its crash rate says nothing about how the city plays for a human —
that is the main thing still unmeasured.
