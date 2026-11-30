import { getN8nVersion } from '@n8n/backend-common';
import { gt, valid } from 'semver';
import type { ZodError } from 'zod';

/**
 * The sentence to add when a package file fails validation because a newer n8n exported it.
 * An older instance cannot read a file format that a newer one writes, so the user must update.
 * Returns an empty string when the source is not newer or its version is unknown.
 */
export function newerSourceVersionHint(
	sourceN8nVersion: string | undefined,
	instanceVersion: string = getN8nVersion(),
): string {
	// Compare full versions, so a release counts as newer than its own prerelease.
	if (sourceN8nVersion === undefined || !valid(sourceN8nVersion) || !valid(instanceVersion)) {
		return '';
	}
	if (!gt(sourceN8nVersion, instanceVersion)) return '';

	return ` The package comes from n8n ${sourceN8nVersion}, which is newer than this instance (${instanceVersion}). Update this instance to apply the package.`;
}

/**
 * The sentence to add when a package file fails validation because it has fields that this
 * version does not know. A newer n8n adds fields when the format grows. Needs no manifest, so a
 * reader that works from the entity files alone can use it.
 */
export function unknownFieldsHint(error: ZodError): string {
	if (!error.issues.some(({ code }) => code === 'unrecognized_keys')) return '';
	return ' The file has fields that this n8n version does not know. It probably comes from a newer n8n version. Update this instance to apply the package.';
}
