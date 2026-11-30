import { newerSourceVersionHint } from '../newer-source-version';

describe('newerSourceVersionHint', () => {
	it('tells the user to update when the source runs a newer n8n', () => {
		expect(newerSourceVersionHint('2.52.0', '2.51.3')).toBe(
			' The package comes from n8n 2.52.0, which is newer than this instance (2.51.3). Update this instance to apply the package.',
		);
	});

	it('treats a release as newer than its own prerelease', () => {
		expect(newerSourceVersionHint('2.52.0', '2.52.0-beta.1')).toContain('newer than this instance');
	});

	it.each([
		['2.51.3', '2.51.3'],
		['2.50.0', '2.51.3'],
		[undefined, '2.51.3'],
		['not-a-version', '2.51.3'],
	])('adds nothing for source %s on instance %s', (source, instance) => {
		expect(newerSourceVersionHint(source, instance)).toBe('');
	});
});
