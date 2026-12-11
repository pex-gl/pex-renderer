// Drives the real effects through the real post-processing driver and the real
// frame graph, against a stubbed pool, so no GPU is involved.
//
// These are the parts whose bugs are invisible in a screenshot: a bloom level
// accumulating into the wrong target, a loadOp that clears the level below
// instead of adding to it, a filter stepping in the wrong grid, an effect
// silently dropping out of the chain. Everything visual stays in examples/.
//
// Shader compilation is covered by test/validate-pipeline-wgsl.js; what is
// checked here instead is that the uniform block every post-processing shader
// binds agrees with what the driver writes into it — pex-gpu's packStruct
// throws on an unknown member but silently skips a missing one, so a member no
// writer supplies reads as zero rather than failing.

// Usage flag namespaces are the only WebGPU globals the compile path touches.
Object.assign(globalThis, {
  GPUTextureUsage: {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
    TRANSIENT_ATTACHMENT: 32,
  },
  GPUBufferUsage: {
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256,
    QUERY_RESOLVE: 512,
  },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
});

// Imported from the build output, like test/frame-graph.js: the modules import
// each other with runtime ".js" specifiers, which Node's type stripping does
// not remap to the ".ts" sources. Run `npm run build` first.
const { FrameGraph } = await import("../lib/frame-graph/index.js");
const { RenderTextures } =
  await import("../lib/systems/render-pipeline/render-textures.js");
const postProcessingMethods = (
  await import("../lib/systems/render-pipeline/post-processing.js")
).default;
const renderViewPassMethods = (
  await import("../lib/systems/render-pipeline/render-view-passes.js")
).default;
const { DEFAULT_DISPLAY, resolveDisplayOutput } =
  await import("../lib/systems/render-pipeline/display.js");
const { postProcessing: shaders } = await import("../lib/shaders/index.js");
const createPostProcessing = (
  await import("../lib/components/post-processing.js")
).default;

// smaa is deliberately absent: its area/search lookups load through an Image,
// which needs a browser, so it would only ever sit the frame out here.
const EFFECT_NAMES = [
  "ssao",
  "taa",
  "motionBlur",
  "dof",
  "bloom",
  "lensFlare",
  "combine",
  "final",
];
const EFFECTS = {};
for (const name of EFFECT_NAMES) {
  // Effects are named in camelCase and filed in kebab-case, which the registry
  // bridges with an explicit specifier per entry.
  const file = name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  EFFECTS[name] = (
    await import(`../lib/systems/render-pipeline/post-processing/${file}.js`)
  ).default;
}

// A centred perspective, so the principal point the lens flare mirrors through
// lands in the middle of the frame. Only the third column carries it.
const CENTRED_PROJECTION = new Float32Array(16);
CENTRED_PROJECTION[11] = -1;

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  ok" : "FAIL"}  ${label}`);
  if (!ok) {
    console.log(`        expected ${JSON.stringify(expected)}`);
    console.log(`        actual   ${JSON.stringify(actual)}`);
  }
};

/** Pool stub: hands out identity-tagged objects and recycles by descriptor. */
function createStubPool() {
  const free = new Map();
  let nextId = 1;
  return {
    acquireTexture(descriptor, usage) {
      const key = `${descriptor.format}|${descriptor.width}x${descriptor.height}|u${usage}`;
      return free.get(key)?.pop() ?? { id: nextId++, key, ...descriptor };
    },
    // Keyed by name and reallocating on a shape or usage change, like the real
    // pool. Both halves matter: handing back a fresh texture per call would
    // hide a ping-pong reading the target it just wrote, and ignoring usage
    // would hide the opposite — a resource reallocated, and so cleared, because
    // one frame writes it and the next only reads it.
    persistent: new Map(),
    acquirePersistentTexture(name, descriptor, usage) {
      const existing = this.persistent.get(name);
      const combined = (existing?.usage ?? 0) | usage;
      const key = `${descriptor.format}|${descriptor.width}x${descriptor.height}|u${combined}`;
      if (existing?.key === key) return existing.texture;
      const texture = { id: nextId++, name };
      this.persistent.set(name, { texture, key, usage: combined });
      return texture;
    },
    releaseTexture(texture) {
      if (!free.has(texture.key)) free.set(texture.key, []);
      free.get(texture.key).push(texture);
    },
    acquireBuffer: () => ({ id: nextId++ }),
    endFrame() {},
    stats: () => ({}),
    dispose() {},
  };
}

// Enough of a context for the effects that build their own fixed textures
// (ssao's noise) and for the fullscreen triangle: they key WeakMaps on it and
// call pex-gpu's createTexture and createBuffer, which only need a device that
// can hand one back.
const ctx = {
  device: {
    createTexture: (descriptor) => ({
      ...descriptor,
      createView: () => ({}),
      destroy() {},
    }),
    createBuffer: (descriptor) => ({
      ...descriptor,
      getMappedRange: () => new ArrayBuffer(descriptor.size),
      unmap() {},
      destroy() {},
    }),
    queue: { writeTexture() {}, submit() {}, writeBuffer() {} },
  },
};

/**
 * One frame of post-processing at `viewport`, run through the pipeline's stage
 * sequence so each effect lands where it asked to.
 */
function declareFrame(
  viewport,
  postProcessing,
  load,
  {
    msaa = 0,
    resolveDepth = false,
    frameIndex = 0,
    pool,
    cameraEntity: reuse,
    omit,
    displayOutput = {
      format: "rgba8unorm-srgb",
      gamut: "srgb",
      headroom: 1,
    },
    sceneRequested = false,
  } = {},
) {
  const graph = new FrameGraph(undefined);
  // Shared across calls when the caller is driving consecutive frames: the
  // history only means anything if the same pool hands it back.
  graph.pool = pool ?? createStubPool();

  const system = {
    ...renderViewPassMethods({ ctx, frameGraph: graph }),
    ...postProcessingMethods({ ctx, frameGraph: graph }),
    time: 0,
    frameIndex,
    samplers: {
      linear: { id: "l" },
      nearest: { id: "n" },
      linearRepeat: { id: "r" },
    },
  };
  for (const name of load)
    system.postProcessingEffects.set(name, EFFECTS[name]);

  // Reused across frames where the test drives consecutive ones: the effect
  // keys its history bookkeeping on the camera entity.
  const cameraEntity = reuse ?? {
    id: "cam",
    camera: {
      near: 0.1,
      far: 100,
      fov: 1,
      fStop: 2.8,
      focalLength: 50,
      sensorSize: [36, 24],
      viewMatrix: new Float32Array(16),
      projectionMatrix: CENTRED_PROJECTION,
      // Written by the camera system.
      _sensorHeight: 24,
      _focalLength: 50,
      _inverseProjectionMatrix: new Float32Array(16),
      // Written by the engine only while temporal antialiasing is on.
      _jitter: [0, 0],
      _viewProjectionMatrix: new Float32Array(16),
      _previousViewProjectionMatrix: new Float32Array(16),
      _inverseViewProjectionMatrix: new Float32Array(16),
    },
  };
  cameraEntity.postProcessing = postProcessing;
  const renderView = {
    camera: cameraEntity.camera,
    cameraEntity,
    viewport: [0, 0, ...viewport],
  };

  let textures;
  graph.setup(() => {
    textures = new RenderTextures(graph, renderView);
    const target = (label, format = "rgba16float") =>
      graph.createTexture({
        label,
        width: viewport[0],
        height: viewport[1],
        format,
      });

    textures.set("color", target("color"));
    textures.set("normal", target("normal"));
    textures.set("emissive", target("emissive"));
    if (omit !== "velocity") {
      textures.set("velocity", target("velocity", "rg16float"));
    }
    textures.set("responsive", target("responsive", "r8unorm"));

    // WebGPU has no depth resolve, so under MSAA the scene's depth buffer is
    // multisampled and unbindable until the pipeline resolves it.
    if (omit !== "depth")
      textures.set(
        "depth",
        graph.createTexture({
          label: "depth",
          width: viewport[0],
          height: viewport[1],
          format: "depth32float",
          ...(msaa && { sampleCount: msaa }),
        }),
      );
    if (resolveDepth)
      textures.set("depth", target("depthResolve", "depth32float"));

    const context = {
      ctx,
      frameGraph: graph,
      time: system.time,
      frameIndex,
      samplers: system.samplers,
      renderView,
      textures,
      displayOutput,
      sceneRequested,
      addRenderPass: (options) =>
        system.addRenderPass({ renderView, textures }, options),
      addComputePass: (options) =>
        system.addComputePass({ renderView, textures }, options),
    };
    const byStage = system.postProcessingEffectsByStage.call(
      system,
      cameraEntity,
    );
    for (const stage of ["prePass", "opaque", "postProcessing", "blit"]) {
      system.renderPostProcessing.call(
        system,
        stage,
        context,
        byStage.get(stage),
      );
      byStage.delete(stage);
    }

    // Stands in for the blit and for combine reading the pyramid; without a
    // reader outside the graph the whole chain would correctly be culled.
    graph.exportTexture(textures.require("color"));
    const glare = textures.get("bloom.threshold");
    if (glare) graph.exportTexture(glare);
    const flare = textures.get("lensFlare.main");
    if (flare) graph.exportTexture(flare);
    // Ambient occlusion's reader is the opaque mesh pass, which declares it
    // through the standard renderer's inputs() — no mesh passes here, so the
    // export stands in for that instead.
    const occlusion = textures.get("ssao.main");
    if (occlusion) graph.exportTexture(occlusion);
  });

  const plan = graph.compile();
  const names = plan.passes.flatMap((pass) =>
    pass.subPasses.map((sub) =>
      sub.name.replace(/^postProcessing\.|\.cam$/g, ""),
    ),
  );
  const resourceOf = (pass) =>
    plan.resources.find(
      (r) => r.name === pass.colorAttachments[0]?.handle.name,
    );

  return { plan, textures, names, resourceOf, pool: graph.pool, cameraEntity };
}

const bloomComponent = (extra) => ({
  quality: 1,
  colorFunction: "luma",
  threshold: 1,
  source: false,
  radius: 1,
  intensity: 0.1,
  ...extra,
});

// ─── Bloom pyramid depth follows the viewport ────────────────────────────────
{
  const levelsAt = (viewport, extra) => {
    const { names } = declareFrame(
      viewport,
      { exposure: 1, bloom: bloomComponent(extra) },
      ["bloom"],
    );
    return names.filter((name) => name.includes("downsample")).length;
  };

  console.log("Bloom level count derived from the viewport");
  check("720p", levelsAt([1280, 720]), 5);
  check("1080p", levelsAt([1920, 1080]), 6);
  check("4K", levelsAt([3840, 2160]), 7);
  check("small (320x200)", levelsAt([320, 200]), 3);
  // Never zero, and never a level with nothing left to gather from.
  check("tiny (16x16)", levelsAt([16, 16]), 1);
  check("explicit count is honoured", levelsAt([1920, 1080], { levels: 3 }), 3);
  check(
    "explicit count is still capped",
    levelsAt([320, 200], { levels: 9 }),
    3,
  );
}

// ─── The progressive upsample chain ──────────────────────────────────────────
{
  const { plan, names, resourceOf } = declareFrame(
    [1920, 1080],
    { exposure: 1, bloom: bloomComponent() },
    ["bloom"],
  );

  console.log("\nBloom declares threshold, then down, then back up");
  check("pass order", names, [
    "bloom.threshold",
    ...Array.from({ length: 6 }, (_, i) => `bloom.downsample[${i}]`),
    ...Array.from({ length: 6 }, (_, i) => `bloom.upsample[${5 - i}]`),
  ]);

  const upsamples = plan.passes.filter((pass) =>
    pass.subPasses.some((sub) => sub.name.includes("upsample")),
  );

  // Each level is added into the level above it at that level's size — not all
  // of them into the full-resolution target, which costs one full-screen draw
  // per level and asks a nine-tap tent to bridge a gap of 2^n texels.
  console.log("\nEach level accumulates into the one above it");
  check(
    "targets climb the pyramid",
    upsamples.map((pass) => resourceOf(pass)?.name),
    [
      "bloom.downsample[4].cam",
      "bloom.downsample[3].cam",
      "bloom.downsample[2].cam",
      "bloom.downsample[1].cam",
      "bloom.downsample[0].cam",
      "bloom.threshold.cam",
    ],
  );
  // A clear here would discard the level being accumulated onto.
  check(
    "loadOp is load, not clear",
    [...new Set(upsamples.map((pass) => pass.colorAttachments[0]?.loadOp))],
    ["load"],
  );

  console.log("\nGraph invariants");
  check("nothing culled", plan.culledPasses, []);
  check(
    "no pass reads and writes one resource",
    plan.passes
      .filter((pass) => pass.reads.some((read) => pass.writes.includes(read)))
      .map((pass) => pass.name),
    [],
  );
  // Merging two would make them one render pass sharing one attachment, which
  // is only correct because they do not; if that ever changes, additive
  // accumulation across the pair needs rechecking.
  check(
    "no two upsamples merged",
    plan.passes.filter((pass) => pass.subPasses.length > 1).map((p) => p.name),
    [],
  );

  const base = 1920 * 1080;
  const fill = plan.passes.reduce((total, pass) => {
    const resource = resourceOf(pass);
    return (
      total +
      (resource ? resource.descriptor.width * resource.descriptor.height : 0)
    );
  }, 0);
  console.log(
    `\nBloom fill: ${(fill / base).toFixed(2)}x one full-screen draw`,
  );
  // A full-resolution draw per level lands around 9x; the progressive chain is
  // one full-resolution draw plus a geometric series.
  check("under 3x", fill / base < 3, true);
}

// ─── The whole chain together ────────────────────────────────────────────────
// What exercises the register hand-off: ssao publishes what combine reads,
// bloom what combine adds, and each chaining pass republishes "color".
{
  const { plan, names } = declareFrame(
    [1920, 1080],
    {
      exposure: 1,
      toneMap: "aces",
      opacity: 0.5,
      fxaa: { quality: 2, subPixelQuality: 0.75 },
      ssao: {
        type: "gtao",
        mix: 1,
        radius: 0.5,
        brightness: 0,
        contrast: 1,
        slices: 3,
        samples: 3,
        bentNormals: true,
        radiusMultiplier: 1.457,
        falloffRange: 0.615,
        sampleDistributionPower: 2,
        thinOccluderCompensation: 0,
        finalValuePower: 2.2,
        depthMipSamplingOffset: 3.3,
        denoisePasses: 2,
        denoiseBlurBeta: 1.2,
      },
      dof: {
        type: "gustafsson",
        samples: 4,
        focusDistance: 5,
        focusScale: 1,
        screenPoint: [0.5, 0.5],
        chromaticAberration: 0,
        luminanceThreshold: 1,
        luminanceGain: 1,
        shape: "circle",
      },
      bloom: bloomComponent(),
    },
    EFFECT_NAMES,
  );

  console.log("\nFull chain");
  check(
    "every enabled effect declared",
    [...new Set(names.map((name) => name.split(".")[0]))],
    ["ssao", "dof", "bloom", "combine", "final"],
  );
  // Occlusion is a lighting input, so it is complete before anything is shaded
  // — which is the whole chain, DoF included.
  check(
    "ssao finishes before the image chain starts",
    names.lastIndexOf("ssao.denoise[1]") < names.indexOf("dof.main"),
    true,
  );
  check(
    "combine composites after the pyramid",
    names.indexOf("combine.main") > names.lastIndexOf("bloom.upsample[0]"),
    true,
  );
  check("final ends the chain", names.at(-1), "final.main");
  check("nothing culled", plan.culledPasses, []);
}

// ─── What the frame is produced for ──────────────────────────────────────────
{
  const canvas = (options) => ({
    format: "bgra8unorm",
    colorSpace: "srgb",
    toneMapping: { mode: "standard" },
    ...options,
  });
  const outputOf = (options, display) => {
    const { format, gamut, headroom } = resolveDisplayOutput(canvas(options), {
      ...DEFAULT_DISPLAY,
      ...display,
    });
    return [format, gamut, Number(headroom.toFixed(2))];
  };
  const extended = {
    format: "rgba16float",
    toneMapping: { mode: "extended" },
  };
  const eight = "rgba8unorm-srgb";
  const float = "rgba16float";

  console.log("\nDisplay output");
  check("SDR canvas", outputOf(), [eight, "srgb", 1]);
  check("P3 canvas", outputOf({ colorSpace: "display-p3" }), [
    eight,
    "display-p3",
    1,
  ]);
  check("f16 SDR canvas", outputOf({ format: float }), [float, "srgb", 1]);
  check("HDR canvas", outputOf(extended), [float, "srgb", 4.93]);
  check("16-bit SDR export", outputOf({}, { type: "srgb" }), [
    float,
    "srgb",
    1,
  ]);
  check(
    "PQ export from an SDR canvas",
    outputOf({}, { type: "rec2100-pq", peak: 4000, referenceWhite: 100 }),
    [float, "rec2020", 40],
  );
}

// ─── Combine's outputs ───────────────────────────────────────────────────────
{
  const combineOf = (options) => {
    const { plan, textures } = declareFrame(
      [64, 32],
      { exposure: 0, toneMap: "aces" },
      ["combine"],
      options,
    );
    const { colorAttachments } = plan.passes.find((pass) =>
      pass.subPasses.some((sub) => sub.name.startsWith("combine.main")),
    );
    return {
      textures,
      formats: colorAttachments.map(
        ({ handle }) =>
          plan.resources.find(({ name }) => name === handle.name).descriptor
            .format,
      ),
    };
  };

  console.log("\nCombine outputs");
  const { textures, formats } = combineOf();
  check("one attachment", formats, ["rgba8unorm-srgb"]);
  check("no scene image", textures.get("scene"), undefined);
  check("display-referred", textures.displayReferred, true);

  const requested = combineOf({ sceneRequested: true });
  check("scene image on request", requested.formats, [
    "rgba8unorm-srgb",
    "rgba16float",
  ]);
  check(
    "published",
    requested.textures.get("scene") === requested.textures.get("combine.scene"),
    true,
  );
}

// ─── Depth-consuming effects under MSAA ──────────────────────────────────────
// Everything reading depth sits out while the only depth is multisampled, and
// runs once the pipeline republishes a resolved one — which is the whole reason
// the depth resolve pass exists.
{
  const dofComponent = {
    exposure: 1,
    dof: {
      type: "gustafsson",
      samples: 4,
      focusDistance: 5,
      focusScale: 1,
      screenPoint: [0.5, 0.5],
      chromaticAberration: 0,
      luminanceThreshold: 1,
      luminanceGain: 1,
      shape: "circle",
    },
  };

  const declaredWith = (options) =>
    declareFrame(
      [1920, 1080],
      structuredClone(dofComponent),
      ["dof"],
      options,
    ).names.filter((name) => name.startsWith("dof."));

  console.log("\nDepth readers under MSAA");
  // Whether the chain ran at all, not what it is made of — the composite is the
  // pass that publishes, so it is the one that says depth was readable.
  const composited = (options) => declaredWith(options).includes("dof.main");

  check("no MSAA: dof runs", composited({}), true);
  check("MSAA, unresolved: dof sits out", declaredWith({ msaa: 4 }), []);
  check(
    "MSAA, resolved: dof runs again",
    composited({ msaa: 4, resolveDepth: true }),
    true,
  );
}

// ─── Temporal antialiasing accumulates across frames ─────────────────────────
// The history is the one resource that has to outlive the frame, and the one
// whose bugs a screenshot cannot show: a ping-pong that reads the texture it
// just wrote self-feeds into a frozen image, and a history the pool recycles
// comes back holding some other pass's pixels.
{
  const taaPass = (frame) => {
    const pass = frame.plan.passes.find((p) =>
      p.subPasses.some((sub) => sub.name.includes("taa")),
    );
    if (!pass) return null;
    return {
      writes: pass.colorAttachments.map((c) => c.handle.name),
      // reads are indices into plan.resources.
      reads: pass.reads.map((index) => frame.plan.resources[index].name),
    };
  };

  const component = { exposure: 1, taa: {} };

  console.log("\nTemporal antialiasing history");

  const frame0 = declareFrame([320, 200], component, ["taa"]);
  const carry = { pool: frame0.pool, cameraEntity: frame0.cameraEntity };
  const frame1 = declareFrame([320, 200], component, ["taa"], {
    ...carry,
    frameIndex: 1,
  });
  const frame2 = declareFrame([320, 200], component, ["taa"], {
    ...carry,
    frameIndex: 2,
  });

  // Alternating by frame parity, because a pass may not read and write one
  // handle — and the graph enforces that, so a single buffer would throw.
  check(
    "writes alternate by parity",
    [frame0, frame1, frame2].map((f) => taaPass(f).writes),
    [
      ["taa.history0.cam", "taa.emissiveHistory0.cam"],
      ["taa.history1.cam", "taa.emissiveHistory1.cam"],
      ["taa.history0.cam", "taa.emissiveHistory0.cam"],
    ],
  );

  // The half it is not writing. Reading the same one every frame would look
  // right for one frame and then accumulate nothing.
  check(
    "reads the other half",
    [frame0, frame1, frame2].map((f) =>
      taaPass(f).reads.filter((name) => name.startsWith("taa.history")),
    ),
    [["taa.history1.cam"], ["taa.history0.cam"], ["taa.history1.cam"]],
  );

  // Both halves, every frame: the read side has no producing pass, so only a
  // persistent declaration gives it a handle at all — and persistence is what
  // keeps the pool from handing its texture to something else mid-frame.
  check(
    "both halves are persistent",
    frame0.plan.resources.filter((r) => r.persistent).map((r) => r.name),
    [
      "taa.history0.cam",
      "taa.history1.cam",
      "taa.emissiveHistory0.cam",
      "taa.emissiveHistory1.cam",
    ],
  );

  // Publishing the accumulated image as "color" is what splices it into the
  // chain; without it every later effect would read the jittered frame.
  check(
    "publishes the accumulated image",
    frame2.textures.get("color").name,
    "taa.history0.cam",
  );

  // Same rule as every other depth consumer: a multisampled depth buffer is not
  // something a reader can bind, so the effect sits the frame out.
  const msaa = declareFrame([320, 200], component, ["taa"], { msaa: 4 });
  check("sits out while depth is multisampled", msaa.names, []);
  const resolved = declareFrame([320, 200], component, ["taa"], {
    msaa: 4,
    resolveDepth: true,
  });
  check("runs once depth is resolved", resolved.names, ["taa.main"]);

  // The effect's side of the hand-off: what a frame reads is what the frame
  // before it wrote, by texture identity rather than by name. The pool's side —
  // that a persistent texture is not reallocated when its usage changes, which
  // is what a ping-pong does to it every frame — is covered against the real
  // pool in test/frame-graph.js, since the stub here cannot fail that way.
  {
    const physical = (frame, name) =>
      frame.plan.resources.find((r) => r.name === name).physicalId;
    const written = (frame) => {
      const pass = frame.plan.passes.find((p) =>
        p.subPasses.some((sub) => sub.name.includes("taa")),
      );
      return pass.colorAttachments[0].handle.name;
    };

    const pool = createStubPool();
    const frames = [];
    let entity;
    for (let i = 1; i <= 5; i++) {
      const f = declareFrame([64, 64], component, ["taa"], {
        frameIndex: i,
        pool,
        ...(entity && { cameraEntity: entity }),
      });
      entity = f.cameraEntity;
      frames.push(f);
    }

    // What frame n reads is the texture frame n-1 wrote, by identity — not just
    // by name. Allow the first two frames to settle, since usage only reaches
    // its union once each half has been written once.
    const carried = frames.slice(3).map((frame, i) => {
      const previous = frames[i + 2];
      return (
        physical(frame, written(previous)) ===
        physical(previous, written(previous))
      );
    });
    check("history survives between frames", carried, [true, true]);
  }

  // Motion vectors are the whole reason the effect asks for an extra main-pass
  // output; reading them has to become a real edge, or the resolve silently
  // falls back to camera reprojection and everything that moved on its own
  // drags behind it.
  check(
    "asks the main pass for motion vectors",
    EFFECTS.taa.colorAttachments.includes("velocity"),
    true,
  );
  check(
    "reads motion vectors when the main pass produced them",
    taaPass(frame2).reads.includes("velocity"),
    true,
  );

  // The mask is how a surface says its motion vectors do not describe it; the
  // resolve raises the blend factor towards the current frame where it is set.
  // Without the read edge the resolve would keep blending history into exactly
  // the surfaces that asked it not to.
  check(
    "asks the main pass for the responsive mask",
    EFFECTS.taa.colorAttachments.includes("responsive"),
    true,
  );
  check(
    "reads the responsive mask when the main pass produced it",
    taaPass(frame2).reads.includes("responsive"),
    true,
  );

  // Disocclusion rejection reads last frame's depth and records this frame's
  // into the same texture, which only works because the graph orders the write
  // after the read. Reversed, the resolve would compare this frame's depth
  // against itself, match everywhere, and reject nothing — with no error and
  // nothing on screen to say the test had stopped working.
  {
    const withDepth = { exposure: 1, taa: { disocclusionTolerance: 0.02 } };
    const frame = declareFrame([64, 64], withDepth, ["taa"], {
      frameIndex: 4,
    });
    const pass = taaPass(frame);
    const record = frame.plan.passes.find((p) =>
      p.subPasses.some((sub) => sub.name.includes("depthHistory")),
    );

    console.log("\nDisocclusion rejection");

    check(
      "the resolve reads the recorded depth",
      pass.reads.filter((name) => name.includes("depthHistory")),
      ["taa.depthHistory.cam"],
    );
    check(
      "and the recording happens after it",
      frame.names.indexOf("taa.main") < frame.names.indexOf("taa.depthHistory"),
      true,
    );
    check(
      "one texture serves both directions",
      record.colorAttachments.map((c) => c.handle.name),
      ["taa.depthHistory.cam"],
    );
    // It has to outlive the frame like the colour history, and for the same
    // reason: nothing rewrites it before the next frame reads it.
    check(
      "kept between frames",
      frame.plan.resources.find((r) => r.name.includes("depthHistory"))
        .persistent,
      true,
    );

    // Neither the pass nor the texture exists when the test is switched off.
    const without = declareFrame([64, 64], { exposure: 1, taa: {} }, ["taa"], {
      frameIndex: 4,
    });
    check(
      "skipped entirely at zero tolerance",
      [
        without.names.includes("taa.depthHistory"),
        without.plan.resources.some((r) => r.name.includes("depthHistory")),
      ],
      [false, false],
    );
  }

  // Sharpening an image that gets sharpened again next frame compounds without
  // bound, so what the sharpener writes must never reach the accumulator.
  {
    const sharpened = declareFrame(
      [64, 64],
      { exposure: 1, taa: { sharpness: 0.5 } },
      ["taa"],
      { frameIndex: 4 },
    );
    const sharpen = sharpened.plan.passes.find((p) =>
      p.subPasses.some((sub) => sub.name.includes("sharpen")),
    );

    console.log("\nSharpening");

    check(
      "reads the resolved image",
      sharpen.reads.map((i) => sharpened.plan.resources[i].name),
      ["taa.history0.cam"],
    );
    check(
      "writes somewhere other than the history",
      sharpen.colorAttachments.every(
        (c) => !c.handle.name.startsWith("taa.history"),
      ),
      true,
    );
    check(
      "and that is what the chain carries on with",
      sharpened.textures.get("color").name,
      sharpen.colorAttachments[0].handle.name,
    );
  }

  // Ahead of everything that consumes the image, so bloom's pyramid and the
  // tonemap see a stable one rather than a jittered frame.
  const chained = declareFrame(
    [320, 200],
    { exposure: 1, taa: {}, bloom: bloomComponent() },
    ["taa", "bloom", "combine"],
  );
  check(
    "resolves before the image is consumed",
    chained.names.indexOf("taa.main") <
      chained.names.indexOf("bloom.threshold"),
    true,
  );
}

// ─── Motion blur reduces the velocity buffer before gathering ───────────────
// The tile grid is what bounds the filter: it can only smear along a motion
// some tile recorded, and only as far as one tile out. A grid derived from the
// wrong size silently truncates long streaks instead of failing.
{
  const component = { intensity: 1, tileSize: 40, samples: 35 };
  const frame = declareFrame(
    [1280, 720],
    { exposure: 1, motionBlur: component },
    ["motionBlur"],
  );
  const sized = (name) => {
    const pass = frame.plan.passes.find((p) =>
      p.subPasses.some((sub) => sub.name.includes(name)),
    );
    const resource = frame.plan.resources.find(
      (r) => r.name === pass.colorAttachments[0].handle.name,
    );
    return [resource.descriptor.width, resource.descriptor.height];
  };

  console.log("\nMotion blur");

  check("reduces, widens, then gathers", frame.names, [
    "motionBlur.tileMaxX",
    "motionBlur.tileMaxY",
    "motionBlur.neighborMax",
    "motionBlur.main",
  ]);

  // Separable: the first pass keeps full height, the second brings it down.
  check(
    "tile grid follows the viewport",
    [sized("tileMaxX"), sized("tileMaxY")],
    [
      [32, 720],
      [32, 18],
    ],
  );
  check("the neighbourhood keeps that grid", sized("neighborMax"), [32, 18]);

  // Both are structural — nothing to smear along, and nothing to order samples
  // by — so the effect sits the frame out rather than drawing something wrong.
  for (const missing of ["velocity", "depth"]) {
    const partial = declareFrame(
      [320, 200],
      { exposure: 1, motionBlur: component },
      ["motionBlur"],
      { omit: missing },
    );
    check(`sits out without ${missing}`, partial.names, []);
  }

  // A shutter held closed is not a cheap blur, it is no blur.
  const closed = declareFrame(
    [320, 200],
    { exposure: 1, motionBlur: { intensity: 0 } },
    ["motionBlur"],
  );
  check("skipped entirely at zero intensity", closed.names, []);

  // After the resolve: what should be smeared is the accumulated image, not a
  // jittered frame, and blurring before it would feed the accumulator streaks.
  const chained = declareFrame(
    [320, 200],
    { exposure: 1, taa: {}, motionBlur: component },
    ["taa", "motionBlur"],
    { frameIndex: 4 },
  );
  check(
    "smears what the resolve produced",
    chained.names.indexOf("taa.main") <
      chained.names.indexOf("motionBlur.main"),
    true,
  );
}

// ─── Lens flare ──────────────────────────────────────────────────────────────
{
  const lensFlareComponent = (extra) =>
    createPostProcessing.lensFlare({
      intensity: 1,
      threshold: 3,
      softKnee: 0.5,
      source: false,
      clamp: 50,
      blur: 2,
      ghosts: 4,
      ghostIntensity: 1,
      reversedIntensity: 0.5,
      warpedIntensity: 0,
      haloIntensity: 0.4,
      haloRadius: 0.4,
      chromaticAberration: 0.02,
      streakIntensity: 0.5,
      streakLength: 0.5,
      streakDirections: 0,
      ...extra,
    });

  const flareFrame = (postProcessing, load = ["lensFlare"]) =>
    declareFrame(
      [1920, 1080],
      createPostProcessing({ exposure: 1, ...postProcessing }),
      load,
    );

  const flareNames = (names) =>
    names.filter((name) => name.startsWith("lensFlare."));

  {
    const { names, plan, resourceOf } = flareFrame({
      blades: 6,
      lensFlare: lensFlareComponent(),
    });

    console.log("\nLens flare declares bright, then streaks, then composites");
    check("pass order", flareNames(names), [
      "lensFlare.bright",
      "lensFlare.blurDown[0]",
      "lensFlare.blurDown[1]",
      "lensFlare.blurUp[1]",
      "lensFlare.blurUp[0]",
      "lensFlare.streakSeed",
      "lensFlare.streak[0]",
      "lensFlare.streak[1]",
      "lensFlare.streak[2]",
      "lensFlare.streak[3]",
      "lensFlare.main",
    ]);

    const passOf = (name) =>
      plan.passes.find((pass) =>
        pass.subPasses.some((sub) => sub.name.startsWith(`${name}.`)),
      );
    const sizeOf = (name) => {
      const resource = resourceOf(passOf(name));
      return [resource.descriptor.width, resource.descriptor.height];
    };

    // Six blades put opposite edges in parallel, so their spikes coincide: six
    // spikes over three bidirectional axes, one band each.
    check(
      "atlas holds one band per axis",
      sizeOf("lensFlare.streakSeed"),
      [240, 405],
    );
    check(
      "composite is the bright pass' grid",
      sizeOf("lensFlare.main"),
      [480, 270],
    );

    // Ping-pong: a pass may not read and write one handle, so consecutive
    // iterations have to alternate, and the last one is what the composite
    // reads.
    const streakTargets = [
      "lensFlare.streakSeed",
      "lensFlare.streak[0]",
      "lensFlare.streak[1]",
      "lensFlare.streak[2]",
      "lensFlare.streak[3]",
    ].map((name) => resourceOf(passOf(name)).name);
    check(
      "iterations alternate targets",
      streakTargets.map((name, i) => name === streakTargets[i % 2]),
      [true, true, true, true, true],
    );
  }

  // The stride can only grow so far between iterations before the filter's
  // copies of its own support stop abutting and the spike breaks into beads, so
  // a longer streak has to buy another pass rather than a longer stride. The
  // budget bounds it: asking for more than it allows shortens the spike.
  console.log("\nLens flare streak length drives the pass count");
  const streakPassesAt = (options) => {
    const { names } = flareFrame({
      blades: 6,
      lensFlare: lensFlareComponent(options),
    });
    return flareNames(names).filter((name) => name.includes("streak[")).length;
  };
  check("0.02", streakPassesAt({ streakLength: 0.02 }), 1);
  check("0.1", streakPassesAt({ streakLength: 0.1 }), 3);
  check("0.5", streakPassesAt({ streakLength: 0.5 }), 4);
  check("2", streakPassesAt({ streakLength: 2 }), 5);
  check(
    "2, capped at 3",
    streakPassesAt({ streakLength: 2, streakIterations: 3 }),
    3,
  );

  // Down and straight back up, so the ghosts resample a band-limited image at
  // its own resolution rather than magnifying a coarse level. Bloom's filter
  // pair, but without the accumulation: a ghost is one image of the aperture,
  // not a sum of scales.
  console.log("\nLens flare blurs the bright pass before the families read it");
  const blurAt = (blur, viewport = [1920, 1080]) => {
    const { names } = declareFrame(
      viewport,
      createPostProcessing({
        exposure: 1,
        lensFlare: lensFlareComponent({ blur, streakIntensity: 0 }),
      }),
      ["lensFlare"],
    );
    return flareNames(names).filter((name) => name.includes("blur")).length;
  };
  // No blur is no passes: the composite reads the bright pass itself.
  check("0", blurAt(0), 0);
  check("1", blurAt(1), 2);
  check("3", blurAt(3), 6);
  // Halving stops while a level still has neighbours to gather from.
  check("3, but only 64x36 to halve", blurAt(3, [256, 144]), 4);

  {
    // The streak seed reads the sharp bright pass and the composite reads the
    // blurred one: a spike is the diffraction of a peak, and a blurred peak
    // diffracts into a band.
    const { plan } = flareFrame({
      blades: 6,
      lensFlare: lensFlareComponent(),
    });
    const readsOf = (name) =>
      plan.passes
        .find((pass) =>
          pass.subPasses.some((sub) => sub.name.startsWith(`${name}.`)),
        )
        .reads.map((index) => plan.resources[index].name);
    check(
      "streak seed reads the unblurred bright pass",
      readsOf("lensFlare.streakSeed").some((name) =>
        String(name).includes("bright"),
      ),
      true,
    );
    check(
      "composite reads the blurred one",
      readsOf("lensFlare.main").some((name) => String(name).includes("blurUp")),
      true,
    );
  }

  console.log("\nLens flare sources");
  {
    const { names } = flareFrame(
      {
        bloom: bloomComponent(),
        lensFlare: lensFlareComponent({ source: "bloom", streakIntensity: 0 }),
      },
      ["bloom", "lensFlare"],
    );
    // Bloom's levels have been through the same filter pair on the way up its
    // pyramid, so there is nothing left for the blur to do.
    check("bloom's pyramid replaces the bright pass", flareNames(names), [
      "lensFlare.main",
    ]);
  }
  {
    // Falls back rather than sitting out: an effect switched off should not
    // silently switch another one off with it.
    const { names } = flareFrame({
      lensFlare: lensFlareComponent({ source: "bloom", streakIntensity: 0 }),
    });
    check(
      "own bright pass when bloom is off",
      flareNames(names).includes("lensFlare.bright"),
      true,
    );
  }

  console.log("\nLens flare families");
  {
    const { names } = flareFrame({
      lensFlare: lensFlareComponent({
        ghostIntensity: 0,
        reversedIntensity: 0,
        warpedIntensity: 0,
        haloIntensity: 0,
        streakIntensity: 0,
      }),
    });
    check("skipped entirely at zero", flareNames(names), []);
  }
  {
    // A round aperture has no straight edge to diffract a spike off.
    const { names } = flareFrame({
      blades: 0,
      lensFlare: lensFlareComponent({ streakDirections: 0 }),
    });
    check(
      "no diaphragm still streaks on one axis",
      flareNames(names).filter((name) => name.includes("streak")).length,
      5,
    );
  }
  {
    const { names } = flareFrame({
      blades: 6,
      bladeCurvature: 1,
      lensFlare: lensFlareComponent(),
    });
    check(
      "fully rounded blades drop the starburst",
      flareNames(names).some((name) => name.includes("streak")),
      false,
    );
  }
}

// ─── A compute pass replacing display-referred color ────────────────────────
// `-srgb` formats can't be storage textures. The pass writes the plain format
// and publishes the `-srgb` view, so readers still decode and later passes
// still inherit the display-referred format.
{
  console.log("\nCompute output replacing display-referred color");
  const graph = new FrameGraph(undefined);
  graph.pool = createStubPool();
  const system = {
    ...renderViewPassMethods({ ctx, frameGraph: graph }),
    time: 0,
  };
  const renderView = { cameraEntity: { id: "cam" }, viewport: [0, 0, 64, 32] };

  let textures;
  let returned;
  graph.setup(() => {
    textures = new RenderTextures(graph, renderView);
    textures.set(
      "color",
      graph.createTexture({
        label: "color",
        width: 64,
        height: 32,
        format: "rgba8unorm-srgb",
      }),
    );
    [returned] = system.addComputePass(
      { renderView, textures },
      {
        name: "sharpen",
        compute: () => "",
        uniforms: { uTexture: textures.get("color") },
        storageTextures: [
          { binding: "uOutput", texture: {}, publish: "color" },
        ],
        dispatch: [8, 4],
      },
    );
    graph.exportTexture(returned.handle);
  });

  const allocated = graph.describe(returned.handle);
  check(
    "allocates the plain format, viewable as -srgb",
    [allocated.format, allocated.viewFormats],
    ["rgba8unorm", ["rgba8unorm-srgb"]],
  );
  check(
    "binds the plain texture as storage",
    graph.state.passes.at(-1).uniforms.uOutput === returned.handle,
    true,
  );
  check(
    "returns and publishes the -srgb view",
    [textures.get("color") === returned, graph.describe(returned).format],
    [true, "rgba8unorm-srgb"],
  );
}

// ─── Compute storage buffers ─────────────────────────────────────────────────
// A "storage" buffer is a write, a "read-only-storage" one a read, both flagged
// STORAGE and bound under their binding name. A written buffer nothing reads
// culls its pass unless exported.
{
  console.log("\nCompute storage buffers");
  const declare = (exportWritten) => {
    const graph = new FrameGraph(undefined);
    graph.pool = createStubPool();
    const system = {
      ...renderViewPassMethods({ ctx, frameGraph: graph }),
      time: 0,
    };
    const renderView = {
      cameraEntity: { id: "cam" },
      viewport: [0, 0, 64, 32],
    };

    let written;
    let read;
    graph.setup(() => {
      const textures = new RenderTextures(graph, renderView);
      written = graph.createBuffer({ label: "particles", size: 16 });
      read = graph.createBuffer({ label: "emitters", size: 16 });
      system.addComputePass(
        { renderView, textures },
        {
          name: "simulate",
          compute: () => "",
          storageTextures: [],
          storageBuffers: [
            { binding: "uParticles", buffer: written },
            { binding: "uEmitters", buffer: read, type: "read-only-storage" },
          ],
          dispatch: [1],
        },
      );
      if (exportWritten) graph.exportBuffer(written);
    });
    return { graph, written, read };
  };

  const { graph, written, read } = declare(true);
  const pass = graph.state.passes.at(-1);
  check(
    "writes a storage buffer, reads a read-only one",
    [
      pass.writes.map(({ resource }) => resource),
      pass.reads.includes(read.index),
    ],
    [[written.index], true],
  );
  check(
    "binds both by name",
    [pass.uniforms.uParticles === written, pass.uniforms.uEmitters === read],
    [true, true],
  );
  check(
    "flags both STORAGE only",
    [written, read].map(({ index }) => graph.state.resources[index].usage),
    [GPUBufferUsage.STORAGE, GPUBufferUsage.STORAGE],
  );
  check("an exported buffer keeps its pass", graph.compile().culledPasses, []);
  check(
    "an unread buffer culls its pass",
    declare(false)
      .graph.compile()
      .culledPasses.map(({ name }) => name),
    ["simulate.cam"],
  );
}

// ─── The shared uniform block ────────────────────────────────────────────────
// A member the driver never writes reads as zero rather than throwing, and a
// zero viewport size makes every texel size infinite.
{
  const DRIVER_KEYS = ["viewportSize", "time"];

  const members = (wgsl) =>
    /struct Pass \{([^}]*)\}/
      .exec(wgsl)?.[1]
      .split(",")
      .map((line) => line.split(":")[0].trim())
      .filter(Boolean);

  const variants = {
    threshold: shaders.thresholdShader(new Set()),
    downsample: shaders.downsampleShader(new Set()),
    upsample: shaders.upsampleShader(new Set()),
    gtao: shaders.gtaoShader(new Set()),
    sao: shaders.saoShader(new Set()),
    combine: shaders.combineShader(new Set()),
    "dof prefilter": shaders.dofPrefilterShader(new Set()),
    "dof gather": shaders.dofGatherShader(new Set()),
    "lens flare bright": shaders.lensFlareBrightShader(),
    "lens flare streak": shaders.lensFlareStreakShader(),
    "lens flare main": shaders.lensFlareMainShader(
      new Set(["USE_LENS_FLARE_GHOSTS", "USE_LENS_FLARE_STREAKS"]),
    ),
    "final [fxaa]": shaders.finalShader(new Set(["USE_FXAA"])),
    "smaa edges": shaders.smaaEdgesShader(new Set(["SMAA_EDGES_COLOR"])),
  };

  console.log("\nPass uniform block matches what the driver writes");
  for (const [name, wgsl] of Object.entries(variants)) {
    check(name, members(wgsl), DRIVER_KEYS);
  }

  // Every flare family magnifies the bright pass, so a pixel it never reads is
  // a visible artifact rather than a lost detail. It reduces by four in one
  // step, and a single bilinear tap at a quarter-resolution fragment centre
  // reaches only the middle 2x2 of each 4x4 block — a highlight crossing the
  // twelve texels outside it drops out and comes back. Four corner taps one
  // source texel out average all sixteen.
  console.log("\nLens flare bright pass gathers its whole block");
  check(
    "four corner taps, no centre tap",
    (
      variants["lens flare bright"].match(
        /textureSample\(uTexture, uTextureSampler, input\.texCoord0[A-Za-z]+\)/g,
      ) ?? []
    ).length,
    4,
  );

  // The taps offset a coordinate that is about to sample the source, so they
  // step in the source's grid — the two differ at every level of bloom.
  console.log("\nNeighbour taps step in the source grid");
  for (const name of [
    "downsample",
    "upsample",
    "final [fxaa]",
    "lens flare bright",
  ]) {
    check(
      name,
      /texCoord0(LeftUp|Down) = .*uPass\.viewportSize/.test(variants[name]),
      false,
    );
  }
}

console.log(failures ? `\n${failures} failure(s)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
