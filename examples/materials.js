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

import { sphere } from "primitive-geometry";
import gridCells from "grid-cells";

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

const nW = 5;
const nH = 3;

const YELLOW = [1, 0.8, 0, 1];
const BLACK = [0, 0, 0, 1];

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
const materials = {
  // Factors, opaque to transmissive
  Default: {},
  Unlit: {
    unlit: true,
    baseColor: YELLOW,
  },
  "Base Color": {
    roughness: 0.5,
    metallic: 0,
    baseColor: YELLOW,
  },
  Transparent: {
    roughness: 0.5,
    metallic: 0,
    baseColor: [...YELLOW.slice(0, 3), 0.5],
    blend: "normal",
  },
  Transmission: {
    roughness: 0.25,
    metallic: 0,
    baseColor: [1, 1, 1, 1],
    transmission: 0.9,
    thickness: 0.9,
    attenuationDistance: 0.15,
    attenuationColor: YELLOW.slice(0, 3),
    dispersion: 10,
  },
  // Texture slots, in glTF order
  "Unlit Base Color Texture": {
    unlit: true,
    baseColorTexture: stepsColorTexture,
  },
  "Base Color Texture": {
    metallic: 0,
    roughness: 1,
    baseColorTexture: stepsColorTexture,
  },
  // The factor scales the map
  "Metallic Texture": {
    baseColor: YELLOW,
    roughness: 0.25,
    metallic: 1,
    metallicTexture: stepsTexture,
  },
  "Roughness Texture": {
    baseColor: YELLOW,
    metallic: 1,
    roughness: 1,
    roughnessTexture: stepsTexture,
  },
  "Emissive Texture": {
    baseColor: BLACK,
    emissive: YELLOW,
    emissiveTexture: stepsColorTexture,
    emissiveStrength: 1,
  },
  "Alpha Texture": {
    roughness: 0.5,
    metallic: 0,
    baseColor: YELLOW,
    alphaCutoff: 0.5,
    cullMode: "none",
    baseColorTexture: stepsColorTexture,
    alphaTexture: stepsTexture,
  },
  // Extensions
  Clearcoat: {
    metallic: 0,
    roughness: 1,
    baseColor: BLACK,
    clearcoat: 1,
    clearcoatTexture: stepsTexture,
    clearcoatRoughness: 0.05,
  },
  Sheen: {
    baseColor: BLACK,
    sheenColor: YELLOW,
    sheenColorTexture: stepsColorTexture,
    sheenRoughness: 1,
  },
  Specular: {
    baseColor: BLACK,
    roughness: 0.15,
    specular: 1,
    specularColorTexture: stepsColorTexture,
  },
  // Geometry
  Displacement: {
    baseColor: YELLOW,
    baseColorTexture: stepsColorTexture,
    displacementTexture: stepsTexture,
    displacementScale: 0.1,
    castShadows: true,
    receiveShadows: true,
  },
  // // Specular-glossiness workflow (alternative to metallic-roughness)
  // "Specular Glossiness": {
  //   sgDiffuse: YELLOW,
  //   sgSpecular: [0.5, 0.5, 0.5],
  //   sgGlossiness: 0.8,
  // },
};

const materialValues = Object.values(materials);

// Meshes
const sphereGeometry = sphere({ nx: 32, ny: 32 });
// Displacement moves vertices, so detail is bounded by their spacing.
const denseSphereGeometry = sphere({ nx: 512, ny: 256 });
let controlledCamera;

for (let i = 0; i < nW * nH; i++) {
  const material = materialValues[i];

  const layer = `cell${i}`;
  const cameraEntity = createEntity({
    layer,
    transform: components.transform(
      controlledCamera
        ? { parent: controlledCamera.transform }
        : { position: [0, 0, 2] },
    ),
    camera: components.camera(),
    postProcessing: components.postProcessing(
      material?.emissive ? { bloom: components.postProcessing.bloom() } : {},
    ),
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

  if (!material) continue;

  const materialEntity = createEntity({
    layer,
    transform: components.transform(),
    geometry: components.geometry(
      material.displacementTexture ? denseSphereGeometry : sphereGeometry,
    ),
    material: components.material(material),
  });
  world.add(materialEntity);
}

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

addDisplayColumn(
  gui,
  ctx,
  renderEngine,
  world.entities.flatMap(({ postProcessing }) => postProcessing ?? []),
);
const headers = Object.keys(materials).map((headerTitle) =>
  gui.addHeader(headerTitle),
);

const viewportToCanvasPosition = (viewport) => [
  viewport[0] / pixelRatio,
  viewport[1] / pixelRatio,
];

const onResize = () => {
  const width = window.innerWidth;
  const height = window.innerHeight;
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

window.addEventListener("resize", onResize);
onResize();

window.addEventListener("keydown", ({ key }) => {
  // if (key === "g") gui.enabled = !gui.enabled;
  if (key === "d") debugOnce = true;
});

gpu.frame(ctx, () => {
  renderEngine.update(world.entities);
  renderEngine.render(
    world.entities,
    world.entities.filter((entity) => entity.camera),
  );

  gpu.debug(ctx, debugOnce);
  debugOnce = false;

  gui.draw();

  window.dispatchEvent(new CustomEvent("screenshot"));
});
