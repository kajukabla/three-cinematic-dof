import * as T from 'three/webgpu';
import { pass } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { lensBlur } from 'three-cinematic-dof';
import { lensLevels } from './levels.js';

const { sin, cos, PI, exp } = Math;
const tau = PI * 2;
export function tidal(renderer) {
	renderer.toneMapping = T.ACESFilmicToneMapping;
	const scene = new T.Scene();
	scene.background = new T.Color(0.001, 0.0025, 0.008);
	const camera = new T.PerspectiveCamera(30, 16 / 9, 0.08, 40);
	camera.setFocalLength(85);
	const source = pass(scene, camera, { samples: 0 });
	const fx = lensLevels(renderer, (level) => lensBlur(source.getTextureNode(), source.getViewZNode(), camera, {
		worldScale: 0.49,
		fStop: 1.12,
		bladeCount: 9,
		bladeCurvature: 0.72,
		anamorphicSqueeze: 1.22,
		halfResolution: true,
		...level
	}));
	const { lens } = fx;
	fx.output((node) => node.add(bloom(node, 0.22, 0.42, 1.1)));
	const beads = [];
	let seed = 1399;
	const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
	for (let branch = 0; branch < 3; branch++) {
		const rows = [21, 15, 8][branch];
		for (let row = 0; row < rows; row++) {
			let width = row / (rows - 1) - 0.5,
				offset = rand();
			const color =
				branch === 0
					? new T.Color(1, 0.13 + 0.54 * rand(), 0.032)
					: branch === 1
						? new T.Color(0.012, 0.36 + 0.58 * rand(), 1)
						: new T.Color(0.66, 0.22, 0.95);
			for (let j = 0; j < 110; j++) {
				const star = rand() > 0.972;
				const gain = (star ? 85 : 1 + rand() ** 6 * 21) * [1, 0.74, 0.38][branch];
				beads.push({
					branch,
					width,
					u: (j + offset) / 110,
					phase: rand() * tau,
					gain,
					color,
					r: star ? 0.0036 : 0.00125 + rand() * 0.00125
				});
			}
		}
	}
	const dots = new T.InstancedMesh(new T.CircleGeometry(1, 8), new T.MeshBasicMaterial(), beads.length);
	dots.frustumCulled = false;
	scene.add(dots);
	const mat = new T.Matrix4(),
		color = new T.Color(),
		white = new T.Color(1, 1, 1);
	const ease = (x) => 0.5 - 0.5 * cos(PI * Math.max(0, Math.min(1, x)));
	function draw(t, elapsed, manualFocus) {
		const a = t * tau;
		for (let k = 0; k < beads.length; k++) {
			const b = beads[k],
				w = b.width,
				branch = b.branch;
			const u = (((b.u + t * (branch === 1 ? -0.32 : 0.29) + 1) % 1) - 0.5) * 2;
			const ph = u * 4.7 - a * 0.77 + branch * 2.76;
			const twist = ph + 1.2 * u + 0.22 * sin(1.5 * ph);
			const d = 3.45 + 1.5 * sin(2.86 * u - a * 0.67 + branch * 2.52) + w * 0.85 * sin(twist);
			const x = (u * 0.31 + 0.018 * cos(ph) * w) * d;
			const y =
				(0.058 * sin(ph) +
					0.017 * cos(2.5 * u + a + branch) +
					0.042 * u +
					0.062 * w * cos(twist) +
					0.015 * w) *
				d;
			const r = b.r * (1 + 0.21 * sin(b.phase + 2 * a));
			const pulse = exp(-10 * (1 - cos(5 * u - a * 1.66 + branch)));
			const v = b.gain * (0.24 + 0.7 * (0.5 + 0.5 * cos(b.phase + a * 2)) + 0.75 * pulse);
			mat.makeScale(r, r, r).setPosition(x, y, -d);
			dots.setMatrixAt(k, mat);
			dots.setColorAt(
				k,
				color
					.copy(b.color)
					.lerp(white, pulse * 0.33)
					.multiplyScalar(v)
			);
		}
		dots.instanceMatrix.needsUpdate = dots.instanceColor.needsUpdate = true;
		lens.focusDistance.value = manualFocus ?? (2.3 + 2.38 * ease((t - 0.06) / 0.45) - 2.32 * ease((t - 0.55) / 0.43));
		fx.render();
	}
	return { draw, lens, fx, focusRange: [1.9, 5.1], duration: 10000 };
}
