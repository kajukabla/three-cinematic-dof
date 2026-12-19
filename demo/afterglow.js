import * as T from 'three/webgpu';
import {
	pass,
	attribute,
	positionGeometry,
	uniform,
	varying,
	sin as sine,
	cos as cosine,
	exp as exponential,
	smoothstep,
	mix,
	float,
	vec3
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { lensBlur } from 'three-cinematic-dof';
import { lensLevels } from './levels.js';

const { sin, cos, PI } = Math,
	TAU = PI * 2;
const ease = (x) => 0.5 - 0.5 * cos(PI * Math.max(0, Math.min(1, x)));

export function afterglow(renderer) {
	let seed = 1573;
	const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
	renderer.toneMapping = T.ACESFilmicToneMapping;
	const scene = new T.Scene(),
		camera = new T.PerspectiveCamera(30, 16 / 9, 0.05, 12);
	scene.background = new T.Color(0.00045, 0.0014, 0.004);
	camera.setFocalLength(79);
	const source = pass(scene, camera, { samples: 0 });
	const fx = lensLevels(renderer, (level) => lensBlur(source.getTextureNode(), source.getViewZNode(), camera, {
		worldScale: 0.52,
		fStop: 1.32,
		bladeCount: 9,
		bladeCurvature: 0.78,
		anamorphicSqueeze: 1.13,
		halfResolution: true,
		...level
	}));
	const { lens } = fx;
	fx.output((node) => node.add(bloom(node, 0.24, 0.4, 0.9)));
	const nx = 126,
		nz = 94,
		n = nx * nz,
		steps = 6;
	// Upload the curve controls once. Both the ribbon and its luminous tip
	// share a single instanced mesh, with motion driven by a time uniform.
	const roots = [],
		shape = [],
		gains = [],
		colorA = [];
	const pose = 0.266,
		a = TAU * pose;
	const tint = new T.Color(),
		teal = new T.Color(0.012, 0.67, 0.89),
		indigo = new T.Color(0.057, 0.09, 0.7);
	for (let i = 0; i < n; i++) {
		const x = (((i % nx) + 0.16 + 0.68 * rand()) / nx - 0.5) * 2.87;
		const z = ((Math.floor(i / nx) + 0.15 + 0.7 * rand()) / nz - 0.5) * 3.14 - 0.18;
		const star = rand() > 0.966;
		const id = rand(),
			lean = rand() - 0.5,
			extra = rand() ** 3 * 0.037 + (star ? 0.043 : 0),
			glint = rand() ** 5,
			rad = star ? 0.0039 : 0.00135 + 0.00155 * rand();
		const wave = 3.9 * x + 5.2 * z - 1.18 * a + 0.63 * sin(3 * z - 3 * x + 0.57 * a);
		const wind = 0.22 + 0.22 * sin(3 * z - 0.71 * a) + 0.05 * cos(4 * x + z + 0.67 * a);
		const top = 0.423 + 0.075 * sin(2 * x - 3.9 * z + 0.72 * a) + extra + 0.04 * cos(2 * z + 4 * x - a);
		roots.push(x, z, wave, top);
		shape.push(wind + 0.028 * lean, 0.078 * sin(wave + 0.5) + 0.017 * lean, rad, id);
		gains.push(star ? 38 : 1.25 + 7.9 * glint, 0.07 + 0.25 * id);
		tint.copy(indigo).lerp(teal, 0.5 + 0.5 * sin(2.9 * z - 3 * x + 0.86 * a));
		colorA.push(tint.r, tint.g, tint.b);
	}
	const field = new T.InstancedBufferGeometry(),
		xyz = [],
		indices = [];
	for (let j = 0; j <= steps; j++) {
		const k = j * 2;
		xyz.push(-1, j / steps, 0, 1, j / steps, 0);
		if (j < steps) indices.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
	}
	const k = xyz.length / 3;
	xyz.push(-1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1);
	indices.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
	field.setAttribute('position', new T.Float32BufferAttribute(xyz, 3));
	field.setIndex(indices);
	field.instanceCount = n;
	for (const [name, values, size] of [
		['rootData', roots, 4],
		['shapeData', shape, 4],
		['gains', gains, 2],
		['baseTint', colorA, 3]
	]) {
		field.setAttribute(name, new T.InstancedBufferAttribute(new Float32Array(values), size));
	}
	const root = attribute('rootData', 'vec4'),
		form = attribute('shapeData', 'vec4'),
		gain = attribute('gains', 'vec2');
	const time = uniform(0),
		lightPhase = time.sub(0.5).mul(2.35).add(a);
	const x = root.x,
		z = root.y;
	const gust = x
		.mul(2.95)
		.add(z.mul(1.97))
		.sub(time.mul(4.22))
		.add(sine(z.mul(3.2).sub(time.mul(1.25))).mul(0.32));
	const crest = cosine(root.z.add(sine(gust.add(0.75)).mul(0.22)));
	const bend = form.x
		.add(sine(gust).mul(0.048))
		.add(sine(z.mul(5.3).sub(time.mul(2.7)).add(form.w.mul(0.3))).mul(0.011));
	const drift = form.y.add(cosine(gust.sub(0.28)).mul(0.021));
	const heat = exponential(crest.sub(1).mul(3.3));
	const flash = exponential(
		cosine(x.mul(5.2).sub(z.mul(3.4)).sub(lightPhase.mul(1.58)))
			.sub(1)
			.mul(5)
	);
	const pulse = cosine(form.w.mul(TAU).add(lightPhase.mul(1.7)))
		.mul(0.27)
		.add(0.73);
	const orange = mix(vec3(1, 0.185, 0.016), vec3(1, 0.68, 0.29), heat.mul(flash.mul(0.4).add(0.6)));
	const col = mix(attribute('baseTint', 'vec3'), orange, smoothstep(0.11, 0.37, heat))
		.mul(gain.x)
		.mul(pulse)
		.mul(heat.mul(0.81).add(flash.mul(0.79)).add(0.112));
	const pos = positionGeometry,
		tip = pos.z;
	const s = mix(pos.y, float(1), tip),
		u = s.mul(s),
		q = u.mul(u);
	const h = q.mul(0.98).add(0.018).mul(gain.y).mul(flash.mul(0.8).add(0.2));
	const strand = vec3(0.047, 0.63, 1)
		.mul(h)
		.add(col.mul(q.mul(q).mul(0.064)));
	const material = new T.MeshBasicNodeMaterial({ side: T.DoubleSide });
	material.positionNode = vec3(
		x.add(bend.mul(u)).add(pos.x.mul(mix(s.mul(-0.00032).add(0.0008), form.z, tip))),
		s
			.mul(root.w.add(crest.mul(0.142)).add(0.06))
			.sub(0.06)
			.add(pos.y.mul(form.z).mul(tip)),
		z.add(drift.mul(u))
	);
	material.colorNode = varying(mix(strand, col, tip));
	const hair = new T.Mesh(field, material);
	hair.frustumCulled = false;
	scene.add(hair);
	const M = new T.Matrix4(),
		colDust = new T.Color(),
		cream = new T.Color(1, 0.68, 0.29);
	const sparks = Array.from({ length: 132 }, () => ({
		x: 2.12 * (rand() - 0.5),
		y: 0.34 + 0.43 * rand(),
		z: 2.38 * (rand() - 0.5),
		rate: 0.14 + 0.19 * rand(),
		phase: TAU * rand(),
		radius: 0.001 + 0.0016 * rand(),
		color: rand() < 0.67 ? cream : teal
	}));
	const dust = new T.InstancedMesh(new T.CircleGeometry(1, 6), new T.MeshBasicMaterial(), sparks.length);
	dust.frustumCulled = false;
	scene.add(dust);
	camera.position.set(-0.19 + 0.37 * pose, 1.04 + 0.09 * cos(a), 2.93 - 0.24 * pose);
	camera.lookAt(0, 0.46, -0.07);
	function draw(t, elapsed, manualFocus) {
		time.value = t;
		lens.focusDistance.value = manualFocus ?? (2.74 + 0.46 * ease(t));
		for (const [i, d] of sparks.entries()) {
			const r = d.radius,
				w = d.phase + 3.4 * t;
			M.makeScale(r, r, r).setPosition(
				d.x + 0.15 * (t - 0.5) + 0.023 * sin(w),
				d.y + d.rate * (t - 0.5) + 0.016 * cos(w),
				d.z + 0.045 * sin(w * 0.91)
			);
			dust.setMatrixAt(i, M);
			dust.setColorAt(i, colDust.copy(d.color).multiplyScalar(1.6 + 7 * (0.5 + 0.5 * sin(w)) ** 2));
		}
		dust.instanceMatrix.needsUpdate = dust.instanceColor.needsUpdate = true;
		fx.render();
	}
	return { draw, lens, fx, focusRange: [2.5, 3.5], duration: 25000 / 3 };
}
