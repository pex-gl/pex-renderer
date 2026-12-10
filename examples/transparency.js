import {
  renderEngine as createRenderEngine,
  world as createWorld,
  entity as createEntity,
  components,
} from "pex-renderer";

import * as gpu from "pex-gpu";
import { loadHdr } from "pex-loaders";
import createGUI from "pex-gui";
import { vec3, quat, vec2 } from "pex-math";

import { cube, sphere } from "primitive-geometry";
import gridCells from "grid-cells";
import { projection } from "cameras";

import { getTexture, getURL } from "./utils.js";
import { getRenderPassGraphViz } from "./graph-viz.js";
import { addDisplayColumn } from "./gui.js";

const pixelRatio = devicePixelRatio;
const ctx = await gpu.createContext({ pixelRatio });
const renderEngine = createRenderEngine({ ctx, debug: true });
const world = createWorld();

const renderPassGraphViz = getRenderPassGraphViz();
renderPassGraphViz.init(ctx, renderEngine.frameGraph);

const gui = createGUI(ctx);
gui.addColumn();
gui.addFPSMeeter().setPosition(10, 40);
gui.addStats();
gui.addButton("Toggle Render Pass Graph", () => {
  renderPassGraphViz.toggle();
});

const State = { orthographic: false, transmissionLayers: 2 };

const renderPipeline = renderEngine.systems.find(
  (system) => system.type === "render-pipeline-system",
);
renderPipeline.transmissionLayers = State.transmissionLayers;
gui.addParam(
  "Transmission Layers",
  State,
  "transmissionLayers",
  { min: 1, max: 4, step: 1 },
  (transmissionLayers) => {
    renderPipeline.transmissionLayers = transmissionLayers;
  },
);

gui.addParam("Orthographic", State, "orthographic", null, (orthographic) => {
  const distance = Math.hypot(...controlledCamera.transform.position);
  for (const { camera } of cameraEntities) {
    camera.size = projection.halfHeightAtDistance(camera.fov, distance);
    camera.projection = orthographic ? "orthographic" : "perspective";
  }
});

const nW = 4;
const nH = 4;

const stepsURL = getURL("assets/textures/value-steps/value-steps.png");
const stepsSampler = gpu.createSampler(ctx, {
  filter: "linear",
  addressModeU: "repeat",
});
const stepsTexture = {
  texture: await getTexture(ctx, stepsURL),
  sampler: stepsSampler,
};
const stepsColorTexture = {
  texture: await getTexture(ctx, stepsURL, true),
  sampler: stepsSampler,
};

// Materials
const opaque = (baseColor) => ({ baseColor, metallic: 0, roughness: 0.5 });
const transparent = (baseColor, options = {}) => ({
  ...opaque(baseColor),
  blend: "normal",
  ...options,
});
const glass = (baseColor = [1, 1, 1, 1], options = {}) => ({
  baseColor,
  metallic: 0,
  roughness: 0.2,
  transmission: 1,
  ...options,
});
const blendedGlass = (baseColor, options = {}) =>
  glass(baseColor, { blend: "normal", ...options });

const RED = [1, 0.1, 0.1, 0.6];
const GREEN = [0.1, 1, 0.1, 0.6];
const BLUE = [0.1, 0.3, 1, 0.6];
const YELLOW = [1, 0.8, 0, 1];
const CYAN = [0, 0.8, 1, 1];

// Added front to back, so that drawing in insertion order gets every blend wrong.
const scenarioRows = [
  {
    "✅ Glass": [[[0, 0, 0], glass()]],
    "✅ Opaque in front of glass": [
      [[0.3, 0, 0.5], opaque(YELLOW)],
      [[-0.2, 0, -0.5], glass()],
    ],
    "✅ Cutout behind glass": [
      [[-0.2, 0, 0.5], glass()],
      [
        [0.3, 0, -0.5],
        {
          ...opaque(YELLOW),
          alphaCutoff: 0.5,
          alphaTexture: stepsTexture,
          cullMode: "none",
        },
      ],
    ],
  },
  {
    "✅ Transparent behind glass": [
      [[-0.2, 0, 0.5], glass()],
      [[0.3, 0, -0.5], transparent(RED)],
    ],
    "✅ Transparent in front of glass": [
      [[0.3, 0, 0.5], transparent(RED)],
      [[-0.2, 0, -0.5], glass()],
    ],
    "✅ Depth-writing transparent in front of glass": [
      [[0.3, 0, 0.5], transparent(RED, { depthWriteEnabled: true })],
      [[-0.2, 0, -0.5], glass()],
    ],
  },
  {
    "✅ Transparent overlap": [
      [[0.4, 0, 0.5], transparent(BLUE)],
      [[0, 0, 0], transparent(GREEN)],
      [[-0.4, 0, -0.5], transparent(RED)],
    ],
    "❌ Intersecting transparents": [
      [[0.15, 0, 0.1], transparent(BLUE)],
      [[-0.15, 0, -0.1], transparent(RED)],
    ],
    "❌ Double-sided transparent": [
      [[0, 0, 0], transparent([1, 0.8, 0, 0.5], { cullMode: "none" })],
    ],
    "✅ Additive transparent": [
      [[0.4, 0, 0.5], transparent(BLUE, { blend: "additive" })],
      [[0, 0, 0], transparent(GREEN, { blend: "additive" })],
      [[-0.4, 0, -0.5], transparent(RED, { blend: "additive" })],
    ],
  },
  {
    "✅ Glass behind glass": [
      [[-0.25, 0, 0.5], glass(YELLOW)],
      [[0.25, 0, -0.5], glass(CYAN)],
    ],
    "✅ Double-sided glass": [
      [[0, 0, 0], glass(YELLOW, { roughness: 0.3, cullMode: "none" })],
    ],
    "✅ Blended glass": [[[0, 0, 0], blendedGlass([1, 1, 1, 0.5])]],
    // Opaque glass writes depth, so its order can't show: only blending can.
    "✅ Blended glass overlap": [
      [[0.3, 0, 0.3], blendedGlass([1, 0.8, 0, 0.6])],
      [[-0.3, 0, -0.3], blendedGlass([0, 0.8, 1, 0.6])],
    ],
  },
];

const cellScenarios = scenarioRows.flatMap((row) => {
  const entries = Object.entries(row);
  return [...entries, ...Array.from({ length: nW - entries.length })];
});

// Meshes
const sphereGeometry = sphere({ radius: 0.4, nx: 32, ny: 32 });
const backdropGeometry = cube({ sx: 3, sy: 3, sz: 0.01 });
let controlledCamera;

for (let i = 0; i < nW * nH; i++) {
  const layer = `cell${i}`;
  const cameraEntity = createEntity({
    layer,
    transform: components.transform(
      controlledCamera
        ? { parent: controlledCamera.transform }
        : { position: [0, 0, 2.5] },
    ),
    camera: components.camera(),
    ...(controlledCamera
      ? {}
      : {
          controls: components.controls.orbit({
            pointer: { interactiveArea: [0, 0, 1, 1] },
          }),
        }),
  });
  world.add(cameraEntity);
  controlledCamera ??= cameraEntity;

  const scenario = cellScenarios[i]?.[1];
  if (!scenario) continue;

  world.add(
    createEntity({
      layer,
      transform: components.transform({ position: [0, 0, -1.2] }),
      geometry: components.geometry(backdropGeometry),
      material: components.material({
        metallic: 0,
        roughness: 1,
        baseColorTexture: stepsColorTexture,
      }),
    }),
  );

  for (const [position, material] of scenario) {
    world.add(
      createEntity({
        layer,
        transform: components.transform({ position }),
        geometry: components.geometry(sphereGeometry),
        material: components.material(material),
      }),
    );
  }
}

const cameraEntities = world.entities.filter((entity) => entity.camera);

// Sky
const directionalLightEntity = createEntity({
  transform: components.transform({
    position: [-2, 2, 2],
    rotation: quat.fromDirection(quat.create(), vec3.normalize([-2, -2, -1])),
  }),
  directionalLight: components.directionalLight({
    color: [1, 1, 1, 2],
    intensity: 100_000, // lx, a clear midday sun
  }),
});
world.add(directionalLightEntity);

const skyEntity = createEntity({
  skybox: components.skybox({
    envMap: await loadHdr(ctx, getURL("assets/envmaps/garage/garage.hdr")),
  }),
  reflectionProbe: components.reflectionProbe(),
});
world.add(skyEntity);

// Events
let debugOnce = false;

addDisplayColumn(gui, ctx, renderEngine);
gui.addColumn("", 300);
const headers = cellScenarios.map(
  (scenario) => scenario && gui.addHeader(scenario[0]),
);

const viewportToCanvasPosition = (viewport) => [
  viewport[0] / pixelRatio,
  viewport[1] / pixelRatio,
];

const onResize = () => {
  const width = innerWidth;
  const height = innerHeight;
  gpu.resize(ctx, width, height, pixelRatio);

  const W = width * pixelRatio;
  const H = height * pixelRatio;

  const cells = gridCells(W, H, nW, nH, 0);

  cells.forEach((cell, i) => {
    const labelPosition = [10, 10];
    vec2.add(labelPosition, viewportToCanvasPosition(cell));
    headers[i]?.setPosition(...labelPosition);
  });

  world.entities
    .filter((entity) => entity.camera)
    .forEach((cameraEntity, i) => {
      cameraEntity.camera.viewport = cells[i];
    });
};

addEventListener("resize", onResize);
onResize();

addEventListener("keydown", ({ key }) => {
  if (key === "d") debugOnce = true;
});

gpu.frame(ctx, () => {
  renderEngine.update(world.entities);
  // Orthographic orbit zooms the camera, which children don't inherit.
  for (const { camera } of cameraEntities) {
    camera.zoom = controlledCamera.camera.zoom;
  }
  renderEngine.render(world.entities, cameraEntities);

  gpu.debug(ctx, debugOnce);
  debugOnce = false;

  gui.draw();

  dispatchEvent(new CustomEvent("screenshot"));
});
