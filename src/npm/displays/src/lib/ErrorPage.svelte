<script lang="ts">
	import Button from './Button.svelte';

	/**
	 * A site's error page (SvelteKit's `+error.svelte`), worded to the content style's error template:
	 * what failed, and a way forward. A 404 says the address leads nowhere; anything else offers a
	 * reload and the way back to the start, with the technical text behind "Details".
	 *
	 * In `src/routes/+error.svelte`, with `page` from `$app/state` and `resolve` from `$app/paths`:
	 *
	 *   <ErrorPage status={page.status} message={page.error?.message} homeHref={resolve('/')} />
	 */
	let {
		status,
		message,
		homeHref,
		homeLabel = 'Go to the start'
	}: {
		/** The HTTP status SvelteKit reports (404 for an unknown address). */
		status: number;
		/** The error's own text, shown behind "Details" (never as the page's sentence). */
		message?: string;
		/** Where "Go to the start" leads (the site's base path). */
		homeHref: string;
		homeLabel?: string;
	} = $props();

	const notFound = $derived(status === 404);
	const details = $derived(message && message !== 'Not Found' && !notFound ? message : '');
</script>

<main class="page error-page">
	<h1 class="page-title">{notFound ? 'Page not found' : "Couldn't load this page"}</h1>
	<p>
		{notFound
			? "There's nothing at this address. The link may be old or mistyped."
			: 'Reload to try again, or go back to the start.'}
	</p>
	<div class="actions">
		<Button href={homeHref} variant={notFound ? 'solid' : 'outline'} tone={notFound ? 'accent' : 'neutral'}
			>{homeLabel}</Button
		>
		{#if !notFound}
			<Button variant="solid" tone="accent" icon="refresh" onclick={() => location.reload()}>Reload</Button>
		{/if}
	</div>
	{#if details}
		<details class="muted">
			<summary>Details</summary>
			<p>{details}</p>
		</details>
	{/if}
</main>

<style>
	.error-page {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}
	.error-page p {
		margin: 0;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}
</style>
