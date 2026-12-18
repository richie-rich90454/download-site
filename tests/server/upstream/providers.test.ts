import { describe, it, expect, beforeEach, vi } from "vitest";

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

import * as undici from "undici";
import { GitLabProvider } from "../../../src/server/upstream/gitlab-provider.js";
import { GiteaProvider } from "../../../src/server/upstream/gitea-provider.js";
import { GiteeProvider } from "../../../src/server/upstream/gitee-provider.js";

function createResponse(
    status: number,
    body: unknown,
    headers?: Record<string, string>,
    rawText?: string
): Awaited<ReturnType<typeof undici.request>> {
    const responseHeaders: Record<string, string> = {};
    if (headers !== undefined) {
        const names = Object.keys(headers);
        for (let i = 0; i < names.length; i = i + 1) {
            responseHeaders[names[i]] = headers[names[i]];
        }
    }
    return {
        statusCode: status,
        headers: responseHeaders,
        body: {
            text: function () {
                return Promise.resolve(rawText !== undefined ? rawText : JSON.stringify(body));
            }
        }
    } as unknown as Awaited<ReturnType<typeof undici.request>>;
}

function calledUrl(): string {
    const calls = vi.mocked(undici.request).mock.calls;
    return String(calls[calls.length - 1][0]);
}

function calledHeaders(): Record<string, string> {
    const options = vi.mocked(undici.request).mock.calls[0][1] as { headers?: Record<string, string> } | undefined;
    return options !== undefined && options.headers !== undefined ? options.headers : {};
}

describe("GitLabProvider", function () {
    beforeEach(function () {
        vi.mocked(undici.request).mockReset();
    });

    it("normalizes a GitLab release onto the shared shape", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, [
                {
                    tag_name: "v1.2.0",
                    name: "Version 1.2.0",
                    description: "Notes here",
                    released_at: "2024-05-01T10:00:00Z",
                    upcoming_release: false,
                    assets: {
                        links: [
                            {
                                name: "installer.exe",
                                url: "https://gitlab.com/group/repo/-/releases/v1.2.0/downloads/installer.exe",
                                direct_asset_url: "https://gitlab.com/group/repo/-/releases/v1.2.0/downloads/direct.exe"
                            },
                            { name: "elsewhere", url: "https://evil.example/payload.exe" }
                        ]
                    }
                }
            ])
        );
        const provider = new GitLabProvider(undefined);

        const result = await provider.listReleases("group/repo", { page: 2, perPage: 50 });

        expect(result.fromCache).toBe(false);
        expect(result.data.length).toBe(1);
        const release = result.data[0];
        expect(release.tag_name).toBe("v1.2.0");
        expect(release.name).toBe("Version 1.2.0");
        expect(release.body).toBe("Notes here");
        expect(release.published_at).toBe("2024-05-01T10:00:00Z");
        expect(release.prerelease).toBe(false);
        // The direct asset URL wins, and a link to a non-provider host is dropped: the server
        // would refuse to fetch it anyway, and offering it as a download would be a lie.
        expect(release.assets.length).toBe(1);
        expect(release.assets[0].browser_download_url).toContain("/downloads/direct.exe");
        expect(calledUrl()).toContain("/projects/group%2Frepo/releases?page=2&per_page=50");
    });

    it("falls back for empty name and body and marks upcoming releases", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, [
                {
                    tag_name: "v2",
                    name: "",
                    description: "",
                    released_at: "2024-01-01T00:00:00Z",
                    upcoming_release: true
                }
            ])
        );
        const provider = new GitLabProvider(undefined);

        const result = await provider.listReleases("group/repo");

        expect(result.data[0].name).toBe("v2");
        expect(result.data[0].body).toBe(null);
        expect(result.data[0].prerelease).toBe(true);
        expect(result.data[0].assets).toEqual([]);
    });

    it("sends the token as a private-token header", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, []));
        const provider = new GitLabProvider("glpat-secret");

        await provider.listReleases("group/repo");

        expect(calledHeaders()["PRIVATE-TOKEN"]).toBe("glpat-secret");
    });

    it("reuses the cached etag on 304", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(304, undefined, { etag: 'W/"abc"' }));
        const provider = new GitLabProvider(undefined);

        const result = await provider.listReleases("group/repo", { etag: 'W/"abc"' });

        expect(result.fromCache).toBe(true);
        expect(result.etag).toBe('W/"abc"');
        expect(calledHeaders()["If-None-Match"]).toBe('W/"abc"');
    });

    it("rejects a non-array response and a failing status", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, { message: "not a list" }));
        const provider = new GitLabProvider(undefined);
        await expect(provider.listReleases("group/repo")).rejects.toThrow("was not an array");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, undefined, undefined, "not-json"));
        await expect(provider.listReleases("group/repo")).rejects.toThrow("invalid JSON");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(500, { message: "boom" }));
        await expect(provider.listReleases("group/repo")).rejects.toThrow("status 500");
    });

    it("fetches one release by tag and treats 404 as absent", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, {
                tag_name: "v1",
                name: "One",
                description: "d",
                released_at: "2024-01-01T00:00:00Z",
                assets: { links: [] }
            })
        );
        const provider = new GitLabProvider(undefined);
        const result = await provider.getReleaseByTag("group/repo", "v1");
        expect(result.data.tag_name).toBe("v1");
        expect(calledUrl()).toContain("/releases/v1");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(404, { message: "404 Not found" }));
        const missing = await provider.getReleaseByTag("group/repo", "nope");
        expect(missing.data).toBe(undefined);

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(500, { message: "boom" }));
        await expect(provider.getReleaseByTag("group/repo", "v1")).rejects.toThrow("status 500");
    });
});

describe("GiteaProvider", function () {
    beforeEach(function () {
        vi.mocked(undici.request).mockReset();
    });

    it("normalizes a Codeberg release and drops foreign asset hosts", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, [
                {
                    tag_name: "v3",
                    name: "",
                    body: "",
                    published_at: "2024-03-03T00:00:00Z",
                    prerelease: true,
                    assets: [
                        {
                            name: "app.zip",
                            size: 42,
                            type: "application/zip",
                            browser_download_url: "https://codeberg.org/owner/repo/releases/download/v3/app.zip"
                        },
                        {
                            name: "evil.zip",
                            size: 1,
                            type: "application/zip",
                            browser_download_url: "https://evil.example/evil.zip"
                        }
                    ]
                }
            ])
        );
        const provider = new GiteaProvider(undefined);

        const result = await provider.listReleases("owner/repo", { page: 2, perPage: 10 });

        const release = result.data[0];
        expect(release.tag_name).toBe("v3");
        expect(release.name).toBe("v3");
        expect(release.body).toBe(null);
        expect(release.prerelease).toBe(true);
        expect(release.assets.length).toBe(1);
        expect(release.assets[0].content_type).toBe("application/zip");
        expect(release.assets[0].size).toBe(42);
        expect(calledUrl()).toContain("/repos/owner/repo/releases?page=2&limit=10");
    });

    it("sends the token, reuses an etag, and rejects failures", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, [], { etag: '"e1"' }));
        const provider = new GiteaProvider("cb-token");
        const result = await provider.listReleases("owner/repo", { etag: '"e0"' });
        expect(calledHeaders().Authorization).toBe("token cb-token");
        expect(result.etag).toBe('"e1"');

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(304, undefined, { etag: '"e0"' }));
        const cached = await provider.listReleases("owner/repo", { etag: '"e0"' });
        expect(cached.fromCache).toBe(true);

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, "not a list"));
        await expect(provider.listReleases("owner/repo")).rejects.toThrow("was not an array");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(502, {}));
        await expect(provider.listReleases("owner/repo")).rejects.toThrow("status 502");
    });

    it("fetches one release by tag and treats 404 as absent", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, {
                tag_name: "v1",
                name: "One",
                body: "notes",
                published_at: "2024-01-01T00:00:00Z",
                prerelease: false,
                assets: []
            })
        );
        const provider = new GiteaProvider(undefined);
        const result = await provider.getReleaseByTag("owner/repo", "v1");
        expect(result.data.name).toBe("One");
        expect(result.data.body).toBe("notes");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(404, {}));
        const missing = await provider.getReleaseByTag("owner/repo", "nope");
        expect(missing.data).toBe(undefined);

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(500, {}));
        await expect(provider.getReleaseByTag("owner/repo", "v1")).rejects.toThrow("status 500");
    });
});

describe("GiteeProvider", function () {
    beforeEach(function () {
        vi.mocked(undici.request).mockReset();
    });

    it("normalizes a Gitee release with defensive defaults", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, [
                {
                    tag_name: "v9",
                    name: "",
                    body: "",
                    created_at: "2024-09-09T00:00:00Z",
                    prerelease: true,
                    assets: [
                        {
                            name: "app.exe",
                            size: 2048,
                            type: "application/octet-stream",
                            browser_download_url: "https://gitee.com/owner/repo/releases/download/v9/app.exe"
                        },
                        {
                            name: "plain.exe",
                            browser_download_url: "https://gitee.com/owner/repo/releases/download/v9/plain.exe"
                        },
                        { name: "", browser_download_url: "https://gitee.com/x/y" },
                        { browser_download_url: "https://gitee.com/x/y" },
                        { name: "evil", browser_download_url: "https://evil.example/e" },
                        { name: "no-url" }
                    ]
                }
            ])
        );
        const provider = new GiteeProvider(undefined);

        const result = await provider.listReleases("owner/repo", { page: 1, perPage: 5 });

        const release = result.data[0];
        expect(release.tag_name).toBe("v9");
        expect(release.name).toBe("v9");
        expect(release.body).toBe(null);
        // released_at is preferred when present, created_at otherwise.
        expect(release.published_at).toBe("2024-09-09T00:00:00Z");
        expect(release.prerelease).toBe(true);
        expect(release.assets.length).toBe(2);
        // Present values pass through; an asset without them gets the defaults.
        expect(release.assets[0].size).toBe(2048);
        expect(release.assets[0].content_type).toBe("application/octet-stream");
        expect(release.assets[1].size).toBe(0);
        expect(release.assets[1].content_type).toBe("");
    });

    it("puts the token in the query string exactly once", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, []));
        const provider = new GiteeProvider("gitee-token");
        await provider.listReleases("owner/repo", { page: 3, perPage: 7 });
        const url = calledUrl();
        expect(url.indexOf("access_token=gitee-token")).toBeGreaterThan(-1);
        expect(url.indexOf("access_token=")).toBe(url.lastIndexOf("access_token="));
        expect(url).toContain("?page=3");
        expect(url).toContain("&per_page=7");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, []));
        const anonymous = new GiteeProvider(undefined);
        await anonymous.listReleases("owner/repo");
        expect(calledUrl().indexOf("access_token")).toBe(-1);
    });

    it("prefers released_at and tolerates a missing date and assets", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, [
                { tag_name: "v1", released_at: "2024-02-02T00:00:00Z", created_at: "x" },
                { tag_name: "v2" }
            ])
        );
        const provider = new GiteeProvider(undefined);
        const result = await provider.listReleases("owner/repo");
        expect(result.data[0].published_at).toBe("2024-02-02T00:00:00Z");
        expect(result.data[1].published_at).toBe("");
        expect(result.data[1].assets).toEqual([]);
    });

    it("falls back to created_at when released_at is absent", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, [{ tag_name: "v1", created_at: "2024-04-04T00:00:00Z" }])
        );
        const provider = new GiteeProvider(undefined);
        const result = await provider.listReleases("owner/repo");
        // Older Gitee releases only carry created_at.
        expect(result.data[0].published_at).toBe("2024-04-04T00:00:00Z");
    });

    it("reuses an etag, rejects a non-array and a failing status", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(304, undefined, { etag: '"g0"' }));
        const provider = new GiteeProvider(undefined);
        const cached = await provider.listReleases("owner/repo", { etag: '"g0"' });
        expect(cached.fromCache).toBe(true);
        expect(cached.etag).toBe('"g0"');

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(200, { message: "no" }));
        await expect(provider.listReleases("owner/repo")).rejects.toThrow("was not an array");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(429, {}));
        await expect(provider.listReleases("owner/repo")).rejects.toThrow("status 429");
    });

    it("fetches one release by tag and treats 404 as absent", async function () {
        vi.mocked(undici.request).mockResolvedValueOnce(
            createResponse(200, {
                tag_name: "v1",
                name: "One",
                body: "notes",
                created_at: "2024-01-01T00:00:00Z",
                assets: []
            })
        );
        const provider = new GiteeProvider("tok");
        const result = await provider.getReleaseByTag("owner/repo", "v1");
        expect(result.data.name).toBe("One");
        // The tag route carries the token too, after its own query-less path.
        expect(calledUrl()).toContain("/releases/tags/v1?access_token=tok");

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(404, {}));
        const missing = await provider.getReleaseByTag("owner/repo", "nope");
        expect(missing.data).toBe(undefined);

        vi.mocked(undici.request).mockResolvedValueOnce(createResponse(503, {}));
        await expect(provider.getReleaseByTag("owner/repo", "v1")).rejects.toThrow("status 503");
    });
});
