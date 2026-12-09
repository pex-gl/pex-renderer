import type { Color } from "../types.js";

export interface SkeletonHelperComponentOptions {
  color?: Color | Color[];
}

/** A skeleton helper component: its options, with the factory defaults applied. */
export type SkeletonHelperComponent = SkeletonHelperComponentOptions &
  Required<Pick<SkeletonHelperComponentOptions, "color">>;

/** Skeleton helper component */
export default (
  options?: SkeletonHelperComponentOptions,
): SkeletonHelperComponent => ({
  color: [
    [0, 0, 1, 1],
    [0, 1, 0, 1],
  ],
  ...options,
});
