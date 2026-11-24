| Start: first native battle picture to HD, seconds | Plain 8h | hdstart | Qualification |
| --- | ---: | ---: | --- |
| XMP27T8 / 1: b1 -> a1 | 9.89 | 2.75 | Valid startup; later a1 lifecycle rig FAILS |
| XMP27T8 / 2: b2 -> a2c | 9.85 | 2.41 | Complete first/second-match run |
| XMP27T8 / 3: b3 -> a3 | 9.77 | 3.43 | Empty after-profile; strict 3-second MISS |
| Additional same-fixture control: c1 -> a2c | 10.25 | 2.41 | Different load and remembered-type counts |
| Snow XMP32S8: c-snow -> a-snow | 4.20 | 3.71 | MISS; different origin/cache state |
| Same-session second match | Not measured | 1.26 | Real Abort/Yes/setup/Start |

Verdict: substantially faster startup, not full acceptance: cold/shifted-origin starts exceed
3 seconds, steady memory and identical pictures are unproven, and a later restart fails in Wine.

## Scope and Design

Historical private experiment finalized 2026-11-24, `pilot/hdstart`, runtime baseline dfce2c8b
(pilot/8h-rc at the cut), unchanged play15j farm. Resource paths are relative to the main checkout;
source paths refer to the experimental worktree. All images and raw game evidence stay outside Git.

The runs are not paired RNG/cache states: remembered counts 0/37/35 before versus 36/54/0 after.
The inherited observer had an extra probe; the new c1 control uses startup-only instrumentation.

The native bridge enables four separately switchable options by default:

- `hd-start-preload=0`: keep theatre metadata serial with terrain. When enabled, the manifest
  callback starts library/palette/sidecar reads early and the constructor joins the same promise.
- `hd-start-menu=0`: disable boot/menu module preimport and interactive-menu hinted loading.
  The import itself allocates no GPU device or map art. Existing input-yield/pacing rules remain.
- `hd-start-visible=0`: retain the broad hidden-warm/global-art reveal gate. When enabled, the
  first real running snapshot cancels speculative shader warm draws; current-frame demand,
  nearby objects of every house and pending visible voxel roots must still settle.
- `hd-start-cache=0`: disable persisted warm hints and use the tested `_uncached`/`no-store`
  resource route. Existing validator caching and same-map GPU scene reuse are otherwise retained.

There is no forced reveal deadline or fabricated ready state. Original native presentation
continues during preparation. Existing voxel stand-ins, bounded decode admission, upload pacing
and GPU-backlog controls are reused. No extra texture pool is introduced.

Theatre-library fetch begins -5.153 s before Start in a2c, versus +0.582 s in the plain control.
The actual native theatre/house hint arrives +1.629 s; actual starting types first arrive in
the full scene +8.216 s, 0.843 s after the first battle-size frame. Remembered types are guesses,
not authoritative facts. The renderer already knows the theatre from the cache manifest earlier.

Universal initial-main-menu GPU preload of all three sides' MCV/base pages is NOT implemented;
blindly retaining the large multi-page building sets would not establish the 0.3 GiB budget.
Compiled pipelines are browser/driver-managed; decoded pages and whole old worlds are not
persisted by this patch. Stale-map disposal retains its existing owner.

## Memory Evidence

Sum of owned Chrome browser/renderer/GPU footprints, not a deduplicated system total:

| Target native frame | Plain GiB / actual frame | After GiB / actual frame | Delta GiB |
| --- | --- | --- | ---: |
| 1200 | 17.104 / 1232 | 17.757 / 1230 | +0.653 |
| 1800 | 17.739 / 1839 | 18.828 / 1826 | +1.089 |
| 2400 | 20.313 / 2434 | 20.228 / 2434 | -0.086 |

Deltas use unrounded bytes. All process samples succeeded. The early increase is real.
Only the last sample is within 0.3 GiB. Seven brutal AIs are still constructing; random
countries/colours and late control-run contention prevent a steady-state claim.
Second-match totals are 19.824 / 19.893 / 20.139 GiB. The resident-memory ceiling remains UNPROVEN.

## Verification and Limits

- Current runtime source passes all workspace typechecks, 10 focused suites / 391 tests, and
  gated `pnpm run check`: 427 suites, 4,957 passed, 2 skipped, production Vite build PASS.
  Workers are bounded to three, forks pool; existing large-chunk advisory retained.
  Runtime source is unchanged from checked commit 7979e98a; later tracked changes are docs only.
- a2c completes actual first/second matches and backslash original/HD with no page errors.
  Independent empty-profile restart a3 works once; subsequent a4 fails before HD opens,
  with a Wine read page fault and Agent hello timeout. Restart reliability is NOT accepted.
- b1/b2/b3 report no Blender/other live at launch. a1 and c-snow have Blender at launch.
  a2c has Blender at every critical snapshot. a3 has another game before Start/reveal;
  a-snow has another game throughout. No quiet after-matrix is established.
- Six native-pixel image crop pairs were inspected: no gross central corruption identified,
  but seed, colours, camera and capture moments differ. Full same-camera identity is INCONCLUSIVE.
- a2/a2b are invalid starts: the shared copy source changed to a restricted map set, and the
  setup selects the wrong map. Future clones use the executor's OWN successful stopped fixture;
  shared files are never repaired/restored. a2's erroneous zero timeout exit is not a pass.
- Snow moves from origin 15451 to 15453, so remembered types drop from 53 to zero.
  Browser storage cannot be treated as portable across ports. This is not an equal-cache test.
- No universal 3-second result, <=0.3 GiB steady-state proof, live switch-off run, or real-game
  map/house-settings invalidation is established. Manual input during the original-only gap is
  untested. The original menu has no Restart Mission control; unavailability is not a pass.

## Delivery

Private detailed report, wall-clock/phase tables, corrected load notes and failures:
`gameres/s2x/look_research/units/kit/hdstart/REPORT.md`, `STEPS.log`, and archived `PROGRESS.md`.
Raw `runs/full-check.log`, start JSON/logs and six `picture-review-*.png` crops remain private.
Picture receipt/submission timings are not display latency or GPU execution measurements;
overlapping fetch/decode/upload intervals must not be added. No FPS benchmark is claimed.

NEW entry: `gameres/s2x/play/原生高清-第13版-整合测试8h-快速开局.command`.
Executable/syntax and both default / `RA2_HDSTART=0 --check` pass. End-to-end owner-style
launching is deliberately untested because it writes protected owner settings.

All owned children are stopped/waited; no observed SIG9/MEM_HOLD, no heavy build with an owned
live game, no max above 2, no push/cloud/downloads, no writes to owner launchers/worktree,
protected owner INI or existing HD farms. Keep this candidate experimental, not accepted.
