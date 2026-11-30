/** A field of a flat document: a string, a number or a boolean. */
export type FieldSpec = {
	type: 'string' | 'number' | 'boolean';
	/** Longest string allowed (`field.id` sets 100); a longer value throws `InvalidDocError`. */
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

const warned = new Set<string>();

/** Once per collection and field: a field the schema doesn't have is dropped, usually a typo or a missing schema field. */
function warnUnknownField(collection: string, key: string) {
	const id = `${collection}.${key}`;
	if (warned.has(id)) return;
	warned.add(id);
	console.warn(`${id} isn't in the schema, so it isn't stored. Add it to the schema, or check its spelling.`);
}

/**
 * The row as the schema stores it: only the schema's fields, each of its type (strings no longer
 * than their `maxLength`), missing ones filled with their `field.added` default. Throws
 * `InvalidDocError` for anything else. Fields the schema doesn't have are dropped, with a warning.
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
		if (type === 'string' && spec.maxLength !== undefined && (value as string).length > spec.maxLength) {
			throw new InvalidDocError(collection, row.id, key, `is longer than ${spec.maxLength} characters`);
		}
		out[key] = value;
	}
	for (const key of Object.keys(row)) {
		if (!(key in schema.properties) && row[key] !== undefined) warnUnknownField(collection, key);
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
