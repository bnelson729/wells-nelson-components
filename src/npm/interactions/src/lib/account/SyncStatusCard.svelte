<script lang="ts">
	import { Button, ErrorMessage, Icon, formatAgo } from '@wells-nelson/displays';
	import { capitalize, type AccountActions, type CloudStatus, type Nouns } from './types.js';

	/** Signed-in summary: who, connection, last sync, what's waiting to upload, force re-sync. */
	let {
		cloud,
		account,
		nouns,
		pending
	}: {
		cloud: CloudStatus;
		account: Pick<AccountActions, 'forceResync'>;
		nouns: Nouns;
		/** Containers with unsynced changes, already named by the app. */
		pending: { id: string; name: string }[];
	} = $props();

	let resyncing = $state(false);
	const user = $derived(cloud.user);
	const meta = $derived((user?.user_metadata ?? {}) as Record<string, string | undefined>);
	const displayName = $derived(meta.full_name ?? meta.name ?? user?.email);
	/** The clock "5 minutes ago" counts from, moved on every 30 seconds while the card is shown. */
	let now = $state(Date.now());
	$effect(() => {
		const timer = setInterval(() => (now = Date.now()), 30_000);
		return () => clearInterval(timer);
	});
	const lastSync = $derived(
		cloud.lastSync ? formatAgo(cloud.lastSync, Math.max(now, cloud.lastSync)) : 'Not synced yet'
	);

	async function resync() {
		resyncing = true;
		try {
			await account.forceResync();
		} finally {
			setTimeout(() => (resyncing = false), 600);
		}
	}
</script>

<section class="card card-section">
	<div class="who">
		{#if meta.avatar_url}
			<img src={meta.avatar_url} alt="" referrerpolicy="no-referrer" />
		{/if}
		<div>
			<div class="name">{displayName}</div>
			<div class="muted text-sm">{user?.email}</div>
		</div>
	</div>
</section>

<section class="card card-section">
	<h2>Sync</h2>
	<dl class="status">
		<dt>Connection</dt>
		<dd>{cloud.online ? (cloud.active ? 'Online · syncing…' : 'Online') : 'Offline'}</dd>
		<dt>Last synced</dt>
		<dd>{lastSync}</dd>
	</dl>
	{#if pending.length > 0}
		<div>
			<p class="text-sm"><strong>{capitalize(nouns.plural)} waiting to sync</strong></p>
			<ul class="pending">
				{#each pending as p (p.id)}
					<li><Icon name="cloud-pending" size={16} /> {p.name}</li>
				{/each}
			</ul>
		</div>
	{:else}
		<p class="muted text-sm">Everything is synced.</p>
	{/if}
	{#if cloud.error}
		<ErrorMessage error={cloud.error} action="sync" />
		<p class="muted text-sm">
			Your changes are safe on this device. They sync when the connection is back, or press Sync now.
		</p>
	{/if}
	<Button icon="refresh" onclick={resync} disabled={!cloud.online || resyncing}>
		{resyncing ? 'Syncing…' : 'Sync now'}
	</Button>
</section>

<style>
	.who {
		display: flex;
		align-items: center;
		gap: var(--space-3);
	}
	.who img {
		width: 3rem;
		height: 3rem;
		border-radius: 50%;
	}
	.name {
		font-weight: var(--weight-bold);
		font-size: var(--text-lg);
	}
	.status {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: var(--space-1) var(--space-4);
		margin: 0;
	}
	dt {
		color: var(--muted);
	}
	dd {
		margin: 0;
	}
	.pending {
		list-style: none;
		margin: var(--space-2) 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}
	.pending li {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}
</style>
