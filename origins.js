/*
 * Which servers may receive credentials.
 *
 * Trust is decided per origin — scheme, host and port — because that is what a credential is
 * actually sent to. A path is ignored: anything on the host can read what any path receives.
 */

/**
 * The normalised http(s) origin of a URL, or null when it has none.
 *
 * @param {string} url
 * @param {string} [base] - for resolving a relative URL
 * @returns {string|null}
 */
export function httpOrigin(url, base) {
    if (!url) return null;
    try {
        const parsed = new URL(url, base);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null;
    } catch {
        return null;
    }
}

/**
 * Compile a trustedOrigins list.
 *
 * An entry is an http(s) URL, whose path is ignored, or `https://*.example.com`, which matches
 * every subdomain but not example.com itself. An entry that cannot be honoured throws: silently
 * dropping it would look like a server that rejects your password.
 *
 * @param {string[]} entries
 * @returns {{ add: (entry: string) => void, matches: (origin: string|null) => boolean }}
 */
export function compileTrustedOrigins(entries) {
    if (!Array.isArray(entries)) throw new TypeError('trustedOrigins must be an array of URLs');
    const exact = new Set();
    const wildcards = [];

    const add = entry => {
        const wildcard = typeof entry === 'string' && /^(https?:\/\/)\*\.([^*]+)$/i.exec(entry.trim());
        const origin = typeof entry === 'string' && httpOrigin(wildcard ? wildcard[1] + wildcard[2] : entry.trim());
        if (!origin || (!wildcard && entry.includes('*'))) {
            throw new TypeError(`Not a usable trusted origin: ${entry}`);
        }
        if (!wildcard) {
            exact.add(origin);
            return;
        }
        const { protocol, hostname, port } = new URL(origin);
        if (!hostname.includes('.')) throw new TypeError(`Trusted origin is too broad: ${entry}`);
        wildcards.push({ protocol, port, suffix: `.${hostname}` });
    };
    entries.forEach(add);

    return {
        add,
        matches(origin) {
            if (!origin) return false;
            if (exact.has(origin)) return true;
            const { protocol, hostname, port } = new URL(origin);
            return wildcards.some(w =>
                w.protocol === protocol && w.port === port && hostname.endsWith(w.suffix));
        },
    };
}

/**
 * May the user be asked to approve this origin?
 *
 * Not over plain http: anyone on the network path can answer for the server, so the name in the
 * prompt would mean nothing. Loopback never crosses a network. A plain-http server can still be
 * listed in trustedOrigins deliberately.
 *
 * @param {string} origin
 * @returns {boolean}
 */
export function mayAskAbout(origin) {
    const { protocol, hostname } = new URL(origin);
    return protocol === 'https:'
        || hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}
