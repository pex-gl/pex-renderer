import type { TypedArray, Vec3 } from "pex-math";
import type { GpuBuffer, VertexAttribute } from "pex-gpu";
import type { AABB } from "pex-geom";

/** Plain vertex/index data, as opposed to a GPU-backed descriptor. */
export type GeometryAttributeData = TypedArray | Vec3[];

/**
 * A single vertex/index attribute value on a geometry component: plain data, or
 * a GPU-backed descriptor (e.g. built by the glTF loader to share one buffer
 * across attributes/primitives from the same bufferView).
 *
 * The descriptor is pex-gpu's `VertexAttribute` with an optional buffer — the
 * `offset`, `arrayStride` and `format` a draw reads it with. `format` is an
 * override on the format inferred from the shader's WGSL type, needed whenever
 * that type does not determine the storage width: `vec4u` accepts
 * uint8x4/uint16x4/ uint32x4 alike, so integer attributes such as `joints` must
 * say which they are.
 */
export type GeometryAttribute =
  | GeometryAttributeData
  | (Omit<VertexAttribute, "buffer"> & {
      /**
       * The buffer to draw from. Without one, `data` is uploaded into a buffer
       * the geometry system allocates, owns and frees.
       */
      buffer?: GpuBuffer;
      /**
       * This attribute's own values, tightly packed — what reads it CPU-side
       * (bounds, helpers) use, as opposed to the buffer, which may hold more
       * than this attribute and is indexed by `offset`/`arrayStride`.
       */
      data?: GeometryAttributeData;
      /** Re-uploads the buffer's data on the next geometry-system update. */
      dirty?: boolean;
      /**
       * Elements to reserve, so data that changes count is written in place
       * instead of reallocating. Doubles when exceeded, never shrinks, and is
       * freed with the attribute. Costs the out-of-range validation error an
       * exactly sized buffer raises when a draw runs past its contents.
       */
      capacity?: number;
    });

export interface GeometryComponentOptions {
  positions?: GeometryAttribute;
  normals?: GeometryAttribute;
  /**
   * Absent tangents are fine: the shader derives a TBN from screen-space
   * derivatives.
   */
  tangents?: GeometryAttribute;
  uvs?: GeometryAttribute;
  /** Alias of `uvs`. */
  texCoords?: GeometryAttribute;
  /** Alias of `uvs`. */
  uvs0?: GeometryAttribute;
  /** Alias of `uvs`. */
  texCoords0?: GeometryAttribute;
  uvs1?: GeometryAttribute;
  /** Alias of `uvs1`. */
  texCoords1?: GeometryAttribute;
  vertexColors?: GeometryAttribute;
  cells?: GeometryAttribute;
  /** Alias of `cells`. */
  indices?: GeometryAttribute;
  weights?: GeometryAttribute;
  joints?: GeometryAttribute;
  /** Instanced */
  offsets?: GeometryAttribute;
  /** Instanced */
  rotations?: GeometryAttribute;
  /** Instanced */
  scales?: GeometryAttribute;
  /** Instanced */
  colors?: GeometryAttribute;
  /**
   * Vertices to draw; inferred from the indices or the position buffer when
   * unset.
   */
  count?: number;
  instanceCount?: number;
  /** Whether the entity takes part in frustum culling. */
  culled?: boolean;
  topology?: GPUPrimitiveTopology;
  /**
   * Attributes beyond the ones named above, keyed by the WGSL vertex input they
   * feed — so reaching them needs a material hook declaring that input. Handled
   * like a named attribute: plain data is uploaded and re-uploaded on `dirty`,
   * a buffer handed over is bound as it is, and only what the geometry system
   * allocated is freed with the entity.
   */
  attributes?: Record<string, GeometryAttribute | GpuBuffer>;
  /** Runtime, computed by the geometry system. */
  bounds?: AABB & {
    /** Recompute the bounds on the next geometry-system update. */
    dirty?: boolean;
  };
}

/** Vertex attributes and indices the renderers draw. */
/** The options, with the factory defaults applied. */
export type GeometryComponent = GeometryComponentOptions &
  Required<Pick<GeometryComponentOptions, "culled" | "topology">>;

export default (options?: GeometryComponentOptions): GeometryComponent => ({
  culled: true,
  topology: "triangle-list",
  ...options,
});
