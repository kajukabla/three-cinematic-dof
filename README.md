# three-cinematic-dof

Cinematic depth of field for Three.js with adjustable focus, aperture and bokeh shape.

**[Interactive demo](https://dof.aaronglemke.workers.dev/lB5YaSYY8znR4jDG)** · Drag the focus slider in any scene. Select **Auto** to resume.

![Amber and blue lights passing through focus in Tidal](https://raw.githubusercontent.com/kajukabla/three-cinematic-dof/main/demo/preview.jpg)

## Install

Requires Three.js r187, a perspective camera and `WebGPURenderer` (WebGPU or WebGL 2).

```sh
npm i three-cinematic-dof
```

## Usage

With an initialized renderer, scene and camera, replace your render loop with this pipeline.

```js
import { RenderPipeline } from 'three/webgpu';
import { pass } from 'three/tsl';
import { lensBlur } from 'three-cinematic-dof';

const scenePass = pass( scene, camera, { samples: 0 } );
const blur = lensBlur( scenePass.getTextureNode(), scenePass.getViewZNode(), camera, {
    focusDistance: 4, focalLength: 85, worldScale: 1, fStop: 1.4, bladeCount: 6
} );
const pipeline = new RenderPipeline( renderer );
pipeline.outputNode = blur;
renderer.setAnimationLoop( () => pipeline.render() );
```

A wide camera field of view acts like a short lens and gives little blur. `focalLength` sets a longer lens in millimeters for the blur only, without changing the view.

To move focus to an object six units in front of the camera and open the aperture, update the uniforms without rebuilding the pipeline.

```js
blur.focusDistance.value = 6;
blur.fStop.value = 1;
```

Set `blur.focusDistance.value` in scene units along the camera axis. Set `blur.worldScale` in meters per unit. The camera supplies the focal length unless overridden in millimeters. Adjust `blur.fStop.value`, `blur.anamorphicSqueeze.value`, `blur.bladeRotation` in radians and `blur.bladeCurvature` from 0 to 1. Set `blur.bladeCount` to 0 for round or 3–9 for a polygon. Use `blur.dispose()` when retiring the pass, and release the scene pass and pipeline you own.

## Performance

For faster blur, pass `halfResolution: true, kernelRadius: 5` to `lensBlur`. The demo's Quality menu keeps the canvas at full resolution and switches between three prebuilt half-resolution lenses: Low adds `resolutionScale: 0.5`, Medium uses `kernelRadius: 5` and High `kernelRadius: 7`. This halves the working width and height while keeping the final image at full resolution. Check thin edges and moving highlights for shimmer.

<details>
<summary>Adaptive quality example</summary>

For a 30 FPS target on a full-window canvas, replace the animation loop above with the following code. This adjusts resolution for the whole scene. Set the canvas CSS size to `width: 100vw; height: 100vh` and leave any existing camera resize handler in place.

```js
import { LensQuality } from 'three-cinematic-dof/quality';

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

</details>

## Limits

This multi-pass effect trades GPU time and memory for aperture shape and foreground coverage. It expects opaque color and depth. Composite transparent layers separately. Detail hidden by foreground objects is estimated. Small bright sources can still shimmer and thin occluders can produce artifacts. The frame rate target is best effort. Reducing resolution softens fine detail.

## Run the demo locally

With Node.js 22.12+ and Chrome, run `npm ci` and `npm run demo` in the repository. Open the printed address. Orbital downloads the helmet and environment on demand. Run `npm test` to check both rendering backends.

## License

The add-on code is [MIT](LICENSE). Three.js is a peer dependency.

### Orbital credits

The model and environment are separate from the MIT code and are excluded from the package and repository. This noncommercial demo adjusts the helmet’s material filtering and lighting.

- [Damaged Helmet](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/DamagedHelmet) © 2016 theblueturtle_ ([CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)). Rebuilt and converted to glTF © 2018 ctxwing ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
- [Moonless Golf](https://polyhaven.com/a/moonless_golf) by Greg Zaal, Poly Haven ([CC0](https://creativecommons.org/publicdomain/zero/1.0/)).
