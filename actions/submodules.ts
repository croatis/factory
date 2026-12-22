import type { Octokit } from 'octokit';
import { assertPublicationBranch, git } from './workspace.ts';

export interface Dependency {
	repo: string;
	sha: string;
}

// Resolve GitHub destinations only from the trusted default-branch commit, never
// from an agent-edited checkout, a local remote, or the issue's text.
export async function changedSubmodules(
	workspace: string,
	base: string,
	head: string,
	parent: string,
) {
	const entries = (
		await git(workspace, [
			'diff',
			'--raw',
			'--no-abbrev',
			'-z',
			'--no-renames',
			`${base}...${head}`,
			'--',
		])
	).split('\0');
	const changes: Dependency[] = [];
	for (let i = 0; i < entries.length - 1; i += 2) {
		const [oldMode, mode, , sha] = entries[i].slice(1).split(' ');
		if (oldMode !== '160000' && mode !== '160000') continue;
		if (oldMode !== '160000' || mode !== '160000')
			throw new Error('Review submodule additions and removals separately.');
		const path = entries[i + 1];
		const config = ['config', '--blob', `${base}:.gitmodules`];
		const keys = (
			await git(workspace, [
				...config,
				'--null',
				'--get-regexp',
				'^submodule\\..*\\.path$',
			])
		).split('\0');
		const matches = keys.filter(
			(entry) => entry.slice(entry.indexOf('\n') + 1) === path,
		);
		if (matches.length !== 1)
			throw new Error('Expected one trusted submodule path.');
		const key = matches[0].split('\n')[0].slice(0, -4) + 'url';
		const url = await git(workspace, [...config, '--get', key]);
		const match =
			/^https:\/\/github\.com\/([\w-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url);
		if (
			!match ||
			match[1] !== parent.split('/')[0] ||
			`${match[1]}/${match[2]}`.toLowerCase() === parent.toLowerCase() ||
			/^\.{1,2}$/.test(match[2])
		)
			throw new Error('Submodule PRs require a same-owner GitHub HTTPS URL.');
		changes.push({ repo: match[2], sha });
	}
	return changes;
}

export async function ensureDependencyPull(
	api: Octokit,
	{ repo, sha }: Dependency,
	parent: string,
	issue: number,
	branch: string,
	title: string,
) {
	const owner = parent.split('/')[0];
	const target = { owner, repo };
	const {
		data: { default_branch: base },
	} = await api.rest.repos.get(target);
	assertPublicationBranch(branch, base);
	const { data: matches } = await api.rest.pulls.list({
		...target,
		head: `${owner}:${branch}`,
		base,
		state: 'all',
		per_page: 100,
	});
	const matching = matches.filter(
		(p) =>
			p.head.repo?.full_name === `${owner}/${repo}` &&
			p.base.ref === base &&
			p.head.ref === branch,
	);
	const merged = matching.find((p) => p.merged_at && p.head.sha === sha);
	if (merged) return merged.html_url;
	const tip = await api.rest.repos.getBranch({ ...target, branch });
	if (tip.data.commit.sha !== sha)
		throw new Error(
			`The ${repo} issue branch does not match its parent pointer.`,
		);
	const pull =
		matching.find((p) => p.state === 'open') ??
		(
			await api.rest.pulls.create({
				...target,
				head: branch,
				base,
				title,
				body: `Part of ${parent}#${issue}. Merge this change before the parent pointer update.`,
			})
		).data;
	if (
		pull.head.sha !== sha ||
		pull.head.repo?.full_name !== `${owner}/${repo}` ||
		pull.base.ref !== base
	)
		throw new Error(
			`The ${repo} pull request does not match the verified fix.`,
		);
	return pull.html_url;
}

export function linkDependencies(body: string, links: string[]) {
	const start = '<!-- factory:dependencies -->';
	const end = '<!-- /factory:dependencies -->';
	const block = links.length
		? [
				start,
				'## Merge order',
				'Merge these pull requests first, then verify the parent pointers before merging this PR.',
				'',
				...links.map((link) => `- ${link}`),
				end,
			].join('\n')
		: '';
	const previous =
		/<!-- factory:dependencies -->[\s\S]*?<!-- \/factory:dependencies -->/;
	if (previous.test(body)) return body.replace(previous, () => block).trimEnd();
	return block ? `${body}\n\n${block}` : body;
}
