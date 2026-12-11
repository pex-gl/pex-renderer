import { avec3, avec4, mat4, quat, vec3 } from "pex-math";
import createGeomBuilder from "geom-builder";

import createEntity from "../entity.js";
import createGeometry from "../components/geometry.js";
import createMaterial from "../components/material.js";
import createTransform from "../components/transform.js";
import { getAttributeData } from "./geometry.js";
import { FAR_ENOUGH, TEMP_MAT4, TEMP_VEC3 } from "../utils.js";

import type { CameraView } from "cameras";
import type { GeomBuilder } from "geom-builder";
import type { AABB } from "pex-geom";
import type { Mat4, Quat, TypedArray, Vec3 } from "pex-math";
import type { Vec3Elements } from "../utils.js";
import type { Color, CameraRenderView, System } from "../types.js";
import type {
  GeometryAttribute,
  GeometryAttributeData,
  GeometryComponent,
  GeometryComponentOptions,
} from "../components/geometry.js";
import type { CameraComponent } from "../components/camera.js";
import type { CameraHelperComponent } from "../components/camera-helper.js";
import type { Entity, EntityId } from "../entity.js";
import type { GridHelperComponent } from "../components/grid-helper.js";
import type { PointLightComponentOptions } from "../components/point-light.js";
import type { RenderEngine } from "../render-engine.js";
import type { SkinComponentOptions } from "../components/skin.js";
import type { SpotLightComponentOptions } from "../components/spot-light.js";
import type { GeometrySystem } from "./geometry.js";
import type { TransformSystem } from "./transform.js";

/**
 * Geom-builder's arrays, named after the attributes it was created with, plus
 * the flag the geometry system re-uploads on.
 *
 * @internal
 */
export type HelperGeometry = GeomBuilder &
  GeometryComponent & {
    positions: Float32Array & { dirty?: boolean };
    vertexColors: Float32Array & { dirty?: boolean };
    addPosition(position: Vec3): void;
    addVertexColor(color: Color): void;
  };

/**
 * One of the three entities the system draws every helper into.
 *
 * @internal
 */
export interface HelperEntity extends Omit<Entity, "geometry"> {
  geometry: HelperGeometry;
}
/** @internal */
export type HelperEntities = [HelperEntity, HelperEntity, HelperEntity];

const createHelperGeometry = () =>
  Object.assign(
    createGeomBuilder({ positions: 3, vertexColors: 4 }),
    createGeometry(),
  ) as HelperGeometry;

const pointsToLine = (points: Vec3[], closed = false) =>
  points.reduce<Vec3[]>((line, p, i) => {
    if (!closed && i > 0) {
      line.push([...points[i - 1]!], p);
    } else {
      line.push(p, [...points[(i + 1) % points.length]!]);
    }
    return line;
  }, []);

const getBBoxPositionsList = (bbox: AABB) => {
  const [[minX, minY, minZ], [maxX, maxY, maxZ]] = bbox as [
    Vec3Elements,
    Vec3Elements,
  ];

  // prettier-ignore
  return [
    [minX, minY, minZ], [maxX, minY, minZ],
    [minX, minY, minZ], [minX, maxY, minZ],
    [minX, minY, minZ], [minX, minY, maxZ],
    [maxX, maxY, maxZ], [minX, maxY, maxZ],
    [maxX, maxY, maxZ], [maxX, minY, maxZ],
    [maxX, maxY, maxZ], [maxX, maxY, minZ],
    [maxX, minY, minZ], [maxX, minY, maxZ],
    [maxX, minY, minZ], [maxX, maxY, minZ],
    [minX, maxY, minZ], [maxX, maxY, minZ],
    [minX, maxY, minZ], [minX, maxY, maxZ],
    [minX, minY, maxZ], [minX, maxY, maxZ],
    [minX, minY, maxZ], [maxX, minY, maxZ],
  ];
};

const getCirclePoints = ({
  steps,
  axis = [0, 1],
  radius = 1,
  center = [0, 0, 0],
}: {
  steps: number;
  axis?: number[];
  radius?: number;
  center?: Vec3;
}) => {
  const points: Vec3[] = [];

  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * 2 * Math.PI;
    const x = Math.cos(t);
    const y = Math.sin(t);
    const pos = [0, 0, 0];
    pos[axis[0]!] = x;
    pos[axis[1]!] = y;
    vec3.scale(pos, radius);
    vec3.add(pos, center);
    points.push(pos);
  }

  return points;
};

// prettier-ignore
const getPrismPositions = ({ radius }: { radius: number }) => ([
  [0, radius, 0], [radius, 0, 0],
  [0, -radius, 0], [radius, 0, 0],

  [0, radius, 0], [-radius, 0, 0],
  [0, -radius, 0], [-radius, 0, 0],

  [0, radius, 0], [0, 0, radius],
  [0, -radius, 0], [0, 0, radius],

  [0, radius, 0], [0, 0, -radius],
  [0, -radius, 0], [0, 0, -radius],

  [-radius, 0, 0], [0, 0, -radius],
  [radius, 0, 0], [0, 0, -radius],
  [radius, 0, 0], [0, 0, radius],
  [-radius, 0, 0], [0, 0, radius]
]);

const getQuadPositions = ({ width = 1, height = 1, size = 2 } = {}) =>
  // prettier-ignore
  ([
    [-1, -1, 0], [1, -1, 0],
    [1, -1, 0], [1, 1, 0],
    [1, 1, 0], [-1, 1, 0],
    [-1, 1, 0], [-1, -1, 0],
    [-1, -1, 0], [1, 1, 0],
    [-1, 1, 0], [1, -1, 0],

    [-1, -1, 0], [-1, -1, size],
    [1, -1, 0], [1, -1, size],
    [1, 1, 0], [1, 1, size],
    [-1, 1, 0], [-1, 1, size],
    [0, 0, 0], [0, 0, size]
  ] satisfies Vec3Elements[]).map((p) => [(p[0] * width) / 2, (p[1] * height) / 2, p[2]]);

const getPyramidEdgePositions = ({
  sx,
  sy = sx,
  sz = sx,
}: {
  sx: number;
  sy?: number;
  sz?: number;
}) => [
  [0, 0, 0],
  [-sx, sy, sz],
  [0, 0, 0],
  [sx, sy, sz],
  [0, 0, 0],
  [sx, -sy, sz],
  [0, 0, 0],
  [-sx, -sy, sz],
];

// Splits each segment into dash/gap pairs, ending on a gap.
const getDashedPositions = (positions: Vec3[], dashes: number) => {
  const dashed: Vec3[] = [];
  const parts = dashes * 2;

  for (let i = 0; i < positions.length; i += 2) {
    const a = positions[i]!;
    const b = positions[i + 1]!;

    for (let j = 0; j < parts; j += 2) {
      dashed.push(
        vec3.lerp([...a], b, j / parts),
        vec3.lerp([...a], b, (j + 1) / parts),
      );
    }
  }

  return dashed;
};

// Model matrix without its scale, for extents already in world units: a light
// range (as in the falloff), or a size taken from the scale itself.
const UNSCALED_MATRIX = mat4.create();
const getUnscaledMatrix = (modelMatrix?: Mat4) => {
  if (!modelMatrix) return modelMatrix;

  // Each basis vector's length is that axis' scale.
  for (let i = 0; i < 3; i++) {
    const scale = Math.hypot(
      modelMatrix[i * 4]!,
      modelMatrix[i * 4 + 1]!,
      modelMatrix[i * 4 + 2]!,
    );
    TEMP_VEC3[i] = scale ? 1 / scale : 1;
  }

  return mat4.scale(mat4.set(UNSCALED_MATRIX, modelMatrix), TEMP_VEC3);
};

// Infinity or 0, as in the light system: there is no extent to draw, so the
// helper falls back to a dashed unit gizmo sized by the transform scale.
const isRangeBounded = (range?: number) => Number.isFinite(range) && range! > 0;

const getLightRangeMatrix = (range?: number, modelMatrix?: Mat4) =>
  isRangeBounded(range) ? getUnscaledMatrix(modelMatrix) : modelMatrix;

const UNBOUNDED_DASHES = 4;

// Lights
const getDirectionalLight = ({ transform }: Entity) => {
  const size = vec3.length(transform!.scale);
  const prismRadius = size * 0.1;

  return getPrismPositions({ radius: prismRadius }).concat(
    // prettier-ignore
    [
      [0, 0, prismRadius], [0, 0, size],
      [prismRadius, 0, 0], [prismRadius, 0, size],
      [-prismRadius, 0, 0], [-prismRadius, 0, size],
      [0, prismRadius, 0], [0, prismRadius, size],
      [0, -prismRadius, 0], [0, -prismRadius, size]
    ],
  );
};

const getPointLight = (pointLight: PointLightComponentOptions) => {
  const bounded = isRangeBounded(pointLight.range);
  const radius = bounded ? pointLight.range! : 1;
  const prismRadius = radius * 0.1;

  // prettier-ignore
  const rays: Vec3[] = [
    [prismRadius, 0, 0], [radius, 0, 0],
    [-prismRadius, 0, 0], [-radius, 0, 0],
    [0, prismRadius, 0], [0, radius, 0],
    [0, -prismRadius, 0], [0, -radius, 0],
    [0, 0, prismRadius], [0, 0, radius],
    [0, 0, -prismRadius], [0, 0, -radius],
  ];

  return getPrismPositions({ radius: prismRadius }).concat(
    bounded ? rays : getDashedPositions(rays, UNBOUNDED_DASHES),
  );
};

const spotLightCircleOptions = { steps: 32, axis: [0, 1] };

const getSpotLight = (spotLight: SpotLightComponentOptions) => {
  const bounded = isRangeBounded(spotLight.range);
  const distance = bounded ? spotLight.range! : 1;
  const radius = distance * Math.tan(spotLight.outerConeAngle!);
  const innerRadius = distance * Math.tan(spotLight.innerConeAngle!);

  const edges = getPyramidEdgePositions({
    sx: radius * Math.sin(Math.PI / 4),
    sz: distance,
  });
  const circles = pointsToLine(
    getCirclePoints({
      radius,
      center: [0, 0, distance],
      ...spotLightCircleOptions,
    }),
    true,
  );

  // A zero inner cone would collapse into a dot at the cone's centre.
  if (innerRadius > 0) {
    circles.push(
      ...pointsToLine(
        getCirclePoints({
          radius: innerRadius,
          center: [0, 0, distance],
          ...spotLightCircleOptions,
        }),
        true,
      ),
    );
  }

  // One dash per circle step keeps the circles evenly dashed.
  return bounded
    ? edges.concat(circles)
    : getDashedPositions(edges, UNBOUNDED_DASHES).concat(
        getDashedPositions(circles, 1),
      );
};

const areaLightCircleOptions = { axis: [0, 1], radius: 0.5 };

// The model matrix sizes the area, so the depth stays one unit along the
// light's z axis and scales once, by scale z.
const getAreaLight = ({ areaLight }: Entity) => {
  if (areaLight!.disk) {
    const steps = 16;
    const circlePoints = getCirclePoints({ ...areaLightCircleOptions, steps });
    const z = [0, 0, 1];

    return pointsToLine(circlePoints, true)
      .concat(circlePoints.flatMap((p) => [[...p], vec3.add([...p], z)]))
      .concat(
        // prettier-ignore
        [
          [...circlePoints[steps / 8]!], [...circlePoints[steps * (5 / 8)]!],
          [...circlePoints[steps * (3 / 8)]!], [...circlePoints[steps * (7 / 8)]!],
        ],
      );
  }
  return getQuadPositions({ size: 1 });
};

// Cameras
const NDC_CORNERS = [
  [-1, 1],
  [1, 1],
  [1, -1],
  [-1, -1],
];

// View space point from NDC, with the perspective divide. Reversed-Z: depth 1
// is the near plane.
const unproject = ([x, y]: number[], m: Mat4, depth = 1): Vec3 => {
  const w = m[3]! * x! + m[7]! * y! + m[11]! * depth + m[15]!;
  return [
    (m[0]! * x! + m[4]! * y! + m[8]! * depth + m[12]!) / w,
    (m[1]! * x! + m[5]! * y! + m[9]! * depth + m[13]!) / w,
    (m[2]! * x! + m[6]! * y! + m[10]! * depth + m[14]!) / w,
  ];
};

/**
 * Frustum edges unprojected from the projection matrix, so zoom, orthographic
 * bounds and view offsets are drawn as rendered.
 */
const getCamera = (camera: CameraComponent) => {
  const { projection, _inverseProjectionMatrix, near } = camera;
  const orthographic = projection === "orthographic";
  const far = Number.isFinite(camera.far) ? camera.far : FAR_ENOUGH;

  const nearCorners = NDC_CORNERS.map((corner) =>
    unproject(corner, _inverseProjectionMatrix!),
  );
  const farCorners = nearCorners.map(([x, y]): Vec3 =>
    orthographic
      ? [x!, y!, -far]
      : [(x! * far) / near, (y! * far) / near, -far],
  );

  // One array per vertex: addToBuilder transforms positions in place.
  return [
    ...farCorners.flatMap((corner, i) => [
      orthographic ? nearCorners[i]! : [0, 0, 0],
      corner,
    ]),
    ...pointsToLine(nearCorners, true),
    ...pointsToLine(farCorners, true),
  ].map((point) => [...point]);
};

// Just past the near plane, so the guides are never clipped.
const VIEWFINDER_DEPTH = 0.999;
// Half length of the crosshair, as a fraction of the frame half height.
const VIEWFINDER_CROSSHAIR_SIZE = 0.04;
const VIEWFINDER_SAFE_AREAS = [0.93, 0.9];

// View offsets are in pixels from the top left of the whole frame.
const frameToViewNdc = (
  [x, y]: number[],
  { totalSize, size, offset }: CameraView,
) => [
  (((x! + 1) * 0.5 * totalSize[0] - offset[0]) / size[0]) * 2 - 1,
  1 - (((1 - y!) * 0.5 * totalSize[1] - offset[1]) / size[1]) * 2,
];

/**
 * Guides in frame coordinates (-1 to 1, y up), unprojected through the camera's
 * own projection so they land on the rendered frame. A view is a tile of a
 * larger frame: the guides frame the whole of it, not each tile.
 */
const getViewfinder = (
  camera: CameraComponent,
  { crossHair, thirds, safeAreas }: CameraHelperComponent,
) => {
  const { _inverseProjectionMatrix, aspect, view } = camera;
  const lines: number[][] = [];

  if (crossHair) {
    const size = VIEWFINDER_CROSSHAIR_SIZE;
    lines.push([-size / aspect, 0], [size / aspect, 0], [0, -size], [0, size]);
  }
  if (thirds) {
    for (const t of [-1 / 3, 1 / 3]) {
      lines.push([t, -1], [t, 1], [-1, t], [1, t]);
    }
  }
  if (safeAreas) {
    for (const scale of VIEWFINDER_SAFE_AREAS) {
      lines.push(
        ...pointsToLine(
          NDC_CORNERS.map(([x, y]) => [x! * scale, y! * scale]),
          true,
        ),
      );
    }
  }

  return lines.map((point) =>
    unproject(
      view ? frameToViewNdc(point, view) : point,
      _inverseProjectionMatrix!,
      VIEWFINDER_DEPTH,
    ),
  );
};

// Extras
const AXES_COLORS = [
  [1, 0, 0, 1],
  [1, 0, 0, 1],
  [0, 1, 0, 1],
  [0, 1, 0, 1],
  [0, 0, 1, 1],
  [0, 0, 1, 1],
];
const AXES_POSITIONS = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 0, 0],
  [0, 1, 0],
  [0, 0, 0],
  [0, 0, 1],
];
const getGridLines = ({ size, step }: GridHelperComponent) => {
  // TODO: acount for transform scale?
  const subdivisions = Math.max(Math.ceil(size), 2);
  const halfSize = size * 0.5;

  return Array.from({ length: step + 1 }, (_, k) => {
    const offset = size * (k / step) - halfSize;
    const a = [-halfSize, 0, offset];
    const b = [halfSize, 0, offset];

    return pointsToLine(
      Array.from({ length: subdivisions }, (_, l) =>
        vec3.lerp([...a], b, l / (subdivisions - 1)),
      ),
    );
  });
};
const getGrid = (grid: GridHelperComponent) => [
  ...getGridLines(grid).flat(),
  ...getGridLines(grid)
    .flat()
    .map((p) => p.toReversed()),
];
/** One flat typed array, or one array per vertex. */
const isFlatArray = (data: GeometryAttributeData): data is TypedArray =>
  !Array.isArray(data[0]);

const getVertexAttributeData = (
  geometry: GeometryComponentOptions,
  attributeName: string,
) => {
  // Attributes are reached by name, which the component type spells out one by
  // one rather than as an index signature.
  const attribute = (geometry as Record<string, GeometryAttribute | undefined>)[
    attributeName
  ];
  return attribute && getAttributeData(attribute);
};
const setVec3At = (out: Vec3, data: GeometryAttributeData, index: number) => {
  if (isFlatArray(data)) {
    avec3.set(out as unknown as TypedArray, 0, data, index);
  } else {
    vec3.set(out, data[index] as Vec3);
  }
};

const setQuatAt = (out: Quat, data: GeometryAttributeData, index: number) => {
  if (isFlatArray(data)) {
    avec4.set(out as unknown as TypedArray, 0, data, index);
  } else {
    quat.set(out, data[index] as Quat);
  }
};

/**
 * A geometry's instanced offset, scale and rotation, read one instance at a
 * time.
 *
 * @internal
 */
export interface InstanceTransform {
  offsets: GeometryAttributeData | undefined;
  scales: GeometryAttributeData | undefined;
  rotations: GeometryAttributeData | undefined;
  offset: Vec3;
  scale: Vec3;
  rotation: Quat;
}

const createInstanceTransform = (
  geometry: GeometryComponentOptions,
): InstanceTransform => {
  const offsets = geometry.offsets as GeometryAttributeData | undefined;
  const scales = geometry.scales as GeometryAttributeData | undefined;
  const rotations = geometry.rotations as GeometryAttributeData | undefined;
  return {
    offsets,
    scales,
    rotations,
    offset: vec3.create(),
    scale: [1, 1, 1],
    rotation: quat.create(),
  };
};

/** Reads one instance, its rotation into TEMP_MAT4. */
const readInstanceTransform = (instance: InstanceTransform, index: number) => {
  const { offsets, scales, rotations } = instance;
  if (offsets) setVec3At(instance.offset, offsets, index);
  if (scales) setVec3At(instance.scale, scales, index);
  if (!rotations) return;
  setQuatAt(instance.rotation, rotations, index);
  mat4.fromQuat(TEMP_MAT4, instance.rotation);
};

const applyInstanceTransform = (point: Vec3, instance: InstanceTransform) => {
  if (instance.scales) {
    point[0]! *= instance.scale[0]!;
    point[1]! *= instance.scale[1]!;
    point[2]! *= instance.scale[2]!;
  }
  if (instance.rotations) vec3.multMat4(point, TEMP_MAT4);
  if (instance.offsets) vec3.add(point, instance.offset);
};

const getVertexVector = (
  geometry: GeometryComponentOptions,
  attributeName: string,
  size = 0.1,
  modelMatrix: Mat4,
) => {
  const positions = getVertexAttributeData(geometry, "positions");
  const attribute = getVertexAttributeData(geometry, attributeName);

  if (!attribute || !positions) return [];

  const instances = geometry.instanceCount || 1;

  const positionCount = positions.length / (isFlatArray(positions) ? 3 : 1);

  // TODO: gc
  const instance = createInstanceTransform(geometry);

  const lines: Vec3[] = Array.from({ length: instances * positionCount * 2 });

  let cellIndex = 0;
  mat4.identity(TEMP_MAT4);

  const worldPosition = vec3.create();
  const vector = vec3.create();

  for (let i = 0; i < instances; i++) {
    readInstanceTransform(instance, i);

    for (let j = 0; j < positionCount; j++) {
      setVec3At(worldPosition, positions, j);
      setVec3At(vector, attribute, j);

      vec3.set(TEMP_VEC3, worldPosition);
      vec3.addScaled(TEMP_VEC3, vector, size);
      vec3.set(vector, TEMP_VEC3);

      applyInstanceTransform(worldPosition, instance);
      applyInstanceTransform(vector, instance);

      vec3.multMat4(worldPosition, modelMatrix);
      vec3.multMat4(vector, modelMatrix);

      lines[cellIndex] = [...worldPosition];
      lines[cellIndex + 1] = [...vector];

      cellIndex += 2;
    }
  }

  return lines;
};

const SKIN_MAT4 = mat4.create();
const SKIN_PARENT_MAT4 = mat4.create();
const getPositionFromMat4 = (m: Mat4): Vec3 => [m[12]!, m[13]!, m[14]!];

const getSkeleton = (skin: SkinComponentOptions, modelMatrix: Mat4) => {
  const positions: Vec3[] = [];
  // const distances = [];

  mat4.set(TEMP_MAT4, modelMatrix);
  mat4.invert(TEMP_MAT4);

  // let maxDistance = Number.NEGATIVE_INFINITY;

  const joints = skin.joints!;

  for (let i = 0; i < joints.length; i++) {
    const joint = joints[i]!;

    const jointMatrix = joint._transform?.modelMatrix;
    const parentMatrix =
      joint.transform?.parent?.entity?._transform?.modelMatrix;

    if (jointMatrix && parentMatrix) {
      mat4.set(SKIN_PARENT_MAT4, TEMP_MAT4);
      mat4.mult(SKIN_PARENT_MAT4, parentMatrix);
      positions.push(getPositionFromMat4(SKIN_PARENT_MAT4));

      mat4.set(SKIN_MAT4, TEMP_MAT4);
      mat4.mult(SKIN_MAT4, jointMatrix);
      positions.push(getPositionFromMat4(SKIN_MAT4));

      // const d = vec3.distance(a, b);
      // distances.push(d);
      // maxDistance = Math.max(maxDistance, d);
    }
  }

  return positions;
};

/** What the helper system draws for, and the systems it reads from. */
export interface HelperUpdateOptions {
  renderView: CameraRenderView;
  renderEngine: Pick<RenderEngine, "systems">;
}

/**
 * Builds the line geometry of helper components. Per view, so `update` takes
 * the view.
 */
export interface HelperSystem extends Omit<System, "update"> {
  cache: Record<EntityId, HelperEntities>;
  debug: boolean;
  /** @internal */
  lineWidth: number;
  /** @internal */
  getEntities: (cacheId: number) => HelperEntities;
  /** @internal */
  addToBuilder: (
    builder: HelperGeometry,
    positions: Vec3[],
    color: Color | Color[] | undefined,
    lineWidth: number,
    modelMatrix?: Mat4,
  ) => void;
  /** @internal */
  addVertexHelpers: (builder: HelperGeometry, entity: Entity) => void;
  /** @internal */
  addLightHelpers: (builder: HelperGeometry, entity: Entity) => void;
  /** @internal */
  addEntityHelpers: (
    entity: Entity,
    helperEntities: HelperEntities,
    renderView: CameraRenderView,
  ) => void;
  update: (
    entities: Entity[],
    options: HelperUpdateOptions,
  ) => { entities: HelperEntities };
}

// TODO:
// - cache helpers
// - don't recompute shared helpers for each camera

/** Builds, per camera, the line entities drawing every helper component. */
export default (): HelperSystem => ({
  type: "helper-system",
  cache: {},
  debug: false,
  lineWidth: 2,
  getEntities: (cacheId: number): HelperEntities => [
    createEntity({
      name: `helper-${cacheId}`,
      transform: createTransform(),
      geometry: createHelperGeometry(),
      material: createMaterial({
        type: "line",
        lineWidth: 1,
        perspectiveScaling: false,
        depthWriteEnabled: true,
      }),
    }),
    createEntity({
      name: `helper-overlay-${cacheId}`,
      transform: createTransform(),
      geometry: createHelperGeometry(),
      material: createMaterial({
        type: "line",
        lineWidth: 1,
        perspectiveScaling: false,
        // Drawn before the background, which fills wherever depth is left at
        // the clear value.
        depthWriteEnabled: true,
        depthCompare: "always",
      }),
    }),
    createEntity({
      name: `helper-biased-${cacheId}`,
      transform: createTransform(),
      geometry: createHelperGeometry(),
      material: createMaterial({
        type: "line",
        lineWidth: 1,
        perspectiveScaling: false,
        depthWriteEnabled: true,
        depthBias: 16,
        depthBiasSlopeScale: 0,
      }),
    }),
  ],
  addToBuilder(
    builder: HelperGeometry,
    positions: Vec3[],
    color: Color | Color[] = [0.23, 0.23, 0.23, 1],
    lineWidth: number,
    modelMatrix?: Mat4,
  ) {
    const colors = Array.isArray(color[0]) ? (color as Color[]) : null;
    // Assigned either once here or per position below.
    let vertexColor!: Color;

    if (!colors) {
      vertexColor = [...(color as Color)];
      vertexColor[3]! *= lineWidth;
    }

    for (let i = 0; i < positions.length; i++) {
      const position = positions[i]!;
      if (modelMatrix) vec3.multMat4(position, modelMatrix);

      if (colors) {
        vertexColor = [...colors[i % colors.length]!];
        vertexColor[3]! *= lineWidth;
      }

      builder.addPosition(position);
      builder.addVertexColor(vertexColor);
    }
  },
  addVertexHelpers(builder: HelperGeometry, entity: Entity) {
    const modelMatrix = entity._transform?.modelMatrix;
    const helpers = Array.isArray(entity.vertexHelper)
      ? entity.vertexHelper
      : [entity.vertexHelper!];
    for (let j = 0; j < helpers.length; j++) {
      const helper = helpers[j]!;
      if (entity.geometry![helper.attribute as keyof GeometryComponent]) {
        this.addToBuilder(
          builder,
          getVertexVector(
            entity.geometry!,
            helper.attribute,
            helper.size,
            modelMatrix!,
          ),
          helper.color,
          this.lineWidth * 0.2, // Vertex helpers are usually denser
        );
      }
    }
  },
  addLightHelpers(builder: HelperGeometry, entity: Entity) {
    const modelMatrix = entity._transform?.modelMatrix;
    const { lineWidth } = this;

    if (entity.directionalLight) {
      this.addToBuilder(
        builder,
        getDirectionalLight(entity),
        entity.directionalLight.color,
        lineWidth,
        getUnscaledMatrix(modelMatrix),
      );
    }
    if (entity.pointLight) {
      this.addToBuilder(
        builder,
        getPointLight(entity.pointLight),
        entity.pointLight.color,
        lineWidth,
        getLightRangeMatrix(entity.pointLight.range, modelMatrix),
      );
    }
    if (entity.spotLight) {
      this.addToBuilder(
        builder,
        getSpotLight(entity.spotLight),
        entity.spotLight.color,
        lineWidth,
        getLightRangeMatrix(entity.spotLight.range, modelMatrix),
      );
    }
    if (entity.areaLight) {
      this.addToBuilder(
        builder,
        getAreaLight(entity),
        entity.areaLight.color,
        lineWidth,
        modelMatrix,
      );
    }
  },
  addEntityHelpers(
    entity: Entity,
    helperEntities: HelperEntities,
    renderView: CameraRenderView,
  ) {
    const geomBuilder = helperEntities[0].geometry;
    const geomOverlayBuilder = helperEntities[1].geometry;
    const geomBiasedBuilder = helperEntities[2].geometry;

    const modelMatrix = entity._transform?.modelMatrix;
    const { lineWidth } = this;

    if (entity.transform?.worldBounds && entity.boundingBoxHelper) {
      this.addToBuilder(
        geomBiasedBuilder,
        getBBoxPositionsList(entity.transform.worldBounds),
        entity.boundingBoxHelper.color,
        lineWidth,
      );
    }

    if (entity.vertexHelper) this.addVertexHelpers(geomBuilder, entity);

    if (entity.skin && entity.skeletonHelper) {
      this.addToBuilder(
        geomOverlayBuilder,
        getSkeleton(entity.skin, modelMatrix!),
        entity.skeletonHelper.color,
        lineWidth,
        modelMatrix,
      );
    }

    if (entity.lightHelper) this.addLightHelpers(geomBuilder, entity);

    if (entity.cameraHelper && entity.camera?._inverseProjectionMatrix) {
      if (renderView.camera === entity.camera) {
        this.addToBuilder(
          geomOverlayBuilder,
          getViewfinder(entity.camera, entity.cameraHelper),
          entity.cameraHelper.color,
          lineWidth * 0.5,
          modelMatrix,
        );
      } else {
        this.addToBuilder(
          geomBuilder,
          getCamera(entity.camera),
          entity.cameraHelper.color,
          lineWidth,
          modelMatrix,
        );
      }
    }
    if (entity.gridHelper) {
      this.addToBuilder(
        geomBuilder,
        getGrid(entity.gridHelper),
        entity.gridHelper.color,
        lineWidth,
        modelMatrix,
      );
    }
    if (entity.axesHelper) {
      this.addToBuilder(
        geomBiasedBuilder,
        AXES_POSITIONS.map((p) => [...p]),
        AXES_COLORS.map((p) => [...p]),
        lineWidth,
        modelMatrix,
      );
    }
  },
  update(
    entities: Entity[],
    { renderView, renderEngine }: HelperUpdateOptions,
  ) {
    const cacheId = renderView.cameraEntity.id;

    const helperEntities = (this.cache[cacheId] ||= this.getEntities(cacheId));

    for (const { geometry } of helperEntities) geometry.reset();

    for (let i = 0; i < entities.length; i++) {
      this.addEntityHelpers(entities[i]!, helperEntities, renderView);
    }

    for (let i = 0; i < helperEntities.length; i++) {
      const entity = helperEntities[i]!;

      // Clean up geom-builder
      entity.geometry.positions.fill(0, entity.geometry.count * 3);
      entity.geometry.vertexColors.fill(0, entity.geometry.count * 4);

      // Set as dirty
      entity.geometry.positions.dirty = true;
      entity.geometry.vertexColors.dirty = true;

      if (entity.geometry.bounds) entity.geometry.bounds.dirty = true;
    }

    // Update entities
    renderEngine.systems
      .find(
        (system): system is GeometrySystem => system.type === "geometry-system",
      )!
      .update(helperEntities);
    renderEngine.systems
      .find(
        (system): system is TransformSystem =>
          system.type === "transform-system",
      )!
      .update(helperEntities);

    return { entities: helperEntities };
  },
});
