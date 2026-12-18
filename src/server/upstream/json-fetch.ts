import * as egress from "../http/egress.js";

export interface JsonResponse {
    statusCode: number;
    data: unknown;
    etag: string | undefined;
}

/**
 * One GET through the guarded egress client, parsed as JSON.
 *
 * Deliberately no URL in the error messages: Gitee carries its token as a query parameter, and
 * an error string ends up in a log line. Status and context stay with the caller.
 */
export async function fetchJson(url: string, headers: Record<string, string>, etag?: string): Promise<JsonResponse> {
    const requestHeaders: Record<string, string> = {};
    const names = Object.keys(headers);
    for (let i = 0; i < names.length; i = i + 1) {
        requestHeaders[names[i]] = headers[names[i]];
    }
    if (etag !== undefined) {
        requestHeaders["If-None-Match"] = etag;
    }
    // The signal is required by the egress contract; the egress timeout owns aborting.
    const controller = new AbortController();
    const response = await egress.requestAsset(url, { signal: controller.signal, headers: requestHeaders });
    const text = await response.body.text();
    if (response.statusCode === 304) {
        return { statusCode: 304, data: undefined, etag: etag };
    }
    const returnedEtag = response.headers["etag"];
    const nextEtag = typeof returnedEtag === "string" ? returnedEtag : undefined;
    if (response.statusCode < 200 || response.statusCode >= 300) {
        return { statusCode: response.statusCode, data: undefined, etag: nextEtag };
    }
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error("Upstream returned invalid JSON (status " + String(response.statusCode) + ")");
    }
    return { statusCode: response.statusCode, data: data, etag: nextEtag };
}

/** Shared status handling for a single release: 404 is "no such release", everything else is an error. */
export function requireReleaseResponse(response: JsonResponse): unknown {
    if (response.statusCode === 304) {
        return undefined;
    }
    if (response.statusCode === 404) {
        return undefined;
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error("Upstream release request failed with status " + String(response.statusCode));
    }
    return response.data;
}
