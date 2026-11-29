import { MediaQuery } from 'svelte/reactivity';

/**
 * The theme's `--duration-*` tokens in milliseconds, for motion that CSS can't reach: Svelte's
 * `transition:`, `in:`, `out:` and `animate:` run through the Web Animations API, which the theme's
 * reduced-motion rule doesn't affect.
 */
export const DURATIONS = { instant: 50, fast: 150, normal: 250 } as const;

export type DurationName = keyof typeof DURATIONS;

let query: MediaQuery | undefined;

/**
 * Reactive: true when the system asks for reduced motion. False where there's no `matchMedia`
 * (server rendering, tests).
 */
export const reducedMotion = {
	get current(): boolean {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
		return (query ??= new MediaQuery('(prefers-reduced-motion: reduce)')).current;
	}
};

/**
 * A duration token in milliseconds, or 0 when the system asks for reduced motion. Use it for every
 * Svelte transition and animation: `in:fly={{ y: 8, duration: duration('normal') }}`,
 * `animate:flip={{ duration: duration('fast') }}`.
 */
export function duration(name: DurationName = 'normal'): number {
	return reducedMotion.current ? 0 : DURATIONS[name];
}
