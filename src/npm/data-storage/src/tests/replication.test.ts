import { afterEach, describe, expect, it } from 'vitest';
import { AppState } from '../lib/app.svelte.js';
import { CloudSync } from '../lib/cloud.svelte.js';
import { memoryBackend } from '../lib/local-db/backend.js';
import { openLocalDatabase, type LocalDatabase } from '../lib/local-db/database.js';
import { ReplicationError, SupabaseReplication } from '../lib/local-db/replication.js';
import type { SupabaseApi } from '../lib/supabase.js';
import { collections, eventually, schemas, type Docs, type TaskDoc } from './fixture.js';

/**
 * Replication against an in-memory stand-in for Supabase's REST API and realtime: just the
 * query-builder calls replication makes, with the server's `_modified` trigger and `_deleted`
 * soft deletes. Tests can refuse writes (as row level security would) and change rows as another
 * device would.
 */
type Row = Record<string, unknown>;
type PgError = { code?: string; message: string };
type Result = { data: Row[] | null; error: PgError | null };

class FakeServer {
	tables = new Map<string, Map<string, Row>>();
	/** Return an error for a write, as RLS or a trigger would. */
	refuse: ((table: string, row: Row) => PgError | null) | null = null;
	offline = false;
	/** Rows this user can't see at all (row level security on select). */
	hidden = new Set<string>();
	/** Rows this user can see but not update: an update matches no row, without an error. */
	hideFromUpdates = new Set<string>();
	#clock = 0;
	#listeners = new Set<(table: string) => void>();

	table(name: string) {
		let t = this.tables.get(name);
		if (!t) this.tables.set(name, (t = new Map()));
		return t;
	}

	/** A strictly increasing `_modified`, like the server's trigger (microseconds, as Postgres). */
	stamp() {
		return new Date(Date.UTC(2026, 0, 1) + ++this.#clock).toISOString().replace('Z', '000+00:00');
	}

	/** Change a row as another device would. */
	write(name: string, row: object) {
		const t = this.table(name);
		const id = (row as Row).id as string;
		t.set(id, { _deleted: false, ...t.get(id), ...row, _modified: this.stamp() });
		this.changed(name);
	}

	changed(table: string) {
		for (const fn of this.#listeners) fn(table);
	}

	listen(fn: (table: string) => void) {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}
}

class Query implements PromiseLike<Result> {
	#filters: ((row: Row) => boolean)[] = [];
	#orders: [string, boolean][] = [];
	#limit = Infinity;

	constructor(
		private server: FakeServer,
		private name: string,
		private mode: { update?: Row; insert?: Row } = {}
	) {}

	select() {
		return this;
	}
	eq(col: string, value: unknown) {
		this.#filters.push((r) => String(r[col]) === String(value));
		return this;
	}
	/** Timestamps only (the pull's overlap). */
	gte(col: string, value: string) {
		this.#filters.push((r) => Date.parse(String(r[col])) >= Date.parse(value));
		return this;
	}
	/**
	 * Only replication's checkpoint filter, with PostgREST's quoting:
	 * "m".gt."X",and("m".eq."X","id".gt."Y").
	 */
	or(expr: string) {
		const value = String.raw`"((?:[^"\\]|\\.)*)"`;
		const re = new RegExp(String.raw`^"(\w+)"\.gt\.${value},and\("\w+"\.eq\.${value},"(\w+)"\.gt\.${value}\)$`);
		const m = re.exec(expr);
		if (!m) throw new Error(`Fake server: unsupported or(${expr})`);
		const unquote = (v: string) => v.replace(/\\(.)/g, '$1');
		const [mod, after, same, pk, id] = [m[1], unquote(m[2]), unquote(m[3]), m[4], unquote(m[5])];
		this.#filters.push((r) => String(r[mod]) > after || (String(r[mod]) === same && String(r[pk]) > id));
		return this;
	}
	order(col: string, opts: { ascending: boolean }) {
		this.#orders.push([col, opts.ascending]);
		return this;
	}
	limit(n: number) {
		this.#limit = n;
		return this;
	}

	#run(): Result {
		const { server, name } = this;
		if (server.offline) return { data: null, error: { message: 'Failed to fetch' } };
		const t = server.table(name);
		if (this.mode.insert) {
			const doc = this.mode.insert;
			const refused = server.refuse?.(name, doc);
			if (refused) return { data: null, error: refused };
			if (t.has(doc.id as string)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
			const row = { ...doc, _modified: server.stamp() };
			t.set(doc.id as string, row);
			server.changed(name);
			return { data: [{ ...row }], error: null };
		}
		let rows = [...t.values()].filter((r) => !server.hidden.has(r.id as string) && this.#filters.every((f) => f(r)));
		if (this.mode.update) {
			const refused = server.refuse?.(name, this.mode.update);
			if (refused) return { data: null, error: refused };
			rows = rows.filter((r) => !server.hideFromUpdates.has(r.id as string));
			for (const r of rows) Object.assign(r, this.mode.update, { _modified: server.stamp() });
			if (rows.length) server.changed(name);
		}
		rows.sort((a, b) => {
			for (const [col, asc] of this.#orders) {
				const c = String(a[col]).localeCompare(String(b[col]));
				if (c) return asc ? c : -c;
			}
			return 0;
		});
		return { data: rows.slice(0, this.#limit).map((r) => ({ ...r })), error: null };
	}

	then<A = Result, B = never>(
		onFulfilled?: ((v: Result) => A | PromiseLike<A>) | null,
		onRejected?: ((e: unknown) => B | PromiseLike<B>) | null
	): PromiseLike<A | B> {
		return Promise.resolve()
			.then(() => this.#run())
			.then(onFulfilled, onRejected);
	}
}

function fakeClient(server: FakeServer) {
	const channels = new Set<() => void>();
	return {
		auth: {
			getSession: async () => ({ data: { session: { user: { id: 'u1', email: 'me@example.com' } } } }),
			onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } })
		},
		from: (name: string) => ({
			select: () => new Query(server, name),
			insert: (doc: Row) => new Query(server, name, { insert: doc }),
			update: (row: Row) => new Query(server, name, { update: row })
		}),
		channel: () => {
			let table = '';
			let onChange = () => {};
			const channel = {
				on: (_type: string, filter: { table: string }, cb: () => void) => {
					table = filter.table;
					onChange = cb;
					return channel;
				},
				subscribe: (cb?: (status: string) => void) => {
					const stop = server.listen((t) => t === table && onChange());
					channels.add(stop);
					(channel as { stop?: () => void }).stop = stop;
					setTimeout(() => cb?.('SUBSCRIBED'));
					return channel;
				}
			};
			return channel;
		},
		removeChannel: (channel: { stop?: () => void }) => channel.stop?.()
	};
}

// ------------------------------------------------------------------ one collection

const opened: LocalDatabase<any>[] = [];
const replications: SupabaseReplication<any>[] = [];
afterEach(async () => {
	for (const r of replications.splice(0)) await r.cancel();
	for (const db of opened.splice(0)) await db.remove();
});

const task = (id: string, fields: Partial<TaskDoc> = {}): TaskDoc => ({
	id,
	project_id: 'p1',
	title: id,
	external_ref: '',
	done: false,
	updated_at: 1,
	...fields
});

async function taskDevice(server: FakeServer, options: { retryMs?: number; blocked?: Set<string> } = {}) {
	const db = await openLocalDatabase<{ tasks: TaskDoc }>({
		name: `dev${Math.random().toString(36).slice(2, 8)}`,
		collections: ['tasks'],
		schemas: { tasks: schemas.tasks },
		storage: memoryBackend(),
		replicated: true,
		multiTab: false
	});
	opened.push(db);
	const errors: ReplicationError[] = [];
	const rep = new SupabaseReplication<TaskDoc>({
		client: fakeClient(server),
		collection: db.collections.tasks,
		retryMs: options.retryMs ?? 50,
		beforePush: (doc) => (options.blocked?.has(doc.id) ? null : doc),
		onError: (err) => errors.push(err)
	});
	replications.push(rep);
	rep.start();
	return { tasks: db.collections.tasks, rep, errors };
}

describe('SupabaseReplication', () => {
	it('pushes new rows, changes and removals, and pulls rows changed elsewhere', async () => {
		const server = new FakeServer();
		const { tasks, rep } = await taskDevice(server);

		await tasks.upsert(task('t1'));
		await rep.awaitInSync();
		expect(server.table('tasks').get('t1')).toMatchObject({ title: 't1', _deleted: false });
		expect(tasks.hasPending).toBe(false);

		await tasks.patch('t1', { title: 'Renamed', updated_at: 2 });
		await rep.awaitInSync();
		expect(server.table('tasks').get('t1')).toMatchObject({ title: 'Renamed' });

		// Realtime tells this device about a row written on another one.
		server.write('tasks', task('t2', { title: 'From elsewhere', updated_at: 3 }));
		await eventually(() => tasks.get('t2')?.title === 'From elsewhere');

		await tasks.remove('t1', { updated_at: 4 });
		await rep.awaitInSync();
		expect(server.table('tasks').get('t1')).toMatchObject({ _deleted: true, updated_at: 4 });
		// Pushed, so nothing is kept of it here.
		expect(tasks.record('t1')).toBeUndefined();

		server.write('tasks', { id: 't2', _deleted: true, updated_at: 5 });
		await eventually(() => tasks.get('t2') === undefined);
	});

	it('resolves conflicts by last write wins, ties going to the server', async () => {
		const server = new FakeServer();
		const a = await taskDevice(server);
		const b = await taskDevice(server);
		await a.tasks.upsert(task('t1', { updated_at: 1 }));
		await a.rep.awaitInSync();
		await eventually(() => b.tasks.get('t1'));

		// Both change the row while each other's change hasn't arrived: the later edit wins on both.
		await b.rep.cancel();
		await a.tasks.patch('t1', { title: 'A', updated_at: 10 });
		await a.rep.awaitInSync();
		await b.tasks.patch('t1', { title: 'B', updated_at: 20 });
		const b2 = new SupabaseReplication<TaskDoc>({ client: fakeClient(server), collection: b.tasks, retryMs: 50 });
		replications.push(b2);
		b2.start();
		await b2.awaitInSync();
		expect(server.table('tasks').get('t1')).toMatchObject({ title: 'B', updated_at: 20 });
		await eventually(() => a.tasks.get('t1')?.title === 'B');

		// An older local edit loses to the server's newer row.
		await b2.cancel();
		await b.tasks.patch('t1', { title: 'Old', updated_at: 5 });
		server.write('tasks', { id: 't1', title: 'Server', updated_at: 30 });
		const b3 = new SupabaseReplication<TaskDoc>({ client: fakeClient(server), collection: b.tasks, retryMs: 50 });
		replications.push(b3);
		b3.start();
		await b3.awaitInSync();
		expect(b.tasks.get('t1')?.title).toBe('Server');
		expect(server.table('tasks').get('t1')?.title).toBe('Server');
	});

	it('keeps pushing the other rows while one is refused, and sends the refused one again once it changes', async () => {
		const server = new FakeServer();
		let refusing = true;
		server.refuse = (_t, row) =>
			refusing && row.id === 'bad' ? { code: '42501', message: 'new row violates row-level security policy' } : null;
		const { tasks, rep, errors } = await taskDevice(server);
		await tasks.bulkUpsert([task('bad'), task('good')]);
		await eventually(() => server.table('tasks').has('good') && errors.length > 0);
		expect(errors[0]).toMatchObject({ direction: 'push', code: '42501', docId: 'bad' });
		expect(server.table('tasks').has('bad')).toBe(false);

		// A refusal isn't retried on a timer: the replication counts as in sync, apart from that row.
		await rep.awaitInSync();
		expect(rep.refusedDocs().map((d) => d.id)).toEqual(['bad']);
		await new Promise((r) => setTimeout(r, 150));
		expect(errors).toHaveLength(1);

		// Changing the row sends it again.
		refusing = false;
		await tasks.patch('bad', { title: 'fixed', updated_at: 2 });
		await eventually(() => server.table('tasks').get('bad')?.title === 'fixed');
		expect(rep.refusedDocs()).toEqual([]);
	});

	it('sends a refused row again on reSync', async () => {
		const server = new FakeServer();
		let refusing = true;
		server.refuse = (_t, row) => (refusing && row.id === 'bad' ? { code: '42501', message: 'refused' } : null);
		const { tasks, rep, errors } = await taskDevice(server);
		await tasks.upsert(task('bad'));
		await eventually(() => errors.length > 0);
		refusing = false;
		rep.reSync();
		await eventually(() => server.table('tasks').has('bad'));
	});

	it('reports an update that row level security filters out as a refusal, not a conflict', async () => {
		const server = new FakeServer();
		const { tasks, rep, errors } = await taskDevice(server);
		await tasks.upsert(task('t1'));
		await rep.awaitInSync();
		// From now on this user can read t1 but not update it (as a viewer): Postgres updates no row
		// and reports no error.
		server.hideFromUpdates.add('t1');
		await tasks.patch('t1', { title: 'mine', updated_at: 2 });
		await eventually(() => errors.length > 0);
		expect(errors[0]).toMatchObject({ direction: 'push', code: '42501', docId: 't1' });
		expect(server.table('tasks').get('t1')?.title).toBe('t1');
		await rep.awaitInSync();
		expect(rep.refusedDocs().map((d) => d.id)).toEqual(['t1']);
	});

	it("reports an insert whose id belongs to a row it can't read as a refusal", async () => {
		const server = new FakeServer();
		server.write('tasks', task('taken', { project_id: 'someone-else' }));
		server.hidden.add('taken');
		const { tasks, rep, errors } = await taskDevice(server);
		await tasks.upsert(task('taken'));
		await eventually(() => errors.length > 0);
		expect(errors[0]).toMatchObject({ direction: 'push', code: '42501', docId: 'taken' });
		await rep.awaitInSync();
	});

	it('waits longer after each failed retry, up to maxRetryMs', async () => {
		const server = new FakeServer();
		server.offline = true;
		const db = await openLocalDatabase<{ tasks: TaskDoc }>({
			name: `backoff${Math.random().toString(36).slice(2, 8)}`,
			collections: ['tasks'],
			schemas: { tasks: schemas.tasks },
			storage: memoryBackend(),
			replicated: true,
			multiTab: false
		});
		opened.push(db);
		const times: number[] = [];
		const rep = new SupabaseReplication<TaskDoc>({
			client: fakeClient(server),
			collection: db.collections.tasks,
			live: false,
			retryMs: 20,
			maxRetryMs: 80,
			onError: () => times.push(Date.now())
		});
		replications.push(rep);
		rep.start();
		await eventually(() => times.length >= 5, 3000);
		const gaps = times.slice(1).map((t, i) => t - times[i]);
		// 20, 40, 80, 80 ms (timers may run a little late, never early).
		expect(gaps[0]).toBeGreaterThanOrEqual(18);
		expect(gaps[1]).toBeGreaterThanOrEqual(38);
		expect(gaps[2]).toBeGreaterThanOrEqual(78);
		expect(gaps[3]).toBeGreaterThanOrEqual(78);
		expect(gaps[3]).toBeLessThan(400);

		// Back online: it catches up, and the next failure starts from retryMs again.
		server.offline = false;
		await rep.awaitInSync();
	});

	it('pulls a row whose transaction committed after a later-stamped row was pulled', async () => {
		const server = new FakeServer();
		const { tasks } = await taskDevice(server);
		const early = server.stamp();
		server.write('tasks', task('later', { title: 'later' }));
		await eventually(() => tasks.get('later'));
		// A transaction stamped before 'later' commits only now.
		server.table('tasks').set('late', { ...task('late'), _deleted: false, _modified: early });
		server.changed('tasks');
		await eventually(() => tasks.get('late'));
	});

	it('waits for the connection to come back', async () => {
		const server = new FakeServer();
		server.offline = true;
		const { tasks, rep, errors } = await taskDevice(server);
		await tasks.upsert(task('t1'));
		await eventually(() => errors.length > 0);
		expect(tasks.hasPending).toBe(true);
		server.offline = false;
		await rep.awaitInSync();
		expect(server.table('tasks').has('t1')).toBe(true);
	});

	it('never pushes a row beforePush turns down', async () => {
		const server = new FakeServer();
		const { tasks, rep } = await taskDevice(server, { blocked: new Set(['t1']) });
		await tasks.upsert(task('t1'));
		await tasks.upsert(task('t2'));
		await rep.awaitInSync();
		expect([...server.table('tasks').keys()]).toEqual(['t2']);
		expect(tasks.hasPending).toBe(false);
	});

	it("pushes a change made in another tab while this tab's push of the row was under way", async () => {
		const server = new FakeServer();
		const storage = memoryBackend();
		const tab = async () => {
			const db = await openLocalDatabase<{ tasks: TaskDoc }>({
				name: 'two-tabs',
				collections: ['tasks'],
				schemas: { tasks: schemas.tasks },
				storage,
				replicated: true,
				multiTab: true
			});
			opened.push(db);
			return db.collections.tasks;
		};
		const a = await tab();
		const b = await tab();
		// Tab A replicates; its push of t1 waits until tab B has changed the row.
		let release = () => {};
		const gate = new Promise<void>((r) => (release = r));
		const rep = new SupabaseReplication<TaskDoc>({
			client: fakeClient(server),
			collection: a,
			retryMs: 50,
			beforePush: async (doc) => {
				await gate;
				return doc;
			}
		});
		replications.push(rep);
		rep.start();

		await a.upsert(task('t1', { title: 'one' }));
		await eventually(() => b.get('t1'));
		await b.patch('t1', { title: 'two', updated_at: 2 });
		release();
		await eventually(() => server.table('tasks').get('t1')?.title === 'two');
		await rep.awaitInSync();
		expect(a.hasPending).toBe(false);
		await eventually(() => !b.hasPending);
	});

	it('pulls in batches and resumes from its checkpoint', async () => {
		const server = new FakeServer();
		for (let i = 0; i < 450; i++) server.write('tasks', task(`t${String(i).padStart(3, '0')}`));
		const { tasks, rep } = await taskDevice(server);
		await rep.awaitInSync();
		expect(tasks.count()).toBe(450);
		await rep.cancel();

		server.write('tasks', task('t999', { title: 'Later' }));
		const again = new SupabaseReplication<TaskDoc>({ client: fakeClient(server), collection: tasks, live: false });
		replications.push(again);
		again.start();
		await again.awaitInSync();
		expect(tasks.get('t999')?.title).toBe('Later');
	});

	it('quotes checkpoint ids, so commas, parentheses and quotes in ids are pulled once each', async () => {
		const server = new FakeServer();
		const ids = ['a,b', 'c)d', 'e"f', 'g\\h', 'plain'];
		for (const id of ids) server.write('tasks', task(id));
		const { tasks } = await taskDevice(server);
		const one = new SupabaseReplication<TaskDoc>({
			client: fakeClient(server),
			collection: tasks,
			live: false,
			pullBatchSize: 1
		});
		replications.push(one);
		one.start();
		await one.awaitInSync();
		expect(
			tasks
				.find()
				.map((t) => t.id)
				.sort()
		).toEqual([...ids].sort());
	});

	it('sends a row removed before it was ever pushed as a removal, then forgets it', async () => {
		const server = new FakeServer();
		server.offline = true;
		const { tasks, rep } = await taskDevice(server);
		await tasks.upsert(task('t1'));
		await tasks.remove('t1', { updated_at: 2 });
		server.offline = false;
		rep.reSync();
		await rep.awaitInSync();
		expect(server.table('tasks').get('t1')).toMatchObject({ _deleted: true, updated_at: 2 });
		expect(tasks.record('t1')).toBeUndefined();
	});

	it('pushes a row again as new when the server no longer has it', async () => {
		const server = new FakeServer();
		const { tasks, rep } = await taskDevice(server);
		await tasks.upsert(task('t1'));
		await rep.awaitInSync();
		server.table('tasks').delete('t1');
		await tasks.patch('t1', { title: 'Back', updated_at: 2 });
		await rep.awaitInSync();
		expect(server.table('tasks').get('t1')).toMatchObject({ title: 'Back', _deleted: false });
	});

	it('stops for good when cancelled: waiters are released and nothing more is reported', async () => {
		const server = new FakeServer();
		server.offline = true;
		const { tasks, rep, errors } = await taskDevice(server);
		await tasks.upsert(task('t1'));
		await eventually(() => errors.length > 0);
		const waiting = rep.awaitInSync();
		await rep.cancel();
		await waiting;
		const seen = errors.length;
		server.offline = false;
		await new Promise((r) => setTimeout(r, 200)); // several retry periods
		expect(errors.length).toBe(seen);
		expect(server.table('tasks').size).toBe(0);
		// The change is still stored, for the next replication to push.
		expect(tasks.hasPending).toBe(true);
	});
});

// ------------------------------------------------------------------ the store's cloud sync

const syncs: CloudSync<Docs>[] = [];
afterEach(async () => {
	for (const s of syncs.splice(0)) await s.signOut().catch(() => {});
});

async function device(server: FakeServer) {
	const client = fakeClient(server);
	const api = {
		configured: true,
		schema: 'demo',
		mayHaveSession: () => true,
		loadClient: async () => client,
		getClient: () => client,
		signOut: async () => {}
	} as unknown as SupabaseApi;
	const app = new AppState<Docs>();
	const cloud = new CloudSync<Docs>({
		appKey: `r${Math.random().toString(36).slice(2, 8)}`,
		schema: { collections, schemas, container: 'projects', containerField: 'project_id' },
		app,
		supabase: api,
		storage: memoryBackend()
	});
	syncs.push(cloud);
	await cloud.init();
	return { app, cloud };
}

describe('cloud sync against a Supabase-like server', () => {
	it('pushes local rows, pulls rows written elsewhere, syncs deletions and clears pending', async () => {
		const server = new FakeServer();
		const { app, cloud } = await device(server);
		const projects = app.cloud!.db.collections.projects;

		cloud.markPending('p1');
		await projects.upsert({ id: 'p1', name: 'Plan', created_at: 1, updated_at: 1 });
		await eventually(() => server.table('projects').get('p1')?.name === 'Plan');
		await eventually(() => !cloud.hasPending('p1'));
		expect(cloud.lastSync).not.toBeNull();

		server.write('projects', { id: 'p1', name: 'Plan B', created_at: 1, updated_at: 2 });
		server.write('tasks', { id: 't1', project_id: 'p1', title: 'Draft', external_ref: '', done: false, updated_at: 2 });
		await cloud.forceResync();
		await eventually(() => projects.get('p1')?.name === 'Plan B');
		await eventually(() => app.cloud!.db.collections.tasks.get('t1')?.title === 'Draft');

		await projects.patch('p1', { name: 'Plan C', updated_at: 3 });
		await eventually(() => server.table('projects').get('p1')?.name === 'Plan C');

		await projects.remove('p1', { updated_at: 4 });
		await eventually(() => server.table('projects').get('p1')?._deleted === true);
	}, 20_000);

	it('never pushes the removal of a container that was only removed from this device', async () => {
		const server = new FakeServer();
		const { app, cloud } = await device(server);
		const ds = app.cloud!;
		await ds.db.collections.projects.upsert({ id: 'p1', name: 'Shared', created_at: 1, updated_at: 1 });
		await ds.db.collections.tasks.upsert(task('t1'));
		await eventually(() => server.table('tasks').has('t1') && server.table('projects').has('p1'));

		// What leaving a shared container does: block it, then remove its rows here.
		cloud.block('p1');
		await ds.db.collections.tasks.remove('t1', { updated_at: 5 });
		await ds.db.collections.projects.remove('p1', { updated_at: 5 });
		await cloud.forceResync();
		await eventually(() => !ds.db.collections.tasks.hasPending && !ds.db.collections.projects.hasPending);
		expect(server.table('projects').get('p1')?._deleted).toBe(false);
		expect(server.table('tasks').get('t1')?._deleted).toBe(false);
		expect(ds.db.collections.tasks.get('t1')).toBeUndefined();
	});

	it('shows a refused write until dismissed', async () => {
		const server = new FakeServer();
		server.refuse = () => ({ code: 'P0001', message: 'A project needs an owner' });
		const { app, cloud } = await device(server);
		await app.cloud!.db.collections.projects.upsert({ id: 'p1', name: 'Plan', created_at: 1, updated_at: 1 });
		await eventually(() => cloud.rejectedWrite);
		expect(cloud.rejectedWrite).toBe('A project needs an owner');
	});

	it('keeps a container with a refused row marked unsynced, while others settle', async () => {
		const server = new FakeServer();
		server.refuse = (_t, row) => (row.id === 'bad' ? { code: '42501', message: 'refused' } : null);
		const { app, cloud } = await device(server);
		const ds = app.cloud!;
		await ds.db.collections.projects.bulkUpsert([
			{ id: 'p1', name: 'Fine', created_at: 1, updated_at: 1 },
			{ id: 'p2', name: 'Other', created_at: 1, updated_at: 1 }
		]);
		await eventually(() => server.table('projects').has('p1') && server.table('projects').has('p2'));
		cloud.markPending('p1');
		cloud.markPending('p2');
		await ds.db.collections.tasks.bulkUpsert([task('ok', { project_id: 'p1' }), task('bad', { project_id: 'p2' })]);
		await eventually(() => server.table('tasks').has('ok') && cloud.rejectedWrite);
		await eventually(() => !cloud.hasPending('p1'));
		expect(cloud.hasPending('p2')).toBe(true);
	});
});
