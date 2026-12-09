import type { Color } from "../types.js";

export interface GridHelperComponentOptions {
  color?: Color;
  size?: number;
  /** Lines per axis. */
  step?: number;
}

/** The options, with the factory defaults applied. */
export type GridHelperComponent = GridHelperComponentOptions &
  Required<Pick<GridHelperComponentOptions, "color" | "size" | "step">>;

/** Draws a grid of lines on the entity's XZ plane. */
export default (options?: GridHelperComponentOptions): GridHelperComponent => ({
  color: [1, 1, 1, 1],
  size: 10,
  step: 10,
  ...options,
});
