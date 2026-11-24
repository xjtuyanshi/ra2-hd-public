/**
 * Shadow-layer decode Worker of VoxelProjectionLibrary: URLs in, the layers' red channels back (transferred). The
 * library owns the Worker and terminates it when it is disposed.
 */
import { decodeShadowLayers } from './projectionShadowDecode';

export interface ShadowDecodeRequest {
  id: number;
  urls: string[];
  width: number;
  height: number;
  scale?: number;
}

export type ShadowDecodeReply = { id: number; data: Uint8Array } | { id: number; error: string };

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ShadowDecodeRequest>) => void) | null;
  postMessage(message: ShadowDecodeReply, transfer?: Transferable[]): void;
};

scope.onmessage = (event) => {
  const { id, urls, width, height, scale } = event.data;
  decodeShadowLayers(urls, width, height, undefined, scale ?? 1).then(
    (data) => scope.postMessage({ id, data }, [data.buffer]),
    (error: unknown) => scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) }),
  );
};
