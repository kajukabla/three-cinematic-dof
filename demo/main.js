import { WebGPURenderer } from 'three/webgpu';
import { LensQuality } from 'three-cinematic-dof/quality';
import { tidal } from './tidal.js';
import { meridian } from './instruments.js';
import { afterglow } from './afterglow.js';
// Load the model decoders only for Orbital.
async function orbital(renderer) {
	const module = await import('./orbital.js');
	return module.orbital(renderer);
}

const scenes = { tidal, meridian, orbital, afterglow };
const requested = new URLSearchParams(location.search).get('scene');
const name = Object.hasOwn(scenes, requested) ? requested : 'tidal';
const link = document.querySelector('nav a[href$="=' + name + '"]');
link.setAttribute('aria-current', 'page');
document.title = link.lastChild.textContent + ' · three-cinematic-dof';
const status = document.querySelector('#status'),
	stats = document.querySelector('#stats');
const motion = document.querySelector('#motion'),
	effect = document.querySelector('#effect'),
	focusSlider = document.querySelector('#focus'),
	autoFocus = document.querySelector('#autofocus'),
	mode = document.querySelector('#quality');
function setControlsEnabled(enabled) {
	for (const control of [motion, effect, mode, focusSlider, autoFocus]) control.disabled = !enabled;
}
setControlsEnabled(false);
let playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
motion.textContent = playing ? 'Pause' : 'Play';

if (name === 'orbital') {
	document.querySelector('#credits').hidden = false;
	status.textContent = 'Loading Damaged Helmet…';
}

// Some graphics stacks accept WebGPU draws but present an empty canvas.
// Check a known color once per presentation path, before loading the scene or compiling its shaders.
function canPresent({ renderer, canvas, present }) {
	const sample = document.createElement('canvas');
	sample.width = sample.height = 1;
	const ctx = sample.getContext('2d');
	if (!ctx) return true;
	renderer.setClearColor(0xffffff, 1);
	renderer.clear();
	renderer.setClearColor(0, 0);
	try {
		present();
		ctx.drawImage(canvas, 0, 0, 1, 1);
		return ctx.getImageData(0, 0, 1, 1).data[0] > 0;
	} catch (error) {
		// A privacy restriction on readback says nothing about presentation.
		if (error.name === 'SecurityError') return true;
		throw error;
	}
}

// Some graphics stacks can still display WebGPU frames through ImageBitmap.
// The sink takes ownership of each frame without reading pixels back into JS.
async function bitmapDisplay() {
	if (typeof OffscreenCanvas === 'undefined') return null;
	const canvas = document.createElement('canvas');
	const sink = canvas.getContext('bitmaprenderer');
	if (!sink) return null;

	const source = new OffscreenCanvas(1, 1);
	const renderer = new WebGPURenderer({ canvas: source });
	function present() {
		if (canvas.width !== source.width) canvas.width = source.width;
		if (canvas.height !== source.height) canvas.height = source.height;
		sink.transferFromImageBitmap(source.transferToImageBitmap());
	}

	const display = { renderer, canvas, present };
	let ready = false;
	try {
		await renderer.init();
		ready = renderer.backend.isWebGPUBackend && canPresent(display);
		return ready ? display : null;
	} finally {
		if (!ready && renderer.initialized) await renderer.dispose();
	}
}

async function createDisplay() {
	const renderer = new WebGPURenderer();
	await renderer.init();
	const direct = { renderer, canvas: renderer.domElement, present() {} };
	if (!renderer.backend.isWebGPUBackend || canPresent(direct)) return direct;
	await renderer.dispose();

	try {
		const display = await bitmapDisplay();
		if (display) return display;
	} catch (error) {
		console.warn('Offscreen WebGPU unavailable', error);
	}

	status.textContent = 'Preparing WebGL 2 shaders…';
	const fallback = new WebGPURenderer({ forceWebGL: true });
	await fallback.init();
	return { renderer: fallback, canvas: fallback.domElement, present() {} };
}

async function start() {
	const { renderer, canvas, present } = await createDisplay();
	let raf = 0;
	// A lost device cannot present again. Ignore late asset loads and prevent
	// resize or tab changes from replacing the reload prompt with a dead canvas.
	const lifecycle = new AbortController();
	const { signal } = lifecycle;
	function stopScene(message) {
		if (signal.aborted) return;
		lifecycle.abort();
		cancelAnimationFrame(raf);
		setControlsEnabled(false);
		stats.textContent = '';
		const retry = document.createElement('button');
		retry.textContent = message;
		retry.onclick = () => location.reload();
		canvas.remove();
		status.replaceChildren(retry);
		document.body.append(status);
	}
	renderer.onDeviceLost = () => stopScene('Graphics connection lost. Reload scene');
	const api = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2';
	canvas.dataset.backend = api;
	canvas.dataset.scene = name;
	const quality = new LensQuality(30);
	// The display canvas takes the new size only when a frame is presented.
	const buffer = renderer.domElement;
	const { draw, lens, duration, focusRange } = await scenes[name](renderer);
	if (signal.aborted) return;
	// Locked levels render at fixed heights so the difference is visible. High
	// uses every device pixel up to 2160 rows. Auto adapts up to 1080 rows.
	const heights = { low: 360, medium: 720, high: 2160 };
	function size() {
		const width = Math.max(4, Math.min(innerWidth, (innerHeight * 16) / 9)),
			height = (width * 9) / 16,
			native = Math.min(height * devicePixelRatio, 2160);
		// Three floors the scaled size. Nudge so whole rows survive rounding.
		const rows = level => Math.floor(Math.min(heights[level], native) + 1e-6);
		// A locked mode never adapts, so Auto's sizes are unused there.
		quality.reset(mode.value === 'auto' ? 'auto' : 'high', width, height, devicePixelRatio);
		// Reserve bands for the tallest level so switching does not compile shaders.
		lens.layoutHeight = Math.max(1080, Math.ceil(native));
		if (mode.value === 'auto') quality.applyTo(renderer);
		else renderer.setDrawingBufferSize(width, height, (rows(mode.value) + 1e-3) / height);
		for (const option of mode.options) {
			const shown = option.value === 'auto' ? mode.value === 'auto' && buffer.height : rows(option.value);
			option.textContent = option.value[0].toUpperCase() + option.value.slice(1) + (shown ? ' · ' + shown + 'p' : '');
		}
	}
	size();
	focusSlider.min = focusRange[0];
	focusSlider.max = focusRange[1];
	let manualFocus = null;
	function setFocus(value) {
		manualFocus = value;
		autoFocus.setAttribute('aria-pressed', String(value === null));
		if (!playing) wake();
	}
	focusSlider.oninput = () => setFocus(focusSlider.valueAsNumber);
	autoFocus.onclick = () => setFocus(manualFocus === null ? focusSlider.valueAsNumber : null);
	const stop = lens.fStop.value;
	let previous = 0,
		elapsed = playing ? 0 : duration * 0.36,
		frames = 0,
		total = 0,
		fps = 0;
	function label() {
		stats.textContent =
			api +
			' · ' +
			buffer.width +
			'×' +
			buffer.height +
			' · ' +
			(playing ? (fps ? fps + ' fps' : 'Measuring') : 'Paused');
	}
	function wake() {
		previous = frames = total = 0;
		quality.restart();
		cancelAnimationFrame(raf);
		if (!document.hidden) raf = requestAnimationFrame(frame);
	}
	function frame() {
		const now = performance.now(),
			dt = previous ? now - previous : 0;
		previous = now;
		if (devicePixelRatio !== quality.dpr) size();
		if (dt >= 1000) quality.restart();
		if (playing && dt > 0 && dt < 1000) {
			if (effect.getAttribute('aria-pressed') === 'true' && quality.sample(dt)) {
				quality.applyTo(renderer);
				mode.options[0].textContent = 'Auto · ' + buffer.height + 'p';
				fps = 0;
				label();
			}
			elapsed += Math.min(dt, 200);
			total += dt;
			frames++;
			if (total >= 750) {
				fps = Math.round((1000 * frames) / total);
				total = frames = 0;
				label();
			}
		}
		const cycle = elapsed / duration;
		// Orbit only in one direction. Ease the fixed-camera subjects across the ends.
		const phase = name === 'orbital' ? cycle % 1 : 1 - Math.abs(1 - (cycle % 2));
		try {
			draw(phase, elapsed, manualFocus);
			if (manualFocus === null) focusSlider.valueAsNumber = lens.focusDistance.value;
			present();
		} catch (error) {
			stopScene('Unable to draw the scene. Reload to retry.');
			console.error(error);
			return;
		}
		if (!canvas.isConnected) {
			previous = 0;
			quality.restart();
			document.body.append(canvas);
			// Some browsers discard the first presentation from a detached canvas.
			// Repeat that same frame once when reduced motion stops the regular loop.
			if (!playing && !document.hidden) raf = requestAnimationFrame(frame);
			status.remove();
			setControlsEnabled(true);
			label();
		}
		if (playing && !document.hidden) raf = requestAnimationFrame(frame);
	}
	motion.onclick = () => {
		playing = !playing;
		motion.textContent = playing ? 'Pause' : 'Play';
		wake();
		label();
	};
	effect.onclick = () => {
		const enabled = effect.getAttribute('aria-pressed') !== 'true';
		effect.setAttribute('aria-pressed', String(enabled));
		effect.textContent = enabled ? 'DOF on' : 'DOF off';
		focusSlider.disabled = autoFocus.disabled = !enabled;
		lens.fStop.value = enabled ? stop : 100000;
		wake();
	};
	mode.onchange = () => {
		size();
		fps = 0;
		label();
		wake();
	};
	addEventListener('resize', mode.onchange, { signal });
	document.addEventListener('visibilitychange', wake, { signal });
	wake();
}
start().catch((error) => {
	if (status.querySelector('button')) return;
	status.textContent = name === 'orbital'
		? 'Orbital could not load. Check your connection and GPU acceleration, then reload.'
		: 'Unable to start this scene. Check GPU acceleration and reload.';
	console.error(error);
});
