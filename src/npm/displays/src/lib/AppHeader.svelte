<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from './Icon.svelte';

	/**
	 * Fixed app header: brand on the left; dev-only tools, context nav and the profile avatar on
	 * the right. Keeps `--header-offset` on <html> up to date so sticky content can sit below it.
	 */
	let {
		brand,
		brandHref,
		brandLabel,
		nav,
		dev,
		profileHref,
		profileLabel = 'Profile',
		profileCurrent = false,
		avatarUrl,
		unsynced = false,
		unsyncedLabel = 'Unsynced changes',
		hideOnScroll = false,
		width = 'var(--content-w)',
		labels = 'always',
		profileShowLabel = false
	}: {
		/** Brand mark, rendered inside the home link. */
		brand: Snippet;
		brandHref: string;
		/** Accessible name of the home link, e.g. "Home — all projects". */
		brandLabel: string;
		/**
		 * Context navigation, usually `IconButton`s with `href`. Give them `showLabel` to show their
		 * label next to the icon (see `labels`).
		 */
		nav?: Snippet;
		/** Development-only tools; the app passes this only in dev builds. */
		dev?: Snippet;
		profileHref: string;
		profileLabel?: string;
		/** The profile page is the current one (`aria-current`), drawn highlighted. */
		profileCurrent?: boolean;
		avatarUrl?: string | null;
		/** Shows a warning dot on the avatar. */
		unsynced?: boolean;
		unsyncedLabel?: string;
		/** Slide the header away while scrolling down; it comes back when scrolling up. */
		hideOnScroll?: boolean;
		/** Max width of the header content (CSS length), e.g. a wider value on dashboard screens. */
		width?: string;
		/**
		 * Which nav buttons with `showLabel` show their label: `always` all of them, `current` only the
		 * current page's (the others show just the icon).
		 */
		labels?: 'always' | 'current';
		/** Show `profileLabel` next to the avatar, like a nav button with `showLabel`. */
		profileShowLabel?: boolean;
	} = $props();

	/** "Unsynced changes" → "unsynced changes", for reading after the profile label. */
	const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

	let scrolledAway = $state(false);
	let lastY = 0;
	const hidden = $derived(hideOnScroll && scrolledAway);

	function onScroll() {
		if (!hideOnScroll) return;
		const y = Math.max(0, window.scrollY);
		if (Math.abs(y - lastY) < 4) return;
		scrolledAway = y > lastY && y > 56;
		lastY = y;
	}

	$effect(() => {
		document.documentElement.style.setProperty(
			'--header-offset',
			hidden ? '0px' : 'calc(var(--header-h) + env(safe-area-inset-top, 0px))'
		);
	});
</script>

<svelte:window onscroll={onScroll} />

<header class="app-header" class:hidden>
	<div class="inner" style:max-width={width}>
		<a class="brand" href={brandHref} aria-label={brandLabel}>{@render brand()}</a>
		<nav aria-label="Main" class="labels-{labels}">
			{@render dev?.()}
			{@render nav?.()}
			<a
				class="profile"
				class:labeled={profileShowLabel}
				href={profileHref}
				aria-label={unsynced ? `${profileLabel} (${lowerFirst(unsyncedLabel)})` : profileLabel}
				title={profileShowLabel ? undefined : profileLabel}
				class:current={profileCurrent}
				aria-current={profileCurrent ? 'page' : undefined}
			>
				<span class="avatar">
					{#if avatarUrl}
						<img src={avatarUrl} alt="" referrerpolicy="no-referrer" />
					{:else}
						<Icon name="user" size={22} />
					{/if}
					{#if unsynced}
						<span class="dot" title={unsyncedLabel}></span>
					{/if}
				</span>
				{#if profileShowLabel}<span class="text" aria-hidden="true">{profileLabel}</span>{/if}
			</a>
		</nav>
	</div>
</header>

<style>
	header {
		position: fixed;
		top: 0;
		left: 0;
		right: 0;
		z-index: var(--z-fixed);
		padding-top: env(safe-area-inset-top, 0px);
		background: var(--surface);
		border-bottom: 1px solid var(--border);
		transition: transform var(--duration-normal) ease;
	}
	header.hidden {
		transform: translateY(-100%);
	}
	.inner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		height: var(--header-h);
		margin: 0 auto;
		padding: 0 var(--space-1) 0 var(--space-4);
	}
	.brand {
		display: inline-flex;
		align-items: center;
		min-height: var(--tap, 2.75rem);
		min-width: var(--tap, 2.75rem);
		font-weight: var(--weight-heavy);
		font-size: 1.35rem; /* design-allow: the brand mark has its own size */
		letter-spacing: 0.02em;
		color: var(--accent-text);
		text-decoration: none;
	}
	nav {
		display: flex;
		align-items: center;
		gap: var(--space-1);
	}
	/* labels="current": labeled buttons other than the current page's show just their icon. */
	.labels-current :global(.icon-btn.labeled:not(.current)) {
		width: var(--tap, 2.75rem);
		padding: 0;
		justify-content: center;
		border-radius: 50%;
	}
	.labels-current :global(.icon-btn.labeled:not(.current) .text),
	.labels-current .profile.labeled:not(.current) .text {
		display: none;
	}
	.profile {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-2);
		min-width: var(--tap, 2.75rem);
		height: var(--tap, 2.75rem);
		border-radius: calc(var(--tap, 2.75rem) / 2);
		color: inherit;
		text-decoration: none;
	}
	.profile.labeled {
		padding: 0 0.85rem 0 var(--space-1);
	}
	.labels-current .profile.labeled:not(.current) {
		padding: 0;
	}
	.avatar {
		position: relative;
		display: grid;
		place-items: center;
		width: var(--tap, 2.75rem);
		height: var(--tap, 2.75rem);
	}
	.text {
		font-size: var(--text-sm);
		font-weight: var(--weight-semibold);
		white-space: nowrap;
	}
	.profile:hover,
	.profile.current {
		background: var(--accent-soft);
	}
	@media (forced-colors: active) {
		.profile.current {
			outline: 2px solid Highlight;
			outline-offset: -2px;
		}
	}
	.profile img {
		width: 1.9rem;
		height: 1.9rem;
		border-radius: var(--radius-full);
	}
	.dot {
		position: absolute;
		top: 0.35rem;
		right: 0.35rem;
		width: 0.6rem;
		height: 0.6rem;
		border-radius: 50%;
		background: var(--warning);
		border: 2px solid var(--surface);
	}
	@media (max-width: 22rem) {
		.inner {
			padding-left: 0.6rem;
		}
		.brand {
			font-size: 1.15rem; /* design-allow: the brand mark, smaller on phones */
		}
	}
</style>
