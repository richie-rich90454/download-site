import * as types from "../../shared/types.js";
import * as egress from "../http/egress.js";
import type { FetchResult, ListReleasesOptions } from "../github/github-types.js";
import type { UpstreamProvider } from "./upstream-provider.js";
import { fetchJson, requireReleaseResponse } from "./json-fetch.js";

interface GiteaAsset {
    name: string;
    size: number;
    type: string;
    browser_download_url: string;
}

interface GiteaRelease {
    tag_name: string;
    name: string;
    body: string;
    published_at: string;
    prerelease: boolean;
    assets: GiteaAsset[];
}

/**
 * Releases from a Gitea/Forgejo instance - Codeberg here, and the same code serves any of them.
 *
 * The API is the closest to GitHub's of the providers supported, so the mapping is nearly 1:1.
 */
export class GiteaProvider implements UpstreamProvider {
    readonly host = "codeberg.org";
    private readonly baseUrl = "https://codeberg.org/api/v1";
    private readonly token: string | undefined;

    constructor(token: string | undefined) {
        this.token = token;
    }

    private headers(): Record<string, string> {
        const headers: Record<string, string> = { Accept: "application/json" };
        if (this.token !== undefined && this.token.length > 0) {
            headers.Authorization = "token " + this.token;
        }
        return headers;
    }

    async listReleases(repoPath: string, options?: ListReleasesOptions): Promise<FetchResult<types.GitHubRelease[]>> {
        const page = options !== undefined && options.page !== undefined ? options.page : 1;
        const perPage = options !== undefined && options.perPage !== undefined ? options.perPage : 30;
        const etag = options !== undefined ? options.etag : undefined;
        const url =
            this.baseUrl + "/repos/" + repoPath + "/releases?page=" + String(page) + "&limit=" + String(perPage);
        const response = await fetchJson(url, this.headers(), etag);
        if (response.statusCode === 304) {
            return { data: [], etag: response.etag, fromCache: true };
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new Error("Codeberg releases request failed with status " + String(response.statusCode));
        }
        if (!Array.isArray(response.data)) {
            throw new Error("Codeberg releases response was not an array");
        }
        const raw = response.data as GiteaRelease[];
        const releases: types.GitHubRelease[] = [];
        for (let i = 0; i < raw.length; i = i + 1) {
            releases.push(this.toRelease(raw[i]));
        }
        return { data: releases, etag: response.etag, fromCache: false };
    }

    async getReleaseByTag(repoPath: string, tag: string): Promise<FetchResult<types.GitHubRelease>> {
        const url = this.baseUrl + "/repos/" + repoPath + "/releases/tags/" + encodeURIComponent(tag);
        const response = await fetchJson(url, this.headers());
        const data = requireReleaseResponse(response);
        if (data === undefined) {
            return { data: undefined as unknown as types.GitHubRelease, etag: response.etag, fromCache: false };
        }
        return { data: this.toRelease(data as GiteaRelease), etag: response.etag, fromCache: false };
    }

    private toRelease(raw: GiteaRelease): types.GitHubRelease {
        const assets: types.GitHubAsset[] = [];
        for (let i = 0; i < raw.assets.length; i = i + 1) {
            const asset = raw.assets[i];
            // Same rule as every provider: the URL is fetched by this server, so only
            // provider-owned hosts are ever offered.
            if (!egress.isAllowedAssetUrl(asset.browser_download_url)) {
                continue;
            }
            assets.push({
                name: asset.name,
                size: asset.size,
                content_type: asset.type,
                url: asset.browser_download_url,
                browser_download_url: asset.browser_download_url
            });
        }
        return {
            tag_name: raw.tag_name,
            name: raw.name.length > 0 ? raw.name : raw.tag_name,
            body: raw.body.length > 0 ? raw.body : null,
            published_at: raw.published_at,
            prerelease: raw.prerelease,
            assets: assets
        };
    }
}
