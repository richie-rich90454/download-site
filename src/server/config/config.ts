import * as dotenv from "dotenv";
import * as fs from "node:fs";
import * as path from "node:path";
import * as z from "zod";
import * as types from "../../shared/types.js";
import * as sharedSchemas from "../../shared/schemas.js";
import { describeWeakSecret } from "../security/secret-compare.js";

dotenv.config();

export const DEFAULT_MAX_CACHEABLE_SIZE = 10 * 1024 * 1024 * 1024;

/** Secrets shorter than this are refused at startup rather than silently accepted. */
export const MIN_SECRET_LENGTH = 32;

export interface ServerConfig {
    port: number;
    cacheDir: string;
    logLevel: string;
    corsOrigin: string | undefined;
    github: {
        token: string | undefined;
        appId: string | undefined;
        privateKey: string | undefined;
    };
    /** Tokens for the other release providers. Optional: public repositories need none. */
    gitlabToken: string | undefined;
    giteeToken: string | undefined;
    codebergToken: string | undefined;
    rateLimits: {
        max: number;
        timeWindow: number;
        burst?: number;
    };
    assetCache?: {
        maxCacheableSize: number;
    };
    adminApiKey: string | undefined;
    webhookSecret: string | undefined;
    publicBaseUrl: string;
    apps: types.App[];
}

const envSchema = z.object({
    PORT: z.coerce.number().int().positive(),
    CACHE_DIR: z.string().min(1),
    APPS: z.string().min(1),
    GITHUB_TOKEN: z.string().optional(),
    GITHUB_APP_ID: z.string().optional(),
    GITHUB_PRIVATE_KEY: z.string().optional(),
    GITLAB_TOKEN: z.string().optional(),
    GITEE_TOKEN: z.string().optional(),
    CODEBERG_TOKEN: z.string().optional(),
    CONFIG_PATH: z.string().optional(),
    LOG_LEVEL: z.string().optional(),
    CORS_ORIGIN: z.string().optional(),
    MAX_CACHEABLE_SIZE: z.coerce.number().positive().optional(),
    ADMIN_API_KEY: z.string().optional(),
    WEBHOOK_SECRET: z.string().optional(),
    PUBLIC_BASE_URL: z.string().optional()
});

/**
 * The origin that clients should be sent to.
 *
 * Every updater response and the whole Sparkle appcast embed absolute download URLs built from
 * this value, so it has to be the address the outside world uses. It was previously hardcoded to
 * `http://localhost:<port>`, which made every updater endpoint hand clients an unusable URL.
 *
 * Required in production because a mirror whose updater URLs point at localhost does not work;
 * optional in development, where localhost is genuinely correct.
 */
export function resolvePublicBaseUrl(env: RawEnv, port: number): string {
    if (env.PUBLIC_BASE_URL !== undefined && env.PUBLIC_BASE_URL.length > 0) {
        return env.PUBLIC_BASE_URL.replace(/\/+$/, "");
    }
    if (process.env.NODE_ENV === "production") {
        throw new Error(
            "PUBLIC_BASE_URL is required when NODE_ENV=production: updater responses embed absolute download URLs built from it"
        );
    }
    return "http://localhost:" + String(port);
}

export type RawEnv = z.infer<typeof envSchema>;

function parseApps(json: string): types.App[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(json) as unknown;
    } catch (err) {
        const message = String(err);
        throw new Error("APPS is not valid JSON: " + message, { cause: err });
    }
    if (!Array.isArray(parsed)) {
        throw new Error("APPS must be a JSON array");
    }
    const result: types.App[] = [];
    for (let i = 0; i < parsed.length; i = i + 1) {
        const item = parsed[i];
        const validated = sharedSchemas.AppSchema.parse(item);
        result.push({
            id: validated.id,
            repo: validated.repo,
            name: validated.name
        });
    }
    return result;
}

function readConfigFile(configPath: string): string {
    if (!fs.existsSync(configPath)) {
        throw new Error("CONFIG_PATH file does not exist: " + configPath);
    }
    return fs.readFileSync(configPath, "utf8");
}

function parseConfigObject(raw: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw) as unknown;
    } catch (err) {
        throw new Error("CONFIG_PATH file is not valid JSON: " + String(err), { cause: err });
    }
    if (parsed === null || typeof parsed !== "object") {
        throw new Error("CONFIG_PATH file must contain a JSON object");
    }
    return parsed as Record<string, unknown>;
}

function readGitHubOverride(obj: Record<string, unknown>): ServerConfig["github"] {
    const token = "token" in obj ? String(obj.token) : undefined;
    const appId = "appId" in obj ? String(obj.appId) : undefined;
    const privateKey = "privateKey" in obj ? String(obj.privateKey) : undefined;
    return {
        token: token,
        appId: appId,
        privateKey: privateKey
    };
}

function readRateLimitsOverride(obj: Record<string, unknown>): ServerConfig["rateLimits"] {
    const max = "max" in obj ? Number(obj.max) : 100;
    const timeWindow = "timeWindow" in obj ? Number(obj.timeWindow) : 60000;
    const burst = "burst" in obj ? Number(obj.burst) : undefined;
    const result: ServerConfig["rateLimits"] = {
        max: max,
        timeWindow: timeWindow
    };
    if (burst !== undefined) {
        result.burst = burst;
    }
    return result;
}

function loadConfigPath(configPath: string): Partial<ServerConfig> {
    const raw = readConfigFile(configPath);
    const obj = parseConfigObject(raw);
    const result: Partial<ServerConfig> = {};
    if ("port" in obj) {
        result.port = Number(obj.port);
    }
    if ("cacheDir" in obj) {
        result.cacheDir = String(obj.cacheDir);
    }
    if ("logLevel" in obj) {
        result.logLevel = String(obj.logLevel);
    }
    if ("corsOrigin" in obj) {
        result.corsOrigin = String(obj.corsOrigin);
    }
    if ("github" in obj) {
        const githubValue = obj.github;
        if (githubValue !== null && typeof githubValue === "object") {
            result.github = readGitHubOverride(githubValue as Record<string, unknown>);
        }
    }
    if ("rateLimits" in obj) {
        const rateLimitsValue = obj.rateLimits;
        if (rateLimitsValue !== null && typeof rateLimitsValue === "object") {
            result.rateLimits = readRateLimitsOverride(rateLimitsValue as Record<string, unknown>);
        }
    }
    if ("apps" in obj) {
        const appsValue = obj.apps;
        if (Array.isArray(appsValue)) {
            result.apps = parseApps(JSON.stringify(appsValue));
        }
    }
    return result;
}

function applyOverride(config: ServerConfig, override: Partial<ServerConfig>): ServerConfig {
    if (override.port !== undefined) {
        config.port = override.port;
    }
    if (override.cacheDir !== undefined) {
        config.cacheDir = path.resolve(override.cacheDir);
    }
    if (override.logLevel !== undefined) {
        config.logLevel = override.logLevel;
    }
    if (override.corsOrigin !== undefined) {
        config.corsOrigin = override.corsOrigin;
    }
    if (override.github !== undefined) {
        config.github = override.github;
    }
    if (override.rateLimits !== undefined) {
        config.rateLimits = override.rateLimits;
    }
    if (override.apps !== undefined) {
        config.apps = override.apps;
    }
    return config;
}

function assertSecretStrength(name: string, value: string | undefined): void {
    const problem = describeWeakSecret(name, value, MIN_SECRET_LENGTH);
    if (problem !== undefined) {
        throw new Error(problem);
    }
}

function buildConfig(env: RawEnv): ServerConfig {
    assertSecretStrength("ADMIN_API_KEY", env.ADMIN_API_KEY);
    assertSecretStrength("WEBHOOK_SECRET", env.WEBHOOK_SECRET);
    const apps = parseApps(env.APPS);
    const logLevel = env.LOG_LEVEL !== undefined ? env.LOG_LEVEL : "info";
    const maxCacheableSize = env.MAX_CACHEABLE_SIZE !== undefined ? env.MAX_CACHEABLE_SIZE : DEFAULT_MAX_CACHEABLE_SIZE;
    let config: ServerConfig = {
        port: env.PORT,
        cacheDir: path.resolve(env.CACHE_DIR),
        logLevel: logLevel,
        corsOrigin: env.CORS_ORIGIN,
        github: {
            token: env.GITHUB_TOKEN,
            appId: env.GITHUB_APP_ID,
            privateKey: env.GITHUB_PRIVATE_KEY
        },
        gitlabToken: env.GITLAB_TOKEN,
        giteeToken: env.GITEE_TOKEN,
        codebergToken: env.CODEBERG_TOKEN,
        rateLimits: {
            max: 100,
            timeWindow: 60000
        },
        assetCache: {
            maxCacheableSize: maxCacheableSize
        },
        adminApiKey: env.ADMIN_API_KEY,
        webhookSecret: env.WEBHOOK_SECRET,
        publicBaseUrl: resolvePublicBaseUrl(env, env.PORT),
        apps: apps
    };
    if (env.CONFIG_PATH !== undefined) {
        const override = loadConfigPath(env.CONFIG_PATH);
        config = applyOverride(config, override);
    }
    return config;
}

export function loadConfig(): ServerConfig {
    const env = envSchema.parse(process.env);
    return buildConfig(env);
}
