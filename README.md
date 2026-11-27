# pex-renderer

[![npm version](https://img.shields.io/npm/v/pex-renderer)](https://www.npmjs.com/package/pex-renderer)
[![stability-stable](https://img.shields.io/badge/stability-stable-green.svg)](https://www.npmjs.com/package/pex-renderer)
[![npm minzipped size](https://img.shields.io/bundlephobia/minzip/pex-renderer)](https://bundlephobia.com/package/pex-renderer)
[![dependencies](https://img.shields.io/librariesio/release/npm/pex-renderer)](https://github.com/pex-gl/pex-renderer/blob/main/package.json)
[![types](https://img.shields.io/npm/types/pex-renderer)](https://github.com/microsoft/TypeScript)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fa6673.svg)](https://conventionalcommits.org)
[![styled with prettier](https://img.shields.io/badge/styled_with-Prettier-f8bc45.svg?logo=prettier)](https://github.com/prettier/prettier)
[![linted with eslint](https://img.shields.io/badge/linted_with-ES_Lint-4B32C3.svg?logo=eslint)](https://github.com/eslint/eslint)
[![license](https://img.shields.io/github/license/pex-gl/pex-renderer)](https://github.com/pex-gl/pex-renderer/blob/main/LICENSE.md)

Physically Based Renderer (PBR) and scene graph designed as ECS for [PEX](https://pex.gl): define entities to be rendered as collections of components with their update orchestrated by systems.

![](https://raw.githubusercontent.com/pex-gl/pex-renderer/main/screenshot.jpg)

## Installation

```bash
npm install pex-renderer
```

## Usage

```js
import {
  renderEngine as createRenderEngine,
  world as createWorld,
  entity as createEntity,
  components,
} from "pex-renderer";

import createContext from "pex-context";
import { sphere } from "primitive-geometry";

const ctx = createContext({ pixelRatio: devicePixelRatio });
const renderEngine = createRenderEngine({ ctx });

const world = createWorld();

const cameraEntity = createEntity({
  transform: components.transform({ position: [0, 0, 3] }),
  camera: components.camera(),
  postProcessing: components.postProcessing(),
  controls: components.controls.orbit(),
});
world.add(cameraEntity);

const skyEntity = createEntity({
  skybox: components.skybox({ sunPosition: [1, 0.5, 1] }),
  reflectionProbe: components.reflectionProbe(),
});
world.add(skyEntity);

const geometryEntity = createEntity({
  transform: components.transform({ position: [0, 0, 0] }),
  geometry: components.geometry(sphere()),
  material: components.material({
    baseColor: [1, 0, 0, 1],
    metallic: 0,
    roughness: 0.5,
  }),
});
world.add(geometryEntity);

ctx.frame(() => {
  renderEngine.update(world.entities);
  renderEngine.render(world.entities, cameraEntity);
});
```

## Architecture

- components are **plain old data** objects
- data lives in components or system caches
- systems are functions
- systems communicate through components
- system order is maintained by the user

## API

See the [documentation](https://pex-gl.github.io/pex-renderer/docs).

## License

MIT. See [license file](https://github.com/pex-gl/pex-renderer/blob/main/LICENSE.md).
