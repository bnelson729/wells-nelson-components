/**
 * The `/core` subpath stays free of the sync stack, so a site that imports only it can leave TanStack
 * DB uninstalled (an optional peer). And nothing imports RxDB any more.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const lib = join(import.meta.dirname, '../lib');

function imports(file: string, seen = new Set<string>()): Set<string> {
	if (seen.has(file)) return seen;
	seen.add(file);
	const text = readFileSync(file, 'utf8');
	for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]/g)) {
		const spec = m[1];
		if (spec.startsWith('.')) imports(resolve(dirname(file), spec.replace(/\.js$/, '.ts')), seen);
		else seen.add(spec);
	}
	return seen;
}

describe('@wells-nelson/data-storage/core', () => {
	it('imports nothing from the sync stack', () => {
		const deps = [...imports(join(lib, 'core.ts'))].filter((d) => !d.startsWith('/'));
		expect(deps.filter((d) => /rxdb|@tanstack|rxjs|supabase/.test(d))).toEqual([]);
	});

	it('leaves RxDB, Dexie and rxjs out of every entry point', () => {
		for (const entry of ['index.ts', 'local-db/index.ts', 'sql.ts']) {
			const deps = [...imports(join(lib, entry))].filter((d) => !d.startsWith('/'));
			expect(
				deps.filter((d) => /rxdb|rxjs|dexie/.test(d)),
				entry
			).toEqual([]);
		}
	});

	it('exports what a site without synced storage uses', async () => {
		const core = await import('../lib/core.js');
		for (const name of ['envConfig', 'reportError', 'remoteReporter', 'userError', 'Persisted'])
			expect(core, name).toHaveProperty(name);
	});
});
