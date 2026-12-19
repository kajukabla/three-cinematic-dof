import { WebGPURenderer } from 'three/webgpu';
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
	// The display canvas takes the new size only when a frame is presented.
	const buffer = renderer.domElement;
	const { draw, lens, fx, duration, focusRange } = await scenes[name](renderer);
	if (signal.aborted) return;
	// Quality changes only the lens. The canvas always uses every device pixel,
	// up to 4096 on the longer side.
	let dpr = 0;
	function size() {
		const width = Math.max(4, Math.min(innerWidth, (innerHeight * 16) / 9));
		dpr = devicePixelRatio;
		renderer.setDrawingBufferSize(width, (width * 9) / 16, Math.min(dpr, 4096 / width));
		lens.layoutHeight = buffer.height;
	}
	size();
	// Auto starts at Medium. It steps down when 1.5 s of frames miss 30 fps and
	// tries one level up after 8 s at 50 fps or more. A failed try doubles the wait.
	const levels = ['low', 'medium', 'high'];
	const auto = { time: 0, frames: 0, fast: 0, wait: 8000, since: Infinity };
	function setLevel(level) {
		fx.level = level;
		mode.options[0].textContent = mode.value === 'auto' ? 'Auto · ' + level[0].toUpperCase() + level.slice(1) : 'Auto';
		fps = 0;
		label();
	}
	function adapt(dt) {
		auto.time += dt;
		auto.since += dt;
		auto.frames++;
		if (auto.time < 1500) return;
		const rate = (1000 * auto.frames) / auto.time,
			index = levels.indexOf(fx.level);
		auto.fast = rate >= 50 ? auto.fast + auto.time : 0;
		auto.time = auto.frames = 0;
		if (rate < 29 && index > 0) {
			if (auto.since < 8000) auto.wait = Math.min(auto.wait * 2, 120000);
			auto.since = Infinity;
			setLevel(levels[index - 1]);
		} else if (index < levels.length - 1 && auto.fast >= auto.wait) {
			auto.since = auto.fast = 0;
			setLevel(levels[index + 1]);
		}
	}
	// Compile every level before the first frame so switching never stalls.
	for (const level of levels) {
		fx.level = level;
		draw(0, 0, null);
	}
	fx.level = 'medium';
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
		const level = fx.level[0].toUpperCase() + fx.level.slice(1);
		stats.textContent =
			api +
			' · ' +
			buffer.width +
			'×' +
			buffer.height +
			' · ' +
			level +
			' · ' +
			(playing ? (fps ? fps + ' fps' : 'Measuring') : 'Paused');
	}
	setLevel('medium');
	function wake() {
		previous = frames = total = auto.time = auto.frames = 0;
		cancelAnimationFrame(raf);
		if (!document.hidden) raf = requestAnimationFrame(frame);
	}
	function frame() {
		const now = performance.now(),
			dt = previous ? now - previous : 0;
		previous = now;
		if (devicePixelRatio !== dpr) size();
		if (playing && dt > 0 && dt < 1000) {
			if (mode.value === 'auto' && effect.getAttribute('aria-pressed') === 'true') adapt(dt);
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
		auto.fast = 0;
		auto.wait = 8000;
		auto.since = Infinity;
		setLevel(mode.value === 'auto' ? fx.level : mode.value);
		wake();
	};
	addEventListener(
		'resize',
		() => {
			size();
			label();
			wake();
		},
		{ signal }
	);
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
