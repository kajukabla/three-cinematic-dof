import { WebGPURenderer } from 'three/webgpu';
import { LensQuality } from 'cine-dof-three/quality';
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
document.title = link.lastChild.textContent + ' · Lens Blur';
const status = document.querySelector('#status'),
	stats = document.querySelector('#stats');
const motion = document.querySelector('#motion'),
	effect = document.querySelector('#effect'),
	mode = document.querySelector('#quality');
let playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
motion.textContent = playing ? 'Pause' : 'Play';

if (name === 'orbital') {
	document.querySelector('#credits').hidden = false;
	status.textContent = 'Loading Damaged Helmet…';
}

async function start() {
	const renderer = new WebGPURenderer();
	await renderer.init();
	const canvas = renderer.domElement;
	let raf = 0;
	renderer.onDeviceLost = () => {
		playing = false;
		cancelAnimationFrame(raf);
		const retry = document.createElement('button');
		retry.textContent = 'Graphics connection lost. Reload scene';
		retry.onclick = () => location.reload();
		canvas.remove();
		status.replaceChildren(retry);
		document.body.append(status);
	};
	const api = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2';
	canvas.dataset.backend = api;
	canvas.dataset.scene = name;
	const quality = new LensQuality(30);
	function size() {
		const width = Math.max(4, Math.min(innerWidth, (innerHeight * 16) / 9));
		quality.reset(mode.value, width, (width * 9) / 16, devicePixelRatio);
		quality.applyTo(renderer);
	}
	size();
	const { draw, lens, duration } = await scenes[name](renderer);
	lens.layoutHeight = 1080;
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
			canvas.width +
			'×' +
			canvas.height +
			' · ' +
			(playing ? (fps ? fps + ' fps' : 'Starting') : 'Paused');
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
			if (effect.getAttribute('aria-pressed') === 'true' && quality.sample(dt)) quality.applyTo(renderer);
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
			draw(phase, elapsed);
		} catch (error) {
			status.textContent = 'Unable to draw the scene. Reload to retry.';
			canvas.remove();
			document.body.append(status);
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
		lens.fStop.value = enabled ? stop : 100000;
		wake();
	};
	mode.onchange = () => {
		size();
		label();
		wake();
	};
	addEventListener('resize', mode.onchange);
	document.addEventListener('visibilitychange', wake);
	wake();
}
start().catch((error) => {
	status.textContent = name === 'orbital'
		? 'Orbital could not load. Check your connection and GPU acceleration, then reload.'
		: 'Unable to start this scene. Check GPU acceleration and reload.';
	console.error(error);
});
