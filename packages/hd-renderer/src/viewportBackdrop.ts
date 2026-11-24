import { FramebufferTexture, RGBAFormat, Vector2, ViewportTextureNode, type NodeFrame, type Texture } from 'three/webgpu';
import { nodeObject, screenUV } from 'three/tsl';
import type { ShaderNode } from './tsl';

/** Frame copies by size ("width x height"), shared by every backdrop node. */
const copies = new Map<string, FramebufferTexture>();
const size = new Vector2();

type Frame = NodeFrame & {
  renderer: {
    getRenderTarget(): { width: number; height: number; getDrawingBufferSize?: never } | null;
    getCanvasTarget?(): { getDrawingBufferSize(out: { width: number; height: number }): unknown } | null;
    getDrawingBufferSize(out: { width: number; height: number }): unknown;
    copyFramebufferToTexture(texture: Texture): void;
  };
};

/** Size of what the renderer draws into now: three r186 ViewportTextureNode.updateBefore's rule. */
function targetSize(frame: Frame): string {
  const renderer = frame.renderer;
  const target = renderer.getRenderTarget() ?? renderer.getCanvasTarget?.() ?? null;
  if (target === null) renderer.getDrawingBufferSize(size);
  else if ('getDrawingBufferSize' in target && typeof target.getDrawingBufferSize === 'function')
    (target as { getDrawingBufferSize(out: typeof size): unknown }).getDrawingBufferSize(size);
  else {
    size.width = (target as { width: number }).width;
    size.height = (target as { height: number }).height;
  }
  return `${size.width}x${size.height}`;
}

function copyFor(key: string): FramebufferTexture {
  let texture = copies.get(key);
  if (!texture) {
    const [width, height] = key.split('x').map(Number) as [number, number];
    // The plain FramebufferTexture of three's viewportSharedTexture: nearest filtering, no mipmaps.
    texture = new FramebufferTexture(width, height);
    copies.set(key, texture);
  }
  return texture;
}

/**
 * A copy of the frame drawn so far (refraction, display-space mixing of translucent effect cards), one texture per
 * drawing size, shared by every backdrop node.
 *
 * three's `viewportSharedTexture` keeps one framebuffer texture for everything. The scene is drawn at two sizes per
 * frame (3036x2150, and 1518x1075 in the water mirror, on the built-in panel), so every copy at the other size
 * reallocated it: perf8's 600-unit battle (2026-11-22) counted 12,368 GPU texture creations in three minutes from that
 * copy alone, 120-144 a second whenever a translucent effect was on screen, in 57 of its 62 seconds with a frame over
 * 50 ms. Keyed by size, no copy target is ever resized. What is copied and sampled is unchanged: the copy happens at
 * the same moments (once per render per node, three's NodeUpdateType.RENDER) into a texture of the same kind.
 */
class BackdropNode extends ViewportTextureNode {
  static get type(): string {
    return 'BackdropNode';
  }

  // ViewportTextureNode's own (not in three's type declarations): the texture this render samples.
  updateReference(frame: NodeFrame): Texture {
    this.value = copyFor(targetSize(frame as Frame));
    return this.value;
  }

  override updateBefore(frame: NodeFrame): undefined {
    // A pass that draws into a target without RGBA colour (an rg16float capture target drew a translucent voxel body
    // once: navy_air2 live L33) has no backdrop to copy; WebGPU rejects the copy (formats differ). The node then reads
    // the previous copy of that size.
    const target = (frame as Frame).renderer.getRenderTarget() as { texture?: { format?: number } } | null;
    if (target?.texture?.format !== undefined && target.texture.format !== RGBAFormat) return undefined;
    const texture = copyFor(targetSize(frame as Frame));
    const generate = texture.generateMipmaps;
    texture.generateMipmaps = this.generateMipmaps;
    (frame as Frame).renderer.copyFramebufferToTexture(texture);
    texture.generateMipmaps = generate;
    return undefined;
  }
}

/** Sample the frame copy at `uv`. Each call is its own node, and three copies the frame once per render per node. */
export function viewportBackdrop(uv: ShaderNode = screenUV): ShaderNode {
  return nodeObject(new BackdropNode(uv, null, copyFor('1x1')));
}
