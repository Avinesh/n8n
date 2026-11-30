import { getN8nVersion } from '@n8n/backend-common';
import { gt, valid } from 'semver';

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
