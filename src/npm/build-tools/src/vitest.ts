import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The Vitest config of a site on this framework (`export default siteVitest()` in
 * `vitest.config.js`). Unit tests run without the SvelteKit plugin, which needs a dev server Vitest
 * doesn't provide: Svelte compiles the rune modules, `$app/env` is a stand-in (version 'test'), and
 * the @wells-nelson packages are compiled with the site's tests (they ship rune modules too).
 */
export function siteVitest({ environment = 'node' }: { environment?: 'node' | 'jsdom' } = {}) {
	return {
		plugins: [svelte()],
		resolve: { alias: { '$app/env': fileURLToPath(new URL('./test/app-env.js', import.meta.url)) } },
		test: {
			environment,
			include: ['src/**/*.test.ts'],
			server: { deps: { inline: [/@wells-nelson\//] } }
		}
	};
}

/**
 * A site's SQL migrations, in the order they're applied (by file name), for the schema test every
 * site has:
 *
 *   import { schemaMismatches } from '@wells-nelson/data-storage/sql';
 *   import { readMigrations } from '@wells-nelson/build-tools/vitest';
 *   import { store } from './store';
 *
 *   it('the migrations match the RxDB schemas', () => {
 *     const { collections, schemas, supabaseSchema } = store.config;
 *     expect(schemaMismatches(collections, schemas, readMigrations(), supabaseSchema)).toEqual([]);
 *   });
 */
export function readMigrations(dir = 'supabase/migrations'): string[] {
	const folder = resolve(dir);
	return readdirSync(folder)
		.filter((f) => f.endsWith('.sql'))
		.sort()
		.map((f) => readFileSync(join(folder, f), 'utf8'));
}
