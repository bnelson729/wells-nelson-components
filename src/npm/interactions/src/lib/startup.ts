/**
 * Keep an installed app current: ask the browser to look for a new service worker now (it installs
 * and takes over on its own) and whenever the app comes back to the foreground. SvelteKit's
 * `updated` does the same for the page itself; `AppVersion` offers the reload. Does nothing in
 * development or without service workers. Returns a function that stops the foreground checks.
 */
export function checkForUpdatesOnStart(options: { dev?: boolean } = {}): () => void {
	if (options.dev || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return () => {};
	const update = () => void navigator.serviceWorker.getRegistration().then((r) => r?.update().catch(() => {}));
	const onVisible = () => {
		if (document.visibilityState === 'visible') update();
	};
	update();
	document.addEventListener('visibilitychange', onVisible);
	return () => document.removeEventListener('visibilitychange', onVisible);
}

const POLL_EVERY = 5 * 60_000;

let polls = 0;
let holds = 0;
let pollCheck: (() => Promise<unknown>) | null = null;
let pollEvery = POLL_EVERY;
let pollTimer: ReturnType<typeof setInterval> | null = null;

const runCheck = () => void pollCheck?.().catch(() => {});

function schedulePoll() {
	if (pollTimer) clearInterval(pollTimer);
	pollTimer = polls > 0 && holds === 0 ? setInterval(runCheck, pollEvery) : null;
}

/**
 * Ask for a new release on a timer (every 5 minutes by default), for a page that stays open a long
 * time, such as a shared screen; `AppVersion` then offers the reload. Pass SvelteKit's
 * `updated.check` from `$app/state`. Unlike `siteKit({ pollUpdates })`, it can be paused
 * (`holdUpdateChecks`), so a server that scales to zero isn't kept awake by a page nobody is using.
 * Call it only on the pages that need it; the others still check when the app comes back to the
 * foreground. Does nothing in development. Returns a function that stops it.
 */
export function pollForUpdates(
	check: () => Promise<unknown>,
	options: { dev?: boolean; every?: number } = {}
): () => void {
	if (options.dev) return () => {};
	pollCheck = check;
	pollEvery = options.every ?? POLL_EVERY;
	polls += 1;
	schedulePoll();
	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		polls -= 1;
		schedulePoll();
	};
}

/**
 * Pause `pollForUpdates` until the returned function is called, for example while the page shows
 * that it's idle. Releasing the last hold checks at once, then carries on with the timer. Holds
 * nest, so every holder must release.
 */
export function holdUpdateChecks(): () => void {
	holds += 1;
	schedulePoll();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		holds -= 1;
		schedulePoll();
		if (holds === 0 && polls > 0) runCheck();
	};
}

/**
 * iOS Safari only applies `:active` styles (the theme's touch feedback in `touch-app` pages) once
 * the page has a touch listener; this adds an empty, passive one. Returns a function that removes it.
 */
export function touchFeedback(): () => void {
	const noop = () => {};
	document.addEventListener('touchstart', noop, { passive: true });
	return () => document.removeEventListener('touchstart', noop);
}
