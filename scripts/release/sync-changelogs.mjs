/**
 * node scripts/release/sync-changelogs.mjs
 *
 * Gives every release its own changelog section. For each package, the entries that a release
 * published while they were still under `## Unreleased` (its tag's changelog had them there) move
 * into `## <version> (<date of the tag>)`. Run it in a pull request when the changelog check says a
 * release wasn't cut; it needs the release tags (`git fetch --tags`). Does nothing when every
 * changelog is up to date.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
	PACKAGES,
	changelogPath,
	compareVersions,
	gitShow,
	gitTags,
	moveReleasedEntries,
	newestHeadingVersion,
	packageDir,
	parseVersion,
	readPackageJson,
	tagDate
} from './lib.mjs';

const tags = gitTags();
let changed = 0;
for (const pkg of PACKAGES) {
	const path = changelogPath(pkg);
	const text = readFileSync(path, 'utf8');
	const { name } = readPackageJson(packageDir(pkg));
	const newest = newestHeadingVersion(text);
	const releases = tags
		.filter((t) => t.startsWith(`${name}@`))
		.map((t) => t.slice(name.length + 1))
		.filter((v) => parseVersion(v) && (!newest || compareVersions(v, newest) > 0))
		.sort(compareVersions)
		.map((version) => {
			const tag = `${name}@${version}`;
			return { version, date: tagDate(tag), text: gitShow(tag, path) ?? '' };
		});
	const next = releases.length ? moveReleasedEntries(text, releases) : null;
	if (next === null) {
		console.log(`${path}: up to date.`);
		continue;
	}
	writeFileSync(path, next);
	changed++;
	console.log(`${path}: moved released entries under ${releases.map((r) => r.version).join(', ')}.`);
}
if (changed) console.log('Check the Unreleased headings: each names the bump for what is still unreleased.');
