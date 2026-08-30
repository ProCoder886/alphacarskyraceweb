# ALPHA SKY CAR RACE 3D

A high-speed rollercoaster racing game that runs entirely in the browser. You
drive a prototype hypercar down a banked road suspended a kilometre above the
landscape — through hairpins, corkscrews, helices and full vertical loops —
against a grid of rivals, on a road that is grown fresh from a new seed every
launch. Every route, venue, cloud, texture, sound effect and piece of music is
generated procedurally at runtime. The car is a modelled mesh loaded from
`Assets/3d/vehicles/`, authored to the `html5-racing-vehicle-v1` schema, with a
procedural body lofted from parametric shape data as its fallback.

```
Endless Sky Run · Hard · Green Valley · Clear   ← the defaults
11 game modes incl. 15-chapter Story Mode · 6 venues + random · 5 powers
500 km/h envelope, 425 km/h thermal redline · packs of up to 120 hostiles
Chase, bonnet and cockpit cameras · route guidance chevrons
Extreme on landscape mobile, High on desktop, held between 60 and 120 FPS
```

---

## Running it

It is a static site with no build step. Serve the directory over HTTP:

```bash
# any static server works
python3 -m http.server 8080
# or
npx serve .
```

Then open `http://localhost:8080`.

`file://` will not work — the game uses ES modules and `fetch`, both of which
require an HTTP origin.

**Requirements:** any browser with WebGL (WebGL 2 preferred). Desktop or mobile.
Mobile play is landscape-only; portrait shows a rotate prompt.

---

## Controls

| Key | Action |
|---|---|
| `W` / `↑` | Throttle |
| `S` / `↓` | Brake — and reverse thrust into a corner |
| `A` / `D` | Steer left / right |
| `Q` / `E` | Lean left / right — shift weight across the deck without steering |
| — | **The throttle holds itself down.** The car drives itself forward; braking still overrides it, and lifting is still the whole of corner entry |
| `C` | Camera — **Bonnet** (default), Chase, Cockpit, Bird's Eye |
| `F` | Handbrake — breaks the rear away and starts a drift |
| `Space` | Nitrous |
| `NUM 1–5` | Mag-Lock · **Turbo Speed (doubles nitrous)** · Drift Trim · Impact Shield · Phase Shift |
| `LMB` / `RMB` | Guns / launch the armed heavy (needs a lock) |
| `NUM 8` / `NUM 9` | Cycle gun · cycle heavy weapon |
| `H` | Look back |
| `Esc` | Pause |
| `F11` | Fullscreen |
| `C` | Toggle camera (chase / bonnet / cockpit / bird's eye) |
| `F8` | Debug overlay (FPS, seed, draw calls, world stats) |

Gamepads and touch are supported. Everything is rebindable in Settings.

**Every mode states what winning is.** A list of measurable targets sits in the
centre of the screen and ticks off as you meet them — distance, checkpoints,
podium places, knockouts survived, multiplier held — with the one goal that
clears the run marked in gold. A mode without that is a mode you play until you
die and then find out how you did.

Brake into the corner, not through it. The grip budget is finite and shared:
every metre per second of speed and every degree of camber is spent before your
steering gets any, so the tyres let go at the apex of a fast corner and hold
through a slow one. Past the limit the car drifts — which scores, and which
costs you the exit. On a banked wall the deck is doing the turning for you; on
a loop it is doing all of it, and lifting off at the top is how you leave the
road.

The deck is a public road, so most of what you can hit is moving. A collision
is judged on **closing** speed, never on your own — tucking in behind a hauler
at 380 and touching its tailgate is a scrape, while catching a stationary
maintenance drone at the same 380 writes the car off where it stands. Damage
goes as the square of that difference, so lifting before an overtake is worth
real money. Go over a rail and the chassis breaks up in mid-air on the way
down; there is no recovery from that and there was never going to be.

---

## Modes

| Mode | Shape |
|---|---|
| **Endless Sky Run** *(default)* | Infinite streamed road that escalates for as long as you survive |
| **Story Mode** | Fifteen chapters in three acts, ~30 minutes each, driven in order |
| Quick Race | One standalone race against a full grid over a fresh road |
| Championship | Nine rounds, each with its own venue, grid and objective |
| **Elimination** | Last car over the line is cut at every interval, until one is left |
| **Stunt Run** | No rivals — inversions, loops, held drifts and air time, scored |
| Survival | The deck narrows and the road gets meaner until the chassis gives out |
| Time Attack | A countdown you extend by hitting checkpoints |
| Endless Pursuit | Open deck, no gates — packs of hostiles, escalating waves |
| Top Speed Run | Hold the top of the envelope and outrun the pack |
| Free Roam | No timer, no rivals, no failure state |

Difficulty (Normal → Hard → Elite → Legendary) changes *behaviour*, not just
rival top speed: road complexity, obstacle density, traffic, weather severity,
rival mistake rate, available grip and your own recovery window all move with
it. **Hard is the default.**

---

## How it is built

```
index.html                 app shell — canvas, screens, HUD markup
sw.js                      offline cache for the shell + engine + the two open cars
css/                       main · menu · hud · mobile · animations
js/                        thirteen modules (see below)
vendor/three/              three.js r180, vendored (MIT)
Assets/3d/vehicles/        the car (.glb, LOD0 + LOD1)
Assets/3d/manifest.json    asset index, also written by the Tripo3D pipeline
tools/tripo/               Tripo3D asset generation pipeline
```

### The thirteen modules

| Module | Responsibility |
|---|---|
| `main.js` | Bootstrap, environment checks, failure screen, service worker |
| `config.js` | Constants, tunables, content tables, Story chapters, seeded RNG and noise |
| `locations.js` | The venue roster — the rules each world type is grown from |
| `game.js` | Game state, modes, objectives, Story phases, scoring, save, frame loop |
| `renderer.js` | WebGL context, sky, lighting, post-FX, camera rig, car factory, VFX |
| `player.js` | Input, track-space integration, nitrous, damage, collisions, the five powers |
| `vehicle.js` | Suspension, tyre loads, friction circle, engine, gearbox — the mechanical layer |
| `world.js` | Terrain field, road generation, chunk streaming, collider shapes, weather |
| `ai.js` | Rival drivers, traffic, race director |
| `combat.js` | Weapons, hostile cars, formations, the combat director |
| `ui.js` | Menus, HUD, radar, briefings, onboarding, settings, results, touch |
| `audio.js` | Web Audio synthesis: engine, ambience, SFX, adaptive music |
| `performance.js` | Device profiling, frame timing, the frame governor, pools, loader |

### Notable systems

**The road.** A rollercoaster deck held in the sky on lattice or box-section
pylons, and the single thing every other system is built around. It carries a
running surface, kerbs, a skirt, an edge rail and a support beam, generated as
one continuous strip along the route spline with three cross-sections per node.
It banks into its own corners — the frame rolls with the curvature, so a
sweeper is a wall — and it inverts: corkscrews and barrel rolls roll the frame
through a full turn, and a vertical loop is a real circle in the plane of the
entry tangent, closed exactly, with the deck on the inside.

Nothing in the physics special-cases any of that, because the car is bound to
the deck's frame rather than to the world's. Gravity, grip, steering, drift and
airtime are all resolved in road space — distance along, offset across, height
above the deck — so a loop is just a stretch of road where `up` happens to
point at the ground.

**Venues.** Six world *types* plus a random pick — Green Valley, Desert Delta,
Forest Basin, Dense Ice Mountains, Urban Modern City and Rural Village City —
not six maps: each is a set of rules a fresh world is grown from, so the same
venue twice is two different valleys. Each carries its own coaster style: deck
material, pylon type, rail colour, ride height band, how curved the road is
allowed to get, how hard it banks and how often it inverts. Weather is
rationed: exactly one cold venue and exactly one wet one, so a weather state
says something about *where you are* rather than being reshuffled every launch.
Ice cuts grip to 0.72 and the village to 0.88, which is a handling change, not
a paint job. **Clear** is the default and the one every venue can drive.

**Procedural road.** A seeded spline grown segment by segment from a table of
27 modular segment types — sweepers, hairpins, esses, chicanes, helices,
corkscrews, barrel rolls, vertical loops, lift hills, drops, camelbacks, tower
weaves, storm cells, shortcuts. The generator samples the terrain heightfield
while it builds, so the deck is guaranteed drivable: it can never be generated
inside a mountain, it never falls below the minimum ride height, and obstacle
placement always reserves a clear racing line. Checkpoints and boost gates are
placed **on** the deck, in road space, so they are on the road whatever the
road is doing. Every gate is a **square frame standing on the road surface**,
not a hoop hanging over it: a car has only one axis it can be wrong on, so a
rectangle you drive between asks the right question where a circle asked one
the car cannot answer.

**Nothing static is parked on the road.** There is no hazard layer — no
barriers, cones, wrecks, spinners or energy gates on the racing line, in any
mode. At 400 km/h you cannot react to a drum; you can only already know it was
there, which is a memory test rather than a difficulty. What is left on the
deck moves, and can therefore be read: traffic, rivals, and **jump ramps**,
which now arrive roughly every eight seconds of racing rather than every half
minute.

**Terrain.** A pure analytic heightfield: `height(x, z, lod)` is a function of
position and seed with no stored state, so the road generator, the mesh builder
and the AI all agree on where the ground is without sharing anything. Rendered
as a four-ring geo-clipmap that rebuilds one tile per frame. The land below and
the sky above are unchanged in kind — the sun, its reflections and the
atmosphere model are the same ones the game shipped with.

**Streaming.** World content lives in chunks of ~5 km. Chunk construction is a
generator that yields between sub-steps; a cooperative scheduler runs them
against a per-frame time budget so building the world never causes a hitch.

**Rivals.** AI drive in road space — distance along, lateral offset, height
above the deck — rather than free 6-DOF. They always know where the road goes,
so all their intelligence goes into choosing a line, defending it, avoiding
obstacles and deciding when to spend nitrous. Eight archetypes with genuinely
different behaviour, blended with the difficulty setting. The grid forms two
abreast in rows eight metres apart, and traffic — haulers, vans and drones —
drives the same deck in the same space.

**Hostiles.** A pack holds a floor of 46 cars and a hard cap of 120, arriving in
formations spread across the lanes of a deck rather than stacked in the sky.
Keeping them apart needs a separation term as well as a spread: every hostile is
chasing the same car, so without one the whole pack converges into the blob the
spacing exists to prevent. Road space runs both ways for them, so a hostile that
overshoots you brakes, slews the car round and comes back rather than
disappearing down the road forever. Nine evasive driving moves — chops, weaves,
slides, brake-checks, lifts, squeezes and switchbacks. A hundred cars is a
hundred cheap driving models and at most 28 meshes: past 4.2 km a hostile is
simulated, shoots and paints on the radar without being drawn.

**Weapons.** Four guns on a 2.1–4.0 km ladder and four heavies on a 5–9 km one,
which are car distances rather than air ones. The gun hit test is a swept
segment rather than a point sample. Heavy splash falls off quadratically,
because a linear ramp leaves half of a blast lethal and turns the whole deck
into one kill zone. Rounds you did not launch are damage-scaled on the way in:
the table is the player's arsenal, and a full pack firing it back is a coin flip
rather than a fight.

**Collision.** Colliders carry a shape, not just a radius. Boxes get oriented
half-extents; anything genuinely a ring — a gate arch, an open-ended cylinder —
is decomposed at build time into a chain of small boxes following the material,
so the hole in an arch is a hole and you can drive through it. Impacts against
the road furniture resolve in road space, which is what stops a hit at 500 km/h
throwing the car off a banked wall in the wrong direction.

**The car.** One, and it ships as `red_sports_car_game_ready.glb` — authored to
the `html5-racing-vehicle-v1` schema, with `CarRoot / Car_Body / Wheel_*` nodes
and vehicle metadata embedded in its extras. Everything that is not geometry is
read from that metadata: 1500 kg, the centre of mass, the suspension rest length
and spring and damper rates, the friction slip, the steering range, the brake
torque, the six gear ratios, the final drive and the rear-wheel-drive layout.

Two deliberate departures. The declared peak torque is 320 Nm, which is what a
real car of this size makes and which tops out near 190 km/h against this game's
drag — the game's own figure stands so the 500 km/h ceiling is reachable, and the
honest number is recorded beside it. And the declared wheel radius is a generic
0.33 m where the wheels actually modelled on this body measure 0.53 m at the
front and 0.69 m at the rear, so the rig is **measured off the geometry** at load
time rather than taken from the declaration. Where the metadata and the mesh
disagree, the mesh wins — it is the thing the player can see.

**The wheels are cut out of the body.** The shipped model's `Wheel_*` nodes are
empty markers: its own extras say `visualMeshEmbeddedInCarBody`, and the body is
a single fused shell of 988,745 triangles with the wheels welded in. There is
nothing to separate and "split by loose parts" finds one part.
`tools/rig-wheels.mjs` cuts them out geometrically instead: locate each wheel
from its contact patch on the ground (the only geometry that touches it), measure
the tyre radius from the gap between tyre and arch and the tyre width from the
footprint, then take every triangle lying wholly inside that cylinder.

Wholly inside matters. Classifying by the triangle's centroid looks equivalent
and is not — on a mesh decimated to 46k the triangles around an arch are large,
so one centred just inside the cut can reach a third of the wheel radius outside
it. That produced a clean disc with a spiky star of bodywork around it, and the
spikes flailed the moment a wheel turned. Requiring containment brings each wheel
out round to within 3%, and the straddling triangles stay on the body where the
arch hides the seam.

The result is re-exported keeping the schema's names — `CarRoot / Car_Body /
Steer_FL > Wheel_FL / …` — so the steering pivot yaws, the wheel inside it spins
about its axle, and the whole assembly rides its spring, all three
independently. It also drops from 5.2 MB and 988k triangles to 500 KB and 28k,
with a 6k LOD for the grid.

**Driving model.** Four wheels on real suspension, load-sensitive tyres, and an
engine driving them through a seven-speed gearbox — solved in the DECK'S frame
rather than the world's.

That last part is the whole trick. The textbook way to build this is a
rigid-body chassis with four downward ray-casts, the way Rapier's vehicle
controller does it, and it assumes gravity points one way for the whole race.
This road banks to vertical walls, corkscrews, barrel-rolls and closes full
vertical loops. A loop survives real gravity — they are about 174 m across, so
they need 149 km/h and the car does four times that — but a barrel roll does
not: the deck rotates about the direction of travel while going essentially
straight, so nothing is holding the car on and world gravity drops it every
time. Making "down" the deck's own −up means every equation is the ordinary one
and inversions need no special case anywhere. The ray-cast is closed form
rather than a scene query, because in track space the deck IS the h = 0
surface — exact, and cheap enough that a full grid can share the road.

What comes out of it is the real thing rather than an imitation of it:

- **Suspension.** A spring and damper per corner, integrated implicitly so a
  dropped frame cannot throw it onto the bump stops. Compression IS the ride
  height at that corner, so dive, squat and body roll fall out of the load
  split instead of being animated on top of it.
- **Weight transfer.** Longitudinal and lateral load transfer scaled by the
  centre-of-gravity height, lagged so the body takes a set rather than
  twitching. Brake and the front axle gains what the rear gives up.
- **Tyres.** A friction circle per axle: whatever is already spent going or
  stopping is unavailable for cornering. Grip rises with load *less* than
  linearly — the classic load-sensitivity exponent — which is where understeer
  and oversteer come from. Neither is scripted: a front that has less than its
  share of the lateral budget pushes wide, a rear that does steps out.
- **Downforce.** Modelled as aerodynamic LOAD, not a grip multiplier, so it
  does nothing at a standing start (the car will still light its tyres up) and
  carries about one and a half times the car's weight at the ceiling. Without
  it the car is grip-limited to roughly 400 km/h no matter how much torque the
  engine makes.
- **Engine and gearbox.** A torque curve against RPM, seven ratios and a final
  drive, automatic shifting with hysteresis and a real torque interrupt on the
  change. Revs come from the DRIVEN WHEELS, so a spinning wheel raises the
  needle exactly as it should — and the note resets at every shift rather than
  climbing once across the whole run.
- **Wheelspin and lock-up.** Tractive force is capped by what the driven tyres
  can put down, and past the tyre curve's peak they carry *less*, so a clumsy
  launch is genuinely slower than a clean one. Lock a wheel under braking and
  it stops turning. Both are visible on the model.

Cornering is still a grip budget: the lateral acceleration the road is already
applying — `aExt = −v²·κ + g·(deck camber)` — is subtracted from what your
steering asks for, and what is left has to fit inside what the wheels can
supply. Vertical motion is the same budget in the other axis: the deck holds
you down with `−(g·up + v²·κ)`, so crest a camelback fast enough and it stops
holding — you are airborne, steering does almost nothing, and the landing is
graded on how hard it was. Mag-Lock triples the hold-down, which is how you
take a loop slowly.

**The envelope.** Dry, nitrous and Turbo Speed (`NUM 2`), which doubles the
nitrous — twice the shove and twice the margin it adds on top of the dry
ceiling, which is what puts the **500 km/h** top speed at the end of one key
instead of in a constant to keep in step by hand. Drag, not power, was tuned to
open the band, so low-speed acceleration is untouched and top speed is still
something you drive toward over a distance. The thermal redline is **425 km/h**,
75 below the ceiling: cross it and the engine is on a fifteen-second clock, so
the top of the envelope is somewhere you can live rather than a warning light.
Nitrous burns at 13 units/second — a full bottle is 7.7 seconds.

**HUD.** Speed and gear, a rev bar that resets at every shift, drop to the land
below, lateral g, drift state and airborne state, over a radar showing rivals,
traffic and the next gate. The control legend and the weapons/objective block
are *reference*, not instruments: both are closed by default behind their own
big circular dial — red for driving, amber for weapons — with each panel framed
in its dial's colour. The choice is remembered. Target lock range has its own
readout under the reticle, independent of the panel above it.

**Route guidance.** A ladder of translucent chevrons laid down the racing line
ahead, in a single instanced draw call, sitting on the deck rather than floating
over it. Red while you are on the line, amber as you drift, hot as you leave it,
with a pulse of brightness travelling away from you that crosses the bloom
threshold — so the road glows rather than just being drawn.

**Cameras.** Chase, bonnet and cockpit, on one toggle. Chase is a speed-scaled
rig that dollies in as the car accelerates; the two interior views are rigid eye
points with the car itself not drawn. The camera's own up-vector blends 94% of
the way toward the deck's, so the horizon rolls through a corkscrew and turns
over in a loop instead of the car appearing to fall off the world. `C` toggles
them and the live camera is named bottom-right. The pre-race framing sits back
further than the driving framing and eases forward once you are moving.

**Engine audio.** A turbocharged V8, and it is built the way one sounds rather
than the way a jet does. Eight harmonic partials at integer multiples of the
firing frequency through a lowpass that opens with load; band-passed exhaust
noise amplitude-modulated at that same frequency, which is the hard chop that
makes it a piston engine rather than a synthesiser; turbo whistle and induction
hiss that lag the throttle; tyre roar and wind that track road speed and both
cut the moment the wheels leave the deck; a nitrous hiss; and a detonation knock
that appears as the engine takes damage. Revs come from the gear model rather
than from speed, so the note climbs and *resets* nine times across a run instead
of swelling once. Lift off a loaded turbo and the wastegate chirps. The run
opens with a cold start — starter, catch, settle.

**Motion blur.** Two components per tap: a radial smear from the focal point for
forward motion, and a linear smear along however far a distant point slid across
the screen since the last frame, so banking and cornering smear sideways too.
The linear term is normalised to a 60 Hz exposure — physically the smear should
grow with frame time, but a machine dropping frames would then bury the road
exactly when the player needs to see it. Nitrous drives a separate channel with
a much longer radial stretch, an outward lens warp, fine streaks and a warm rim,
all masked away from the centre of the frame. Blur saturates at 400 km/h and the
screen shake starts at 395, so both belong to the top of the envelope.

**Audio.** Everything is synthesised — no audio files, no decode stalls. The
score is a generative sequencer whose intensity tracks how the run is going.

**Performance.** On desktop the game holds **60-120 FPS at every quality level,
including maximum**, and the two halves of that are different problems.

*The floor is quality.* Adaptive quality is a ladder, not a switch: it sheds far
particles, then shadow cadence, then reflection cadence, then far prop density,
then cloud detail, then post intensity, then resolution — in that order, easing
between steps. Player car fidelity, core lighting, HUD and input responsiveness
are never touched. But the ladder only moves *within* the chosen preset, and
Extreme at the bottom rung can still be more than a machine has. So when the
ladder bottoms out and the frame rate is still short, the governor steps the
**effective preset** down a rung — Extreme becomes Ultra, Ultra becomes High,
down to a Medium floor. The player's choice is never overwritten; it stays as the
ceiling the governor climbs back toward the moment there is headroom. The debug
overlay (`F8`) names the running preset and what was asked for. The shipped
defaults are **Extreme on landscape mobile and High on desktop**.

*The ceiling is pacing.* On a 144 or 240 Hz panel there is nothing to gain from
rendering four times as many frames as the game is designed around — it burns
the GPU headroom the floor needs. Whole ticks that arrive early are skipped
rather than just their draw, so simulation and render stay in step. Presentation
is locked to the display, so the achievable rates are the panel's refresh over an
integer: 240 Hz paces to 120, 144 Hz to 72, and 120/90/75/60 Hz pass through
untouched. Mobile is left unpaced — the panel is 60 Hz anyway and the browser's
own throttling serves the battery better than ours would.

Frame pacing matters as much as frame rate. `requestAnimationFrame` deltas jitter
either side of the true refresh interval even on a machine comfortably hitting
its target, and feeding that jitter into the simulation makes a smooth 60 fps
*look* like it is stuttering. Deltas within 0.9 ms of a common refresh interval
are snapped onto it and the remainder carried forward, so no time is invented or
lost. World streaming then gets whatever is left of the frame after rendering
rather than a fixed slice — a fixed budget is what turns a tight frame into a
dropped one.

The context is requested as WebGL 2 with a high-performance GPU hint (which is
what moves it onto the discrete GPU on a laptop) and a desynchronized swap chain.
The canvas and the HUD sit on separate compositor layers with CSS containment
between them, so a HUD repaint — and the HUD repaints every frame — never
invalidates the layer the world is drawn into. Tone mapping is AgX, which holds
saturated highlights — exhaust flames, gate energy, sun discs — where ACES
desaturates them towards grey.

---

## Story Mode

Fifteen chapters in three acts — **The Valley**, **The High Deck**, **Terminal
Velocity** — driven in order, each a full half-hour rather than a lap. A chapter
is a *sequence* of five phases flown back to back without a loading screen, where
the live phase is the only one that counts and clearing the last one clears the
chapter. Phase goals are cumulative against the same `metrics` object every other
mode already fills in, so nothing needed a bespoke tracker and the HUD can show
one honest bar. Every chapter opens on a full-screen briefing: situation,
intelligence, orders, all five phases with their how-to lines, and the venue,
weather, difficulty, length and pack pressure it will be driven at. `pressure`
scales the pack floor per chapter, so chapter 15 puts more cars on the deck than
chapter 1 rather than being the same fight with a bigger number on the objective.

---

## 3D assets

The car lives in `Assets/3d/vehicles/` and is listed both on its entry in
`config.js` and in `Assets/3d/manifest.json`. Rivals and hostiles drive it too —
what separates them on the grid is the archetype: skill, racing line, aggression
and how greedily they spend nitrous, which is where the difference always
actually came from. It is optional in the strict sense: if the `.glb` fails to
load, the car falls back to its procedural body and the game boots normally.

Rigging a new model is one command:

```bash
node tools/rig-wheels.mjs --one path/to/car.glb apex
```

It fits the wheels, cuts them out, decimates to a 46k hero mesh and a 9k LOD,
Draco-compresses, and writes a `rig.json` beside the output with the geometry it
measured and whatever vehicle metadata the source declared.

`tools/tripo/` contains a pipeline that generates further models with the Tripo3D
API, validates and optimises them, builds LODs and appends them to
`Assets/3d/manifest.json`. The game loads any asset the manifest marks `ready`
and falls back to its procedural bodies otherwise, so the build is always
playable.

The API key is read from `TRIPO_API_KEY` at generation time. It is never stored
in this repository and never reaches the browser. See
[`tools/tripo/README.md`](tools/tripo/README.md).

```bash
export TRIPO_API_KEY="tsk_..."
node tools/tripo/generate-assets.mjs --dry-run   # show the plan
node tools/tripo/generate-assets.mjs             # generate
```

---

## Saving

Progress, unlocks, records, statistics and settings are kept in this browser's
`localStorage` under `alpha_sky_car_race_3d_save_v1`. Nothing is uploaded
anywhere. Statistics → *Reset All Progress* clears it.

A save that names content this build no longer has — a car that was cut, a venue
that was renamed — is repaired once on load rather than defended against at every
lookup, so an old save opens on the current roster instead of on `undefined`.

---

## Licence and credits

Original game. Rendering uses [three.js](https://threejs.org) (MIT, © three.js
authors), vendored under `vendor/three/` with its licence intact. Everything
else — driving model, world generator, AI, audio synthesis, UI — is bespoke to
this project.
