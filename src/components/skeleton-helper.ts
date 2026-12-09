import type { Color } from "../types.js";

export interface SkeletonHelperComponentOptions {
  color?: Color | Color[];
}

/** Skeleton helper component */
export default (options?: SkeletonHelperComponentOptions) => ({
  color: [
    [0, 0, 1, 1],
    [0, 1, 0, 1],
  ],
  ...options,
});
