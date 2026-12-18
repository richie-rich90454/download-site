import * as types from "../../shared/types.js";
import type { FetchResult, GitHubProvider, ListReleasesOptions } from "../github/github-types.js";
import type { UpstreamProvider } from "./upstream-provider.js";

/**
 * GitHub behind the shared provider interface.
 *
 * The existing client keeps its auth, retry, coalescing and circuit breaker; this is only the
 * adapter that gives it a host name like every other provider.
 */
export class GitHubUpstream implements UpstreamProvider {
    readonly host = "github.com";
    private readonly inner: GitHubProvider;

    constructor(inner: GitHubProvider) {
        this.inner = inner;
    }

    listReleases(repoPath: string, options?: ListReleasesOptions): Promise<FetchResult<types.GitHubRelease[]>> {
        return this.inner.listReleases(repoPath, options);
    }

    getReleaseByTag(repoPath: string, tag: string): Promise<FetchResult<types.GitHubRelease>> {
        return this.inner.getReleaseByTag(repoPath, tag);
    }
}
