import type { Entity } from "../entity.js";

/** One animated property of one entity, sampled from keyframes. */
export interface AnimationChannel {
  /** Keyframe times, in seconds. */
  input: Float32Array;
  /**
   * One value per keyframe — three per keyframe for CUBICSPLINE: in-tangent,
   * data point, out-tangent.
   */
  output: number[][];
  /** "STEP", "CUBICSPLINE", or LINEAR for anything else. */
  interpolation: string;
  target: Entity;
  path: "translation" | "rotation" | "scale" | "weights";
}

export interface AnimationComponentOptions {
  name?: string;
  playing?: boolean;
  loop?: boolean;
  time?: number;
  /**
   * Total animation length in seconds; falls back to the last channel's input
   * when unset.
   */
  duration?: number;
  channels?: AnimationChannel[];
  // Runtime, maintained by the animation system.
  prevTime?: number;
  needsUpdate?: boolean;
}

/** The options, with the factory defaults applied. */
export type AnimationComponent = AnimationComponentOptions &
  Required<
    Pick<AnimationComponentOptions, "playing" | "loop" | "time" | "channels">
  >;

/** A clip whose channels drive node transforms and morph weights. */
export default (options?: AnimationComponentOptions): AnimationComponent => ({
  playing: false,
  loop: false,
  time: 0, // seconds
  channels: [],
  ...options,
});
