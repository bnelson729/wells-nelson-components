import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../lib/database.js';
import { envConfig } from '../lib/env.js';
import { memoryBackend } from '../lib/local-db/backend.js';
import { Persisted } from '../lib/persisted.svelte.js';
import { field, fieldDefaults, flatSchema } from '../lib/schema.js';
import { DevicePrefs, defaultContainerToOpen, defaultPrefsKeys } from '../lib/prefs.svelte.js';
import { Tombstones } from '../lib/tombstones.svelte.js';
import { containerIdOf, type DocMap } from '../lib/types.js';
import { collections, eventually, makeStore, schemas, type Docs } from './fixture.js';

afterEach(() => localStorage.clear());

describe('envConfig', () => {
	it('is local-only unless both values are set', () => {
		expect(envConfig({}).cloudConfigured).toBe(false);
		expect(envConfig({ VITE_SUPABASE_URL: 'https://x' }).cloudConfigured).toBe(false);
		expect(envConfig({ VITE_SUPABASE_URL: 'https://x', VITE_SUPABASE_ANON_KEY: 'k' }).cloudConfigured).toBe(true);
	});
});

describe('Persisted', () => {
	it('mirrors to localStorage and re-keys', () => {
		const p = new Persisted('a', 1);
		p.value = 2;
		expect(JSON.parse(localStorage.getItem('a')!)).toBe(2);
		p.rekey('b', 5);
		expect(p.value).toBe(5);
		p.rekey('a', 0);
		expect(p.value).toBe(2);
	});

	it('falls back on unreadable values', () => {
		localStorage.setItem('bad', '{nope');
		expect(new Persisted('bad', 'fallback').value).toBe('fallback');
	});
});

describe('Tombstones', () => {
	it('hides per data set and prunes after a week', () => {
		const t = new Tombstones('x');
		t.hide('cloud', ['1']);
		expect(t.has('cloud', '1')).toBe(true);
		expect(t.has('local', '1')).toBe(false);
		t.unhide('cloud', ['1']);
		expect(t.has('cloud', '1')).toBe(false);

		localStorage.setItem(
			'x:hidden',
			JSON.stringify({ 'local:old': Date.now() - 8 * 24 * 3600 * 1000, 'local:new': Date.now() })
		);
		const pruned = new Tombstones('x');
		expect(pruned.has('local', 'old')).toBe(false);
		expect(pruned.has('local', 'new')).toBe(true);
	});
});

describe('DevicePrefs', () => {
	it('derives keys from the prefix and nouns', () => {
		expect(defaultPrefsKeys('demo', { singular: 'project', plural: 'projects' })).toEqual({
			collapsed: 'demo:collapsed',
			prompted: 'demo:promptedLocalProjects',
			defaultContainer: 'demo:defaultProject'
		});
		expect(defaultPrefsKeys('todo', { singular: 'list', plural: 'lists' }).defaultContainer).toBe('todo:defaultList');
	});

	it('tracks the default container across id changes', () => {
		const prefs = new DevicePrefs(defaultPrefsKeys('p', { singular: 'list', plural: 'lists' }));
		prefs.setDefaultContainer('a');
		prefs.replaceContainer('a', 'b');
		expect(prefs.defaultContainerId).toBe('b');
		prefs.replaceContainer('b', null);
		expect(prefs.defaultContainerId).toBeNull();
		expect(prefs.isCollapsed('g', true)).toBe(true);
		prefs.setCollapsed('g', false);
		expect(prefs.isCollapsed('g', true)).toBe(false);
	});
});

describe('openDatabase', () => {
	it('creates one collection per schema', async () => {
		const db = await openDatabase<Docs>(`db${Date.now()}`, { collections, schemas }, { storage: memoryBackend() });
		expect(Object.keys(db.collections).sort()).toEqual([...collections].sort());
		await db.remove();
	});
});

describe('schema versions', () => {
	type V0 = { id: string; name: string; updated_at: number };
	type V1 = V0 & { done: boolean; note: string };
	const v0 = flatSchema<V0>({ id: field.id, name: field.string, updated_at: field.number });
	const v1 = flatSchema<V1>(
		{
			id: field.id,
			name: field.string,
			updated_at: field.number,
			done: field.added(field.boolean, false),
			note: field.added(field.string, '')
		},
		1
	);

	it('lists the defaults of fields added since rows were saved', () => {
		expect(fieldDefaults(v1)).toEqual({ done: false, note: '' });
		expect(fieldDefaults(v0)).toEqual({});
	});

	it('migrates rows saved under an older version when the database opens', async () => {
		const name = `migrate${Date.now()}`;
		const storage = memoryBackend();
		const old = await openDatabase<{ items: V0 }>(
			name,
			{ collections: ['items'], schemas: { items: v0 } },
			{ storage, multiInstance: false }
		);
		await old.collections.items.upsert({ id: 'a', name: 'A', updated_at: 1 });
		await old.close();

		const db = await openDatabase<{ items: V1 }>(
			name,
			{ collections: ['items'], schemas: { items: v1 } },
			{ storage, multiInstance: false }
		);
		expect(db.collections.items.get('a')).toEqual({ id: 'a', name: 'A', updated_at: 1, done: false, note: '' });
		await db.remove();
	});
});

describe('containerIdOf', () => {
	it('treats the container as its own container', () => {
		const s = { container: 'projects', containerField: 'project_id' };
		expect(containerIdOf<DocMap>(s, 'projects', { id: 't' })).toBe('t');
		expect(containerIdOf<DocMap>(s, 'tasks', { id: 'p', project_id: 't' })).toBe('t');
	});
});

describe('createSyncedStore', () => {
	it('opens the local data set and runs local-only without Supabase', async () => {
		const store = makeStore();
		let seeded = false;
		await store.init({ beforeReady: async () => void (seeded = true) });
		expect(store.app.fatal).toBeNull();
		expect(store.app.ready).toBe(true);
		expect(seeded).toBe(true);
		expect(store.cloud.configured).toBe(false);
		expect(store.app.cloud).toBeNull();
		// Nothing to restore without Supabase: start-up is done as soon as it's ready.
		await eventually(() => store.app.restored);
		await eventually(() => store.app.local);
		await store.app.local!.db.remove();
	});

	it('writes many rows at once, waits for them, and marks nothing pending locally', async () => {
		const store = makeStore();
		await store.init();
		const ds = store.app.local!;
		const id = store.ops.createContainer(ds, { name: 'Plan' });
		const task = (n: number) => ({
			id: `t${n}`,
			project_id: id,
			title: `Task ${n}`,
			external_ref: '',
			done: false,
			updated_at: 0
		});
		await store.ops.bulkWrite(ds, 'tasks', [task(1), task(2), task(3)], id);
		const stored = await store.ops.docsWhere(ds, 'tasks', { id: { $in: ['t1', 't3'] } });
		expect(stored.map((t) => t.id).sort()).toEqual(['t1', 't3']);
		expect(stored.every((t) => t.updated_at > 0)).toBe(true);
		await ds.db.remove();
	});

	it('shows a row again when one with a deleted row id is written', async () => {
		const store = makeStore();
		await store.init();
		const ds = store.app.local!;
		const id = store.ops.createContainer(ds, { name: 'Plan' });
		const task = (taskId: string) => ({
			id: taskId,
			project_id: id,
			title: 'Task',
			external_ref: '',
			done: false,
			updated_at: 0
		});

		// A composite id, deleted and then added again (one row at a time, then in bulk).
		store.ops.insertDoc(ds, 'tasks', task('a:b'), id);
		await eventually(() => store.ops.docsWhere(ds, 'tasks', { id: 'a:b' }).then((r) => r.length === 1));
		await store.ops.removeDocs(ds, 'tasks', ['a:b']);
		expect(store.tombstones.has(ds.location, 'a:b')).toBe(true);
		store.ops.insertDoc(ds, 'tasks', task('a:b'), id);
		expect(store.tombstones.has(ds.location, 'a:b')).toBe(false);
		await eventually(() => store.ops.docsWhere(ds, 'tasks', { id: 'a:b' }).then((r) => r.length === 1));

		await store.ops.removeDocs(ds, 'tasks', ['a:b']);
		await store.ops.bulkWrite(ds, 'tasks', [task('a:b')], id);
		expect(store.tombstones.has(ds.location, 'a:b')).toBe(false);
		expect(await store.ops.docsWhere(ds, 'tasks', { id: 'a:b' })).toHaveLength(1);
		await ds.db.remove();
	});
});

describe('defaultContainerToOpen', () => {
	const prefsWith = (id: string | null) => {
		const prefs = new DevicePrefs(
			defaultPrefsKeys(`d${Math.random().toString(36).slice(2)}`, { singular: 'list', plural: 'lists' })
		);
		prefs.setDefaultContainer(id);
		return prefs;
	};

	it('opens the default container once, as soon as it exists', () => {
		const prefs = prefsWith('l1');
		expect(defaultContainerToOpen(prefs, { ready: false, restored: false, exists: () => true })).toBeNull();
		expect(defaultContainerToOpen(prefs, { ready: true, restored: false, exists: () => true })).toBe('l1');
		expect(defaultContainerToOpen(prefs, { ready: true, restored: true, exists: () => true })).toBeNull();
	});

	it('waits for the session before giving up on a default that may be in the cloud', () => {
		const prefs = prefsWith('l1');
		expect(defaultContainerToOpen(prefs, { ready: true, restored: false, exists: () => false })).toBeNull();
		expect(prefs.defaultChecked).toBe(false);
		expect(defaultContainerToOpen(prefs, { ready: true, restored: true, exists: () => false })).toBeNull();
		expect(prefs.defaultChecked).toBe(true);
	});

	it('does nothing without a default', () => {
		const prefs = prefsWith(null);
		expect(defaultContainerToOpen(prefs, { ready: true, restored: false, exists: () => true })).toBeNull();
		expect(prefs.defaultChecked).toBe(true);
	});
});
