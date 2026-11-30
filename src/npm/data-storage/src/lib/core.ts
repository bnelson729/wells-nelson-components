/**
 * `@wells-nelson/data-storage/core`: what a site without synced storage uses (error reporting,
 * environment config, a value kept in localStorage). Nothing here imports TanStack DB, so a site
 * that imports only this subpath doesn't install it (it's an optional peer).
 */
export { envConfig, type EnvConfig } from './env.js';
export {
	describeError,
	onWriteError,
	remoteReporter,
	reportError,
	resetErrorReports,
	setErrorReporter,
	userError,
	writeFailed,
	type ErrorKind,
	type ErrorReport,
	type ErrorReporter,
	type RemoteReporterOptions
} from './errors.js';
export { Persisted } from './persisted.svelte.js';
