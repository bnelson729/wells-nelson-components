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
		readonly docId?: string,
		/** For a push: the version of the row that was refused. */
		readonly rev?: number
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
	/** Wait after a failure before trying again (default 10 s); doubles after each failure in a row. */
	retryMs?: number;
	/** Longest wait between retries (default 5 minutes). */
	maxRetryMs?: number;
	/**
	 * Each pull also fetches rows modified this long before the checkpoint again (default 60 s),
	 * so a row whose transaction committed after a later-stamped one isn't skipped.
	 */
	pullOverlapMs?: number;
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
const RLS = '42501';

/**
 * The server refused the write (row level security, a trigger, a constraint), as opposed to a
 * failure of the connection: trying again won't help until the row changes.
 */
export function isRefusal(code: string | undefined): boolean {
	return !!code && (code === RLS || code === 'P0001' || code.startsWith('23'));
}

const withRev = (err: ReplicationError, rev: number) =>
	new ReplicationError(err.direction, err.table, err.cause, err.code, err.docId, rev);

/** The server holds the row but wouldn't change it: row level security filters out the update. */
const refused = (table: string, id: string) =>
	new ReplicationError(
		'push',
		table,
		{ code: RLS, message: `The server refused the change to ${table} ${id} (row level security).` },
		RLS,
		id
	);

function toRemote(row: Record<string, unknown>): RemoteRow {
	const doc = { ...row };
	delete doc[MODIFIED];
	delete doc[DELETED];
	return { doc, deleted: !!row[DELETED], modified: String(row[MODIFIED]) };
}

type Checkpoint = { id: string; modified: string };

/** `a` comes after `b` in pull order (`_modified`, then id). Both stamps come from the same server, in one format. */
const after = (a: Checkpoint, b: Checkpoint) => a.modified > b.modified || (a.modified === b.modified && a.id > b.id);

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
 * - A failure is reported through `onError`. A failed connection is tried again after `retryMs`,
 *   waiting twice as long after each failure in a row (up to `maxRetryMs`). A row the server
 *   refuses (`isRefusal`) doesn't hold back the others and isn't sent again until it changes or
 *   `reSync()` is called; meanwhile it counts as in sync (see `refusedDocs`).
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
	/** Rows the server refused, by id: the `rev` it refused. Not sent again until the row changes. */
	#refused = new Map<string, number>();
	#failures = 0;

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
		this.#retryTimer = undefined;
		this.#refused.clear();
		this.#failures = 0;
		this.#wantPull = true;
		this.#kick();
	}

	/**
	 * Resolves once nothing is left to pull or push (immediately when that's already so), apart
	 * from rows the server refused. While the connection keeps failing it waits for the retries.
	 */
	awaitInSync(): Promise<void> {
		if (this.#cancelled || this.#inSync()) return Promise.resolve();
		return new Promise((resolve) => {
			this.#waiters.push(resolve);
			if (!this.#running && !this.#retryTimer) this.#kick();
		});
	}

	#inSync() {
		return !this.#running && !this.#wantPull && !this.#failed && this.#coll.pending(1, this.#refusedNow()).length === 0;
	}

	/** Ids of rows refused in the version they still have. */
	#refusedNow(): Set<string> {
		const out = new Set<string>();
		for (const [id, rev] of this.#refused) {
			const rec = this.#coll.record(id);
			if (rec?.dirty && rec.rev === rev) out.add(id);
			else this.#refused.delete(id);
		}
		return out;
	}

	/** The rows the server refused and that haven't changed since (e.g. to keep them marked unsynced). */
	refusedDocs(): T[] {
		return [...this.#refusedNow()].map((id) => this.#coll.record(id)!.doc as T);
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
				for (const err of errors) this.#o.onError?.(err);
				// Refused rows wait for a change; only a failed connection is worth trying again.
				if (errors.some((err) => !isRefusal(err.code))) {
					this.#retryLater();
					return;
				}
				this.#failures = 0;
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
		const wait = Math.min((this.#o.retryMs ?? 10_000) * 2 ** this.#failures, this.#o.maxRetryMs ?? 300_000);
		this.#failures++;
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = undefined;
			this.#wantPull = true;
			this.#kick();
		}, wait);
	}

	// ------------------------------------------------------------ pull

	async #pull() {
		const key = `checkpoint:${this.table}`;
		const batch = this.#o.pullBatchSize ?? 200;
		const saved = this.#coll.db.getMeta<Checkpoint>(key);
		let checkpoint = saved;
		// `_modified` is stamped before its transaction commits, so a row can become visible after
		// a later-stamped one was pulled. The first request goes back a little before the checkpoint
		// to catch such rows; rows that haven't changed are skipped by `applyRemote`.
		const overlap = this.#o.pullOverlapMs ?? 60_000;
		const from = saved && overlap > 0 ? Date.parse(saved.modified) - overlap : NaN;
		let first = true;
		for (;;) {
			let query = this.#o.client.from(this.table).select('*');
			if (first && Number.isFinite(from)) {
				query = query.gte(MODIFIED, new Date(from).toISOString());
			} else if (checkpoint) {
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
			first = false;
			const last = rows[rows.length - 1];
			checkpoint = { id: String(last.id), modified: String(last[MODIFIED]) };
			// Never move the saved checkpoint back (the overlap re-reads rows before it).
			const stored = this.#coll.db.getMeta<Checkpoint>(key);
			if (!stored || after(checkpoint, stored)) await this.#coll.db.setMeta(key, checkpoint);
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
			const rows = this.#coll.pending(batch, new Set([...failed, ...this.#refusedNow()]));
			if (rows.length === 0) return errors;
			await Promise.all(
				rows.map(async (r) => {
					try {
						await this.#pushOne(r.id);
						this.#refused.delete(r.id);
					} catch (err) {
						failed.add(r.id);
						const error =
							err instanceof ReplicationError ? err : new ReplicationError('push', this.table, err, undefined, r.id);
						if (isRefusal(error.code)) this.#refused.set(r.id, error.rev ?? r.rev);
						errors.push(error);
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
					throw new ReplicationError('push', this.table, result.error, result.error.code, id, rec.rev);
				}
			} else {
				result = await this.#o.client.from(this.table).update(row).eq('id', id).eq(MODIFIED, rec.master).select();
				if (result.error) throw new ReplicationError('push', this.table, result.error, result.error.code, id, rec.rev);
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
				// The insert found the id taken, but the row can't be read: someone else's.
				if (rec.master === null) throw withRev(refused(this.table, id), rec.rev);
				// Gone from the server (or out of sight): send it as new.
				await this.#coll.resetMaster(id);
				continue;
			}
			// Still the version our change was made on, yet the update matched no row: row level
			// security hid it from the update (e.g. a viewer's edit). Postgres reports no error.
			if (rec.master !== null && String(server[MODIFIED]) === rec.master) {
				throw withRev(refused(this.table, id), rec.rev);
			}
			await this.#coll.applyRemote([toRemote(server)]);
		}
		throw new ReplicationError('push', this.table, new Error(`${this.table} ${id} kept conflicting`), undefined, id);
	}
}
