import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppState } from '../lib/app.svelte.js';
import { CloudSync } from '../lib/cloud.svelte.js';
import { memoryBackend } from '../lib/local-db/backend.js';
import type { SupabaseApi } from '../lib/supabase.js';
import { collections, schemas, type Docs } from './fixture.js';

const storage = memoryBackend();

/** Each collection's replication options, captured instead of talking to Supabase. */
const replications = vi.hoisted(() => new Map<string, { options: any }>());

vi.mock('../lib/local-db/replication.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../lib/local-db/replication.js')>();
	class SupabaseReplication {
		constructor(options: any) {
			replications.set(options.table, { options });
		}
		start() {}
		async cancel() {}
		reSync() {}
		async awaitInSync() {}
		refusedDocs() {
			return [];
		}
	}
	return { ...actual, SupabaseReplication };
});

function signedInCloud(appKey = `c${Math.random().toString(36).slice(2, 8)}`, app = new AppState<Docs>()) {
	const client = {
		auth: {
			getSession: async () => ({ data: { session: { user: { id: 'u1', email: 'me@example.com' } } } }),
			onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } })
		}
	};
	const api = {
		configured: true,
		schema: 'demo',
		mayHaveSession: () => true,
		loadClient: async () => client,
		getClient: () => client
	} as unknown as SupabaseApi;
	return new CloudSync<Docs>({
		appKey,
		schema: { collections, schemas, container: 'projects', containerField: 'project_id' },
		app,
		supabase: api,
		roles: true,
		storage
	});
}

const push = (name: string, doc: object) => replications.get(name)!.options.beforePush(doc);
const sent = (name: string, doc: { id: string }) => replications.get(name)!.options.onSent(doc);
const received = (name: string, doc: { id: string }) => replications.get(name)!.options.onReceived(doc);
/**
 * 'done' once `p` settles, else 'waiting' after 200 ms. The window is wide so a slow runner can't
 * turn a push that should finish into 'waiting', nor make a push that should be held look held
 * only because it was slow.
 */
const settled = async <T>(p: Promise<T>) =>
	Promise.race([p.then(() => 'done'), new Promise((r) => setTimeout(() => r('waiting'), 200))]);

describe('pushing a new cloud container', () => {
	afterEach(() => {
		vi.useRealTimers();
		replications.clear();
	});

	it("holds its other rows until the container's own row has been sent", async () => {
		const cloud = signedInCloud();
		await cloud.init();
		cloud.expectNewContainer('p1');

		const task = { id: 't1', project_id: 'p1', title: 'Plan', external_ref: '', done: false, updated_at: 1 };
		const pending = push('tasks', task);
		expect(await settled(pending)).toBe('waiting');
		// The container row itself never waits, and other containers' rows go straight through.
		expect(await push('projects', { id: 'p1', name: 'A', created_at: 1, updated_at: 1 })).toMatchObject({ id: 'p1' });
		expect(await push('tasks', { ...task, id: 't2', project_id: 'p2' })).toMatchObject({ id: 't2' });

		sent('projects', { id: 'p1' });
		expect(await pending).toEqual(task);
		// Once sent, later rows don't wait.
		expect(await settled(push('notes', { id: 'n1', project_id: 'p1', seq: 1, mentions: '', updated_at: 1 }))).toBe(
			'done'
		);
	});

	it('keeps holding them back after a restart, until the container row comes back from Supabase', async () => {
		const apps = [new AppState<Docs>(), new AppState<Docs>(), new AppState<Docs>()];
		const first = signedInCloud('restart', apps[0]);
		await first.init();
		first.expectNewContainer('p1');

		// The app closes before the container row is sent, then starts again.
		const cloud = signedInCloud('restart', apps[1]);
		await cloud.init();
		const pending = push('tasks', { id: 't1', project_id: 'p1' });
		expect(await settled(pending)).toBe('waiting');
		received('projects', { id: 'p1' });
		expect(await pending).toMatchObject({ id: 't1' });

		// Forgotten once it arrived: the next start doesn't wait for it.
		const again = signedInCloud('restart', apps[2]);
		await again.init();
		expect(await settled(push('tasks', { id: 't2', project_id: 'p1' }))).toBe('done');
		for (const app of apps) await app.cloud?.db.remove();
	});

	it('stops waiting after a while, so a refused container row never blocks the rest', async () => {
		const cloud = signedInCloud();
		await cloud.init();
		cloud.expectNewContainer('p1');
		vi.useFakeTimers();
		const pending = push('tasks', { id: 't1', project_id: 'p1' });
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await pending).toMatchObject({ id: 't1' });
	});
});

describe('starting with a stored session', () => {
	afterEach(() => replications.clear());

	function cloudWithSlowSession(storedUser: { id: string; email: string } | null) {
		let answer!: (session: { user: { id: string; email: string } } | null) => void;
		const session = new Promise<{ user: { id: string; email: string } } | null>((r) => (answer = r));
		const client = {
			auth: {
				getSession: async () => ({ data: { session: await session } }),
				onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } })
			}
		};
		const app = new AppState<Docs>();
		const api = {
			configured: true,
			schema: 'demo',
			mayHaveSession: () => true,
			storedUser: () => storedUser,
			loadClient: async () => client,
			getClient: () => client
		} as unknown as SupabaseApi;
		const cloud = new CloudSync<Docs>({
			appKey: `c${Math.random().toString(36).slice(2, 8)}`,
			schema: { collections, schemas, container: 'projects', containerField: 'project_id' },
			app,
			supabase: api,
			roles: true,
			storage,
			sessionWaitMs: 30
		});
		return { cloud, app, answer };
	}

	it("opens this device's cloud data when Supabase is slow to confirm the session", async () => {
		const { cloud, app, answer } = cloudWithSlowSession({ id: 'u1', email: 'me@example.com' });
		await cloud.init();
		expect(cloud.user?.id).toBe('u1');
		expect(app.cloud).not.toBeNull();
		const opened = app.cloud;
		// Confirmed later for the same user: the same data set carries on.
		answer({ user: { id: 'u1', email: 'me@example.com' } });
		await vi.waitFor(() => expect(cloud.user?.email).toBe('me@example.com'));
		await new Promise((r) => setTimeout(r, 50));
		expect(app.cloud).toBe(opened);
		await app.cloud?.db.remove();
	});

	// A refresh token revoked elsewhere: the device's data stays, and the user is asked to sign in again.
	it('marks the session expired when Supabase says the stored one is gone', async () => {
		const { cloud, app, answer } = cloudWithSlowSession({ id: 'u1', email: 'me@example.com' });
		await cloud.init();
		answer(null);
		try {
			await vi.waitFor(() => expect(cloud.sessionExpired).toBe(true));
		} finally {
			await app.cloud?.db.remove();
		}
	});

	it('waits for Supabase when no session is stored', async () => {
		const { cloud, app, answer } = cloudWithSlowSession(null);
		await cloud.init();
		expect(app.cloud).toBeNull();
		answer({ user: { id: 'u2', email: 'you@example.com' } });
		await vi.waitFor(() => expect(cloud.user?.id).toBe('u2'));
		expect(app.cloud).not.toBeNull();
		await app.cloud?.db.remove();
	});
});
