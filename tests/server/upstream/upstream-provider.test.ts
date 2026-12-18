import { describe, it, expect } from "vitest";
import * as upstream from "../../../src/server/upstream/upstream-provider.js";
import type { FetchResult, ListReleasesOptions } from "../../../src/server/github/github-types.js";
import type * as types from "../../../src/shared/types.js";

class StubProvider implements upstream.UpstreamProvider {
    readonly host: string;

    constructor(host: string) {
        this.host = host;
    }

    listReleases(_repoPath: string, _options?: ListReleasesOptions): Promise<FetchResult<types.GitHubRelease[]>> {
        return Promise.resolve({ data: [], etag: undefined, fromCache: false });
    }

    getReleaseByTag(_repoPath: string, _tag: string): Promise<FetchResult<types.GitHubRelease>> {
        return Promise.resolve({
            data: undefined as unknown as types.GitHubRelease,
            etag: undefined,
            fromCache: false
        });
    }
}

describe("parseRepoLocator", function () {
    it("treats a bare owner/name as GitHub", function () {
        expect(upstream.parseRepoLocator("owner/repo")).toEqual({ host: "github.com", repoPath: "owner/repo" });
    });

    it("reads the host from a three-part repo", function () {
        expect(upstream.parseRepoLocator("gitlab.com/group/repo")).toEqual({
            host: "gitlab.com",
            repoPath: "group/repo"
        });
        expect(upstream.parseRepoLocator("codeberg.org/owner/repo")).toEqual({
            host: "codeberg.org",
            repoPath: "owner/repo"
        });
    });

    it("keeps nested groups in the path", function () {
        // GitLab projects can live under a subgroup, so everything after the host is the path.
        expect(upstream.parseRepoLocator("gitlab.com/group/sub/repo")).toEqual({
            host: "gitlab.com",
            repoPath: "group/sub/repo"
        });
    });

    it("accepts full and clone URLs, and trailing slashes", function () {
        expect(upstream.parseRepoLocator("https://gitlab.com/group/repo/")).toEqual({
            host: "gitlab.com",
            repoPath: "group/repo"
        });
        expect(upstream.parseRepoLocator("http://codeberg.org/owner/repo")).toEqual({
            host: "codeberg.org",
            repoPath: "owner/repo"
        });
        expect(upstream.parseRepoLocator("https://github.com/owner/repo.git")).toEqual({
            host: "github.com",
            repoPath: "owner/repo"
        });
    });

    it("rejects a repo that is neither owner/name nor host/owner/name", function () {
        expect(function () {
            return upstream.parseRepoLocator("justoneword");
        }).toThrow("APPS repo must be");
        expect(function () {
            return upstream.parseRepoLocator("gitlab.com/");
        }).toThrow("APPS repo must be");
        expect(function () {
            return upstream.parseRepoLocator("gitlab.com//repo");
        }).toThrow("empty path segment");
        expect(function () {
            return upstream.parseRepoLocator("/repo");
        }).toThrow("empty path segment");
        expect(function () {
            return upstream.parseRepoLocator("owner//repo");
        }).toThrow("empty path segment");
        expect(function () {
            return upstream.parseRepoLocator("justoneword");
        }).toThrow("APPS repo must be");
    });
});

describe("UpstreamRegistry", function () {
    it("resolves the provider for the repo's host", function () {
        const github = new StubProvider("github.com");
        const gitlab = new StubProvider("gitlab.com");
        const registry = new upstream.UpstreamRegistry([github, gitlab]);

        expect(registry.resolve("owner/repo").provider).toBe(github);
        expect(registry.resolve("gitlab.com/group/repo").provider).toBe(gitlab);
        expect(registry.resolve("gitlab.com/group/repo").repoPath).toBe("group/repo");
        expect(registry.hosts()).toEqual(["github.com", "gitlab.com"]);
    });

    it("fails loudly for a host nobody serves", function () {
        const registry = new upstream.UpstreamRegistry([new StubProvider("github.com")]);

        expect(function () {
            return registry.resolve("gitee.com/owner/repo");
        }).toThrow("No release provider configured for host gitee.com");
    });
});
