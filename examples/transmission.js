import {
  renderEngine as createRenderEngine,
  world as createWorld,
  entity as createEntity,
  components,
} from "pex-renderer";

import * as gpu from "pex-gpu";
import { loadHdr } from "pex-loaders";
import { quat } from "pex-math";
import createGUI from "pex-gui";
import random from "pex-random";

import { cube, torus, sphere, roundedCube } from "primitive-geometry";

import { getURL } from "./utils.js";

import { getRenderPassGraphViz } from "./graph-viz.js";

random.seed(2);

const State = {
  autoRotate: true,
  msaa: true,
  specularAntiAliasingVariance: 0.15,
  specularAntiAliasingThreshold: 0.2,
};

const pixelRatio = devicePixelRatio;
const ctx = await gpu.createContext({
  pixelRatio,
  optionalFeatures: ["timestamp-query"],
});
const renderEngine = createRenderEngine({ ctx, debug: true });
const world = createWorld();

const renderPassGraphViz = getRenderPassGraphViz();
renderPassGraphViz.init(ctx, renderEngine.frameGraph);

// Entities
const cameraEntity = createEntity({
  transform: components.transform({ position: [3, 1.5, 3] }),
  camera: components.camera(),
  controls: components.controls.orbit(),
  // postProcessing: State.msaa
  //   ? components.postProcessing({
  //       msaa: components.postProcessing.msaa(),
  //     })
  //   : null,
});
world.add(cameraEntity);

// - unlit
const floorEntity = createEntity({
  transform: components.transform({ position: [0, -0.8, 0] }),
  geometry: components.geometry(cube({ sx: 10, sy: 0.01, sz: 10 })),
  material: components.material({
    // unlit: true,
    baseColor: [1, 1, 0, 1],
    metallic: 0,
    roughness: 1,
    receiveShadows: true,
    castShadows: true,
  }),
});
world.add(floorEntity);

// - opaque
const torusEntity = createEntity({
  transform: components.transform(),
  geometry: components.geometry(torus({ radius: 0.8, minorRadius: 0.1 })),
  material: components.material({
    baseColor: [1.9, 0.5, 0.29, 1],
    metallic: 0,
    roughness: 0.05,
    receiveShadows: true,
    castShadows: true,
  }),
});
world.add(torusEntity);

const sphereEntity = createEntity({
  transform: components.transform(),
  geometry: components.geometry(sphere()),
  material: components.material({
    baseColor: [1, 1, 1, 1],
    metallic: 0,
    roughness: 0.1,
    receiveShadows: true,
    castShadows: true,
  }),
});
world.add(sphereEntity);

const g = {
  positions: [],
  scales: [],
  colors: [],
};
const reveal = 0.2;

const colorPalette = [];
for (let i = 0; i < 6; i++) {
  colorPalette.push([
    random.float(1.4),
    random.float(1.4),
    random.float(1.4),
    1,
  ]);
}

for (let x = -1.75; x <= 2; x += 0.5) {
  for (let z = -1.75; z <= 2; z += 0.5) {
    for (let y = -0.75; y <= 1; y += 0.5) {
      if (x < 0.25 || y < 0.25 || z < 0.25) {
        let dx = 0;
        let dy = 0;
        let dz = 0;
        if (x < -0.25) dx -= 3 * reveal;
        if (y < -0.25) dy -= 3 * reveal;
        if (z < -0.25) dz -= 3 * reveal;
        if (x > 0.25) dx += 2 * reveal;
        if (y > 0.25) dy += 2 * reveal;
        if (z > 0.25) dz += 2 * reveal;
        if (random.chance(0.5)) continue;

        g.positions.push([x + dx, y + dy, z + dz]);
        g.scales.push([0.5, 0.5, 0.5]);
        // if (random.chance(0.5)) {
        g.colors.push(random.element(colorPalette));
        // } else {
        // g.colors.push([0.1, 0.1, 0.1, 1]);
        // }
      }
    }
  }
}

const g1 = {
  positions: [],
  scales: [],
  colors: [],
};

const g2 = {
  positions: [],
  scales: [],
  colors: [],
};

g.positions.forEach((p, i) => {
  if (random.chance(0.2)) {
    g1.positions.push(p);
    g1.scales.push(g.scales[i]);
    g1.colors.push(g.colors[i]);
  } else {
    g2.positions.push(p);
    g2.scales.push(g.scales[i]);
    g2.colors.push(g.colors[i]);
  }
});

// - transparent
const transparentCubesEntity = createEntity({
  transform: components.transform({ scale: new Array(3).fill(0.5) }),
  geometry: components.geometry({
    ...roundedCube({ sx: 1, sy: 1, sz: 1, radius: 0.005 }),
    offsets: g1.positions,
    scales: g1.scales,
    colors: g1.colors,
    instanceCount: g1.positions.length,
  }),
  material: components.material({
    baseColor: [1, 1, 1, 0.5],
    metallic: 0,
    roughness: 0.15,
    receiveShadows: true,
    castShadows: true,
    blend: "normal",
  }),
});
world.add(transparentCubesEntity);

// - transmission
const transmittedCubesEntity = createEntity({
  transform: components.transform({ scale: new Array(3).fill(0.5) }),
  geometry: components.geometry({
    ...roundedCube({ sx: 0.99, radius: 0.05 }),
    offsets: g2.positions,
    scales: g2.scales,
    instanceCount: g2.positions.length,
  }),
  material: components.material({
    baseColor: [1, 1, 1, 1],
    metallic: 0,
    roughness: 0.5,
    transmission: 1,
    receiveShadows: false,
    thickness: 0.9,
    attenuationDistance: 0.15,
    attenuationColor: [0.96, 0.82, 0.28],
    dispersion: 10,
    ior: 1.5,
    specular: 0.1,
    specularColor: [0, 0, 1],
    cullMode: "none",
  }),
});
world.add(transmittedCubesEntity);

const skyEntity = createEntity({
  skybox: components.skybox({
    // backgroundBlur: false,
    envMap: await loadHdr(ctx, getURL("assets/envmaps/garage/garage.hdr")),
  }),
  reflectionProbe: components.reflectionProbe(),
});
world.add(skyEntity);

const directionalLightEntity = createEntity({
  transform: components.transform({
    position: [1, 1, 1],
    rotation: quat.fromPointToPoint(quat.create(), [-2, 2, 0], [0, 0, 0]),
  }),
  directionalLight: components.directionalLight({
    color: [1, 1, 1, 2],
    intensity: 100_000, // lx, a clear midday sun
    castShadows: true,
  }),
});
world.add(directionalLightEntity);

const directionalLightEntity2 = createEntity({
  transform: components.transform({
    position: [1, 1, 1],
    rotation: quat.fromPointToPoint(quat.create(), [2, 2, -2], [0, 0, 0]),
  }),
  directionalLight: components.directionalLight({
    color: [1, 1, 1, 2],
    intensity: 100_000, // lx, a clear midday sun
    castShadows: true,
  }),
});
world.add(directionalLightEntity2);

// GUI
const gui = createGUI(ctx);
const unitOptions = { min: 0, max: 1 };
gui.addColumn("Capture");
gui.addFPSMeeter();
const timingsLabel = gui.addLabel("GPU timings");
gui.addParam("Auto Rotate", State, "autoRotate");
// gui.addParam("MSAA", State, "msaa", null, () => {
//   if (State.msaa) {
//     cameraEntity.postProcessing ||= components.postProcessing();
//     cameraEntity.postProcessing.msaa = components.postProcessing.msaa();
//   } else {
//     delete cameraEntity.postProcessing?.msaa;
//   }
//   if (renderPassGraphViz.isRendered()) renderPassGraphViz.draw();
// });
const dummyTexture2D = gpu.createTexture(ctx, {
  name: "dummyTexture2D",
  width: 4,
  height: 4,
});
const guiCaptureControl = gui.addTexture2D("Capture", null);
gui.addButton("Toggle Render Pass Graph", () => {
  renderPassGraphViz.toggle();
});
gui.addRadioList(
  "Debug",
  renderEngine.renderers.find(
    (renderer) => renderer.type == "standard-renderer",
  ),
  "debugRender",
  [
    "",

    "data.texCoord0",
    "data.texCoord1",
    "data.normalView",
    "data.tangentView",
    "data.normalWorld",
    "data.NdotV",

    "data.transmission",
    "data.opacity",
    "data.roughness",
    "data.metallic",
    "data.linearRoughness",
    "data.f0",
    "data.reflectionWorld",
    "data.directColor",
    "data.diffuseColor",
    "data.indirectDiffuse",
    "data.indirectSpecular",

    "data.transmitted",
    "data.thickness",
    "data.attenuationColor",
    "data.attenuationDistance",
    "data.dispersion",
    "data.f90",
    "data.ior",

    "vNormalView",
    "vNormalWorld",
  ].map((value) => ({ name: value || "No debug", value })),
);
// renderEngine.renderers.find(
//   (renderer) => renderer.type == "standard-renderer",
// ).debugRender = "data.transmitted";

gui.addColumn("Opaque");
const updateSpecularAntiAliasing = () => {
  for (const { material } of [torusEntity, sphereEntity]) {
    material.specularAntiAliasingVariance = State.specularAntiAliasingVariance;
    material.specularAntiAliasingThreshold =
      State.specularAntiAliasingThreshold;
  }
};
gui.addLabel("Specular Anti-Aliasing");
gui.addParam(
  "Variance",
  State,
  "specularAntiAliasingVariance",
  unitOptions,
  updateSpecularAntiAliasing,
);
gui.addParam(
  "Threshold",
  State,
  "specularAntiAliasingThreshold",
  unitOptions,
  updateSpecularAntiAliasing,
);
gui.addParam("Torus Roughness", torusEntity.material, "roughness", unitOptions);

gui.addColumn("Transparent");
gui.addParam(
  "Base color",
  transparentCubesEntity.material,
  "baseColor",
  unitOptions,
);

gui.addColumn("Transmission");
gui.addParam(
  "Base color",
  transmittedCubesEntity.material,
  "baseColor",
  unitOptions,
);
gui.addParam(
  "Roughness",
  transmittedCubesEntity.material,
  "roughness",
  unitOptions,
);
gui.addParam("IOR", transmittedCubesEntity.material, "ior", {
  min: 1,
  max: 2.42,
});
gui.addParam(
  "Transmission",
  transmittedCubesEntity.material,
  "transmission",
  unitOptions,
);
gui.addLabel("Volume");
gui.addParam(
  "Thickness",
  transmittedCubesEntity.material,
  "thickness",
  unitOptions,
);
gui.addParam(
  "Attenuation Distance",
  transmittedCubesEntity.material,
  "attenuationDistance",
  { min: 0, max: 10 },
);
gui.addParam(
  "Attenuation Color",
  transmittedCubesEntity.material,
  "attenuationColor",
);
gui.addLabel("Dispersion");
gui.addParam(
  "Dispersion Strength",
  transmittedCubesEntity.material,
  "dispersion",
  { min: 0, max: 10 },
);
gui.addLabel("Specular");
gui.addParam(
  "Specular Strength",
  transmittedCubesEntity.material,
  "specular",
  unitOptions,
);
gui.addParam(
  "Specular Color",
  transmittedCubesEntity.material,
  "specularColor",
);

// Events
let debugOnce = false;

const TIMINGS_SHOWN = 8;
const formatTimings = ({ gpuTime, passes, quantized }) => {
  const measured = passes.filter(({ ms }) => ms !== null);
  const slowest = measured
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, TIMINGS_SHOWN)
    .map(({ label, ms }) => `${ms.toFixed(2)}ms ${label}`);
  const unmeasured = passes.filter(({ timed, ms }) => timed && ms === null);
  const untimed = passes.length - measured.length - unmeasured.length;
  return [
    `GPU ${gpuTime?.toFixed(2) ?? "-"}ms${quantized ? " (quantized)" : ""}`,
    ...slowest,
    ...unmeasured.map(({ label }) => `unmeasured ${label}`),
    ...(untimed ? [`${untimed} untimed`] : []),
  ].join("\n");
};

window.addEventListener("resize", () => {
  const width = window.innerWidth;
  const height = window.innerHeight;
  ctx.set({ pixelRatio, width, height });
});

window.addEventListener("keydown", ({ key }) => {
  if (key === "g") gui.enabled = !gui.enabled;
  if (key === "d") debugOnce = true;
});

// Exported, or the graph recycles it once its last pass has read it.
let captureHandle;
renderEngine.frameGraph.on("transmission", ({ textures }) => {
  captureHandle = textures.get("color");
  if (captureHandle) renderEngine.frameGraph.exportTexture(captureHandle);
});

gpu.frame(ctx, () => {
  if (State.autoRotate) {
    quat.fromAxisAngle(
      torusEntity.transform.rotation,
      [0, 1, 0],
      performance.now() * 0.001,
    );
    torusEntity.transform.dirty = true;
  }

  renderEngine.update(world.entities);
  renderEngine.render(world.entities, cameraEntity);

  guiCaptureControl.texture =
    (captureHandle && renderEngine.frameGraph.resolve(captureHandle)) ||
    dummyTexture2D;

  gpu.debug(ctx, {
    log: debugOnce && "resources",
    groups: debugOnce,
    timing: true,
  });
  debugOnce = false;

  // debugStats lists every live resource: refresh every 30 frames, not each one.
  if (renderEngine.frameIndex % 30 === 0) {
    const { timings } = gpu.debugStats(ctx);
    if (timings) timingsLabel.setTitle(formatTimings(timings));
  }

  gui.draw();

  window.dispatchEvent(new CustomEvent("screenshot"));
});
