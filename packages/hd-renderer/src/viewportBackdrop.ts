import { FramebufferTexture } from 'three/webgpu';
import { screenUV, viewportTexture } from 'three/tsl';
import type { ShaderNode } from './tsl';

/**
 * A copy of the frame drawn so far (refraction, display-space mixing of translucent effect cards), one texture per
 * render target, shared by every caller.
 *
 * three's `viewportSharedTexture` keeps one framebuffer texture for all targets. The scene is drawn into targets of two
 * sizes (3036x2150 and 1518x1075 on the built-in panel), so every copy into the other target's size reallocated it:
 * perf8's 600-unit battle (2026-11-22) counted 12,368 GPU texture creations in three minutes from that copy alone,
 * 120-144 a second whenever a translucent effect was on screen. `viewportTexture` caches its texture per render target
 * (`getTextureForReference`) for the node and every `sample` of it; the base here holds the same plain
 * `FramebufferTexture` (nearest filtering, no mipmaps) as the shared node, so what is sampled is unchanged.
 */
let base: ShaderNode | null = null;

/** Sample the frame copy at `uv`. Each call is its own node, and three copies the frame once per render per node. */
export function viewportBackdrop(uv: ShaderNode = screenUV): ShaderNode {
  base ??= viewportTexture(screenUV, null, new FramebufferTexture(0, 0));
  return base.sample(uv);
}
