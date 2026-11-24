# HD start experiment

Historical experiment on `pilot/hdstart`, based on `pilot/8h-rc` dfce2c8b, using the unchanged
private play15j farm. Raw logs and the detailed step report stay outside Git under
`gameres/s2x/look_research/units/kit/hdstart/`.

## Baseline

Inherited real-menu XMP27T8 starts b1/b2/b3 reveal HD 9.89 / 9.85 / 9.77 seconds after the original
battle picture. Machine logs identify no Blender or other live session. These are inherited
observations, not new measurements. The observer included an additional performance probe;
new runs remove it and measure start times only, limiting exact comparisons.

The map is first named in skirmish setup, about 5.6 seconds before Start Game. The bridge
already begins loading then. Its view is ready about 0.3 seconds after Start Game. Houses and
theatre become readable around +1.4 seconds; the bridge does not use those house hints.
The original picture appears at +4.5 to +4.7 seconds; the first complete state, including actual
starting object types, arrives at +5.4 to +5.7 seconds. Art and hidden shader warm-up hold the
reveal until about +14 seconds. No improvement or memory acceptance is claimed yet.

Two new snow-baseline attempts failed before a usable menu: a copied prefix ownership marker,
then an incomplete private installation copied from a mutable-file backup. Both are retained as
failures in the private report. Neither is counted as a start-time sample.

## Loading overlap

`hd-start-preload=0` disables the default theatre-metadata overlap. Once the map manifest names
its theatre, LiveView starts the library's metadata/palette/sidecar reads while terrain is still
being decoded/built. It joins the same promise before applying scenario overrides and building
the library. No second atlas/GPU cache is introduced. A metadata-join regression is added;
verification is pending while the machine gate is busy.

## Start-camera experiment

The native bridge enables four independently switchable start options by default:

- `hd-start-preload=0`: keep library metadata loading serial with terrain.
- `hd-start-menu=0`: do not import the renderer graph during native boot; suppress hinted view
  loading in interactive menus. Existing per-input quiet periods still apply when enabled.
- `hd-start-visible=0`: retain the legacy global-art and broad hidden-warm reveal gate.
- `hd-start-cache=0`: stop reading/writing persisted warm hints and use the `_uncached` HD-resource
  route, which sends `no-store` and never answers a validator with 304.

The visible-first path cancels speculative hidden shader draws when the first running snapshot
arrives. The ordinary render path must still draw complete real frames, with no pending pipelines,
before the bridge cross-fades. Library/effect frame demand is separate from background work;
visible voxel projections still hold the gate. The completeness check includes every nearby
house, not just the local player. Distant local objects no longer delay the start camera.
Native game state, clocks, input, passthrough timing and the cross-fade are unchanged.

The existing private HTTP validator cache supplies persisted packed-file bytes. Same-map views
already retain GPU pages/pipelines between matches. Browser/driver compiled pipeline caches are
opaque: this experiment does not serialize pipelines or decoded pages. It also does not retain
whole old worlds across different maps or pin every side's base-building pages: those multi-page
sets exceed the additional 0.3 GiB budget. Full three-side GPU menu residency is not implemented.

No additional texture cache is allocated. New retained state consists of the imported module graph,
one metadata promise during load, and bounded demand sets for pages already owned by the view.
The expected steady-state delta is small, but the required memory-footprint and picture checks
have not yet run. These implementation notes are not an acceptance or a start-time claim.

Initial gated regressions pass: 195 tests across four suites (libraryPagesAhead, livePreparation,
startVisible, hdBridge). Additional completeness/effect-demand tests, server bypass, typecheck,
full check and real-resource acceptance remain pending at this checkpoint.

Expanded gated regressions pass: 391 tests in ten suites, including current demand promotion,
nearby-enemy completeness and the server's no-store bypass. All workspace typechecks pass.
Changed files are formatted. Full check and private-resource acceptance remain pending.

The gated full `pnpm run check` passes: all typechecks, 427 suites, 4,957 passing tests and
two reported skips, then the production Vite build. Worker count is bounded to three through
`VITEST_MAX_WORKERS`; this installed Vitest defaults to forks. The build reports its existing
large-chunk advisory. Neither skips nor asset-free tests establish private game acceptance.

First private live sample a1: fade complete 2.699 s after first native battle-frame receipt,
observed at 2.747 s (inherited baseline 9.77-9.89 s). Backslash toggles original/HD and no page
error is logged. The complete a1 run FAILS its later lifecycle check: the rig incorrectly used
setup-screen dimensions for an in-battle Abort button. The rig mapping is corrected, but second
match/restart are not accepted yet. Three time-after-reveal owned-Chrome footprints grow from
16.70 to 19.53 GiB during seven-AI construction; they are not a comparable memory delta.

Fresh plain controls use runtime source identical to dfce2c8b in the same worktree, temporarily
detached with no active task, then restore pilot/hdstart. XMP27T8 control c1: 10.250 s; XMP32S8
snow control: 4.200 s. Both runs complete with no page errors. The XMP27T8 control owned-Chrome
footprints at actual frames 1232/1839/2434 are 17.104/17.739/20.313 GiB. These are browser +
renderer + GPU footprints, not Wine/system totals, and still grow as seven brutal AIs construct.

Contention correction from the raw process snapshots: a1 starts with a Blender light-direction
bake, and the snow control with a Blender library bake. They are NOT established quiet-machine
samples. C1 has no Blender in its start/end snapshots; a separate navy game appears late, after
its reveal, potentially affecting the final memory sample. Earlier private no-Blender labels
were incorrect. Future rig output records process snapshots before Start and at reveal as well.

Run a2 does not start the native battle: the private rig's attempted coordinate fix used a
stale worker surface for the 800x600 shell. Its reveal-timeout path also returned zero;
that observer bug is corrected to fail, and a2 is explicitly NOT acceptance evidence.
Shell and in-battle modal coordinates are now separate in the fixed-size private rig.

Further investigation of a2b finds the shared source game changed after the successful control:
bonus map files disappear and a restricted mission packet/custom two-player map appears.
The setup screenshot and saved INI confirm a different map (ScenIndex reset to zero), so these
no-start runs are invalid. Attribution to input scaling alone was premature. The private runner
now clones its OWN successful stopped control installation/prefix, never repairs shared files.

With that frozen fixture, a2c completes: first reveal 2.406 s, actual second match 1.257 s;
backslash original/HD works, no page errors. Blender is in every critical process snapshot.
At matched native frames, owned-Chrome deltas are +0.653 / +1.089 / -0.086 GiB for target
frames 1200/1800/2400; all process measurements succeed. The early increase is real.
Only the last sample is within 0.3 GiB; a steady-state ceiling is NOT established by this run.
The original skirmish menu has no Restart Mission; independent app restart remains to verify.

Independent restart a3 with an empty browser profile completes with no page errors, but reveal
is 3.429 s (bridge 3.385), a strict-3-second MISS. No Blender in critical snapshots. This is an
additional cold-profile case, not an apples-to-apples substitute for the warm-profile controls.
The private launcher has a validated RA2_HDSTART=0/1 global switch; syntax and switch-off path
checks pass without running the protected owner game.

The snow after-run completes at 3.713 s, but is cache-confounded: another game occupies the
first port pair, moving the page from the control's 15451 to 15453. Remembered warm types drop
from 53 to zero because browser storage is origin-scoped. Do not claim an equal-cache snow
comparison. The launcher searches 15450..15459; the runner's old PORT_FIRST environment value
is not a supported override. Repeat warm cases only when the original origin is available.
