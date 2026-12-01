import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdUpdateChecks, pollForUpdates } from '../lib/startup.js';

describe('pollForUpdates', () => {
	const check = vi.fn(async () => false);
	let stop = () => {};
	beforeEach(() => {
		vi.useFakeTimers();
		check.mockClear();
	});
	afterEach(() => {
		stop();
		vi.useRealTimers();
	});

	it('checks every 5 minutes until stopped', () => {
		stop = pollForUpdates(check);
		vi.advanceTimersByTime(15 * 60_000);
		expect(check).toHaveBeenCalledTimes(3);
		stop();
		vi.advanceTimersByTime(15 * 60_000);
		expect(check).toHaveBeenCalledTimes(3);
	});

	it('takes another interval', () => {
		stop = pollForUpdates(check, { every: 1000 });
		vi.advanceTimersByTime(3000);
		expect(check).toHaveBeenCalledTimes(3);
	});

	it('pauses while held, and checks at once when the last hold is released', () => {
		stop = pollForUpdates(check);
		const a = holdUpdateChecks();
		const b = holdUpdateChecks();
		vi.advanceTimersByTime(60 * 60_000);
		a();
		a();
		vi.advanceTimersByTime(60 * 60_000);
		expect(check).not.toHaveBeenCalled();
		b();
		expect(check).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(5 * 60_000);
		expect(check).toHaveBeenCalledTimes(2);
	});

	it('does nothing in development, or on release when nothing polls', () => {
		stop = pollForUpdates(check, { dev: true });
		vi.advanceTimersByTime(30 * 60_000);
		holdUpdateChecks()();
		expect(check).not.toHaveBeenCalled();
	});

	it('ignores a failed check', async () => {
		const failing = vi.fn(async () => {
			throw new Error('offline');
		});
		stop = pollForUpdates(failing);
		vi.advanceTimersByTime(5 * 60_000);
		await Promise.resolve();
		expect(failing).toHaveBeenCalledTimes(1);
	});
});
