import * as types from "../../shared/types.js";
import type { FetchResult, ListReleasesOptions } from "../github/github-types.js";

/**
 * A source of releases.
 *
 * The normalized shape is `types.GitHubRelease`. Those names are historical: they are the shape
 * the metadata cache and the release transformer already speak, and every provider's job is to
 * map its own JSON onto it. Nothing downstream cares which host a release came from.
 */
export interface UpstreamProvider {
    readonly host: string;
    listReleases(repoPath: string, options?: ListReleasesOptions): Promise<FetchResult<types.GitHubRelease[]>>;
    getReleaseByTag(repoPath: string, tag: string): Promise<FetchResult<types.GitHubRelease>>;
}

export interface RepoLocator {
    host: string;
    repoPath: string;
}

export interface ResolvedUpstream {
    provider: UpstreamProvider;
    repoPath: string;
}

/**
 * Splits a configured repo into its host and path.
 *
 * "owner/name" keeps meaning GitHub, exactly as before; "gitlab.com/group/name" (or a full
 * URL, or a .git clone URL) names another provider. The host is only ever compared against the
 * providers that were configured, so a typo fails loudly instead of silently hitting GitHub.
 */
export function parseRepoLocator(repo: string): RepoLocator {
    let trimmed = repo.trim();
    if (trimmed.indexOf("http://") === 0) {
        trimmed = trimmed.substring("http://".length);
    } else if (trimmed.indexOf("https://") === 0) {
        trimmed = trimmed.substring("https://".length);
    }
    while (trimmed.endsWith("/")) {
        trimmed = trimmed.substring(0, trimmed.length - 1);
    }
    if (trimmed.endsWith(".git")) {
        trimmed = trimmed.substring(0, trimmed.length - 4);
    }
    const parts = trimmed.split("/");
    if (parts.length >= 3 && parts[0].indexOf(".") >= 0) {
        const host = parts[0].toLowerCase();
        const segments = parts.slice(1);
        for (let i = 0; i < segments.length; i = i + 1) {
            // An empty segment would turn into a "//" in every upstream URL built from it.
            if (segments[i].length === 0) {
                throw new Error('APPS repo has an empty path segment: "' + repo + '"');
            }
        }
        return { host: host, repoPath: segments.join("/") };
    }
    for (let i = 0; i < parts.length; i = i + 1) {
        if (parts[i].length === 0) {
            throw new Error('APPS repo has an empty path segment: "' + repo + '"');
        }
    }
    if (parts.length !== 2) {
        throw new Error('APPS repo must be "owner/name" or "host/owner/name", got: "' + repo + '"');
    }
    return { host: "github.com", repoPath: trimmed };
}

/** The providers that can serve a configured repo, keyed by host. */
export class UpstreamRegistry {
    private readonly providers: UpstreamProvider[];

    constructor(providers: UpstreamProvider[]) {
        this.providers = providers;
    }

    resolve(repo: string): ResolvedUpstream {
        const locator = parseRepoLocator(repo);
        for (let i = 0; i < this.providers.length; i = i + 1) {
            if (this.providers[i].host === locator.host) {
                return { provider: this.providers[i], repoPath: locator.repoPath };
            }
        }
        throw new Error(
            "No release provider configured for host " +
                locator.host +
                ' (repo: "' +
                repo +
                '"). Supported: ' +
                this.hosts().join(", ")
        );
    }

    hosts(): string[] {
        const result: string[] = [];
        for (let i = 0; i < this.providers.length; i = i + 1) {
            result.push(this.providers[i].host);
        }
        return result;
    }
}
