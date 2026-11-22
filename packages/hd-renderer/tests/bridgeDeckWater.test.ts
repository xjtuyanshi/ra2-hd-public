import { describe, expect, it } from 'vitest';
import { isHighBridge, isLowBridge } from '../src/ra2/bridgeDepth';
import { LiveView } from '../src/live/liveView';

type DeckProbe = { lowBridgeAt(this: unknown, cx: number, cy: number): boolean };
const lowBridgeAt = (LiveView.prototype as unknown as DeckProbe).lowBridgeAt;

describe('low bridge decks are not water for units', () => {
  it('names the stock low bridge overlays (wooden and concrete, damaged pieces) and nothing else', () => {
    for (const type of ['LOBRDG01', 'LOBRDG28', 'LOBRDB05', 'LOBRDGB3', 'LOBRDGE1', 'lobrdg11'])
      expect(isLowBridge(type)).toBe(true);
    for (const type of ['BRIDGE1', 'BRIDGEB2', 'RAILBRDG1', 'LOBRDG', 'GEM01', 'TIB01'])
      expect(isLowBridge(type)).toBe(false);
    expect(isHighBridge('LOBRDG11')).toBe(false);
  });

  it('reads the live overlay cells, so a destroyed piece is water again', () => {
    const view = {
      current: {
        snapshot: {
          overlays: {
            originX: 130,
            originY: 128,
            width: 4,
            height: 4,
            types: ['', 'LOBRDG11', 'BRIDGE2'],
            index: [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0, 0],
          },
        },
      },
      cache: { manifest: { objects: [] } },
      mapLowBridges: null,
    };
    expect(lowBridgeAt.call(view, 132, 129)).toBe(true);
    expect(lowBridgeAt.call(view, 132, 130)).toBe(false); // high deck owner cell: its units stand four levels up
    expect(lowBridgeAt.call(view, 131, 129)).toBe(false);
    expect(lowBridgeAt.call(view, 200, 200)).toBe(false);
  });

  it('falls back to the map overlays without live cells', () => {
    const view = {
      current: { snapshot: {} },
      cache: {
        manifest: {
          objects: [
            { kind: 'overlay', type: 'LOBRDG12', x: 133, y: 140 },
            { kind: 'overlay', type: 'GEM01', x: 1, y: 1 },
          ],
        },
      },
      mapLowBridges: null,
    };
    expect(lowBridgeAt.call(view, 133, 140)).toBe(true);
    expect(lowBridgeAt.call(view, 1, 1)).toBe(false);
  });
});
