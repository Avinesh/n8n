import type { SerializedCredentialData } from '@n8n/api-types';
import type { CredentialsEntity, User } from '@n8n/db';
import { Service } from '@n8n/di';
import { ForbiddenError, UnexpectedError } from '@n8n/errors';
import { Credentials } from 'n8n-core';
import isEqual from 'lodash/isEqual';
import type { ICredentialDataDecryptedObject, INodeProperties } from 'n8n-workflow';

import { CredentialsFinderService } from '@n8n/backend-services';

import { CredentialTypes } from '@/credential-types';

import {
	findDisplayControllers,
	isConfirmedControllerValue,
} from './credential-display-controllers';
import { selectCredentialDataForExport } from './credential-export-policy';
import {
	findOmittedFields,
	isShareablePlainValue,
	keepShareableCredentialData,
	resolveCredentialProperties,
} from './credential-shareable-values';
import { CredentialSerializer } from './credential.serializer';
import type { CredentialRequirement } from './credential.types';
import { projectScopedDirectory, writeManifestEntry } from '../../io/manifest-entry';
import type { PackageWriter } from '../../io/package-writer';
import { CredentialExportPolicy } from '../../n8n-packages.types';
import type { ManifestEntry } from '../../spec/manifest.schema';
import type { PackageCredentialRequirement } from '../../spec/requirements.schema';
import { addRequirementUsage, type RequirementUsage } from '../requirement-source';

interface CredentialGroup extends RequirementUsage {
	// Keep authored metadata when the credential is not accessible.
	fallback: CredentialRequirement;
}

export interface CredentialExportRequest {
	user: User;
	requirements: CredentialRequirement[];
	writer: PackageWriter;
	credentialExportPolicy: CredentialExportPolicy;
	/** Target directory of each exported project (`projects/<slug>-<id>`), keyed by project id. */
	projectTargetsById?: Map<string, string>;
	/**
	 * Credentials to write although no workflow of the package requires them. They get a file and a
	 * manifest entry but no requirement row. An id that a requirement already covers is skipped.
	 */
	additionalCredentialIds?: string[];
}

export interface CredentialExportResult {
	entries: ManifestEntry[];
	requirements: PackageCredentialRequirement[];
}

@Service()
export class CredentialExporter {
	constructor(
		private readonly credentialsFinder: CredentialsFinderService,
		private readonly credentialSerializer: CredentialSerializer,
		private readonly credentialTypes: CredentialTypes,
	) {}

	async export(request: CredentialExportRequest): Promise<CredentialExportResult> {
		const entries: ManifestEntry[] = [];
		const requirements: PackageCredentialRequirement[] = [];

		for (const [credentialId, { fallback, usedBy }] of this.groupByCredentialId(
			request.requirements,
		)) {
			const credential = await this.credentialsFinder.findCredentialForUser(
				credentialId,
				request.user,
				['credential:read'],
			);

			// Use authored metadata if the credential is not accessible.
			const { id, name, type } = credential ?? {
				id: credentialId,
				name: fallback.credentialName,
				type: fallback.credentialType,
			};

			if (credential) {
				entries.push(await this.writeCredential(credential, request));
			}

			requirements.push({
				id,
				name,
				type,
				usedBy,
			});
		}

		const required = new Set(requirements.map(({ id }) => id));
		for (const credentialId of new Set(request.additionalCredentialIds)) {
			if (required.has(credentialId)) continue;
			const credential = await this.credentialsFinder.findCredentialForUser(
				credentialId,
				request.user,
				['credential:read'],
			);
			// A selected credential must not drop out of the package without a trace. A missing credential
			// looks the same as an unreadable one, so the response does not reveal that it exists.
			if (!credential) {
				throw new ForbiddenError(`You cannot read the credential "${credentialId}"`);
			}
			entries.push(await this.writeCredential(credential, request));
		}

		return { entries, requirements };
	}

	private async writeCredential(
		credential: CredentialsEntity,
		request: CredentialExportRequest,
	): Promise<ManifestEntry> {
		let decryptedData: ICredentialDataDecryptedObject | undefined;
		const expressionData = await selectCredentialDataForExport(
			request.credentialExportPolicy,
			async () => {
				decryptedData = await new Credentials(
					{ id: credential.id, name: credential.name },
					credential.type,
					credential.data,
				).getData();
				return decryptedData;
			},
		);
		const properties = resolveCredentialProperties(this.credentialTypes, credential.type);
		// `expression-values-only` keeps the file shape that older readers accept: no settings and
		// no `omittedFields`.
		const legacy = request.credentialExportPolicy === CredentialExportPolicy.ExpressionValuesOnly;
		const data = legacy
			? this.withDisplayControllers(properties, expressionData, decryptedData)
			: this.withSettings(properties, expressionData, decryptedData);
		if (!legacy) this.assertShareable(credential.id, properties, data);
		const completeness = legacy
			? data !== undefined
				? { dataIsComplete: isEqual(data, decryptedData) }
				: {}
			: decryptedData !== undefined
				? { omittedFields: findOmittedFields(decryptedData, data, properties) }
				: {};
		return await writeManifestEntry(
			request.writer,
			'credentials',
			projectScopedDirectory(
				'credentials',
				this.ownerProjectId(credential),
				request.projectTargetsById,
			),
			{ id: credential.id, name: credential.name },
			this.credentialSerializer.serialize(credential, { data, ...completeness }),
		);
	}

	/**
	 * An imported expression in a hidden field is lost when the destination shows another field set.
	 * Add the plain values that decide which fields show, so the destination shows the same ones.
	 * A secret never qualifies, and an unknown credential type adds nothing.
	 */
	private withDisplayControllers(
		properties: INodeProperties[] | undefined,
		expressionData: SerializedCredentialData | undefined,
		decryptedData: ICredentialDataDecryptedObject | undefined,
	): SerializedCredentialData | undefined {
		if (expressionData === undefined || decryptedData === undefined) return expressionData;
		if (properties === undefined) return expressionData;

		const exported: SerializedCredentialData = { ...expressionData };
		for (const name of findDisplayControllers(properties, Object.keys(expressionData))) {
			const value = decryptedData[name];
			if (name in exported || !isConfirmedControllerValue(properties, name, value)) continue;
			exported[name] = value;
		}
		return exported;
	}

	/**
	 * Adds the settings and the allowed domains list to the exported expressions. A secret never
	 * qualifies, and an unknown credential type adds nothing.
	 */
	private withSettings(
		properties: INodeProperties[] | undefined,
		expressionData: SerializedCredentialData | undefined,
		decryptedData: ICredentialDataDecryptedObject | undefined,
	): SerializedCredentialData | undefined {
		if (decryptedData === undefined || properties === undefined) return expressionData;

		const exported: SerializedCredentialData = { ...expressionData };
		for (const [name, value] of Object.entries(decryptedData)) {
			if (name in exported || !isShareablePlainValue(properties, decryptedData, name, value)) {
				continue;
			}
			exported[name] = value;
		}
		return Object.keys(exported).length > 0 ? exported : undefined;
	}

	/**
	 * Checks the finished data with the rule that the package readers apply. A value in Git cannot be
	 * taken back, so a bug in the selection stops the export instead of writing the value.
	 */
	private assertShareable(
		credentialId: string,
		properties: INodeProperties[] | undefined,
		data: SerializedCredentialData | undefined,
	) {
		if (data === undefined) return;
		const { dropped } = keepShareableCredentialData(data, properties);
		if (dropped.length > 0) {
			throw new UnexpectedError(
				`Credential "${credentialId}" has values that cannot travel in a package: ${dropped.join(', ')}`,
			);
		}
	}

	/** A credential has no owner column: its owner is the project on the `credential:owner` sharing. */
	private ownerProjectId(credential: CredentialsEntity): string | undefined {
		return credential.shared?.find((sharing) => sharing.role === 'credential:owner')?.projectId;
	}

	private groupByCredentialId(requirements: CredentialRequirement[]): Map<string, CredentialGroup> {
		const grouped = new Map<string, CredentialGroup>();
		for (const requirement of requirements) {
			const group = grouped.get(requirement.credentialId) ?? {
				fallback: { ...requirement },
				usedBy: [],
			};
			// Workflow consumers require both fields, even when an Agent was seen first.
			if ('workflowId' in requirement && !('workflowId' in group.fallback)) {
				group.fallback = { ...requirement };
			}
			group.fallback.credentialName ??= requirement.credentialName;
			group.fallback.credentialType ??= requirement.credentialType;
			addRequirementUsage(group, requirement);
			grouped.set(requirement.credentialId, group);
		}
		return grouped;
	}
}
