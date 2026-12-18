import { describe, test, expect, vi } from "vitest";

/**
 * The sanitiser policy, not the sanitiser.
 *
 * DOMPurify under happy-dom does not actually sanitise - it passes script tags through - so
 * asserting on its output here would test the environment's broken DOM, not this code. What
 * this module owns is the policy it hands over: a strict allowlist and the opener hook. Those
 * are captured from the calls and asserted directly. DOMPurify itself is exercised in every
 * real browser the page runs in.
 */
const captured = vi.hoisted(function () {
    return {
        config: undefined as unknown,
        hookName: "",
        hook: undefined as unknown
    };
});

vi.mock("dompurify", function () {
    const factory = function () {
        return {
            sanitize: function (html: string, config?: unknown): string {
                captured.config = config;
                return "SANITIZED:" + html;
            }
        };
    };
    factory.addHook = function (name: string, hook: unknown): void {
        captured.hookName = name;
        captured.hook = hook;
    };
    return { default: factory };
});

import { renderReleaseNotes } from "../../src/public/components/notes-renderer.js";

interface SanitizeConfig {
    ALLOWED_TAGS: string[];
    ALLOWED_ATTR: string[];
}

interface HookNode {
    tagName: string;
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
}

describe("notes-renderer sanitation policy", function () {
    test("hands DOMPurify an allowlist, not additions to its defaults", function () {
        const html = renderReleaseNotes("# Notes");
        expect(html.indexOf("SANITIZED:") >= 0).toBe(true);
        const config = captured.config as SanitizeConfig;
        expect(Array.isArray(config.ALLOWED_TAGS)).toBe(true);
        expect(Array.isArray(config.ALLOWED_ATTR)).toBe(true);
        // Additive config would keep DOMPurify's whole default surface, tracking pixels included.
        expect((config as unknown as Record<string, unknown>).ADD_TAGS).toBe(undefined);
        expect((config as unknown as Record<string, unknown>).ADD_ATTR).toBe(undefined);
    });

    test("the allowlist drops the tags that leak or execute", function () {
        renderReleaseNotes("x");
        const config = captured.config as SanitizeConfig;
        expect(config.ALLOWED_TAGS.indexOf("img")).toBe(-1);
        expect(config.ALLOWED_TAGS.indexOf("script")).toBe(-1);
        expect(config.ALLOWED_TAGS.indexOf("iframe")).toBe(-1);
        expect(config.ALLOWED_TAGS.indexOf("style")).toBe(-1);
        expect(config.ALLOWED_TAGS.indexOf("p")).toBeGreaterThan(-1);
        expect(config.ALLOWED_TAGS.indexOf("a")).toBeGreaterThan(-1);
        expect(config.ALLOWED_ATTR.indexOf("onclick")).toBe(-1);
        expect(config.ALLOWED_ATTR.indexOf("style")).toBe(-1);
    });

    test("the opener hook only rewrites anchors that open a new tab", function () {
        renderReleaseNotes("x");
        expect(captured.hookName).toBe("afterSanitizeAttributes");
        const hook = captured.hook as (node: HookNode) => void;

        const attrs: Record<string, string> = { target: "_blank" };
        const anchor: HookNode = {
            tagName: "A",
            getAttribute: function (name: string) {
                return attrs[name] !== undefined ? attrs[name] : null;
            },
            setAttribute: function (name: string, value: string) {
                attrs[name] = value;
            }
        };
        hook(anchor);
        expect(attrs.rel).toBe("noopener noreferrer");

        // An anchor without a target keeps no rel, and a non-anchor is untouched.
        const sameTab: Record<string, string> = {};
        hook({
            tagName: "A",
            getAttribute: function (name: string) {
                return sameTab[name] !== undefined ? sameTab[name] : null;
            },
            setAttribute: function (name: string, value: string) {
                sameTab[name] = value;
            }
        });
        expect(sameTab.rel).toBe(undefined);

        const paragraphAttrs: Record<string, string> = {};
        hook({
            tagName: "P",
            getAttribute: function () {
                return "_blank";
            },
            setAttribute: function (name: string, value: string) {
                paragraphAttrs[name] = value;
            }
        });
        expect(paragraphAttrs.rel).toBe(undefined);
    });
});
