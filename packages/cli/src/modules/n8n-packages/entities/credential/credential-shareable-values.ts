import type { SerializedCredential, SerializedCredentialData } from '@n8n/api-types';
import isEqual from 'lodash/isEqual';
import { NodeHelpers, type ICredentialType, type INodeProperties } from 'n8n-workflow';

import type { CredentialTypes } from '@/credential-types';

import {
	isExpressionOnly,
	NEVER_EXPORTED_KEYS,
	omitNeverExportedKeys,
} from './credential-export-policy';

/**
 * The rule for which credential values travel in a package. The exporter, the check before the
 * write and the package readers all use it, so what goes into a file can also come out of it.
 *
 * A value travels when it is an expression, a setting, or the allowed domains list together with
 * its mode. A setting is a plain value of a toggle, dropdown, multi-select or number field that the
 * credential type declares and that has no password flag. A secret cannot hide in such a field.
 */

const SETTING_FIELD_TYPES = new Set<INodeProperties['type']>([
	'boolean',
	'options',
	'multiOptions',
	'number',
]);

// n8n adds these fields to credential types itself, so their content is known.
const DOMAIN_MODE_FIELD = 'allowedHttpRequestDomains';
const DOMAIN_LIST_FIELD = 'allowedDomains';

/**
 * The fields of a credential type, with the fields of its parent types (`extends`).
 * Merges like the credential runtime: a field of the type replaces a parent field of the same name.
 * Returns `undefined` when this instance does not know the type.
 */
export function resolveCredentialProperties(
	credentialTypes: CredentialTypes,
	typeName: string,
	path: readonly string[] = [],
): INodeProperties[] | undefined {
	if (!credentialTypes.recognizes(typeName)) return undefined;

	// A type that fails to load counts as unknown, so a broken community credential cannot abort an import.
	let type: ICredentialType | undefined;
	try {
		type = credentialTypes.getByName(typeName);
	} catch {
		return undefined;
	}
	if (type === undefined) return undefined;

	// A root type keeps all its own fields, also the ones marked `doNotInherit`. The runtime does the same.
	if (type.extends === undefined) return type.properties;

	const combined: INodeProperties[] = [];
	for (const parentName of type.extends ?? []) {
		if (path.includes(parentName)) continue;
		const parentProperties = resolveCredentialProperties(credentialTypes, parentName, [
			...path,
			typeName,
		]);
		if (parentProperties) NodeHelpers.mergeNodeProperties(combined, parentProperties);
	}
	NodeHelpers.mergeNodeProperties(combined, type.properties);
	return combined;
}

function optionValues(property: INodeProperties): unknown[] {
	return (property.options ?? []).flatMap((option) => ('value' in option ? [option.value] : []));
}

/** Whether a plain value is a setting: a value that the declared field can hold. */
export function isSettingValue(
	properties: INodeProperties[],
	name: string,
	value: unknown,
): value is string | number | boolean | string[] {
	const property = properties.find((candidate) => candidate.name === name);
	if (!property || !SETTING_FIELD_TYPES.has(property.type)) return false;
	if (property.typeOptions?.password === true) return false;

	switch (property.type) {
		case 'boolean':
			return typeof value === 'boolean';
		case 'number':
			return typeof value === 'number' && Number.isFinite(value);
		case 'options':
			return optionValues(property).includes(value);
		case 'multiOptions':
			return Array.isArray(value) && value.every((entry) => optionValues(property).includes(entry));
		default:
			return false;
	}
}

/** The domain list travels only with the mode that uses it, so a restricted credential stays restricted. */
function isDomainListValue(
	properties: INodeProperties[],
	data: Record<string, unknown>,
	name: string,
	value: unknown,
): value is string {
	return (
		name === DOMAIN_LIST_FIELD &&
		typeof value === 'string' &&
		properties.some((property) => property.name === DOMAIN_LIST_FIELD) &&
		data[DOMAIN_MODE_FIELD] === 'domains' &&
		isSettingValue(properties, DOMAIN_MODE_FIELD, 'domains')
	);
}

/** Whether a plain (non-expression) value may travel in a package. */
export function isShareablePlainValue(
	properties: INodeProperties[],
	data: Record<string, unknown>,
	name: string,
	value: unknown,
): value is string | number | boolean | string[] {
	return (
		isSettingValue(properties, name, value) || isDomainListValue(properties, data, name, value)
	);
}

/**
 * Keeps the values that may travel in a package and drops every other value. Without the
 * credential type (`properties` is `undefined`), only expressions stay.
 */
export function keepShareableCredentialData(
	data: SerializedCredentialData,
	properties: INodeProperties[] | undefined,
): { data: SerializedCredentialData | undefined; dropped: string[] } {
	const kept: SerializedCredentialData = {};
	const dropped: string[] = [];
	for (const [key, value] of Object.entries(data)) {
		if (NEVER_EXPORTED_KEYS.has(key)) {
			dropped.push(key);
		} else if (isExpressionOnly(value)) {
			// A never-exported key inside an expression value is removed, as the exporter does.
			const cleaned = omitNeverExportedKeys(value);
			kept[key] = cleaned;
			if (!isEqual(cleaned, value)) dropped.push(key);
		} else if (properties !== undefined && isShareablePlainValue(properties, data, key, value)) {
			kept[key] = value;
		} else {
			dropped.push(key);
		}
	}

	return { data: Object.keys(kept).length > 0 ? kept : undefined, dropped };
}

function hasValue(value: unknown): boolean {
	if (value === undefined || value === null || value === '') return false;
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === 'object') return Object.keys(value).length > 0;
	return true;
}

/**
 * The names of the fields that have a value on the source and are not in the package as they
 * are. Never a value. With a known credential type, only declared fields count: a stored value
 * of a removed field is nothing that a user can enter.
 */
export function findOmittedFields(
	source: Record<string, unknown>,
	exported: SerializedCredentialData | undefined,
	properties: INodeProperties[] | undefined,
): string[] {
	const declared = properties && new Set(properties.map(({ name }) => name));
	return Object.entries(source)
		.filter(
			([key, value]) =>
				!NEVER_EXPORTED_KEYS.has(key) &&
				(declared === undefined || declared.has(key)) &&
				hasValue(value) &&
				!isEqual(exported?.[key], value),
		)
		.map(([key]) => key)
		.sort();
}

/**
 * Applies the rule to a credential file that a package reader opens. A dropped field joins
 * `omittedFields` and makes the data incomplete. `dropped` names the fields, never a value.
 */
export function dropUnshareableCredentialData(
	credential: SerializedCredential,
	credentialTypes: CredentialTypes,
): { credential: SerializedCredential; dropped: string[] } {
	if (credential.data === undefined) return { credential, dropped: [] };

	const properties = resolveCredentialProperties(credentialTypes, credential.type);
	const { data, dropped } = keepShareableCredentialData(credential.data, properties);
	if (dropped.length === 0) return { credential, dropped };

	const { data: _discarded, ...rest } = credential;
	const omittedFields = [...new Set([...(credential.omittedFields ?? []), ...dropped])].sort();
	return {
		credential: {
			...rest,
			...(data !== undefined ? { data } : {}),
			omittedFields,
			dataIsComplete: false,
		},
		dropped,
	};
}
