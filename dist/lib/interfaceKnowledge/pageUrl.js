import ipaddr from "ipaddr.js";
import { env } from "../../config.js";
import { matchesRules } from "../pages/pageMatcher.js";
import { devInterfaceRoute, interfaceRoute, matchInterfaceRoute } from "./contracts.js";
function httpUrl(value) {
    const url = URL.parse(value);
    return url && (url.protocol === "https:" || url.protocol === "http:") ? url : null;
}
export function isLoopback(url) {
    const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
    return host === "localhost" || host.endsWith(".localhost")
        || (ipaddr.isValid(host) && ipaddr.process(host).range() === "loopback");
}
// Opt in through the backend's ignored .env and restart. The configured origin
// must match the exact loopback scheme, host, and port. Production ignores it.
export function isInterfaceDevUrl(url) {
    if (env.NODE_ENV !== "development" || !env.INTERFACE_DEV_ORIGIN || !isLoopback(url))
        return false;
    const configured = httpUrl(env.INTERFACE_DEV_ORIGIN);
    return !!configured && configured.href === configured.origin + "/" && url.origin === configured.origin;
}
// Use this for both route conflicts and visitor lookup so a saved local page
// cannot claim the same path on the public site or a different local origin.
export function sameInterfaceEnvironment(launchUrl, target) {
    const launch = httpUrl(launchUrl);
    return !!launch && (isLoopback(target) ? launch.origin === target.origin : !isLoopback(launch));
}
export function interfaceSiteOrigin(domain) {
    if (!domain)
        return null;
    const url = httpUrl(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`);
    return url && (!isLoopback(url) || isInterfaceDevUrl(url)) ? url.origin : null;
}
// The picker and POST /pages share this validator. A sample URL needs a concrete
// path on the connected site. Parameters belong only in the approved route.
export function validInterfaceSample(value, origin, route) {
    const url = httpUrl(value);
    if (!url || url.origin !== origin || url.href !== url.origin + url.pathname || url.pathname.includes("//") || value.length > 500)
        return null;
    const routeSchema = isInterfaceDevUrl(url) ? devInterfaceRoute : interfaceRoute;
    const path = url.pathname.replace(/\/$/, "") || "/";
    if (path.includes(":") || !routeSchema.safeParse(path).success)
        return null;
    if (route !== undefined && (!routeSchema.safeParse(route).success || !matchInterfaceRoute(route, path)))
        return null;
    return { url: url.href, route: path };
}
export function taggedPageSample(origin, rules, observedPaths) {
    // Exact tags work before any traffic arrives. For broader rules, use an
    // observed path instead of guessing one from a prefix or wildcard.
    const exactPaths = rules.filter(rule => rule.kind === "include" &&
        (rule.operator === "equals" || (rule.operator === "matches_pattern" && !rule.value.includes("*"))))
        .map(rule => rule.value);
    for (const path of [...exactPaths, ...observedPaths]) {
        if (!path.startsWith("/") || !matchesRules(path, rules))
            continue;
        const sample = validInterfaceSample(origin + path, origin);
        // URL parsing can rewrite a path. Offer it only if the matching path survived intact.
        if (sample?.url === origin + path)
            return sample;
    }
    return null;
}
//# sourceMappingURL=pageUrl.js.map