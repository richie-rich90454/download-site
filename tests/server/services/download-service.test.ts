import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as stream from "node:stream";
import * as undici from "undici";
import type { FastifyReply } from "fastify";
import * as types from "../../../src/shared/types.js";
import * as metrics from "../../../src/server/telemetry/metrics.js";
import * as downloadService from "../../../src/server/services/download-service.js";
import * as releaseService from "../../../src/server/services/release-service.js";
import * as assetCache from "../../../src/server/cache/asset-cache.js";
import * as platform from "../../../src/server/platform/platform-detector.js";
import * as apiError from "../../../src/server/http/api-error.js";
import { SilentLogger, RecordingLogger } from "../test-helpers.js";

vi.mock("undici", function () {
    return {
        request: vi.fn(),
        Agent: class {
            close(): Promise<void> {
                return Promise.resolve();
            }
        }
    };
});

class MockReleaseService {
    private releases: Record<string, types.Release> = {};

    addRelease(release: types.Release): void {
        this.releases[release.tag] = release;
    }

    async getLatestRelease(): Promise<types.Release | undefined> {
        return this.releases["v1.0.0"];
    }

    async getReleaseByTag(appId: string, tag: string): Promise<types.Release | undefined> {
        return this.releases[tag];
    }
}

class MockAssetCache implements assetCache.AssetCacheService {
    private files: Record<string, string> = {};

    register(app: string, version: string, assetName: string, filePath: string): void {
        this.files[app + "/" + version + "/" + assetName] = filePath;
    }

    async getAssetPath(app: string, version: string, asset: types.Asset): Promise<assetCache.AssetCacheResult> {
        const filePath = this.files[app + "/" + version + "/" + asset.name];
        return {
            filePath: filePath,
            cached: true,
            entry: {
                app: app,
                version: version,
                assetName: asset.name,
                filePath: filePath,
                size: asset.size,
                checksum: "",
                lastAccessedAt: Date.now(),
                createdAt: Date.now()
            }
        };
    }

    getChecksum(): string | undefined {
        return undefined;
    }

    getStats(): assetCache.AssetCacheStats {
        return { totalSize: 0, totalCount: 0 };
    }

    purge(): void {
        // no-op
    }

    close(): void {
        // no-op
    }
}

function createRelease(tag: string): types.Release {
    return {
        tag: tag,
        name: "Release " + tag,
        notes: "Notes",
        publishedAt: "2024-01-01T00:00:00Z",
        prerelease: false,
        assets: [
            {
                name: "app-windows.exe",
                size: 100,
                contentType: "application/octet-stream",
                url: "https://github.com/app-windows.exe",
                browserDownloadUrl: "https://github.com/app-windows.exe"
            },
            {
                name: "app-macos.dmg",
                size: 100,
                contentType: "application/x-apple-diskimage",
                url: "https://github.com/app-macos.dmg",
                browserDownloadUrl: "https://github.com/app-macos.dmg"
            }
        ]
    };
}

describe("DownloadService", function () {
    let tempDir: string;
    let releaseSvc: MockReleaseService;
    let assetCacheSvc: MockAssetCache;
    let service: downloadService.DownloadService;

    beforeEach(function () {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "download-server-download-"));
        releaseSvc = new MockReleaseService();
        assetCacheSvc = new MockAssetCache();
        service = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            assetCacheSvc,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            new SilentLogger(),
            "http://localhost:3000"
        );
    });

    afterEach(function () {
        fs.rmSync(tempDir, { recursive: true, force: true });
        vi.mocked(undici.request).mockReset();
    });

    it("resolves asset by platform", async function () {
        const release = createRelease("v1.0.0");
        releaseSvc.addRelease(release);
        const filePath = path.join(tempDir, "app-windows.exe");
        fs.writeFileSync(filePath, "binary");
        assetCacheSvc.register("app1", "v1.0.0", "app-windows.exe", filePath);

        const result = await service.resolveAsset("app1", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });

        expect(result.asset.name).toBe("app-windows.exe");
        expect(result.release.tag).toBe("v1.0.0");
        expect(result.filePath).toBe(filePath);
    });

    it("resolves explicit asset by name", async function () {
        const release = createRelease("v1.0.0");
        releaseSvc.addRelease(release);
        const filePath = path.join(tempDir, "app-macos.dmg");
        fs.writeFileSync(filePath, "binary");
        assetCacheSvc.register("app1", "v1.0.0", "app-macos.dmg", filePath);

        const result = await service.resolveAsset("app1", { version: "v1.0.0", assetName: "app-macos.dmg" });

        expect(result.asset.name).toBe("app-macos.dmg");
    });

    it("throws when release not found", async function () {
        await expect(service.resolveAsset("app1", {})).rejects.toThrow(
            "That version of this app isn't published here."
        );
    });

    it("throws when no matching asset", async function () {
        const release = createRelease("v1.0.0");
        release.assets = [];
        releaseSvc.addRelease(release);

        await expect(service.resolveAsset("app1", { userAgent: "Windows" })).rejects.toThrow(
            "This release has no file for the platform you're using."
        );
    });

    it("throws when explicit asset name is not found", async function () {
        const release = createRelease("v1.0.0");
        releaseSvc.addRelease(release);

        await expect(service.resolveAsset("app1", { version: "v1.0.0", assetName: "missing.exe" })).rejects.toThrow(
            "This release has no file for the platform you're using."
        );
    });

    it("builds asset URL", function () {
        const url = service.buildAssetUrl("app1", "v1.0.0", "app-windows.exe");

        expect(url).toBe("http://localhost:3000/download/app1?version=v1.0.0&asset=app-windows.exe");
    });

    function requestServer(
        filePath: string,
        assetName: string,
        rangeHeader?: string,
        checksum?: string
    ): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
        return new Promise(function (resolve) {
            const server = http.createServer(function (req, res) {
                const range = req.headers.range;
                const header = rangeHeader !== undefined ? rangeHeader : Array.isArray(range) ? range[0] : range;
                service.serveFile(filePath, assetName, res, header, checksum);
            });
            server.listen(0, function () {
                const address = server.address();
                const port = typeof address === "object" && address !== null ? address.port : 0;
                const options: http.RequestOptions = { port: port, path: "/" };
                if (rangeHeader !== undefined) {
                    options.headers = { Range: rangeHeader };
                }
                http.get(options, function (res) {
                    let body = "";
                    res.on("data", function (chunk) {
                        body = body + chunk;
                    });
                    res.on("end", function () {
                        server.close(function () {
                            resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: body });
                        });
                    });
                });
            });
        });
    }

    /**
     * Serves a file while echoing back the conditional headers, so the revalidation path can be
     * driven the way a browser drives it rather than by calling serveFile directly.
     */
    function conditionalServer(
        filePath: string,
        assetName: string,
        sendHeaders: { etag?: string; checksum?: string }
    ): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
        return new Promise(function (resolve) {
            const server = http.createServer(function (req, res) {
                service.serveFile(
                    filePath,
                    assetName,
                    res,
                    undefined,
                    sendHeaders.checksum,
                    req.headers["if-none-match"],
                    req.headers["if-modified-since"]
                );
            });
            server.listen(0, function () {
                const address = server.address();
                const port = typeof address === "object" && address !== null ? address.port : 0;
                const headers: Record<string, string> = {};
                if (sendHeaders.etag !== undefined) {
                    headers["If-None-Match"] = sendHeaders.etag;
                }
                const options: http.RequestOptions = { port: port, path: "/", headers: headers };
                http.get(options, function (res) {
                    let body = "";
                    res.on("data", function (chunk) {
                        body = body + chunk;
                    });
                    res.on("end", function () {
                        server.close(function () {
                            resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: body });
                        });
                    });
                });
            });
        });
    }

    /** True when the server answered 304 for an If-Modified-Since of `date`. */
    function conditionalServerWithDate(filePath: string, date: string): Promise<boolean> {
        return new Promise(function (resolve) {
            const server = http.createServer(function (req, res) {
                service.serveFile(
                    filePath,
                    "app.exe",
                    res,
                    undefined,
                    undefined,
                    undefined,
                    req.headers["if-modified-since"]
                );
            });
            server.listen(0, function () {
                const address = server.address();
                const port = typeof address === "object" && address !== null ? address.port : 0;
                http.get({ port: port, path: "/", headers: { "If-Modified-Since": date } }, function (res) {
                    res.resume();
                    res.on("end", function () {
                        server.close(function () {
                            resolve(res.statusCode === 304);
                        });
                    });
                });
            });
        });
    }

    function createProxyResponse(
        body: Buffer,
        statusCode?: number,
        headers?: Record<string, string>
    ): Awaited<ReturnType<typeof undici.request>> {
        const actualStatusCode = statusCode === undefined ? 200 : statusCode;
        const actualHeaders = headers === undefined ? {} : headers;
        const readable = new stream.Readable({
            read: function () {
                this.push(body);
                this.push(null);
            }
        });
        return {
            statusCode: actualStatusCode,
            headers: actualHeaders,
            body: readable
        } as unknown as Awaited<ReturnType<typeof undici.request>>;
    }

    function proxyRequestServer(
        asset: types.Asset,
        release: types.Release,
        rangeHeader?: string
    ): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
        return new Promise(function (resolve) {
            const server = http.createServer(function (_req, res) {
                const header = rangeHeader !== undefined ? rangeHeader : undefined;
                service.proxyDownload("app1", asset, release, res, header).catch(function (err) {
                    res.statusCode = 500;
                    res.end(err.message);
                });
            });
            server.listen(0, function () {
                const address = server.address();
                const port = typeof address === "object" && address !== null ? address.port : 0;
                const options: http.RequestOptions = { port: port, path: "/" };
                if (rangeHeader !== undefined) {
                    options.headers = { Range: rangeHeader };
                }
                http.get(options, function (res) {
                    let body = "";
                    res.on("data", function (chunk) {
                        body = body + chunk;
                    });
                    res.on("end", function () {
                        server.close(function () {
                            resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: body });
                        });
                    });
                });
            });
        });
    }

    it("serves file with correct headers", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "hello");

        const result = await requestServer(filePath, "test.exe");

        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("application/vnd.microsoft.portable-executable");
        expect(result.headers["content-disposition"]).toBe('attachment; filename="test.exe"');
        expect(result.body).toBe("hello");
    });

    it("supports range requests", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "abcdef");

        const result = await requestServer(filePath, "test.exe", "bytes=1-3");

        expect(result.statusCode).toBe(206);
        expect(result.headers["content-range"]).toBe("bytes 1-3/6");
        expect(result.body).toBe("bcd");
    });

    it("revalidates with 304 when the client already holds the file", async function () {
        const filePath = path.join(tempDir, "revalidate.exe");
        fs.writeFileSync(filePath, "hello world");

        const first = await requestServer(filePath, "app.exe");
        const etag = first.headers.etag;
        expect(etag).toBeDefined();
        expect(first.statusCode).toBe(200);

        const second = await conditionalServer(filePath, "app.exe", { etag: String(etag) });
        // A download is re-fetched on every page visit. Without this, each one pulls the whole file
        // again - for a 90 MB installer, the largest avoidable cost on the server.
        expect(second.statusCode).toBe(304);
        expect(second.body).toBe("");
        expect(second.headers["content-length"]).toBeUndefined();
    });

    it("derives the ETag from the checksum when one is known", async function () {
        const filePath = path.join(tempDir, "checksummed.exe");
        fs.writeFileSync(filePath, "hello world");
        const quoted = '"' + "b".repeat(64) + '"';

        const first = await requestServer(filePath, "app.exe", undefined, "b".repeat(64));
        // The SHA-256 taken at download time identifies the content exactly, which is stronger than
        // a size and mtime pair that two different writes could share.
        expect(first.headers.etag).toBe(quoted);

        const result = await conditionalServer(filePath, "app.exe", {
            etag: quoted,
            checksum: "b".repeat(64)
        });
        expect(result.statusCode).toBe(304);
    });

    it("falls back to size and mtime when no checksum is known", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const first = await requestServer(filePath, "app.exe");
        const etag = String(first.headers.etag);
        expect(etag.indexOf('"')).toBe(0);
        // Not the checksum, because there was none.
        expect(etag).not.toContain("0".repeat(64));

        const second = await conditionalServer(filePath, "app.exe", { etag: etag });
        expect(second.statusCode).toBe(304);
    });

    it("sends the file when the ETag does not match", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const result = await conditionalServer(filePath, "app.exe", { etag: '"stale-checksum"' });

        expect(result.statusCode).toBe(200);
        expect(result.body).toBe("hello world");
    });

    it("matches a weak ETag sent by an intermediary", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const first = await requestServer(filePath, "app.exe");
        const etag = String(first.headers.etag);

        const result = await conditionalServer(filePath, "app.exe", { etag: "W/" + etag });

        // A cache that rewrote a strong validator as weak did not change the bytes, so honouring
        // it is correct and sending the file again is not.
        expect(result.statusCode).toBe(304);
    });

    it("matches one ETag from a list", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const first = await requestServer(filePath, "app.exe");
        const etag = String(first.headers.etag);

        const result = await conditionalServer(filePath, "app.exe", {
            etag: '"other", ' + etag + ', "another"'
        });

        expect(result.statusCode).toBe(304);
    });

    it("treats If-None-Match star as a match", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const result = await conditionalServer(filePath, "app.exe", { etag: "*" });

        expect(result.statusCode).toBe(304);
    });

    it("revalidates on If-Modified-Since when no ETag is sent", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const first = await requestServer(filePath, "app.exe");
        const lastModified = String(first.headers["last-modified"]);
        expect(lastModified).toBeDefined();

        // The date-only check is the fallback. It cannot see a rewrite within the same second, which
        // is why the ETag is the primary validator.
        const revalidated = await conditionalServerWithDate(filePath, lastModified);
        expect(revalidated).toBe(true);
    });

    it("sends the file when the date is older than the file", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const stale = conditionalServerWithDate(filePath, new Date(Date.now() - 60000).toUTCString());
        expect(await stale).toBe(false);
    });

    it("ignores an unparseable If-Modified-Since", async function () {
        const filePath = path.join(tempDir, "conditional.exe");
        fs.writeFileSync(filePath, "hello world");
        const result = await conditionalServerWithDate(filePath, "not a date");
        // A malformed date must not be read as "unchanged": that would serve an empty body to a
        // client that has never seen the file.
        expect(result).toBe(false);
    });

    it("returns 416 for invalid range format", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "abcdef");

        const result = await requestServer(filePath, "test.exe", "bytes=invalid");

        expect(result.statusCode).toBe(416);
    });

    it("returns 416 for out of bounds range", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "abcdef");

        const result = await requestServer(filePath, "test.exe", "bytes=10-20");

        expect(result.statusCode).toBe(416);
    });

    it("returns 416 when range start exceeds end", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "abcdef");

        const result = await requestServer(filePath, "test.exe", "bytes=5-1");

        expect(result.statusCode).toBe(416);
    });

    it("supports range request with end only", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "abcdef");

        const result = await requestServer(filePath, "test.exe", "bytes=-3");

        expect(result.statusCode).toBe(206);
        expect(result.headers["content-range"]).toBe("bytes 0-3/6");
        expect(result.body).toBe("abcd");
    });

    it("supports range request with start only", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "abcdef");

        const result = await requestServer(filePath, "test.exe", "bytes=1-");

        expect(result.statusCode).toBe(206);
        expect(result.headers["content-range"]).toBe("bytes 1-5/6");
        expect(result.body).toBe("bcdef");
    });

    it("detects tar.gz content type", async function () {
        const filePath = path.join(tempDir, "test.tar.gz");
        fs.writeFileSync(filePath, "archive");

        const result = await requestServer(filePath, "test.tar.gz");

        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("application/gzip");
    });

    it("detects tar.gz content type from name fallback", async function () {
        const filePath = path.join(tempDir, "archive.tar.gz.asc");
        fs.writeFileSync(filePath, "archive");

        const result = await requestServer(filePath, "archive.tar.gz.asc");

        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("application/gzip");
    });

    it("uses default content type for unknown extension", async function () {
        const filePath = path.join(tempDir, "test.unknown");
        fs.writeFileSync(filePath, "data");

        const result = await requestServer(filePath, "test.unknown");

        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("application/octet-stream");
    });

    it("uses default content type when there is no extension", async function () {
        const filePath = path.join(tempDir, "README");
        fs.writeFileSync(filePath, "data");

        const result = await requestServer(filePath, "README");

        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("application/octet-stream");
    });

    it("calls hijack when serving through Fastify reply", function () {
        const filePath = path.join(tempDir, "fastify.exe");
        fs.writeFileSync(filePath, "hello-fastify");
        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        let hijackCalled = false;
        const reply = {
            hijack: function () {
                hijackCalled = true;
            },
            raw: raw
        };

        service.serveFile(filePath, "fastify.exe", reply as unknown as import("fastify").FastifyReply);

        expect(hijackCalled).toBe(true);
        expect(raw.statusCode).toBe(200);
        expect(raw.getHeader("Content-Disposition")).toBe('attachment; filename="fastify.exe"');
    });

    it("serves cached file with checksum header", async function () {
        const filePath = path.join(tempDir, "test.exe");
        fs.writeFileSync(filePath, "hello");

        const result = await requestServer(filePath, "test.exe", undefined);

        expect(result.statusCode).toBe(200);
        expect(result.headers["x-checksum-sha256"]).toBeUndefined();

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        service.serveFile(filePath, "test.exe", raw, undefined, "abc123");

        expect(raw.getHeader("X-Checksum-SHA256")).toBe("abc123");
    });

    it("returns proxied result when asset exceeds max cacheable size", async function () {
        const release = createRelease("v1.0.0");
        release.assets[0].size = 100;
        releaseSvc.addRelease(release);
        const filePath = path.join(tempDir, "app-windows.exe");
        fs.writeFileSync(filePath, "binary");
        assetCacheSvc.register("app1", "v1.0.0", "app-windows.exe", filePath);
        const proxyService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            assetCacheSvc,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            new SilentLogger(),
            "http://localhost:3000",
            { maxSize: 100 * 1024 * 1024, maxCount: 100, maxAgeMs: 60 * 60 * 1000, maxCacheableSize: 50 }
        );

        const result = await proxyService.resolveAsset("app1", { platformHint: "windows" });

        expect(result.proxied).toBe(true);
        expect(result.filePath).toBeUndefined();
    });

    it("returns cached result when asset is within max cacheable size", async function () {
        const release = createRelease("v1.0.0");
        release.assets[0].size = 10;
        releaseSvc.addRelease(release);
        const filePath = path.join(tempDir, "app-windows.exe");
        fs.writeFileSync(filePath, "binary");
        assetCacheSvc.register("app1", "v1.0.0", "app-windows.exe", filePath);
        const proxyService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            assetCacheSvc,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            new SilentLogger(),
            "http://localhost:3000",
            { maxSize: 100 * 1024 * 1024, maxCount: 100, maxAgeMs: 60 * 60 * 1000, maxCacheableSize: 50 }
        );

        const result = await proxyService.resolveAsset("app1", { platformHint: "windows" });

        expect(result.proxied).toBe(false);
        expect(result.filePath).toBe(filePath);
    });

    it("proxies download with correct headers", async function () {
        const data = Buffer.from("proxied content");
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/vnd.microsoft.portable-executable",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValueOnce(
            createProxyResponse(data, 200, { "content-length": String(data.length) })
        );

        const result = await proxyRequestServer(asset, release);

        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("application/vnd.microsoft.portable-executable");
        expect(result.headers["content-disposition"]).toBe('attachment; filename="app.exe"');
        expect(result.headers["accept-ranges"]).toBe("bytes");
        expect(result.headers["content-length"]).toBe(String(data.length));
        expect(result.body).toBe("proxied content");
    });

    it("proxies range requests", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValueOnce(
            createProxyResponse(Buffer.from("bcd"), 206, {
                "content-range": "bytes 1-3/6",
                "content-length": "3"
            })
        );

        const result = await proxyRequestServer(asset, release, "bytes=1-3");

        expect(result.statusCode).toBe(206);
        expect(result.headers["content-range"]).toBe("bytes 1-3/6");
        expect(result.body).toBe("bcd");
    });

    it("returns upstream error status during proxy download", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValueOnce({
            statusCode: 404,
            headers: {},
            body: null
        } as unknown as Awaited<ReturnType<typeof undici.request>>);

        const result = await proxyRequestServer(asset, release);

        expect(result.statusCode).toBe(502);
    });

    it("returns 502 when proxy download fetch fails", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockRejectedValueOnce(new Error("network error"));

        const result = await proxyRequestServer(asset, release);

        expect(result.statusCode).toBe(502);
        expect(result.body).toBe("");
    });

    it("returns upstream error via Fastify reply during proxy download", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValueOnce({
            statusCode: 404,
            headers: {},
            body: null
        } as unknown as Awaited<ReturnType<typeof undici.request>>);

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        let sendPayload: unknown;
        const reply = {
            hijack: function (): void {
                // no-op
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return {
                    send: function (data: unknown) {
                        sendPayload = data;
                        raw.end();
                    }
                };
            }
        };

        await service.proxyDownload(
            "app1",
            asset,
            release,
            reply as unknown as import("fastify").FastifyReply,
            undefined,
            "req-upstream-404"
        );

        // The upstream 404 is deliberately not echoed: GitHub returns 404 for a private
        // repository too, so passing it through would confirm whether one exists.
        expect(raw.statusCode).toBe(502);
        expect(sendPayload).toEqual({
            error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "We couldn't reach GitHub to complete that request.",
                nextStep: expect.any(String),
                requestId: "req-upstream-404"
            }
        });
    });

    it("falls back to an unknown request id when none is supplied", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockRejectedValueOnce(new Error("network error"));
        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        let sendPayload: unknown;
        const reply = {
            hijack: function (): void {
                // no-op
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return this;
            },
            send: function (payload: unknown) {
                sendPayload = payload;
                return this;
            }
        };

        // No requestId argument: the raw-ServerResponse path has no Fastify request to read one from.
        await service.proxyDownload("app1", asset, release, reply as unknown as FastifyReply);

        expect(sendPayload).toEqual({
            error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "We couldn't reach GitHub to complete that request.",
                nextStep: expect.any(String),
                requestId: "unknown"
            }
        });
    });
    it("returns 502 via Fastify reply when proxy download fetch fails", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockRejectedValueOnce(new Error("network error"));

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        let sendPayload: unknown;
        const reply = {
            hijack: function (): void {
                // no-op
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return {
                    send: function (data: unknown) {
                        sendPayload = data;
                        raw.end();
                    }
                };
            }
        };

        await service.proxyDownload(
            "app1",
            asset,
            release,
            reply as unknown as import("fastify").FastifyReply,
            undefined,
            "req-network-error"
        );

        expect(raw.statusCode).toBe(502);
        expect(sendPayload).toEqual({
            error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "We couldn't reach GitHub to complete that request.",
                nextStep: expect.any(String),
                requestId: expect.any(String)
            }
        });
    });

    it("follows redirect during proxy download", async function () {
        const data = Buffer.from("redirected proxied content");
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request)
            .mockResolvedValueOnce({
                statusCode: 302,
                headers: { location: "https://github.com/redirected.exe" },
                body: null
            } as unknown as Awaited<ReturnType<typeof undici.request>>)
            .mockResolvedValueOnce(createProxyResponse(data, 200, { "content-length": String(data.length) }));

        const result = await proxyRequestServer(asset, release);

        expect(result.statusCode).toBe(200);
        expect(result.body).toBe("redirected proxied content");
    });

    it("handles array redirect location during proxy download", async function () {
        const data = Buffer.from("array redirect content");
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request)
            .mockResolvedValueOnce({
                statusCode: 301,
                headers: { location: ["https://github.com/redirected.exe"] },
                body: null
            } as unknown as Awaited<ReturnType<typeof undici.request>>)
            .mockResolvedValueOnce(createProxyResponse(data, 200, { "content-length": String(data.length) }));

        const result = await proxyRequestServer(asset, release);

        expect(result.statusCode).toBe(200);
        expect(result.body).toBe("array redirect content");
    });

    it("returns 502 when proxy redirect limit is exceeded", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValue({
            statusCode: 302,
            headers: { location: "https://github.com/redirect.exe" },
            body: null
        } as unknown as Awaited<ReturnType<typeof undici.request>>);

        const result = await proxyRequestServer(asset, release);

        expect(result.statusCode).toBe(502);
        expect(result.body).toBe("");
    });

    it("proxies asset through Fastify reply", async function () {
        const data = Buffer.from("fastify proxy body");
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        // Metrics are recorded when the body finishes, so hold the body to wait for it.
        let readable: stream.Readable | undefined;
        vi.mocked(undici.request).mockImplementationOnce(function () {
            readable = new stream.Readable({
                read: function () {
                    this.push(data);
                    this.push(null);
                }
            });
            return Promise.resolve({
                statusCode: 200,
                headers: { "content-length": String(data.length) },
                body: readable
            } as unknown as Awaited<ReturnType<typeof undici.request>>);
        });
        const finishedMetrics = new metrics.MetricsService();
        const finishedService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            assetCacheSvc,
            new platform.DefaultPlatformDetector(),
            finishedMetrics,
            new SilentLogger(),
            "http://localhost:3000"
        );

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        let hijacked = false;
        const reply = {
            hijack: function (): void {
                hijacked = true;
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return {
                    send: function (_data: unknown) {
                        raw.end();
                    }
                };
            }
        };

        await finishedService.proxyDownload("app1", asset, release, reply as unknown as import("fastify").FastifyReply);

        expect(raw.statusCode).toBe(200);
        expect(hijacked).toBe(true);
        // Metrics are recorded when the body finishes, so wait for the drain to nail it.
        const readableBody = readable;
        if (readableBody !== undefined) {
            await new Promise<void>(function (resolve) {
                if (readableBody.destroyed || readableBody.readableEnded) {
                    resolve();
                    return;
                }
                readableBody.on("end", function () {
                    resolve();
                });
                readableBody.on("close", function () {
                    resolve();
                });
            });
        }
        // Counted when the body finishes, with the real byte count behind it. The brace
        // matters: HELP/TYPE headers print for a registered counter even with no samples.
        const metricsOutput = await finishedMetrics.metrics();
        expect(metricsOutput.indexOf("proxied_downloads_total{") >= 0).toBe(true);
    });

    it("returns 502 when upstream proxy response has no body", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValueOnce({
            statusCode: 200,
            headers: {},
            body: null
        } as unknown as Awaited<ReturnType<typeof undici.request>>);

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        let sendPayload: unknown;
        const reply = {
            hijack: function (): void {
                // no-op
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return {
                    send: function (data: unknown) {
                        sendPayload = data;
                    }
                };
            }
        };

        await service.proxyDownload("app1", asset, release, reply as unknown as import("fastify").FastifyReply);

        expect(raw.statusCode).toBe(502);
        expect(sendPayload).toEqual({
            error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "We couldn't reach GitHub to complete that request.",
                nextStep: expect.any(String),
                requestId: expect.any(String)
            }
        });
    });

    it("handles body stream error during proxy download", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        const readable = new stream.Readable({
            read: function () {
                this.push("data");
                this.destroy(new Error("stream error"));
            }
        });
        vi.mocked(undici.request).mockResolvedValueOnce({
            statusCode: 200,
            headers: { "content-length": "4" },
            body: readable
        } as unknown as Awaited<ReturnType<typeof undici.request>>);

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        const destroySpy = vi.spyOn(raw, "destroy");
        const reply = {
            hijack: function (): void {
                // no-op
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return {
                    send: function (_data: unknown) {
                        // no-op
                    }
                };
            }
        };

        await service.proxyDownload("app1", asset, release, reply as unknown as import("fastify").FastifyReply);
        await new Promise(function (resolve) {
            setTimeout(resolve, 50);
        });

        expect(destroySpy).toHaveBeenCalled();
    });

    it("aborts proxy download when timeout fires", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.useFakeTimers();
        vi.mocked(undici.request).mockImplementationOnce(function (_url, options) {
            return new Promise(function (_resolve, reject) {
                if (options !== undefined && options.signal instanceof AbortSignal) {
                    options.signal.addEventListener("abort", function () {
                        reject(new Error("aborted"));
                    });
                }
            });
        });

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        const promise = service.proxyDownload("app1", asset, release, raw);
        vi.advanceTimersByTime(300000);
        await promise;

        expect(raw.statusCode).toBe(502);
        vi.useRealTimers();
    });

    it("defaults maxCacheableSize when limits omit it", async function () {
        const release = createRelease("v1.0.0");
        releaseSvc.addRelease(release);
        const filePath = path.join(tempDir, "app-windows.exe");
        fs.writeFileSync(filePath, "binary");
        assetCacheSvc.register("app1", "v1.0.0", "app-windows.exe", filePath);
        const customService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            assetCacheSvc,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            new SilentLogger(),
            "http://localhost:3000",
            { maxSize: 1000, maxCount: 10, maxAgeMs: 1000 }
        );

        const result = await customService.resolveAsset("app1", { platformHint: "windows" });

        expect(result.proxied).toBe(false);
        expect(result.filePath).toBe(filePath);
    });

    it("falls back to file extension content type when proxying asset with empty content type", async function () {
        const data = Buffer.from("proxied content");
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValueOnce(
            createProxyResponse(data, 200, { "content-length": String(data.length) })
        );

        const result = await proxyRequestServer(asset, release);

        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("application/vnd.microsoft.portable-executable");
    });

    it("does not destroy response when body stream errors after response ended", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        const readable = new stream.Readable({
            read: function () {
                this.push("data");
                this.push(null);
            }
        });
        readable.on("end", function () {
            setTimeout(function () {
                readable.emit("error", new Error("late error"));
            }, 20);
        });
        vi.mocked(undici.request).mockResolvedValueOnce({
            statusCode: 200,
            headers: {},
            body: readable
        } as unknown as Awaited<ReturnType<typeof undici.request>>);

        const result = await new Promise<{ statusCode: number; writableEnded: boolean }>(function (resolve) {
            let serverRes: http.ServerResponse | undefined;
            const server = http.createServer(function (_req, res) {
                serverRes = res;
                service.proxyDownload("app1", asset, release, res).catch(function () {
                    // ignore
                });
            });
            server.listen(0, function () {
                const address = server.address();
                const port = typeof address === "object" && address !== null ? address.port : 0;
                http.get({ port: port, path: "/" }, function (clientRes) {
                    let body = "";
                    clientRes.on("data", function (chunk) {
                        body = body + chunk;
                    });
                    clientRes.on("end", function () {
                        setTimeout(function () {
                            resolve({
                                statusCode: clientRes.statusCode || 0,
                                writableEnded: serverRes !== undefined ? serverRes.writableEnded : false
                            });
                            server.close();
                        }, 100);
                    });
                });
            });
        });

        expect(result.statusCode).toBe(200);
        expect(result.writableEnded).toBe(true);
    });

    it("reports an upstream network failure as unavailable, not internal", async function () {
        releaseSvc.addRelease(createRelease("v1.0.0"));
        const failingCache = {
            getAssetPath: function () {
                const err = new Error("Connect Timeout Error") as Error & { code?: string };
                err.code = "UND_ERR_CONNECT_TIMEOUT";
                return Promise.reject(err);
            },
            getChecksum: function () {
                return undefined;
            },
            getStats: function () {
                return { totalSize: 0, totalCount: 0 };
            },
            purge: function () {
                // no-op
            },
            close: function () {
                // no-op
            }
        };
        const failingService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            failingCache as unknown as assetCache.AssetCacheService,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            new SilentLogger(),
            "http://localhost:3000"
        );

        const thrown = await failingService.resolveAsset("app1", { platformHint: "windows" }).catch(function (err) {
            return err;
        });

        // GitHub unreachable is not our fault, and saying so is what lets a caller retry.
        expect(thrown instanceof apiError.ApiError).toBe(true);
        expect((thrown as apiError.ApiError).code).toBe("UPSTREAM_UNAVAILABLE");
        expect((thrown as apiError.ApiError).status).toBe(502);
    });

    it("keeps a local cache failure reported as internal", async function () {
        releaseSvc.addRelease(createRelease("v1.0.0"));
        const diskError = new Error("EACCES: permission denied") as Error & { code?: string };
        diskError.code = "EACCES";
        const failingCache = {
            getAssetPath: function () {
                return Promise.reject(diskError);
            },
            getChecksum: function () {
                return undefined;
            },
            getStats: function () {
                return { totalSize: 0, totalCount: 0 };
            },
            purge: function () {
                // no-op
            },
            close: function () {
                // no-op
            }
        };
        const failingService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            failingCache as unknown as assetCache.AssetCacheService,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            new SilentLogger(),
            "http://localhost:3000"
        );

        const thrown = await failingService.resolveAsset("app1", { platformHint: "windows" }).catch(function (err) {
            return err;
        });

        // A disk problem is ours: it must keep surfacing as-is, not be dressed up as 502.
        expect(thrown).toBe(diskError);
    });

    function serviceWithRejectingCache(rejection: unknown): downloadService.DownloadService {
        const failingCache = {
            getAssetPath: function () {
                return Promise.reject(rejection);
            },
            getChecksum: function () {
                return undefined;
            },
            getStats: function () {
                return { totalSize: 0, totalCount: 0 };
            },
            purge: function () {
                // no-op
            },
            close: function () {
                // no-op
            }
        };
        return new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            failingCache as unknown as assetCache.AssetCacheService,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            new SilentLogger(),
            "http://localhost:3000"
        );
    }

    it("reports a timed-out fetch as unavailable", async function () {
        releaseSvc.addRelease(createRelease("v1.0.0"));
        const aborted = new Error("This operation was aborted");
        aborted.name = "AbortError";

        const thrown = await serviceWithRejectingCache(aborted)
            .resolveAsset("app1", { platformHint: "windows" })
            .catch(function (err) {
                return err;
            });

        expect(thrown instanceof apiError.ApiError).toBe(true);
        expect((thrown as apiError.ApiError).code).toBe("UPSTREAM_UNAVAILABLE");
    });

    it("answers rate-limited when the download queue is full", async function () {
        releaseSvc.addRelease(createRelease("v1.0.0"));
        const full = new Error("Download queue is full") as Error & { code?: string };
        full.code = "SEMAPHORE_QUEUE_FULL";

        const thrown = await serviceWithRejectingCache(full)
            .resolveAsset("app1", { platformHint: "windows" })
            .catch(function (err) {
                return err;
            });

        expect((thrown as apiError.ApiError).code).toBe("RATE_LIMITED");
        expect((thrown as apiError.ApiError).status).toBe(429);
    });

    it("rethrows a cache failure that is not an Error untouched", async function () {
        releaseSvc.addRelease(createRelease("v1.0.0"));

        const thrown = await serviceWithRejectingCache("disk exploded")
            .resolveAsset("app1", { platformHint: "windows" })
            .catch(function (err) {
                return err;
            });

        // Only network failures are reclassified; anything else keeps its own identity so
        // the real cause is not buried under a generic 502.
        expect(thrown).toBe("disk exploded");
    });

    it("destroys the file stream when the client disconnects mid-download", async function () {
        const filePath = path.join(tempDir, "big.exe");
        fs.writeFileSync(filePath, Buffer.alloc(4 * 1024 * 1024, 1));
        // A destroyed stream never emits end, so "File served" is the observable fate:
        // logged means the 4 MB drained into a dead socket, absent means it was torn down.
        const recorder = new RecordingLogger();
        const abortService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            assetCacheSvc,
            new platform.DefaultPlatformDetector(),
            new metrics.MetricsService(),
            recorder,
            "http://localhost:3000"
        );

        await new Promise<void>(function (resolve, reject) {
            const server = http.createServer(function (_req, res) {
                abortService.serveFile(filePath, "big.exe", res);
            });
            server.listen(0, function () {
                const address = server.address();
                const port = typeof address === "object" && address !== null ? address.port : 0;
                const client = http.get({ port: port, path: "/" }, function (clientRes) {
                    clientRes.on("data", function () {
                        // Gone after the first chunk: the rest of the 4 MB has no recipient.
                        // The remaining megabytes take far longer to read than this destroy
                        // takes to land, so end-of-file cannot win the race.
                        client.destroy();
                    });
                    clientRes.on("close", function () {
                        server.close(function () {
                            resolve();
                        });
                    });
                });
                client.on("error", function () {
                    // Destroying our own socket surfaces here; it is the point, not a failure.
                });
                setTimeout(function () {
                    reject(new Error("client close never arrived"));
                }, 10000);
            });
        });

        await new Promise(function (resolve) {
            setTimeout(resolve, 500);
        });
        expect(recorder.messages("info").indexOf("File served") >= 0).toBe(false);
    });

    it("aborts the upstream fetch when the proxied client disconnects", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        // An upstream that sends one chunk and then stalls forever: without teardown
        // the proxy would run with no deadline at all - egress clears its timeout once the
        // response is returned, so nothing but the client-close handler can stop it.
        // seenSignal pins the wiring for the in-flight phase; trickle.destroyed pins the
        // streaming phase, which abort() alone cannot reach after egress drops forwarding.
        let seenSignal: AbortSignal | undefined;
        const trickle = new stream.Readable({
            read: function () {
                // Nothing further: the body stays open until destroyed.
            }
        });
        trickle.push(Buffer.from("first"));
        vi.mocked(undici.request).mockImplementationOnce(function (_url, options) {
            if (options !== undefined && options.signal instanceof AbortSignal) {
                seenSignal = options.signal;
            }
            return Promise.resolve({
                statusCode: 200,
                headers: {},
                body: trickle
            } as unknown as Awaited<ReturnType<typeof undici.request>>);
        });
        const metricsSvc = new metrics.MetricsService();
        const abortService = new downloadService.DownloadService(
            releaseSvc as unknown as releaseService.ReleaseService,
            assetCacheSvc,
            new platform.DefaultPlatformDetector(),
            metricsSvc,
            new SilentLogger(),
            "http://localhost:3000"
        );

        await new Promise<void>(function (resolve, reject) {
            const server = http.createServer(function (_req, res) {
                abortService.proxyDownload("app1", asset, release, res).catch(function () {
                    // The client is gone; there is nobody to report to.
                });
            });
            server.listen(0, function () {
                const address = server.address();
                const port = typeof address === "object" && address !== null ? address.port : 0;
                const client = http.get({ port: port, path: "/" }, function (clientRes) {
                    clientRes.on("data", function () {
                        client.destroy();
                    });
                    clientRes.on("close", function () {
                        server.close(function () {
                            resolve();
                        });
                    });
                });
                client.on("error", function () {
                    // Destroying our own socket surfaces here; it is the point, not a failure.
                });
                setTimeout(function () {
                    reject(new Error("client close never arrived"));
                }, 10000);
            });
        });

        expect(seenSignal).not.toBe(undefined);
        let tornDown = trickle.destroyed;
        for (let i = 0; i < 100 && !tornDown; i = i + 1) {
            await new Promise(function (resolve) {
                setTimeout(resolve, 30);
            });
            tornDown = trickle.destroyed;
        }
        expect(tornDown).toBe(true);
        trickle.destroy();
        // Counted on completion, not on pipe setup: the aborted download must leave no
        // proxied series behind.
        const metricsOutput = await metricsSvc.metrics();
        // Sample lines carry labels in braces; HELP/TYPE headers print regardless, so the
        // brace is what distinguishes a download that actually completed.
        expect(metricsOutput.indexOf("proxied_downloads_total{") >= 0).toBe(false);
    });

    it("returns 502 via Fastify reply when proxy download fetch rejects with non-error", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockRejectedValueOnce("string failure");

        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        let sendPayload: unknown;
        const reply = {
            hijack: function (): void {
                // no-op
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return {
                    send: function (data: unknown) {
                        sendPayload = data;
                    }
                };
            }
        };

        await service.proxyDownload("app1", asset, release, reply as unknown as import("fastify").FastifyReply);

        expect(raw.statusCode).toBe(502);
        expect(sendPayload).toEqual({
            error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "We couldn't reach GitHub to complete that request.",
                nextStep: expect.any(String),
                requestId: expect.any(String)
            }
        });
    });

    it("does not write a 502 body to an already-closed response", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockResolvedValueOnce({
            statusCode: 404,
            headers: {},
            body: null
        } as unknown as Awaited<ReturnType<typeof undici.request>>);
        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        raw.destroy();

        await service.proxyDownload("app1", asset, release, raw);

        // The client is gone; writing a status to the dead socket would only throw.
        expect(raw.statusCode).toBe(200);
    });

    it("does not answer a proxy failure on an already-closed raw response", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockRejectedValueOnce(new Error("boom"));
        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        raw.destroy();

        await service.proxyDownload("app1", asset, release, raw);

        expect(raw.statusCode).toBe(200);
    });

    it("does not answer a proxy failure through a Fastify reply whose raw response is closed", async function () {
        const asset: types.Asset = {
            name: "app.exe",
            size: 100,
            contentType: "application/octet-stream",
            url: "https://github.com/app.exe",
            browserDownloadUrl: "https://github.com/app.exe"
        };
        const release: types.Release = {
            tag: "v1.0.0",
            name: "Release v1.0.0",
            notes: "Notes",
            publishedAt: "2024-01-01T00:00:00Z",
            prerelease: false,
            assets: [asset]
        };
        vi.mocked(undici.request).mockRejectedValueOnce(new Error("boom"));
        const raw = new http.ServerResponse({ method: "GET", url: "/" } as http.IncomingMessage);
        raw.destroy();
        let sent = false;
        const reply = {
            hijack: function (): void {
                // no-op
            },
            raw: raw,
            status: function (code: number) {
                raw.statusCode = code;
                return {
                    send: function (_data: unknown) {
                        sent = true;
                    }
                };
            }
        };

        await service.proxyDownload("app1", asset, release, reply as unknown as import("fastify").FastifyReply);

        expect(sent).toBe(false);
        expect(raw.statusCode).toBe(200);
    });
});
