import type { Color } from "../types.js";

export interface BoundingBoxHelperComponentOptions {
  color?: Color;
}

/** Bounding box helper component */
export default (options?: BoundingBoxHelperComponentOptions) => ({
  color: [1, 0, 0, 1],
  ...options,
});
