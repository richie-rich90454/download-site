import * as types from "../../shared/types.js";
import * as egress from "../http/egress.js";
import type { FetchResult, ListReleasesOptions } from "../github/github-types.js";
import type { UpstreamProvider } from "./upstream-provider.js";
import { fetchJson, requireReleaseResponse } from "./json-fetch.js";

interface GiteeAsset {
    name?: string;
    browser_download_url?: string;
    size?: number;
    type?: string;
}

interface GiteeRelease {
    tag_name: string;
    name?: string;
    body?: string;
    created_at?: string;
    released_at?: string;
    prerelease?: boolean;
    assets?: GiteeAsset[];
}

/**
 * Releases from Gitee.
 *
 * Gitee's v5 API authenticates with an `access_token` query parameter rather than a header, so
 * the token travels in the URL. Nothing here ever logs that URL - errors report the status only.
 */
export class GiteeProvider implements UpstreamProvider {
    readonly host = "gitee.com";
    private readonly baseUrl = "https://gitee.com/api/v5";
    private readonly token: string | undefined;

    constructor(token: string | undefined) {
        this.token = token;
    }

    private withAuth(url: string): string {
        if (this.token === undefined || this.token.length === 0) {
            return url;
        }
        const separator = url.indexOf("?") >= 0 ? "&" : "?";
        return url + separator + "access_token=" + encodeURIComponent(this.token);
    }

    async listReleases(repoPath: string, options?: ListReleasesOptions): Promise<FetchResult<types.GitHubRelease[]>> {
        const page = options !== undefined && options.page !== undefined ? options.page : 1;
        const perPage = options !== undefined && options.perPage !== undefined ? options.perPage : 30;
        const etag = options !== undefined ? options.etag : undefined;
        const url = this.withAuth(
            this.baseUrl + "/repos/" + repoPath + "/releases?page=" + String(page) + "&per_page=" + String(perPage)
        );
        const response = await fetchJson(url, { Accept: "application/json" }, etag);
        if (response.statusCode === 304) {
            return { data: [], etag: response.etag, fromCache: true };
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new Error("Gitee releases request failed with status " + String(response.statusCode));
        }
        if (!Array.isArray(response.data)) {
            throw new Error("Gitee releases response was not an array");
        }
        const raw = response.data as GiteeRelease[];
        const releases: types.GitHubRelease[] = [];
        for (let i = 0; i < raw.length; i = i + 1) {
            releases.push(this.toRelease(raw[i]));
        }
        return { data: releases, etag: response.etag, fromCache: false };
    }

    async getReleaseByTag(repoPath: string, tag: string): Promise<FetchResult<types.GitHubRelease>> {
        const url = this.withAuth(this.baseUrl + "/repos/" + repoPath + "/releases/tags/" + encodeURIComponent(tag));
        const response = await fetchJson(url, { Accept: "application/json" });
        const data = requireReleaseResponse(response);
        if (data === undefined) {
            return { data: undefined as unknown as types.GitHubRelease, etag: response.etag, fromCache: false };
        }
        return { data: this.toRelease(data as GiteeRelease), etag: response.etag, fromCache: false };
    }

    private toRelease(raw: GiteeRelease): types.GitHubRelease {
        const rawAssets = raw.assets !== undefined ? raw.assets : [];
        const assets: types.GitHubAsset[] = [];
        for (let i = 0; i < rawAssets.length; i = i + 1) {
            const asset = rawAssets[i];
            const name = asset.name !== undefined ? asset.name : "";
            const downloadUrl = asset.browser_download_url !== undefined ? asset.browser_download_url : "";
            if (name.length === 0 || !egress.isAllowedAssetUrl(downloadUrl)) {
                continue;
            }
            assets.push({
                name: name,
                size: asset.size !== undefined ? asset.size : 0,
                content_type: asset.type !== undefined ? asset.type : "",
                url: downloadUrl,
                browser_download_url: downloadUrl
            });
        }
        const publishedAt =
            raw.released_at !== undefined ? raw.released_at : raw.created_at !== undefined ? raw.created_at : "";
        const name = raw.name !== undefined && raw.name.length > 0 ? raw.name : raw.tag_name;
        const body = raw.body !== undefined && raw.body.length > 0 ? raw.body : null;
        return {
            tag_name: raw.tag_name,
            name: name,
            body: body,
            published_at: publishedAt,
            prerelease: raw.prerelease === true,
            assets: assets
        };
    }
}
