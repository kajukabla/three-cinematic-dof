import * as T from 'three/webgpu';
import { pass } from 'three/tsl';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { lensBlur } from 'cine-dof-three';

// A distant limb seen through the docking bay. This surface gets its own
// depth, so the lens still determines how much detail is resolved.
function horizon() {
	const canvas = document.createElement('canvas');
	canvas.width = 2048;
	canvas.height = 2048;
	const ctx = canvas.getContext('2d');
	ctx.translate(1024, 1024);
	ctx.scale(256, -256);
	ctx.fillStyle = '#060d1e';
	ctx.fillRect(-4, -4, 8, 8);

	let seed = 13;
	const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
	for (let i = 0; i < 480; i++) {
		const size = 0.003 + 0.012 * random() ** 5;
		ctx.fillStyle = i % 3 ? '#a7d4ff' : '#fff5d6';
		ctx.fillRect(random() * 8 - 4, random() * 4 - 2, size, size);
	}

	const cx = 2.05,
		cy = -2.04,
		radius = 2.4;
	const sky = ctx.createRadialGradient(cx, cy, radius - 1.4, cx, cy, radius + 0.6);
	for (const [height, color] of [
		[0, '#04111e'],
		[0.43, '#0a2a42'],
		[0.61, '#11698b'],
		[0.685, '#32bcda'],
		[0.7, '#d8ffff'],
		[0.707, '#67e7ff'],
		[0.73, '#308ebf'],
		[0.82, '#1244738c'],
		[1, '#0f275000']
	])
		sky.addColorStop(height, color);
	ctx.fillStyle = sky;
	ctx.fillRect(-4, -4, 8, 8);

	// Foreshorten the cloud bands at the horizon.
	ctx.save();
	ctx.translate(cx, cy);
	for (let i = 0; i < 270; i++) {
		ctx.save();
		ctx.rotate(0.01 + random() * 1.12);
		const depth = 0.015 + random() ** 2 * 1.1;
		for (let j = 0; j < 22; j++) {
			ctx.fillStyle = 'rgba(175,222,242,' + 0.22 * random() * (1 - depth / 1.2) + ')';
			ctx.beginPath();
			ctx.ellipse(
				random() * 0.38,
				radius - depth - random() * 0.12,
				random() * 0.12,
				random() * 0.035,
				0,
				0,
				Math.PI * 2
			);
			ctx.fill();
		}
		ctx.restore();
	}
	ctx.restore();
	const x = 1.02,
		y = cy + Math.sqrt(radius ** 2 - (cx - x) ** 2) + 0.035;
	const sun = ctx.createRadialGradient(x, y, 0, x, y, 0.61);
	for (const [stop, color] of [
		[0, '#fffef2'],
		[0.075, '#ffffea'],
		[0.09, '#ffe19a'],
		[0.21, '#ff9b42db'],
		[0.56, '#ff65123d'],
		[1, '#ff551100']
	])
		sun.addColorStop(stop, color);
	ctx.fillStyle = sun;
	ctx.fillRect(-4, -4, 8, 8);
	const map = new T.CanvasTexture(canvas);
	map.colorSpace = T.SRGBColorSpace;
	const skybox = new T.Mesh(new T.PlaneGeometry(8, 8), new T.MeshBasicMaterial({ map }));
	skybox.position.z = -2.9;
	// Keep the sun and a few stars bright enough to form aperture highlights.
	const stars = new T.InstancedMesh(new T.SphereGeometry(1, 12, 8), new T.MeshBasicMaterial(), 58);
	for (let i = 0; i < stars.count; i++) {
		const size = i === 0 ? 0.043 : 0.005 + random() * 0.008;
		const u = i === 0 ? x : random() * 5 - 2.5;
		const v = i === 0 ? y : 0.39 + random() * 1.6;
		stars.setMatrixAt(i, new T.Matrix4().makeScale(size, size, size).setPosition(u, v, 0.012));
		stars.setColorAt(
			i,
			i === 0 ? new T.Color(8, 4, 1.7) : new T.Color(0.32, 0.71, 1).multiplyScalar(2 + 12 * random())
		);
	}
	skybox.add(stars);
	return skybox;
}

function hangar(scene, target, eye) {
	const bay = new T.Group();
	bay.position.copy(target);
	bay.lookAt(eye);
	scene.add(bay);
	const earth = horizon();
	bay.add(earth);

	// Lit strips, recessed panels and warning lights share one draw call.
	const parts = [];
	const steel = 0x27394b,
		dark = 0x080e1a,
		bevel = 0x537086;
	const amber = new T.Color(6, 1.28, 0.2),
		ice = new T.Color(0.48, 2.4, 3.6);
	function panel(x, y, z, width, height, depth, color, angle = 0) {
		const matrix = new T.Matrix4().makeRotationZ(angle).setPosition(x, y, z);
		parts.push([matrix.scale(new T.Vector3(width, height, depth)), new T.Color(color)]);
	}

	// The two frames sit at different depths and slide past one another on orbit.
	for (const sign of [-1, 1]) {
		panel(sign * 1.91, 0, -2.6, 0.49, 4, 0.14, steel);
		panel(sign * 1.77, 0, -2.5, 0.19, 4, 0.12, dark);
		for (let i = -4; i <= 4; i++) {
			panel(sign * 1.69, i * 0.32, -2.42, 0.04, 0.21, 0.04, ice);
			panel(sign * 1.82, i * 0.32, -2.42, 0.11, 0.026, 0.04, bevel);
		}

		panel(sign * 1.57, 0, -1.2, 0.21, 6, 0.24, dark, -sign * 0.17);
		panel(sign * 1.455, 0, -1.15, 0.022, 6, 0.12, bevel, -sign * 0.17);
		panel(sign * 1.36, 0.79, -1.06, 1.26, 0.19, 0.16, dark, -sign * 0.55);
		panel(sign * 1.33, 0.72, -1.02, 1.12, 0.032, 0.12, steel, -sign * 0.55);
		for (let i = 0; i < 5; i++) {
			panel(sign * (1.06 + i * 0.105), 0.922 - i * 0.064, -0.95, 0.079, 0.022, 0.03, amber, -sign * 0.55);
		}
	}
	for (let i = 0; i < 26; i++) {
		const x = i * 0.16 - 2;
		const y = -0.66 + 0.18 * x;
		panel(x, y - 0.39, -1.8, 0.155, 0.69, 0.2, i % 4 ? dark : steel);
		panel(x, y - 0.11, -1.64, 0.088, 0.036, 0.08, i % 4 === 0 ? amber : bevel);
		panel(x, y, -1.72, 0.154, 0.05, 0.16, steel, 0.18);
		panel(x, y + 0.044, -1.72, 0.028, 0.024, 0.06, i % 5 ? ice : amber);
		panel(x, y - 0.32, -1.59, 0.024, 0.13, 0.04, i % 3 ? steel : amber, -0.54);
	}

	panel(0, 2.74, -1.35, 6, 3, 0.2, dark);
	panel(0, 1.24, -1.31, 4.6, 0.042, 0.16, steel);
	panel(0, -2.72, -1.52, 6, 3, 0.15, dark);
	for (let i = -4; i <= 4; i++) {
		panel(i * 0.38, 1.33, -1.21, 0.28, 0.023, 0.04, ice);
		panel(i * 0.38, -1.37, -1.42, 0.16, 0.023, 0.04, steel);
	}

	const structure = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshBasicMaterial(), parts.length);
	parts.forEach(([matrix, color], index) => {
		structure.setMatrixAt(index, matrix);
		structure.setColorAt(index, color);
	});
	bay.add(structure);
	return earth.getWorldPosition(new T.Vector3());
}

// A ceramic flight helmet with a layered pressure seal and gold face shield.
function flightHelmet(scene, renderer) {
	const room = new RoomEnvironment();
	const pmrem = new T.PMREMGenerator(renderer);
	scene.environment = pmrem.fromScene(room).texture;
	room.dispose();
	pmrem.dispose();
	scene.environmentIntensity = 0.54;
	const suit = new T.Group();
	scene.add(suit);
	suit.position.set(-0.32, 0.005, -0.38);
	suit.rotation.set(0.055, 0.64, -0.11);
	const white = new T.MeshStandardMaterial({ color: 0xced8df, roughness: 0.32, metalness: 0.24 });
	const basalt = new T.MeshStandardMaterial({ color: 0x171d29, roughness: 0.45, metalness: 0.56 });
	const metal = new T.MeshStandardMaterial({ color: 0x8fa8be, roughness: 0.26, metalness: 0.94 });
	const copper = new T.MeshStandardMaterial({ color: 0xf66a20, roughness: 0.3, metalness: 0.52 });
	const gold = new T.MeshStandardMaterial({ color: 0x663414, roughness: 0.16, metalness: 0.94 });
	const ice = new T.MeshBasicMaterial({ color: new T.Color(0.13, 4, 6) });
	function add(geo, material, x = 0, y = 0, z = 0) {
		const piece = new T.Mesh(geo, material);
		piece.position.set(x, y, z);
		suit.add(piece);
		return piece;
	}
	const ball = new T.SphereGeometry(1, 64, 40);
	add(ball, white).scale.set(0.724, 0.825, 0.737);
	// Recessed visor, concentric seals, machined retaining lip.
	for (const [z, r, t, mat] of [
		[0.31, 0.712, 0.09, basalt],
		[0.377, 0.737, 0.037, white],
		[0.41, 0.716, 0.023, metal],
		[0.435, 0.679, 0.04, basalt],
		[0.473, 0.67, 0.009, copper],
		[0.464, 0.638, 0.014, metal]
	]) {
		const rim = add(new T.TorusGeometry(r, t, 12, 128), mat, 0, 0.012, z);
		rim.scale.y = 0.968;
	}
	const dome = new T.SphereGeometry(1, 96, 48, 0, Math.PI);
	add(dome, gold, 0, 0.012, 0.452).scale.set(0.646, 0.625, 0.46);
	// Retaining bolts and engraved indexing marks.
	for (let i = 0; i < 48; i++) {
		const a = (i * Math.PI) / 24;
		const p = add(
			new T.BoxGeometry(0.007, i % 4 === 0 ? 0.038 : 0.017, 0.005),
			i % 4 === 0 ? copper : metal,
			0.698 * Math.sin(a),
			0.012 + 0.676 * Math.cos(a),
			0.472
		);
		p.rotation.z = -a;
	}
	for (let i = 0; i < 12; i++) {
		const a = ((i + 0.5) * Math.PI) / 6;
		add(ball, basalt, 0.738 * Math.sin(a), 0.012 + 0.714 * Math.cos(a), 0.412).scale.setScalar(0.014);
	}
	for (const side of [-1, 1]) {
		for (const [x, r, len, mat] of [
			[0.695, 0.315, 0.16, basalt],
			[0.78, 0.27, 0.08, white],
			[0.824, 0.215, 0.035, metal],
			[0.85, 0.173, 0.035, basalt],
			[0.868, 0.13, 0.028, copper],
			[0.888, 0.095, 0.024, metal],
			[0.906, 0.065, 0.018, basalt]
		]) {
			const part = add(new T.CylinderGeometry(r, r, len, 48), mat, x * side, -0.039, -0.08);
			part.rotation.z = Math.PI / 2;
		}
		for (let j = 0; j < 7; j++) {
			const a = (j * Math.PI) / 3.5;
			add(
				ball,
				metal,
				side * 0.828,
				-0.039 + 0.235 * Math.cos(a),
				-0.08 + 0.235 * Math.sin(a)
			).scale.setScalar(0.011);
		}
	}
	for (let j = 0; j < 5; j++) {
		add(new T.BoxGeometry(0.052, 0.02, 0.018), j === 0 ? ice : metal, -0.737, -0.079 + j * 0.041, 0.423);
	}
	for (const [y, r, h, mat] of [
		[-0.64, 0.51, 0.21, basalt],
		[-0.73, 0.59, 0.066, metal],
		[-0.8, 0.609, 0.08, basalt],
		[-0.868, 0.62, 0.055, copper],
		[-0.95, 0.663, 0.105, white],
		[-1.09, 0.68, 0.17, basalt]
	]) {
		add(new T.CylinderGeometry(r, r + 0.016, h, 64), mat, 0, y, 0);
	}
	for (let i = -5; i <= 5; i++) {
		const rib = add(
			new T.BoxGeometry(0.038, 0.103, 0.027),
			basalt,
			0.666 * Math.sin(i * 0.106),
			-0.95,
			0.666 * Math.cos(i * 0.106)
		);
		rib.rotation.y = i * 0.106;
	}
	for (const [offset, material, scale] of [
		[0, copper, 0.037],
		[0.086, basalt, 0.008],
		[-0.086, basalt, 0.008]
	]) {
		const strip = add(new T.TorusGeometry(0.736, scale, 8, 80, Math.PI * 0.66), material, offset, 0, 0);
		strip.rotation.y = Math.PI / 2;
		strip.scale.y = 1.124;
	}
	const decal = document.createElement('canvas');
	decal.width = 512;
	decal.height = 192;
	const ink = decal.getContext('2d');
	ink.fillStyle = '#132132';
	ink.fillRect(0, 0, 512, 192);
	ink.fillStyle = '#ff671a';
	ink.fillRect(0, 0, 16, 192);
	ink.font = 'bold 78px monospace';
	ink.fillStyle = '#fff';
	ink.fillText('ORBIT 07', 48, 94);
	ink.font = '30px monospace';
	ink.fillText('EVA  /  SYSTEMS', 52, 152);
	const badge = new T.CanvasTexture(decal);
	badge.colorSpace = T.SRGBColorSpace;
	const sign = add(
		new T.PlaneGeometry(0.255, 0.095),
		new T.MeshBasicMaterial({ map: badge }),
		-0.584,
		-0.463,
		0.139
	);
	sign.rotation.set(0.24, -1.32, -0.52);
	const edge = new T.DirectionalLight(0x68ceff, 4);
	edge.position.set(-4, 2, -3);
	scene.add(edge);
	const key = new T.DirectionalLight(0xffdec1, 2.25);
	key.position.set(2, 3, 1);
	scene.add(key);
	return [new T.Vector3(-0.87, -0.04, -0.08), new T.Vector3(-0.35, 0.25, 0.78)].map((p) =>
		suit.localToWorld(p)
	);
}

export function orbital(R) {
	R.toneMapping = T.ACESFilmicToneMapping;
	R.toneMappingExposure = 1.08;
	const S = new T.Scene(),
		C = new T.PerspectiveCamera(30, 16 / 9, 0.1, 100);
	const target = new T.Vector3(),
		eye = new T.Vector3(0, 0, 7.42);
	C.position.copy(eye);
	C.setFocalLength(91.31);
	const earth = hangar(S, target, eye);
	const [ticks, crest] = flightHelmet(S, R);
	const frame = new T.Group();
	frame.position.copy(target);
	frame.lookAt(eye);
	S.add(frame);
	const pts = [];
	function led(x, y, z, r, light, tint) {
		pts.push([
			new T.Matrix4().makeScale(r, r, r).setPosition(x, y, z),
			new T.Color(...tint).multiplyScalar(light)
		]);
	}
	const a = [1, 0.165, 0.022],
		g = [1, 0.53, 0.16],
		c = [0.055, 0.6, 1],
		t = [0.06, 1, 0.85],
		v = [0.38, 0.4, 1];
	let seed = 314;
	const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
	for (let j = 0; j < 4; j++) {
		for (let i = 0; i < 19; i++) {
			const x = 0.08 + i * 0.105 + rand() * 0.04;
			const y = 0.53 + 0.4 * j - 0.38 * Math.sin(1.6 * x - 0.37 * j) + rand() * 0.035;
			if (rand() < 0.32 || Math.hypot(x - 1.04, y - 0.2) < 0.24) continue;
			led(x, y, -2.28 + 0.25 * j, 0.006 + 0.01 * rand(), 5 + rand() ** 2 * 70, [g, c, a, v][j]);
		}
	}
	for (let i = 0; i < 42; i++) {
		const x = 0.19 + 1.53 * rand(),
			y = -0.6 + 0.33 * rand() + 0.25 * x;
		if (Math.hypot(x - 1.04, y - 0.2) < 0.28) continue;
		led(x, y, -1.72 + rand() * 1.12, 0.004 + 0.009 * rand(), 3 + 40 * rand() ** 3, [a, g, c, t, c][i % 5]);
	}
	for (let i = 0; i < 15; i++) {
		const x = -0.98 + 0.043 * i,
			y = -0.374 - 0.176 * Math.sin(i / 7) + rand() * 0.06;
		led(x, y, 1.99 + 0.47 * rand(), 0.006 + rand() * 0.011, 7 + 29 * rand(), i % 4 ? a : g);
	}
	for (let i = 0; i < 6; i++)
		led(1.01 + 0.029 * i, 0.72 - i * 0.235, 1.66 + 0.1 * i, 0.009, 11, i % 3 ? c : g);
	const lights = new T.InstancedMesh(new T.SphereGeometry(1, 16, 10), new T.MeshBasicMaterial(), pts.length);
	pts.forEach(([m, color], i) => {
		lights.setMatrixAt(i, m);
		lights.setColorAt(i, color);
	});
	frame.add(lights);
	const sp = pass(S, C, { samples: 0 }),
		blur = lensBlur(sp.getTextureNode(), sp.getViewZNode(), C, {
			halfResolution: true,
			kernelRadius: 5,
			focusDistance: 7.06,
			worldScale: 0.15,
			bladeCount: 6,
			bladeCurvature: 0.15,
			fStop: 1.4
		});

	const pipeline = new T.RenderPipeline(R);
	pipeline.outputNode = blur;
	const axis = new T.Vector3(0, 1, 0),
		offset = eye.clone();
	function draw(u) {
		const angle = (u - 0.5) * 0.164;
		C.position.copy(offset).applyAxisAngle(axis, angle).add(target);
		C.lookAt(target);
		const point = crest
			.clone()
			.lerp(ticks, T.MathUtils.smoothstep(u, 0.17, 0.325))
			.lerp(earth, T.MathUtils.smoothstep(u, 0.42, 0.565))
			.lerp(crest, T.MathUtils.smoothstep(u, 0.77, 0.955));
		blur.focusDistance.value = point.sub(C.position).dot(C.getWorldDirection(new T.Vector3()));

		pipeline.render();
	}
	return { draw, lens: blur, duration: 20000 / 3 };
}
