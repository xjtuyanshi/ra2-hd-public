import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedImageBitmap } from '../src/ui/sharedBitmap';

afterEach(() => vi.unstubAllGlobals());

describe('one decode per image URL (mem5 round 3)', () => {
  it('decodes once for several owners and closes when the last owner releases', async () => {
    const close = vi.fn();
    const decode = vi.fn(async () => ({ width: 4, height: 4, close }));
    const fetchMock = vi.fn(async () => new Response(new Blob([new Uint8Array(4)])));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('createImageBitmap', decode);
    const [a, b] = await Promise.all([sharedImageBitmap('/ui/cursor.png'), sharedImageBitmap('/ui/cursor.png')]);
    expect(a.bitmap).toBe(b.bitmap);
    expect(decode).toHaveBeenCalledOnce();
    a.release();
    a.release();
    expect(close).not.toHaveBeenCalled();
    b.release();
    expect(close).toHaveBeenCalledOnce();
    // A later owner decodes again.
    const c = await sharedImageBitmap('/ui/cursor.png');
    expect(decode).toHaveBeenCalledTimes(2);
    c.release();
  });
  it('a missing file settles as null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    const s = await sharedImageBitmap('/ui/missing.png');
    expect(s.bitmap).toBeNull();
    s.release();
  });
});
