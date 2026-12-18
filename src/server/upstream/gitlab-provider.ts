import * as types from "../../shared/types.js";
import * as egress from "../http/egress.js";
import type { FetchResult, ListReleasesOptions } from "../github/github-types.js";
import type { UpstreamProvider } from "./upstream-provider.js";
import { fetchJson, requireReleaseResponse } from "./json-fetch.js";

const GITLAB_API = "https://gitlab.com/api/v4";

interface GitLabLink {
    name: string;
    url: string;
    direct_asset_url?: string;
}

interface GitLabAssets {
    links?: GitLabLink[];
}

interface GitLabRelease {
    tag_name: string;
    name: string;
    description: string;
    released_at: string;
    upcoming_release?: boolean;
    assets?: GitLabAssets;
}

/**
 * Releases from GitLab.
 *
 * The project is addressed by its URL-encoded path, which is how GitLab names a project in the
 * API, and a nested group ("group/subgroup/project") is just a longer path.
 */
export class GitLabProvider implements UpstreamProvider {
    readonly host = "gitlab.com";
    private readonly token: string | undefined;

    constructor(token: string | undefined) {
        this.token = token;
    }

    private headers(): Record<string, string> {
        const headers: Record<string, string> = { Accept: "application/json" };
        if (this.token !== undefined && this.token.length > 0) {
            headers["PRIVATE-TOKEN"] = this.token;
        }
        return headers;
    }

    async listReleases(repoPath: string, options?: ListReleasesOptions): Promise<FetchResult<types.GitHubRelease[]>> {
        const page = options !== undefined && options.page !== undefined ? options.page : 1;
        const perPage = options !== undefined && options.perPage !== undefined ? options.perPage : 30;
        const etag = options !== undefined ? options.etag : undefined;
        const url =
            GITLAB_API +
            "/projects/" +
            encodeURIComponent(repoPath) +
            "/releases?page=" +
            String(page) +
            "&per_page=" +
            String(perPage);
        const response = await fetchJson(url, this.headers(), etag);
        if (response.statusCode === 304) {
            return { data: [], etag: response.etag, fromCache: true };
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new Error("GitLab releases request failed with status " + String(response.statusCode));
        }
        if (!Array.isArray(response.data)) {
            throw new Error("GitLab releases response was not an array");
        }
        const raw = response.data as GitLabRelease[];
        const releases: types.GitHubRelease[] = [];
        for (let i = 0; i < raw.length; i = i + 1) {
            releases.push(this.toRelease(raw[i]));
        }
        return { data: releases, etag: response.etag, fromCache: false };
    }

    async getReleaseByTag(repoPath: string, tag: string): Promise<FetchResult<types.GitHubRelease>> {
        const url = GITLAB_API + "/projects/" + encodeURIComponent(repoPath) + "/releases/" + encodeURIComponent(tag);
        const response = await fetchJson(url, this.headers());
        const data = requireReleaseResponse(response);
        if (data === undefined) {
            return { data: undefined as unknown as types.GitHubRelease, etag: response.etag, fromCache: false };
        }
        return { data: this.toRelease(data as GitLabRelease), etag: response.etag, fromCache: false };
    }

    private toRelease(raw: GitLabRelease): types.GitHubRelease {
        const links = raw.assets !== undefined && raw.assets.links !== undefined ? raw.assets.links : [];
        const assets: types.GitHubAsset[] = [];
        for (let i = 0; i < links.length; i = i + 1) {
            const link = links[i];
            const target = link.direct_asset_url !== undefined ? link.direct_asset_url : link.url;
            // A GitLab asset link is maintainer-defined and may point anywhere. Only
            // provider-owned hosts are ever fetched, so anything else is not offered at all.
            if (!egress.isAllowedAssetUrl(target)) {
                continue;
            }
            assets.push({
                name: link.name,
                size: 0,
                content_type: "",
                url: target,
                browser_download_url: target
            });
        }
        return {
            tag_name: raw.tag_name,
            name: raw.name.length > 0 ? raw.name : raw.tag_name,
            body: raw.description.length > 0 ? raw.description : null,
            published_at: raw.released_at,
            // GitLab has no prerelease flag; a release that is still upcoming is the closest.
            prerelease: raw.upcoming_release === true,
            assets: assets
        };
    }
}
