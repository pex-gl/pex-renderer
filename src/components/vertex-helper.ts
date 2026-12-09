import type { Color } from "../types.js";

export interface VertexHelperComponentOptions {
  color?: Color;
  size?: number;
  attribute?: string;
}

/** Vertex helper component */
export default (options?: VertexHelperComponentOptions) => ({
  color: [0, 1, 0, 1],
  size: 1,
  attribute: "normals",
  ...options,
});
