# cine-dof-three

**[Try the interactive demo](https://cine-dof-demo-e04831db44.aaronglemke.workers.dev/24b0e1b7054514dd7d3cdd68ebf72a2518ce64cd/)** · [Watch the Meridian focus pull](https://cine-dof-demo-e04831db44.aaronglemke.workers.dev/24b0e1b7054514dd7d3cdd68ebf72a2518ce64cd/?scene=meridian) · [Install](#install)

[![Tidal · Amber and blue lights passing through focus](demo/preview.jpg)](https://cine-dof-demo-e04831db44.aaronglemke.workers.dev/24b0e1b7054514dd7d3cdd68ebf72a2518ce64cd/)

Cinematic depth of field for Three.js. Try four real-time scenes with moving highlights, focus pulls and shaped bokeh. Pause the animation and toggle depth of field to compare the same frame.

## Install

This independent add-on targets **Three.js r187** with a perspective camera, `WebGPURenderer` and TSL. It supports both the WebGPU and WebGL 2 backends of that renderer. Projects using `WebGLRenderer` with `EffectComposer` need a different integration.

In your app directory, install the tagged release directly from GitHub with npm.

```sh
npm install three@0.187.0 github:kajukabla/three-cinematic-dof#v0.1.0-rc.10
```

If your app already has Three.js r187, omit `three@0.187.0`. Keep one copy of Three.js in your project. The import path is `cine-dof-three`. This package is distributed through GitHub and is separate from the built-in `three/addons` modules.

The package exports `lensBlur` and an optional adaptive quality helper. The blur node leaves renderer sizing to your app.

## Use the node

Set this up once with your scene, perspective camera and initialized `WebGPURenderer`. The scene pass provides linear color and matching negative view-space depth. Use the pipeline in place of your direct scene render. If you already have an animation loop, call `pipeline.render()` inside it.

```js
import { RenderPipeline } from 'three/webgpu';
import { pass } from 'three/tsl';
import { lensBlur } from 'cine-dof-three';

const scenePass = pass( scene, camera, { samples: 0 } );
const blur = lensBlur( scenePass.getTextureNode(), scenePass.getViewZNode(), camera, {
    focusDistance: 4, worldScale: 1, fStop: 2.8, bladeCount: 6
} );
const pipeline = new RenderPipeline( renderer );
pipeline.outputNode = blur;
renderer.setAnimationLoop( () => pipeline.render() );
```

To move focus to an object six units in front of the camera and open the aperture, update the uniforms without rebuilding the pipeline.

```js
blur.focusDistance.value = 6;
blur.fStop.value = 1.8;
```

Set `blur.focusDistance.value` in scene units along the camera axis. Set `blur.worldScale` in meters per unit. The camera supplies the focal length unless overridden in millimeters. Adjust `blur.fStop.value`, `blur.anamorphicSqueeze.value`, `blur.bladeRotation` in radians and `blur.bladeCurvature` from 0 to 1. Set `blur.bladeCount` to 0 for round or 3–9 for a polygon. Use `blur.dispose()` when retiring the pass, and release the scene pass and pipeline you own.

## Faster blur

For the settings used by the demo, add `halfResolution: true, kernelRadius: 5` to the options in the call to `lensBlur`. The default keeps both the working grid and gather at full size with a seven-cell radius.

With `halfResolution` enabled at construction, a 1920 × 1080 frame uses a 960 × 540 working grid. Color and signed radii are combined across 2 × 2 pixels. The gather uses that entire grid to keep moving highlights stable. You can lower `resolutionScale` to sample a smaller fraction of the grid. The sharp input and final composite stay at 1920 × 1080. This shortens the search behind foreground objects and can soften thin silhouettes or increase shimmer in small highlights. For a finer gather, try `kernelRadius: 7`. Compare in motion with the default before choosing.

## Adaptive quality

For a 30 FPS target on a full-window canvas, replace the animation loop above with the following code. This adjusts resolution for the whole scene. Set the canvas CSS size to `width: 100vw; height: 100vh` and leave any existing camera resize handler in place.

```js
import { LensQuality } from 'cine-dof-three/quality';

const quality = new LensQuality( 30 );
let lastTime;

function resize() {
    const width = Math.max( 1, window.innerWidth );
    const height = Math.max( 1, window.innerHeight );
    quality.reset( 'auto', width, height, window.devicePixelRatio );
    blur.layoutHeight = quality.layoutHeight;
    quality.applyTo( renderer );
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    lastTime = undefined;
}

resize();
window.addEventListener( 'resize', resize );
document.addEventListener( 'visibilitychange', () => {
    lastTime = undefined;
    quality.restart();
} );
renderer.setAnimationLoop( time => {
    if ( document.hidden ) return;
    if ( quality.dpr !== window.devicePixelRatio ) resize();
    if ( lastTime !== undefined && quality.sample( time - lastTime ) ) {
        quality.applyTo( renderer );
    }
    lastTime = time;
    pipeline.render();
} );
```

For a custom viewport use its logical width and height in `quality.reset()`. Remove the listeners and stop the animation loop when unmounting. Use `low`, `medium` or `high` in place of `auto` to lock a preset.

In Auto, call `quality.sample(elapsedMilliseconds)` once per rendered frame. When it returns true, call `quality.applyTo(renderer)` to update the drawing buffer with at least one physical pixel per axis. Skip hidden or disabled frames and call `quality.restart()` on resume. The first decision takes about 1.5 seconds of rendered frames. Sustained headroom permits recovery after at least 7.5 seconds per step. When the display refresh rate hides headroom, Auto tries a single step after about 19 seconds at target. If the new size is too slow, it drops back and waits longer before retrying. A gap over one second clears the timing window.

| Mode | Maximum pixels | Maximum fraction of device pixel ratio |
| --- | ---: | ---: |
| low | 600,000 | 0.64 |
| medium | 1,150,000 | 0.80 |
| high | 2,073,600 | 1.00 |

Auto can step down further to 360,000 or 200,000 pixels. Locking Low from either step preserves that reduction at the same viewport. Quality changes keep the chosen kernel and reserve a common band layout. Changing the kernel itself or crossing a layout boundary on resize may compile new shaders.

## Recovering from graphics loss

The demo checks a white pixel at startup. If the WebGPU canvas copy is blank, it tries presenting WebGPU frames through an offscreen canvas and ImageBitmap. If that also fails, it switches to WebGL 2. The first visit can take several seconds while the browser compiles shaders. The add-on itself leaves renderer selection to your app.

The reel offers a reload after graphics device loss and pauses rendering while the tab is hidden. When integrating the node, let the host application own recovery. Recreate GPU-generated textures along with the scene pass and blur node, then restart quality sampling after presenting a valid frame. The browser tests include a separate recovery fixture that restores its camera and controls across simulated device losses.

## Limits

This multi-pass effect trades GPU time and memory for aperture shape and foreground coverage. It expects opaque color and depth. Composite transparent layers separately. Detail hidden by foreground objects is estimated. Small bright sources can still shimmer and thin occluders can produce artifacts. The frame rate target is best effort. Reducing resolution softens fine detail.

## Try the demo

Use Node.js 22.12 or newer and a recent Chrome with GPU acceleration. The current demo lives on `main`. The pinned package has the same blur and quality modules, but its README describes an earlier demo. From a checkout of `main`, run `npm ci`, then `npm run demo` and open the printed loopback address.

All four shots are generated in your browser. Tidal opens with ribbons of light. Meridian pulls focus across an animated glass panel. [Orbital](https://cine-dof-demo-e04831db44.aaronglemke.workers.dev/24b0e1b7054514dd7d3cdd68ebf72a2518ce64cd/?scene=orbital) pulls focus from Damaged Helmet to the distant horizon. Afterglow animates 11,844 fibers on the GPU. Only Orbital loads external assets (about 5.4 MB). A local checkout uses the upstream files unless you place them in `demo/assets/`.

Auto targets 30 fps and adjusts the drawing buffer up to 1920 × 1080. The readout shows the backend, actual buffer dimensions and frame rate. The live shots use a half-resolution blur with a kernel radius of five. Low, Medium and High lock the resolution budget. The aperture toggle closes the lens for a sharp comparison. Reduced motion starts each scene paused.

Run `npm test` for quality, lifecycle and GPU tests. The browser suite requires both backends and Chrome. Set `CHROME` to its executable if necessary, and set `VISIBLE=1` for a windowed session.

## License

The add-on code is [MIT](LICENSE). Three.js is a peer dependency.

### Orbital credits

The model and environment are separate from the MIT code and are excluded from the package and repository. This noncommercial demo adjusts the helmet’s material filtering and lighting.

- [Damaged Helmet](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/DamagedHelmet) © 2016 theblueturtle_ ([CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)). Rebuilt and converted to glTF © 2018 ctxwing ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
- [Moonless Golf](https://polyhaven.com/a/moonless_golf) by Greg Zaal, Poly Haven ([CC0](https://creativecommons.org/publicdomain/zero/1.0/)).
