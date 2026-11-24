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
