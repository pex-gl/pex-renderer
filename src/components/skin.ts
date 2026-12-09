import type { Mat4 } from "pex-math";
import type { Entity } from "../entity.js";

export interface SkinComponentOptions {
  /** Joint entities, in the order `inverseBindMatrices` is indexed by. */
  joints?: Entity[];
  /**
   * One per joint, from glTF's accessor of the same name. glTF's `skeleton` has
   * no counterpart here: it names a pivot node and, per spec, is not needed to
   * compute skinning transforms.
   */
  inverseBindMatrices?: Mat4[];
  /** One per joint, written by the skin system each update. */
  jointMatrices?: Mat4[];
  /** Last update's `jointMatrices`, added by the skin system for motion vectors. */
  _previousJointMatrices?: Mat4[];
  /** Cleared once the first `jointMatrices` have been copied into the previous. */
  _hasPreviousJointMatrices?: boolean;
  /** `jointMatrices` padded to the shader's fixed array length, by a renderer. */
  _paddedJointMatrices?: Mat4[];
  /** `_previousJointMatrices` padded the same way. */
  _paddedPreviousJointMatrices?: Mat4[];
}

/** Joints and inverse bind matrices that deform a mesh. */
export default (options?: SkinComponentOptions): SkinComponentOptions => ({
  ...options,
});
