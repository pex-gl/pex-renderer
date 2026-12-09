import type { Color } from "../types.js";

export interface BoundingBoxHelperComponentOptions {
  color?: Color;
}

/** A bounding box helper component: its options, with the factory defaults applied. */
export type BoundingBoxHelperComponent = BoundingBoxHelperComponentOptions &
  Required<Pick<BoundingBoxHelperComponentOptions, "color">>;

/** Bounding box helper component */
export default (
  options?: BoundingBoxHelperComponentOptions,
): BoundingBoxHelperComponent => ({
  color: [1, 0, 0, 1],
  ...options,
});
