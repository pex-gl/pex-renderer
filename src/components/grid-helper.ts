import type { Color } from "../types.js";

export interface GridHelperComponentOptions {
  color?: Color;
  size?: number;
  /** Lines per axis. */
  step?: number;
}

/** A grid helper component: its options, with the factory defaults applied. */
export type GridHelperComponent = GridHelperComponentOptions &
  Required<Pick<GridHelperComponentOptions, "color" | "size">>;

/** Grid helper component */
export default (options?: GridHelperComponentOptions): GridHelperComponent => ({
  color: [1, 1, 1, 1],
  size: 10,
  ...options,
});
