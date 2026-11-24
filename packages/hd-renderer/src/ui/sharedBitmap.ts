/**
 * One decode per image URL for owners in different layers of the page (mem5 round 3): the native page cursor
 * (src/ui/pages/game/nativeCursor.ts) and the HD interface assets (ui/uiAssets.ts) both decoded the 80 MiB cursor sheet
 * (cursor.png, 3456-px class) with the same default options and kept a bitmap each. Each owner takes a reference and
 * releases it; the bitmap is closed when the last owner lets go. A failed fetch or decode settles as null.
 */
interface Entry {
  promise: Promise<ImageBitmap | null>;
  refs: number;
  bitmap: ImageBitmap | null;
}
const entries = new Map<string, Entry>();

export interface SharedBitmap {
  bitmap: ImageBitmap | null;
  /** Give up this owner's reference (once); the last one closes the bitmap. */
  release(): void;
}

export async function sharedImageBitmap(url: string): Promise<SharedBitmap> {
  let entry = entries.get(url);
  if (!entry) {
    const created: Entry = { refs: 0, bitmap: null, promise: Promise.resolve(null) };
    created.promise = (async () => {
      try {
        const response = await fetch(url);
        if (!response.ok) return null;
        created.bitmap = await createImageBitmap(await response.blob());
        return created.bitmap;
      } catch {
        return null;
      }
    })();
    entries.set(url, created);
    entry = created;
  }
  entry.refs++;
  const held = entry;
  const bitmap = await held.promise;
  let released = false;
  return {
    bitmap,
    release() {
      if (released) return;
      released = true;
      held.refs--;
      if (held.refs > 0) return;
      if (entries.get(url) === held) entries.delete(url);
      held.bitmap?.close();
      held.bitmap = null;
    },
  };
}
