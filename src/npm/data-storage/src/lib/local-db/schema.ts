/** A field of a flat document: a string, a number or a boolean. */
export type FieldSpec = {
	type: 'string' | 'number' | 'boolean';
	/** Kept for older schemas; not enforced. */
	maxLength?: number;
	/** The value rows saved before this field existed get (see `field.added`). */
	default?: string | number | boolean;
};

/**
 * A collection's schema: flat documents keyed by a string `id`, every field required. `version`
 * starts at 0 and goes up by one whenever fields are added to rows already on people's devices.
 * (The shape is the one `flatSchema` has always returned, so existing schemas keep working.)
 */
export interface CollectionSchema<T = Record<string, unknown>> {
	version: number;
	primaryKey: 'id';
	type: 'object';
	properties: { [K in keyof T & string]: FieldSpec };
	required: (keyof T & string)[];
}

/** A row the schema doesn't accept (a missing field, or a value of the wrong type). */
export class InvalidDocError extends Error {
	constructor(
		readonly collection: string,
		readonly docId: unknown,
		readonly field: string,
		problem: string
	) {
		super(`${collection} ${String(docId)}: ${field} ${problem}`);
		this.name = 'InvalidDocError';
	}
}

const typeOf = (spec: FieldSpec) =>
	spec.type === 'number' ? 'number' : spec.type === 'boolean' ? 'boolean' : 'string';

/**
 * The row as the schema stores it: only the schema's fields, each of its type, missing ones
 * filled with their `field.added` default. Throws `InvalidDocError` for anything else.
 */
export function normalizeDoc(collection: string, schema: CollectionSchema, doc: object): Record<string, unknown> {
	const row = doc as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, spec] of Object.entries(schema.properties) as [string, FieldSpec][]) {
		const value = row[key] === undefined ? spec.default : row[key];
		if (value === undefined || value === null) {
			if (schema.required.includes(key)) throw new InvalidDocError(collection, row.id, key, 'is missing');
			continue;
		}
		const type = typeOf(spec);
		if (typeof value !== type) throw new InvalidDocError(collection, row.id, key, `should be a ${type}`);
		if (type === 'number' && !Number.isFinite(value)) {
			throw new InvalidDocError(collection, row.id, key, 'should be a finite number');
		}
		out[key] = value;
	}
	if (typeof out.id !== 'string' || out.id === '') throw new InvalidDocError(collection, row.id, 'id', 'is missing');
	return out;
}

/** A saved row brought up to the current schema version: missing fields get their defaults. */
export function migrateDoc(schema: CollectionSchema, doc: Record<string, unknown>): Record<string, unknown> {
	const out = { ...doc };
	for (const [key, spec] of Object.entries(schema.properties) as [string, FieldSpec][]) {
		if (out[key] === undefined && spec.default !== undefined) out[key] = spec.default;
	}
	return out;
}
