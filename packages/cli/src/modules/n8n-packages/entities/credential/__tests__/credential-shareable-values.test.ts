import type { SerializedCredentialData } from '@n8n/api-types';
import type { INodeProperties } from 'n8n-workflow';

import { mock } from 'vitest-mock-extended';

import type { CredentialTypes } from '@/credential-types';

import {
	dropUnshareableCredentialData,
	findOmittedFields,
	isSettingValue,
	keepShareableCredentialData,
	resolveCredentialProperties,
} from '../credential-shareable-values';
import { postgresLikeCredentialType } from './postgres-like-credential-type';

const postgresLike = postgresLikeCredentialType.properties;

describe('isSettingValue', () => {
	const properties: INodeProperties[] = [
		{ displayName: 'Toggle', name: 'toggle', type: 'boolean', default: false },
		{ displayName: 'Port', name: 'port', type: 'number', default: 1 },
		{
			displayName: 'Timeout',
			name: 'timeout',
			type: 'number',
			typeOptions: { minValue: 1, maxValue: 60 },
			default: 10,
		},
		{
			displayName: 'Mode',
			name: 'mode',
			type: 'options',
			options: [
				{ name: 'A', value: 'a' },
				{ name: 'B', value: 'b' },
			],
			default: 'a',
		},
		{
			displayName: 'Scopes',
			name: 'scopes',
			type: 'multiOptions',
			options: [
				{ name: 'Read', value: 'read' },
				{ name: 'Write', value: 'write' },
			],
			default: [],
		},
		{ displayName: 'Host', name: 'host', type: 'string', default: '' },
		{
			displayName: 'PIN',
			name: 'pin',
			type: 'number',
			typeOptions: { password: true },
			default: 0,
		},
		{ displayName: 'Extra', name: 'extra', type: 'json', default: '' },
	];

	it.each([
		['toggle', true],
		['toggle', false],
		['mode', 'b'],
		['scopes', ['read', 'write']],
		['scopes', []],
		['port', 5432],
		['port', 0],
		['timeout', 1],
		['timeout', 60],
	])('accepts %s = %j', (name, value) => {
		expect(isSettingValue(properties, name, value)).toBe(true);
	});

	it.each([
		['toggle', 'false'],
		['toggle', 1],
		['port', '5432'],
		['port', Number.NaN],
		['port', Number.POSITIVE_INFINITY],
		['timeout', 0],
		['timeout', 61],
		['pin', 1234],
		['extra', '{}'],
		['mode', 'not-listed'],
		['mode', ['a']],
		['scopes', ['read', 'admin']],
		['scopes', 'read'],
		['host', 'db.internal'],
		['missing', true],
	])('rejects %s = %j', (name, value) => {
		expect(isSettingValue(properties, name, value)).toBe(false);
	});
});

describe('resolveCredentialProperties', () => {
	function typesFrom(
		definitions: Record<string, { extends?: string[]; properties: INodeProperties[] }>,
	) {
		const credentialTypes = mock<CredentialTypes>();
		credentialTypes.recognizes.mockImplementation((name) => name in definitions);
		credentialTypes.getByName.mockImplementation((name) => ({
			name,
			displayName: name,
			...definitions[name],
		}));
		return credentialTypes;
	}

	const field = (name: string, label: string): INodeProperties => ({
		displayName: label,
		name,
		type: 'string',
		default: '',
	});

	it('returns undefined for a type that this instance does not know', () => {
		expect(resolveCredentialProperties(typesFrom({}), 'unknown')).toBeUndefined();
	});

	it('lets a field of the type replace a parent field of the same name', () => {
		const properties = resolveCredentialProperties(
			typesFrom({
				parent: { properties: [field('shared', 'Parent'), field('onlyParent', 'Parent')] },
				child: { extends: ['parent'], properties: [field('shared', 'Child')] },
			}),
			'child',
		);

		expect(properties?.map(({ name, displayName }) => `${name}:${displayName}`).sort()).toEqual([
			'onlyParent:Parent',
			'shared:Child',
		]);
	});

	it('merges several parents in the order of `extends`, like the credential runtime', () => {
		const properties = resolveCredentialProperties(
			typesFrom({
				grandparent: { properties: [field('shared', 'Grandparent')] },
				first: { extends: ['grandparent'], properties: [] },
				second: { properties: [field('shared', 'Second')] },
				child: { extends: ['first', 'second'], properties: [] },
			}),
			'child',
		);

		expect(properties?.find(({ name }) => name === 'shared')?.displayName).toBe('Second');
	});

	it('keeps the own fields of a root type, even when they are marked doNotInherit', () => {
		const properties = resolveCredentialProperties(
			typesFrom({
				root: {
					properties: [
						{ ...field('jweEnabled', 'Own'), doNotInherit: true },
						field('plain', 'Own'),
					],
				},
			}),
			'root',
		);

		expect(properties?.map(({ name }) => name).sort()).toEqual(['jweEnabled', 'plain']);
	});

	it('skips a doNotInherit field of a parent, like the credential runtime', () => {
		const properties = resolveCredentialProperties(
			typesFrom({
				parent: {
					properties: [
						{ ...field('jweEnabled', 'Parent'), doNotInherit: true },
						field('plain', 'P'),
					],
				},
				child: { extends: ['parent'], properties: [] },
			}),
			'child',
		);

		expect(properties?.map(({ name }) => name)).toEqual(['plain']);
	});

	it.each([
		[
			'throws',
			() => {
				throw new Error('load failed');
			},
		],
		['returns nothing', () => undefined],
	])('treats a type as unknown when loading it %s', (_label, load) => {
		const credentialTypes = mock<CredentialTypes>();
		credentialTypes.recognizes.mockReturnValue(true);
		credentialTypes.getByName.mockImplementation(load as () => never);

		expect(resolveCredentialProperties(credentialTypes, 'broken')).toBeUndefined();
	});

	it('skips a parent that this instance does not know', () => {
		const properties = resolveCredentialProperties(
			typesFrom({ child: { extends: ['missing'], properties: [field('own', 'Own')] } }),
			'child',
		);

		expect(properties?.map(({ name }) => name)).toEqual(['own']);
	});

	it('terminates on a cycle in `extends`', () => {
		const properties = resolveCredentialProperties(
			typesFrom({
				a: { extends: ['b'], properties: [field('a', 'A')] },
				b: { extends: ['a'], properties: [field('b', 'B')] },
			}),
			'a',
		);

		expect(properties?.map(({ name }) => name).sort()).toEqual(['a', 'b']);
	});
});

const DOMAIN_FIELDS: INodeProperties[] = [
	{
		displayName: 'Allowed HTTP Request Domains',
		name: 'allowedHttpRequestDomains',
		type: 'options',
		options: [
			{ name: 'All', value: 'all' },
			{ name: 'Specific Domains', value: 'domains' },
			{ name: 'None', value: 'none' },
		],
		default: 'all',
	},
	{ displayName: 'Allowed Domains', name: 'allowedDomains', type: 'string', default: '' },
];

describe('keepShareableCredentialData', () => {
	const EXPRESSION = '={{ $secrets.ca }}';
	const withPort: INodeProperties[] = [
		...postgresLike,
		{ displayName: 'Port', name: 'port', type: 'number', default: 5432 },
		...DOMAIN_FIELDS,
	];

	it('keeps expressions and settings, and drops text and secrets', () => {
		const { data, dropped } = keepShareableCredentialData(
			{
				host: 'db.internal',
				password: 'plain-secret',
				user: '={{ $vars.DB_USER }}',
				port: 6543,
				ssl: 'require',
				allowUnauthorizedCerts: false,
			},
			withPort,
		);

		expect(data).toEqual({
			user: '={{ $vars.DB_USER }}',
			port: 6543,
			ssl: 'require',
			allowUnauthorizedCerts: false,
		});
		expect(dropped.sort()).toEqual(['host', 'password']);
	});

	it('keeps the allowed domains list with the mode that uses it', () => {
		const { data, dropped } = keepShareableCredentialData(
			{ allowedHttpRequestDomains: 'domains', allowedDomains: 'api.example.com' },
			withPort,
		);

		expect(data).toEqual({
			allowedHttpRequestDomains: 'domains',
			allowedDomains: 'api.example.com',
		});
		expect(dropped).toEqual([]);
	});

	it('drops the allowed domains list when the mode does not use it', () => {
		const { data, dropped } = keepShareableCredentialData(
			{ allowedHttpRequestDomains: 'all', allowedDomains: 'api.example.com' },
			withPort,
		);

		expect(data).toEqual({ allowedHttpRequestDomains: 'all' });
		expect(dropped).toEqual(['allowedDomains']);
	});

	it('removes a never-exported key from inside a kept expression value', () => {
		const { data, dropped } = keepShareableCredentialData(
			{ nested: { token: EXPRESSION, oauthTokenData: { access_token: 'plain-token' } } },
			postgresLike,
		);

		expect(data).toEqual({ nested: { token: EXPRESSION } });
		expect(dropped).toEqual(['nested']);
	});

	it('drops a top-level never-exported key', () => {
		const { data, dropped } = keepShareableCredentialData(
			{ caCertificate: EXPRESSION, oauthTokenData: EXPRESSION },
			postgresLike,
		);

		expect(data).toEqual({ caCertificate: EXPRESSION });
		expect(dropped).toEqual(['oauthTokenData']);
	});

	it('drops a setting value that the field cannot hold', () => {
		const { data, dropped } = keepShareableCredentialData(
			{ caCertificate: EXPRESSION, ssl: 'hunter2', allowUnauthorizedCerts: 'false' },
			postgresLike,
		);

		expect(data).toEqual({ caCertificate: EXPRESSION });
		expect(dropped.sort()).toEqual(['allowUnauthorizedCerts', 'ssl']);
	});
});

describe('findOmittedFields', () => {
	it('names the declared fields with a value that are not in the package, sorted', () => {
		expect(
			findOmittedFields(
				{
					password: 'secret',
					host: 'db.internal',
					ssl: 'require',
					caCertificate: '',
					leftover: 'from an old version',
					oauthTokenData: { access_token: 'token' },
				},
				{ ssl: 'require' },
				postgresLike,
			),
		).toEqual(['host', 'password']);
	});

	it('names a field whose value is only partly in the package', () => {
		expect(
			findOmittedFields(
				{ host: { a: '={{ $vars.A }}', b: 'plain' } },
				{ host: { a: '={{ $vars.A }}' } },
				postgresLike,
			),
		).toEqual(['host']);
	});

	it('names every field with a value when the credential type is not known', () => {
		expect(findOmittedFields({ leftover: 'x', empty: '' }, undefined, undefined)).toEqual([
			'leftover',
		]);
	});
});

describe('dropUnshareableCredentialData', () => {
	const EXPRESSION = '={{ $secrets.ca }}';

	function knownPostgres() {
		const credentialTypes = mock<CredentialTypes>();
		credentialTypes.recognizes.mockReturnValue(true);
		credentialTypes.getByName.mockReturnValue(postgresLikeCredentialType);
		return credentialTypes;
	}

	const file = (data?: SerializedCredentialData) => ({
		id: 'c1',
		name: 'Postgres',
		type: 'postgres',
		...(data ? { data } : {}),
	});

	it('returns the credential as it is when nothing is dropped', () => {
		const credential = file({ caCertificate: EXPRESSION, ssl: 'require' });

		expect(dropUnshareableCredentialData(credential, knownPostgres())).toEqual({
			credential,
			dropped: [],
		});
	});

	it('derives dataIsComplete from the omitted fields when nothing is dropped', () => {
		const credential = {
			...file({ caCertificate: EXPRESSION }),
			omittedFields: ['password'],
			dataIsComplete: true,
		};

		expect(dropUnshareableCredentialData(credential, knownPostgres()).credential).toEqual({
			...credential,
			dataIsComplete: false,
		});
	});

	it('returns a credential without data as it is', () => {
		expect(dropUnshareableCredentialData(file(), knownPostgres())).toEqual({
			credential: file(),
			dropped: [],
		});
	});

	it('removes the dropped values, adds them to the omitted fields, and marks the data as incomplete', () => {
		const result = dropUnshareableCredentialData(
			{
				...file({ caCertificate: EXPRESSION, password: 'plain-secret' }),
				omittedFields: ['host'],
			},
			knownPostgres(),
		);

		expect(result).toEqual({
			credential: {
				...file({ caCertificate: EXPRESSION }),
				omittedFields: ['host', 'password'],
				dataIsComplete: false,
			},
			dropped: ['password'],
		});
	});

	it('omits data when every value is dropped', () => {
		const { credential, dropped } = dropUnshareableCredentialData(
			file({ password: 'plain-secret' }),
			knownPostgres(),
		);

		expect(credential).not.toHaveProperty('data');
		expect(dropped).toEqual(['password']);
	});

	it('drops every plain value when the credential type is not known', () => {
		const { credential, dropped } = dropUnshareableCredentialData(
			file({ caCertificate: EXPRESSION, ssl: 'require', port: 5432 }),
			mock<CredentialTypes>(),
		);

		expect(credential.data).toEqual({ caCertificate: EXPRESSION });
		expect(dropped).toEqual(['ssl', 'port']);
	});
});
