from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import effect_skirmish_inventory as inv  # noqa: E402


class EffectSkirmishInventoryTest(unittest.TestCase):
    def test_identifies_original_pixel_effects_remap_and_reuse_groups(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            page = np.zeros((16, 16), dtype=np.uint8)
            page[2:6, 2:6] = 200  # non-remap anim.pal texels
            page[8:12, 2:6] = 20  # house-remap index in 16..31
            Image.fromarray(page, mode="L").save(root / "effects-0.png")

            effects_json = {
                "version": 1,
                "spriteAtlases": [{"file": "effects-0.png", "width": 16, "height": 16}],
                "sprites": {
                    "anim:FIRE01": {
                        "canvas": [8, 8],
                        "palette": "anim",
                        "remap": False,
                        "frames": [{"rect": [2, 2, 4, 4], "offset": [-2, -2], "page": 0}],
                    },
                    "anim:PARACH": {
                        "canvas": [8, 8],
                        "palette": "unit",
                        "remap": True,
                        "frames": [{"rect": [2, 8, 4, 4], "offset": [-2, -2], "page": 0}],
                    },
                },
                "anims": {
                    "FIRE01": {
                        "sprite": "anim:FIRE01",
                        "palette": "anim",
                        "start": 0,
                        "frameCount": 1,
                        "loopStart": 0,
                        "loopEnd": 1,
                        "loopCount": -1,
                        "rate": 450,
                        "normalized": False,
                        "rateFrames": 2,
                        "layer": "air",
                        "hotW": 4,
                        "visW": 4,
                    },
                    "INITFIRE": {
                        "sprite": "anim:FIRE01",
                        "palette": "anim",
                        "start": 0,
                        "frameCount": 1,
                        "loopStart": 0,
                        "loopEnd": 1,
                        "loopCount": 1,
                        "rate": 450,
                        "normalized": False,
                        "rateFrames": 2,
                        "layer": "air",
                        "hotW": 4,
                        "visW": 4,
                    },
                    "PARACH": {
                        "sprite": "anim:PARACH",
                        "palette": "unit",
                        "start": 0,
                        "frameCount": 1,
                        "loopStart": 0,
                        "loopEnd": 1,
                        "loopCount": 1,
                        "rate": 450,
                        "normalized": False,
                        "rateFrames": 2,
                        "layer": "air",
                        "hotW": 4,
                        "visW": 4,
                    },
                },
                "particles": {
                    "SmallGreySmoke": {
                        "sprite": "anim:FIRE01",
                        "palette": "anim",
                        "translucency": 50,
                    }
                },
                "bullets": {
                    "V3ROCKET": {"voxel": "V3ROCKET", "palette": "unit"},
                    "CANNON": {"sprite": "anim:FIRE01", "palette": "palette", "frames": 1},
                },
            }
            (root / "effects.json").write_text(json.dumps(effects_json), encoding="utf-8")
            hd_path = root / "effects-hd.json"
            hd_path.write_text(json.dumps({"version": 1, "pages": [], "anims": {"FIRE01": {"scale": 2, "frames": []}}}), encoding="utf-8")

            report = inv.analyze_effects_sidecar(root, hd_json_path=hd_path, faithful_preset=True)
            by_id = {row["id"]: row for row in report["anims"]}
            self.assertTrue(by_id["FIRE01"]["drawnFromOriginalPixels"])
            self.assertEqual(by_id["FIRE01"]["remapPx16_31"], 0)
            self.assertEqual(by_id["PARACH"]["remapPx16_31"], 16)
            self.assertEqual(report["particles"][0]["blend"], "translucency-50")
            self.assertTrue(report["particles"][0]["drawnFromOriginalPixels"])
            bullet_by_id = {row["id"]: row for row in report["bullets"]}
            self.assertFalse(bullet_by_id["V3ROCKET"]["drawnFromOriginalPixels"])
            self.assertTrue(bullet_by_id["CANNON"]["drawnFromOriginalPixels"])
            # FIRE01, INITFIRE, and particle:SmallGreySmoke share identical frame bytes
            groups = list(report["reuseGroups"].values())
            self.assertEqual(groups, [["FIRE01", "INITFIRE", "particle:SmallGreySmoke"]])


if __name__ == "__main__":
    unittest.main()
