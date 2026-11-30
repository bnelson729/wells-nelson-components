import type { LocalCollection, RemoteRow } from './database.js';

/**
 * The parts of a supabase-js client replication uses: `from()` for pulls and pushes, and
 * realtime channels to hear about changes made elsewhere.
 */
export interface ReplicationClient {
	from(table: string): any;
	channel(name: string, opts?: any): any;
	removeChannel(channel: any): unknown;
}

/** A pull or push that failed. `code` is Postgres's (e.g. 42501 for row level security). */
export class ReplicationError extends Error {
	constructor(
		readonly direction: 'pull' | 'push',
		readonly table: string,
		readonly cause: unknown,
		readonly code?: string,
		readonly docId?: string
	) {
		super(
			(cause as { message?: string })?.message ?? (typeof cause === 'string' ? cause : `Couldn't ${direction} ${table}`)
		);
		this.name = 'ReplicationError';
	}
}

export interface SupabaseReplicationOptions<T extends { id: string }> {
	client: ReplicationClient;
	/** The Postgres table (default: the collection's name). */
	table?: string;
	/** The Postgres schema realtime listens on (default 'public'); `from()` follows the client's own. */
	schema?: string;
	collection: LocalCollection<T>;
	/** Rows per pull request (default 200). */
	pullBatchSize?: number;
	/** Rows pushed at once (default 50). */
	pushBatchSize?: number;
	/** Wait after a failure before trying again (default 10 s). */
	retryMs?: number;
	/** Listen for changes made elsewhere and pull them (default true). */
	live?: boolean;
	/**
	 * Before a row is pushed: return it (possibly changed), or null to never push this version.
	 * May wait, e.g. until the row's container has reached the server.
	 */
	beforePush?: (doc: T) => Promise<T | null> | T | null;
	/** A row came from the server (pulled), whether or not it changed anything here. */
	onReceived?: (doc: T) => void;
	/** The server accepted a pushed row. */
	onSent?: (doc: T) => void;
	onError?: (err: ReplicationError) => void;
	/** Busy pulling or pushing, or not. */
	onActive?: (active: boolean) => void;
}

const MODIFIED = '_modified';
const DELETED = '_deleted';
const DUPLICATE_KEY = '23505';

function toRemote(row: Record<string, unknown>): RemoteRow {
	const doc = { ...row };
	delete doc[MODIFIED];
	delete doc[DELETED];
	return { doc, deleted: !!row[DELETED], modified: String(row[MODIFIED]) };
}

type Checkpoint = { id: string; modified: string };

/** A value in a PostgREST logical filter: double-quoted, with `\` and `"` escaped. */
const quote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Keeps one collection of a replicated `LocalDatabase` and one Supabase table in step, with the
 * tables `generateMigration` creates (`_deleted` soft deletes; `_modified`, set by a trigger, as
 * the checkpoint):
 *
 * - **Pull**: every row modified since the last checkpoint, oldest first, in batches; on start,
 *   on `reSync()`, and (live) whenever realtime reports a change to the table.
 * - **Push**: every row with a local change, each sent as an insert or as an update that only
 *   applies while the server still holds the version the change was made on (its `_modified`).
 *   When it doesn't, the server's row is fetched and last write wins decides (newer
 *   `updated_at`; ties to the server): the local change is pushed again on top of it, or dropped.
 * - A failure (offline, refused) is reported through `onError` and tried again after `retryMs`.
 *   A refused row doesn't hold back the others.
 */
export class SupabaseReplication<T extends { id: string }> {
	readonly table: string;
	#o: SupabaseReplicationOptions<T>;
	#coll: LocalCollection<T>;
	#channel: unknown = null;
	#unsubscribe: (() => void) | null = null;
	#running: Promise<void> | null = null;
	#again = false;
	#wantPull = true;
	#failed = false;
	#cancelled = false;
	#started = false;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#pullTimer: ReturnType<typeof setTimeout> | undefined;
	#waiters: (() => void)[] = [];

	constructor(options: SupabaseReplicationOptions<T>) {
		this.#o = options;
		this.#coll = options.collection;
		this.table = options.table ?? options.collection.name;
	}

	get cancelled() {
		return this.#cancelled;
	}

	/** Start pulling and pushing (and listening, when live). */
	start() {
		if (this.#started || this.#cancelled) return;
		this.#started = true;
		this.#unsubscribe = this.#coll.subscribe(() => this.#kick());
		const stopOnClose = this.#coll.db.onClose(() => void this.cancel());
		const unsubscribe = this.#unsubscribe;
		this.#unsubscribe = () => {
			unsubscribe();
			stopOnClose();
		};
		if (this.#o.live ?? true) {
			const id = Math.random().toString(36).slice(2, 10);
			this.#channel = this.#o.client
				.channel(`wn-db-${this.table}-${id}`)
				.on('postgres_changes', { event: '*', schema: this.#o.schema ?? 'public', table: this.table }, () =>
					this.#schedulePull()
				)
				.subscribe((status: string) => {
					// (Re)connected: anything missed while away is pulled.
					if (status === 'SUBSCRIBED') this.#schedulePull();
				});
		}
		this.#kick();
	}

	/** Stop for good; anything still pending stays stored and is pushed by the next replication. */
	async cancel() {
		if (this.#cancelled) return;
		this.#cancelled = true;
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#pullTimer);
		this.#unsubscribe?.();
		if (this.#channel) {
			try {
				await this.#o.client.removeChannel(this.#channel);
			} catch {
				// Already gone.
			}
		}
		await this.#running?.catch(() => undefined);
		this.#release();
	}

	/** Pull now and push anything pending, e.g. back online or on "Sync now". */
	reSync() {
		clearTimeout(this.#retryTimer);
		this.#wantPull = true;
		this.#kick();
	}

	/**
	 * Resolves once nothing is left to pull or push (immediately when that's already so). While
	 * pushes keep failing it waits for the retries.
	 */
	awaitInSync(): Promise<void> {
		if (this.#cancelled || this.#inSync()) return Promise.resolve();
		return new Promise((resolve) => {
			this.#waiters.push(resolve);
			if (!this.#running && !this.#retryTimer) this.#kick();
		});
	}

	#inSync() {
		return !this.#running && !this.#wantPull && !this.#failed && !this.#coll.hasPending;
	}

	#release() {
		for (const fn of this.#waiters.splice(0)) fn();
	}

	#schedulePull() {
		this.#wantPull = true;
		clearTimeout(this.#pullTimer);
		// Realtime reports each row; one pull catches up on a burst of them.
		this.#pullTimer = setTimeout(() => this.#kick(), 50);
	}

	#kick() {
		if (this.#cancelled || !this.#started) return;
		if (this.#running) {
			this.#again = true;
			return;
		}
		this.#running = this.#run().finally(() => {
			this.#running = null;
			this.#o.onActive?.(false);
			if (this.#again && !this.#cancelled) {
				this.#again = false;
				this.#kick();
			} else if (this.#inSync()) this.#release();
		});
	}

	async #run() {
		this.#o.onActive?.(true);
		this.#failed = false;
		do {
			this.#again = false;
			if (this.#cancelled) return;
			try {
				if (this.#wantPull) {
					this.#wantPull = false;
					await this.#pull();
				}
				const errors = await this.#push();
				// Stopped meanwhile (e.g. signed out and the database closed): nothing to report or retry.
				if (this.#cancelled) return;
				if (errors.length) {
					for (const err of errors) this.#o.onError?.(err);
					this.#retryLater();
					return;
				}
			} catch (err) {
				if (this.#cancelled) return;
				this.#wantPull = true;
				this.#o.onError?.(err instanceof ReplicationError ? err : new ReplicationError('pull', this.table, err));
				this.#retryLater();
				return;
			}
		} while (this.#again || this.#wantPull);
	}

	#retryLater() {
		if (this.#cancelled) return;
		this.#failed = true;
		clearTimeout(this.#retryTimer);
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = undefined;
			this.#wantPull = true;
			this.#kick();
		}, this.#o.retryMs ?? 10_000);
	}

	// ------------------------------------------------------------ pull

	async #pull() {
		const key = `checkpoint:${this.table}`;
		const batch = this.#o.pullBatchSize ?? 200;
		let checkpoint = this.#coll.db.getMeta<Checkpoint>(key);
		for (;;) {
			let query = this.#o.client.from(this.table).select('*');
			if (checkpoint) {
				const { modified, id } = checkpoint;
				// modified > :m OR (modified = :m AND id > :id). Values are quoted, so an id with a comma
				// or a parenthesis can't break PostgREST's filter syntax.
				query = query.or(
					`"${MODIFIED}".gt.${quote(modified)},and("${MODIFIED}".eq.${quote(modified)},"id".gt.${quote(id)})`
				);
			}
			const { data, error } = await query
				.order(MODIFIED, { ascending: true })
				.order('id', { ascending: true })
				.limit(batch);
			if (error) throw new ReplicationError('pull', this.table, error, error.code);
			const rows = (data ?? []) as Record<string, unknown>[];
			if (this.#cancelled || rows.length === 0) return;
			await this.#coll.applyRemote(rows.map(toRemote));
			for (const r of rows) this.#o.onReceived?.(toRemote(r).doc as T);
			const last = rows[rows.length - 1];
			checkpoint = { id: String(last.id), modified: String(last[MODIFIED]) };
			await this.#coll.db.setMeta(key, checkpoint);
			if (rows.length < batch) return;
		}
	}

	// ------------------------------------------------------------ push

	async #push(): Promise<ReplicationError[]> {
		const errors: ReplicationError[] = [];
		const failed = new Set<string>();
		const batch = this.#o.pushBatchSize ?? 50;
		for (;;) {
			if (this.#cancelled) return errors;
			const rows = this.#coll.pending(batch, failed);
			if (rows.length === 0) return errors;
			await Promise.all(
				rows.map(async (r) => {
					try {
						await this.#pushOne(r.id);
					} catch (err) {
						failed.add(r.id);
						errors.push(
							err instanceof ReplicationError ? err : new ReplicationError('push', this.table, err, undefined, r.id)
						);
					}
				})
			);
		}
	}

	async #fetch(id: string): Promise<Record<string, unknown> | null> {
		const { data, error } = await this.#o.client.from(this.table).select('*').eq('id', id).limit(1);
		if (error) throw new ReplicationError('push', this.table, error, error.code, id);
		return (data?.[0] as Record<string, unknown>) ?? null;
	}

	async #pushOne(id: string) {
		// A few rounds at most: each conflict either drops our change or rebases it on the server's.
		for (let attempt = 0; attempt < 5; attempt++) {
			const rec = this.#coll.record(id);
			if (!rec?.dirty || this.#cancelled) return;
			let doc = rec.doc as T;
			if (this.#o.beforePush) {
				const out = await this.#o.beforePush(doc);
				if (out === null) return this.#coll.markPushed(id, rec.rev, null, true);
				doc = out;
			}
			const row = { ...doc, [DELETED]: rec.deleted } as Record<string, unknown>;
			let result: { data: Record<string, unknown>[] | null; error: { code?: string; message: string } | null };
			if (rec.master === null) {
				result = await this.#o.client.from(this.table).insert(row).select();
				if (result.error && result.error.code !== DUPLICATE_KEY) {
					throw new ReplicationError('push', this.table, result.error, result.error.code, id);
				}
			} else {
				result = await this.#o.client.from(this.table).update(row).eq('id', id).eq(MODIFIED, rec.master).select();
				if (result.error) throw new ReplicationError('push', this.table, result.error, result.error.code, id);
			}
			if (!result.error && (rec.master === null || result.data?.length)) {
				const modified = result.data?.[0]?.[MODIFIED];
				await this.#coll.markPushed(id, rec.rev, modified === undefined ? null : String(modified));
				this.#o.onSent?.(doc);
				return;
			}
			// The server's row isn't the one our change was made on: last write wins.
			const server = await this.#fetch(id);
			if (!server) {
				// Gone from the server (or out of sight): send it as new.
				await this.#coll.resetMaster(id);
				continue;
			}
			await this.#coll.applyRemote([toRemote(server)]);
		}
		throw new ReplicationError('push', this.table, new Error(`${this.table} ${id} kept conflicting`), undefined, id);
	}
}
