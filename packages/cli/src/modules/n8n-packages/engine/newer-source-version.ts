import { getN8nVersion } from '@n8n/backend-common';
import { coerce, gt } from 'semver';

/**
 * The sentence to add when a package file fails validation because a newer n8n exported it.
 * An older instance cannot read a file format that a newer one writes, so the user must update.
 * Returns an empty string when the source is not newer or its version is unknown.
 */
export function newerSourceVersionHint(
	sourceN8nVersion: string | undefined,
	instanceVersion: string = getN8nVersion(),
): string {
	const source = coerce(sourceN8nVersion);
	const instance = coerce(instanceVersion);
	if (!source || !instance || !gt(source, instance)) return '';

	return ` The package comes from n8n ${sourceN8nVersion}, which is newer than this instance (${instanceVersion}). Update this instance to apply the package.`;
}
