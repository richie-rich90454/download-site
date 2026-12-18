import * as config from "../config/config.js";
import * as types from "../../shared/types.js";
import * as upstreamRegistry from "../upstream/upstream-provider.js";
import * as metadataCache from "../cache/metadata-cache.js";
import * as assetCache from "../cache/asset-cache.js";
import * as platform from "../platform/platform-detector.js";
import * as health from "../health/health-service.js";
import * as logger from "../logging/logger.js";
import * as apiError from "../http/api-error.js";

export interface ReleaseFilters {
    page?: number;
    perPage?: number;
    includePrerelease?: boolean;
}

export interface ReleasePage {
    releases: types.Release[];
    total: number;
}

export class ReleaseService {
    private readonly cfg: config.ServerConfig;
    private readonly upstream: upstreamRegistry.UpstreamRegistry;
    private readonly cache: metadataCache.MetadataCacheService;
    private readonly assetCache: assetCache.AssetCacheService;
    private readonly detector: platform.PlatformDetector;
    private readonly healthService: health.HealthService;
    private readonly logger: logger.Logger;
    private readonly defaultTtlSeconds: number;

    constructor(
        cfg: config.ServerConfig,
        upstreamProviders: upstreamRegistry.UpstreamRegistry,
        cache: metadataCache.MetadataCacheService,
        assetCacheService: assetCache.AssetCacheService,
        detector: platform.PlatformDetector,
        healthService: health.HealthService,
        loggerInstance: logger.Logger
    ) {
        this.cfg = cfg;
        this.upstream = upstreamProviders;
        this.cache = cache;
        this.assetCache = assetCacheService;
        this.detector = detector;
        this.healthService = healthService;
        this.logger = loggerInstance;
        this.defaultTtlSeconds = 300;
    }

    async listReleases(appId: string, filters: ReleaseFilters): Promise<types.Release[]> {
        const app = this.findApp(appId);
        const page = filters.page !== undefined ? filters.page : 1;
        const perPage = filters.perPage !== undefined ? filters.perPage : 30;
        const includePrerelease = filters.includePrerelease === true;
        const cached = this.cache.getReleases(appId, { includePrerelease: includePrerelease });
        const now = Date.now();
        if (cached !== undefined && cached.expiresAt > now) {
            this.logger.debug("Release list cache hit", { app: appId, count: cached.releases.length });
            return cached.releases;
        }
        const etag = cached !== undefined ? cached.etag : undefined;
        const resolved = this.upstream.resolve(app.repo);
        const result = await resolved.provider.listReleases(resolved.repoPath, {
            page: page,
            perPage: perPage,
            etag: etag
        });
        if (result.fromCache && cached !== undefined) {
            this.cache.setReleases(appId, cached.releases, etag, this.defaultTtlSeconds);
            return cached.releases;
        }
        const releases = this.transformReleases(appId, result.data);
        this.cache.setReleases(appId, releases, result.etag, this.defaultTtlSeconds);
        this.logger.info("Pulled releases from upstream", { app: appId, count: releases.length });
        if (!includePrerelease) {
            return this.filterPrereleases(releases);
        }
        return releases;
    }

    /**
     * One page of releases, newest first.
     *
     * On a warm cache this is two indexed reads - a LIMIT/OFFSET page and a COUNT - instead of
     * decoding the app's entire history and slicing it in memory, which is what the route used to
     * do for every request. `total` is the full count, so a client can still show page numbers
     * without being handed the whole list.
     */
    async listReleasesPage(appId: string, filters: ReleaseFilters): Promise<ReleasePage> {
        this.findApp(appId);
        const page = filters.page !== undefined ? filters.page : 1;
        const perPage = filters.perPage !== undefined ? filters.perPage : 30;
        const includePrerelease = filters.includePrerelease === true;
        const offset = (page - 1) * perPage;
        const cached = this.cache.getReleases(appId, { includePrerelease: includePrerelease });
        if (cached !== undefined && cached.expiresAt > Date.now()) {
            const paged = this.cache.getReleasePage(appId, perPage, offset, includePrerelease);
            const total = this.cache.countReleases(appId, includePrerelease);
            this.logger.debug("Release list cache hit", { app: appId, page: page, count: paged.length });
            return { releases: paged, total: total };
        }
        // Cold or stale: GitHub does the paging, and the total is whatever one page told us.
        const all = await this.listReleases(appId, filters);
        const start = Math.min(offset, all.length);
        const end = Math.min(start + perPage, all.length);
        const slice: types.Release[] = [];
        for (let i = start; i < end; i = i + 1) {
            slice.push(all[i]);
        }
        return { releases: slice, total: all.length };
    }

    /**
     * Refetches one app's releases, bypassing the cache.
     *
     * Used by the webhook path, where the whole point is that the cache is already known to be
     * stale. Going through the normal read would find the entry it was just told to distrust.
     */
    async refreshApp(appId: string): Promise<void> {
        const app = this.findApp(appId);
        const resolved = this.upstream.resolve(app.repo);
        const result = await resolved.provider.listReleases(resolved.repoPath, { page: 1, perPage: 100 });
        const releases = this.transformReleases(appId, result.data);
        this.cache.setReleases(appId, releases, result.etag, this.defaultTtlSeconds);
        this.logger.info("Refreshed releases on demand", { app: appId, count: releases.length });
    }

    async getLatestRelease(appId: string, includePrerelease: boolean): Promise<types.Release | undefined> {
        // O(1): the cache holds a pointer to the newest release, so this no longer decodes and
        // sorts the app's entire history on every updater poll.
        const cached = this.cache.getLatestRelease(appId, includePrerelease);
        if (cached !== undefined && cached.expiresAt > Date.now()) {
            return cached.release;
        }
        const releases = await this.listReleases(appId, { includePrerelease: includePrerelease });
        if (releases.length === 0) {
            return undefined;
        }
        let newest = releases[0];
        let newestAt = Date.parse(newest.publishedAt);
        for (let i = 1; i < releases.length; i = i + 1) {
            const candidate = Date.parse(releases[i].publishedAt);
            if (candidate > newestAt) {
                newestAt = candidate;
                newest = releases[i];
            }
        }
        return newest;
    }

    async getReleaseByTag(appId: string, tag: string): Promise<types.Release | undefined> {
        const app = this.findApp(appId);
        const cached = this.cache.getReleaseByTag(appId, tag);
        const now = Date.now();
        if (cached !== undefined && cached.expiresAt > now) {
            this.logger.debug("Release by tag cache hit", { app: appId, tag: tag });
            return cached.release;
        }
        // This is the only path where a client can name an arbitrary upstream resource, which
        // makes it the only path that can be used to burn the GitHub quota: enough distinct tags
        // exhausts the 5000 requests per hour, the secondary rate limit bans us, the circuit
        // breaker opens, and then every app and every updater endpoint goes down together.
        //
        // So a tag is only fetched upstream when the app's release list is already known and the
        // tag is in it. A tag we have never seen is either a typo or an attempt, and answering
        // 404 from local state costs nothing. When nothing is cached at all - a cold start - the
        // fetch is allowed, since there is no list to check against yet.
        // includePrerelease is true so the probe sees every cached row, prereleases included;
        // an empty page therefore means this app has nothing cached at all.
        const probe = this.cache.getReleasePage(appId, 1, 0, true);
        if (probe.length > 0 && !this.isKnownTag(appId, tag)) {
            this.logger.info("Refused an unknown tag without calling upstream", { app: appId, tag: tag });
            return undefined;
        }
        return this.fetchReleaseByTag(appId, app.repo, tag, cached);
    }

    /**
     * Membership test against the cached release list.
     *
     * Uses the release count rather than loading the whole history, so the check stays cheap on
     * an app with a long release record.
     */
    private isKnownTag(appId: string, tag: string): boolean {
        const window = 200;
        let offset = 0;
        for (;;) {
            const page = this.cache.getReleasePage(appId, window, offset, true);
            if (page.length === 0) {
                return false;
            }
            for (let i = 0; i < page.length; i = i + 1) {
                if (page[i].tag === tag) {
                    return true;
                }
            }
            if (page.length < window) {
                return false;
            }
            offset += window;
        }
    }

    async refreshReleases(appId: string, filters?: ReleaseFilters): Promise<types.Release[]> {
        const app = this.findApp(appId);
        this.cache.invalidateApp(appId);
        const page = filters !== undefined && filters.page !== undefined ? filters.page : 1;
        const perPage = filters !== undefined && filters.perPage !== undefined ? filters.perPage : 100;
        const resolved = this.upstream.resolve(app.repo);
        const result = await resolved.provider.listReleases(resolved.repoPath, { page: page, perPage: perPage });
        const releases = this.transformReleases(appId, result.data);
        this.cache.setReleases(appId, releases, result.etag, this.defaultTtlSeconds);
        this.logger.info("Pulled releases from upstream refresh", { app: appId, count: releases.length });
        return releases;
    }

    async refreshReleaseByTag(appId: string, tag: string): Promise<types.Release | undefined> {
        const app = this.findApp(appId);
        this.cache.invalidateTag(appId, tag);
        return this.fetchReleaseByTag(appId, app.repo, tag, undefined);
    }

    private async fetchReleaseByTag(
        appId: string,
        repo: string,
        tag: string,
        cached: metadataCache.ReleaseCacheEntry | undefined
    ): Promise<types.Release | undefined> {
        const etag = cached !== undefined ? cached.etag : undefined;
        try {
            const resolved = this.upstream.resolve(repo);
            const result = await resolved.provider.getReleaseByTag(resolved.repoPath, tag);
            if (result.data === undefined) {
                return undefined;
            }
            if (result.fromCache && cached !== undefined) {
                this.cache.setRelease(appId, tag, cached.release, etag, this.defaultTtlSeconds);
                return cached.release;
            }
            const release = this.transformRelease(appId, result.data);
            this.cache.setRelease(appId, tag, release, result.etag, this.defaultTtlSeconds);
            this.logger.info("Pulled release from upstream", { app: appId, tag: tag });
            return release;
        } catch (err) {
            if (cached !== undefined) {
                const message = err instanceof Error ? err.message : String(err);
                this.logger.warn("Upstream refresh failed, returning stale release", {
                    app: appId,
                    tag: tag,
                    error: message
                });
                return cached.release;
            }
            throw err;
        }
    }

    async getAssetForTarget(appId: string, tag: string, target: types.Target): Promise<types.Asset | undefined> {
        const release = await this.getReleaseByTag(appId, tag);
        if (release === undefined) {
            return undefined;
        }
        return this.detector.selectAsset(release.assets, target);
    }

    async warmCache(): Promise<void> {
        this.logger.info("Warming metadata cache");
        for (let i = 0; i < this.cfg.apps.length; i = i + 1) {
            const app = this.cfg.apps[i];
            try {
                const resolved = this.upstream.resolve(app.repo);
                const result = await resolved.provider.listReleases(resolved.repoPath, { page: 1, perPage: 100 });
                const releases = this.transformReleases(app.id, result.data);
                this.cache.setReleases(app.id, releases, result.etag, this.defaultTtlSeconds);
                this.logger.info("Pulled releases from upstream during warm", { app: app.id, count: releases.length });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.logger.error("Failed to warm cache for app", { app: app.id, error: message });
            }
        }
        this.healthService.markCacheInitialized(true);
        this.logger.info("Metadata cache warming complete");
    }

    private findApp(appId: string): types.App {
        for (let i = 0; i < this.cfg.apps.length; i = i + 1) {
            if (this.cfg.apps[i].id === appId) {
                return this.cfg.apps[i];
            }
        }
        throw apiError.Errors.appNotFound();
    }

    private transformReleases(appId: string, githubReleases: types.GitHubRelease[]): types.Release[] {
        const result: types.Release[] = [];
        for (let i = 0; i < githubReleases.length; i = i + 1) {
            result.push(this.transformRelease(appId, githubReleases[i]));
        }
        return result;
    }

    private transformRelease(appId: string, githubRelease: types.GitHubRelease | undefined): types.Release {
        if (githubRelease === undefined) {
            throw new Error("GitHub release data is undefined");
        }
        return {
            tag: githubRelease.tag_name,
            name: githubRelease.name,
            notes: githubRelease.body !== null ? githubRelease.body : "",
            publishedAt: githubRelease.published_at,
            prerelease: githubRelease.prerelease,
            assets: this.transformAssets(appId, githubRelease.tag_name, githubRelease.assets)
        };
    }

    private transformAssets(appId: string, tag: string, githubAssets: types.GitHubAsset[]): types.Asset[] {
        const result: types.Asset[] = [];
        for (let i = 0; i < githubAssets.length; i = i + 1) {
            const asset = githubAssets[i];
            result.push({
                name: asset.name,
                size: asset.size,
                contentType: asset.content_type,
                url: asset.url,
                browserDownloadUrl: asset.browser_download_url,
                checksum: this.assetCache.getChecksum(appId, tag, asset.name)
            });
        }
        return result;
    }

    private filterPrereleases(releases: types.Release[]): types.Release[] {
        const result: types.Release[] = [];
        for (let i = 0; i < releases.length; i = i + 1) {
            if (!releases[i].prerelease) {
                result.push(releases[i]);
            }
        }
        return result;
    }
}
