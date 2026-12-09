import type { Color } from "../types.js";

export interface VertexHelperComponentOptions {
  color?: Color;
  size?: number;
  attribute?: string;
}

/** The options, with the factory defaults applied. */
export type VertexHelperComponent = VertexHelperComponentOptions &
  Required<Pick<VertexHelperComponentOptions, "color" | "size" | "attribute">>;

/** Draws a geometry attribute, normals by default, as lines from each vertex. */
export default (
  options?: VertexHelperComponentOptions,
): VertexHelperComponent => ({
  color: [0, 1, 0, 1],
  size: 1,
  attribute: "normals",
  ...options,
});
