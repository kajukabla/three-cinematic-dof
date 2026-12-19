import { RenderPipeline } from 'three/webgpu';

// Quality levels change only the lens gather. Viewport resolution stays the same.
export const levels = {
	low: { kernelRadius: 5, resolutionScale: 0.5 },
	medium: { kernelRadius: 5 },
	high: { kernelRadius: 7 }
};

// One lens and pipeline per level, built up front so switching never compiles.
// Scenes and controls set focus and aperture on `lens`; render() copies them.
export function lensLevels(renderer, make) {
	const nodes = {},
		pipelines = {};
	for (const name in levels) nodes[name] = make(levels[name]);
	const lens = nodes.medium;
	return {
		lens,
		level: 'medium',
		output(build) {
			for (const name in nodes) {
				pipelines[name] = new RenderPipeline(renderer);
				pipelines[name].outputNode = build(nodes[name]);
			}
		},
		render() {
			const node = nodes[this.level];
			node.focusDistance.value = lens.focusDistance.value;
			node.fStop.value = lens.fStop.value;
			node.layoutHeight = lens.layoutHeight;
			pipelines[this.level].render();
		}
	};
}
