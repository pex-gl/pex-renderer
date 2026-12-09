import type { Color } from "../types.js";

export interface BoundingBoxHelperComponentOptions {
  color?: Color;
}

/** The options, with the factory defaults applied. */
export type BoundingBoxHelperComponent = BoundingBoxHelperComponentOptions &
  Required<Pick<BoundingBoxHelperComponentOptions, "color">>;

/** Draws the entity's world bounding box. */
export default (
  options?: BoundingBoxHelperComponentOptions,
): BoundingBoxHelperComponent => ({
  color: [1, 0, 0, 1],
  ...options,
});
