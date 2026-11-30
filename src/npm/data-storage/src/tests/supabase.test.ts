import { describe, expect, it } from 'vitest';
import { errorMessage, isRejection } from '../lib/cloud.svelte.js';
import { ReplicationError } from '../lib/local-db/replication.js';
import { createSupabaseApi, friendlyError, schemaNotExposed } from '../lib/supabase.js';

describe('createSupabaseApi', () => {
	const members = {
		table: 'list_members',
		containerField: 'list_id',
		membersRpc: 'get_list_members',
		roles: false,
		noun: 'list'
	};

	it('defaults to the public schema', () => {
		expect(createSupabaseApi({ supabaseUrl: '', supabaseAnonKey: '', cloudConfigured: false }, members).schema).toBe(
			'public'
		);
	});

	it('uses the configured schema for the client', async () => {
		const api = createSupabaseApi(
			{ supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'key', cloudConfigured: true },
			members,
			{ schema: 'demo_lists' }
		);
		expect(api.schema).toBe('demo_lists');
		expect(api.getClient()).toBeNull();
		const client = (await api.loadClient()) as unknown as { rest: { schemaName?: string } };
		expect(client.rest.schemaName).toBe('demo_lists');
	});
});

describe('unexposed schema errors', () => {
	const hint = 'Expose the demo_lists schema in Supabase (Project Settings → Data API).';

	it('turns the API error into the setting to change', () => {
		expect(schemaNotExposed({ code: 'PGRST106', message: 'Invalid schema: demo_lists' }, 'demo_lists')).toBe(hint);
		expect(
			schemaNotExposed({ message: 'The schema must be one of the following: public, graphql_public' }, 'demo_lists')
		).toBe(hint);
		expect(schemaNotExposed({ code: '42501', message: 'permission denied' }, 'demo_lists')).toBeNull();
		expect(
			friendlyError({ code: 'PGRST106', message: 'Invalid schema: demo_lists' }, 'list', 'demo_lists').message
		).toBe(hint);
	});

	it('explains replication errors too', () => {
		const unexposed = { code: 'PGRST106', message: 'Invalid schema: demo_lists' };
		expect(errorMessage(new ReplicationError('pull', 'lists', unexposed, unexposed.code), 'demo_lists')).toBe(hint);
		expect(errorMessage(new ReplicationError('push', 'lists', new TypeError('Failed to fetch')), 'demo_lists')).toBe(
			'Failed to fetch'
		);
	});

	it('tells refused writes from failed connections', () => {
		expect(isRejection(new ReplicationError('push', 'lists', { message: 'RLS' }, '42501'))).toBe(true);
		expect(isRejection(new ReplicationError('push', 'lists', { message: 'last owner' }, 'P0001'))).toBe(true);
		expect(isRejection(new ReplicationError('push', 'lists', { message: 'dup' }, '23503'))).toBe(true);
		expect(isRejection(new ReplicationError('pull', 'lists', { message: 'RLS' }, '42501'))).toBe(false);
		expect(isRejection(new ReplicationError('push', 'lists', new TypeError('Failed to fetch')))).toBe(false);
	});
});
