import type { CollectionSchema, FieldSpec } from './local-db/schema.js';

export type { CollectionSchema, FieldSpec };

/** Field shorthands for `flatSchema`. */
export const field = {
	/** The primary key. */
	id: { type: 'string', maxLength: 100 },
	string: { type: 'string' },
	number: { type: 'number' },
	boolean: { type: 'boolean' },
	/**
	 * A field added after rows were already saved: `field.added(field.boolean, false)`. Rows on
	 * devices, and rows in backups made before it, get `value`. Bump the schema's `version` in the
	 * same change (and add the column, with the same default, in a Supabase migration).
	 */
	added<S extends FieldSpec>(spec: S, value: string | number | boolean): S & { default: typeof value } {
		return { ...spec, default: value };
	}
} as const;

/**
 * The schema of a flat table: every field required, string `id` primary key.
 *
 * ```ts
 * const projects = flatSchema<ProjectDoc>({ id: field.id, name: field.string, created_at: field.number, updated_at: field.number });
 * ```
 *
 * `version` starts at 0. Adding fields to a table that already has rows on people's devices means
 * bumping it by one and declaring each new field with `field.added(spec, value)`: the database then
 * migrates saved rows on start, filling in the defaults.
 */
export function flatSchema<T>(properties: Record<keyof T & string, FieldSpec>, version = 0): CollectionSchema<T> {
	return {
		version,
		primaryKey: 'id',
		type: 'object',
		properties,
		required: Object.keys(properties) as (keyof T & string)[]
	} as CollectionSchema<T>;
}

/** The defaults of a schema's `field.added` fields. */
export function fieldDefaults(schema: { properties: Record<string, unknown> }): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, prop] of Object.entries(schema.properties)) {
		const value = (prop as FieldSpec).default;
		if (value !== undefined) out[key] = value;
	}
	return out;
}
