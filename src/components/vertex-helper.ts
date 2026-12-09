import type { Color } from "../types.js";

export interface VertexHelperComponentOptions {
  color?: Color;
  size?: number;
  attribute?: string;
}

/** A vertex helper component: its options, with the factory defaults applied. */
export type VertexHelperComponent = VertexHelperComponentOptions &
  Required<Pick<VertexHelperComponentOptions, "color" | "size" | "attribute">>;

/** Vertex helper component */
export default (
  options?: VertexHelperComponentOptions,
): VertexHelperComponent => ({
  color: [0, 1, 0, 1],
  size: 1,
  attribute: "normals",
  ...options,
});
