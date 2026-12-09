import type {
  ResourceHandle,
  TextureDescriptor,
} from "../../../frame-graph/types.js";
import type { FrameGraph } from "../../../frame-graph/frame-graph.js";
import type { Entity } from "../../../entity.js";

/** What a history pair is allocated as: a change reallocates it. */
export type HistoryDescriptor = Omit<TextureDescriptor, "label" | "persistent">;

/**
 * What the last frame left behind for a camera, so this one can tell whether
 * the history textures hold anything worth blending.
 *
 * @internal
 */
export interface HistoryState {
  width: HistoryDescriptor["width"];
  height: HistoryDescriptor["height"];
  format: HistoryDescriptor["format"];
  frameIndex: number;
}

/** Records a frame and reports whether the previous one's history is usable. */
export type HistoryTracker = (
  cameraEntity: Entity,
  frameIndex: number,
  descriptor: HistoryDescriptor,
) => boolean;

/**
 * History bookkeeping for an effect accumulating across frames, one per effect
 * as each tracks its own textures.
 *
 * Kept by the effect rather than on the camera component because nothing else
 * reads it — and weakly, so a discarded camera entity does not pin an entry.
 *
 * The returned function records this frame and reports whether the previous
 * one's history is usable: not when the textures were just allocated (first
 * frame for this camera), reallocated (a resize or a format change), left
 * behind by a frame that is not the one immediately before this, or describing
 * a view this one does not continue from (a cut, via
 * `cameraSystem.resetTemporal`).
 */
export function createHistoryTracker(): HistoryTracker {
  const states = new WeakMap<Entity, HistoryState>();

  return (cameraEntity, frameIndex, { width, height, format }) => {
    const state = states.get(cameraEntity);
    states.set(cameraEntity, { width, height, format, frameIndex });

    return (
      !cameraEntity.camera!._temporalReset &&
      !!state &&
      state.width === width &&
      state.height === height &&
      state.format === format &&
      state.frameIndex === frameIndex - 1
    );
  };
}

/**
 * Two histories alternating by frame parity, because a pass may not read and
 * write one handle. Persistent: their contents have to survive to the next
 * frame, which is the one thing the pool's per-frame recycling would otherwise
 * take away. Declared both ways round every frame, as the read side has no
 * producing pass this frame and only a persistent declaration gives it a handle
 * at all.
 */
export const createHistoryPair = (
  frameGraph: FrameGraph,
  label: string,
  viewId: Entity["id"],
  descriptor: HistoryDescriptor,
): [ResourceHandle, ResourceHandle] => [
  frameGraph.createTexture({
    label: `${label}0.${viewId}`,
    ...descriptor,
    persistent: true,
  }),
  frameGraph.createTexture({
    label: `${label}1.${viewId}`,
    ...descriptor,
    persistent: true,
  }),
];
