import axios from 'axios';
import { sym } from 'rdflib';
import * as $rdf from "rdflib";
import { rdfs, oslc, oslc_cm1, oslc_rm, oslc_qm1 } from './namespaces.js';
import OSLCResource from './OSLCResource.js';
import Compact from './Compact.js';
import RootServices from './RootServices.js';
import ServiceProviderCatalog from './ServiceProviderCatalog.js';
import ServiceProvider from './ServiceProvider.js';
import { OSLCError, oslcErrorFrom, CredentialRejectedError, UntrustedOriginError } from './errors.js';
import { httpOrigin, compileTrustedOrigins, mayAskAbout } from './origins.js';

// Conditional imports for Node.js only — loaded lazily to avoid top-level await
// which prevents browser bundlers (esbuild/webpack) from processing this module.
let wrapper, CookieJar, DOMParser;
const isNodeEnvironment = typeof window === 'undefined';
let _nodeModules = null;

/** Loads them once. Callers share the promise, so none proceeds early or misses a failure. */
function ensureNodeModules() {
    _nodeModules ??= loadNodeModules();
    return _nodeModules;
}

async function loadNodeModules() {
    if (isNodeEnvironment) {
        const cookiejarSupport = await import('axios-cookiejar-support');
        wrapper = cookiejarSupport.wrapper;
        const toughCookie = await import('tough-cookie');
        CookieJar = toughCookie.CookieJar;
        const xmldom = await import('@xmldom/xmldom');
        DOMParser = xmldom.DOMParser;
    } else {
        DOMParser = window.DOMParser;
    }
}

// Service providers properties
const serviceProviders = {
    'CM': oslc_cm1('cmServiceProviders'),
    'RM': oslc_rm('rmServiceProviders'),
    'QM': oslc_qm1('qmServiceProviders')
};



const OSLC_CLIENT_LOG_REDACT_HEADER_KEYS = new Set(['authorization', 'cookie', 'set-cookie']);

function oslcClientSummarizeHeadersForLog(headers) {
    if (!headers || typeof headers !== 'object') return '';

    const out = {};
    const tryAdd = (k, v) => {
        const key = String(k || '').trim();
        if (!key) return;
        const lower = key.toLowerCase();
        if (OSLC_CLIENT_LOG_REDACT_HEADER_KEYS.has(lower)) {
            out[key] = '[redacted]';
            return;
        }
        const val = Array.isArray(v) ? v.join(',') : String(v ?? '');
        out[key] = val.length > 200 ? `${val.substring(0, 200)}…` : val;
    };

    if (headers.common && typeof headers.common === 'object') {
        for (const [k, v] of Object.entries(headers.common)) {
            tryAdd(k, v);
        }
    }

    for (const [k, v] of Object.entries(headers)) {
        if (k === 'common') continue;
        if (k === 'delete' || k === 'get' || k === 'head' || k === 'post' || k === 'put' || k === 'patch') continue;
        tryAdd(k, v);
    }

    try {
        const json = JSON.stringify(out);
        return json.length > 800 ? `${json.substring(0, 800)}…` : json;
    } catch {
        return '';
    }
}

function oslcClientSummarizeBodyForLog(data) {
    if (data == null) return '';

    let text = '';
    if (typeof data === 'string') {
        text = data;
    } else {
        try {
            text = JSON.stringify(data);
        } catch {
            text = String(data);
        }
    }

    text = String(text || '').trim();
    if (!text) return '';
    const max = 1200;
    return text.length > max ? `${text.substring(0, max)}…` : text;
}

function oslcClientLogHttpError(label, errorOrResponse) {
    const isAxiosError = !!errorOrResponse?.isAxiosError;
    const config = isAxiosError ? errorOrResponse?.config : errorOrResponse?.config;
    const response = isAxiosError ? errorOrResponse?.response : errorOrResponse;

    const method = String(config?.method || 'GET').toUpperCase();
    const url = String(config?.url || '').trim();

    let headers = config?.headers;
    if (headers && typeof headers.toJSON === 'function') {
        headers = headers.toJSON();
    }
    const headersText = oslcClientSummarizeHeadersForLog(headers);

    const status = response?.status;
    const bodyText = oslcClientSummarizeBodyForLog(response?.data);

    const parts = [];
    if (method || url) parts.push(`request=${method} ${url}`.trim());
    if (headersText) parts.push(`headers=${headersText}`);
    if (typeof status === 'number') parts.push(`status=${status}`);
    if (bodyText) parts.push(`body=${bodyText}`);

    const msgRaw = String(errorOrResponse?.message || '').trim();
    if (msgRaw) {
        const maxMsg = 300;
        const msg = msgRaw.length > maxMsg ? `${msgRaw.substring(0, maxMsg)}…` : msgRaw;
        parts.push(`message=${msg}`);
    }

    const summary = parts.join(' ');

    console.error(`[OSLCClient][HTTP ERROR] ${label}${summary ? `: ${summary}` : ''}`);
}

/** Maximum number of auth dispatch cycles before giving up */
const MAX_AUTH_DISPATCH_CYCLES = 3;

/** Maximum number of redirects to follow during programmatic SSO */
const MAX_SSO_REDIRECTS = 10;

/** Known IdP URL patterns for SSO redirect detection */
const IDP_PATTERNS = [
    '/adfs/ls', '/adfs/oauth2',
    '/oauth2/authorize', '/oauth2/authorization',
    '/oauth/authorize',
    '/auth/realms/',
    '/saml2/idp/', '/saml/sso',
    '/idp/SSO.saml2',
    '/connect/authorize',
];

/**
 * Check if a URL matches known Identity Provider patterns.
 * @param {string} url
 * @returns {boolean}
 */
export function isIdpUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const lower = url.toLowerCase();
    return IDP_PATTERNS.some(pattern => lower.includes(pattern));
}

/**
 * fetch, reporting where the response really came from.
 *
 * A browser follows redirects inside fetch and axios does not expose the final URL, so without
 * this a challenge from a redirect target looks as if the requested server had sent it. One
 * function for the whole module, because axios caches an adapter per fetch function.
 */
async function fetchReportingFinalUrl(input, init) {
    const response = await globalThis.fetch(input, init);
    init?._oslcFinalUrl?.(response.url);
    return response;
}

function removeAuthorization(config) {
    if (typeof config.headers?.delete === 'function') {
        config.headers.delete('Authorization');
    } else if (config.headers) {
        config.headers = Object.fromEntries(
            Object.entries(config.headers).filter(([name]) => name.toLowerCase() !== 'authorization'));
    }
    delete config.auth;
    delete config._oslcProviderAuth;
}

/**
 * An OSLCClient provides a simple interface to access OSLC resources
 * and perform operations like querying, creating, and updating resources.
 * It handles authentication, service provider discovery, and resource management.
 */

export default class OSLCClient {
    /**
     * @param {string} user - Username for authentication
     * @param {string} password - Password for authentication
     * @param {string|null} [configuration_context=null] - OSLC Configuration-Context URI
     * @param {Object} [options={}] - Every option must be given HERE. The package ships no
     *   .d.ts, so this block is the only in-editor signal that these exist — and the provider
     *   interceptor is registered conditionally in this constructor, so assigning
     *   `client._getAuthorization` afterwards silently does nothing.
     * @param {import('tough-cookie').CookieJar} [options.cookieJar] - Shared CookieJar (Node.js only). If provided, used instead of creating a private jar.
     * @param {Function} [options.ssoCallback] - Async callback for interactive SSO authentication: (idpUrl: string) => CookieJar | boolean | null
     * @param {string} [options.ldmBaseUrl] - Base URL of the LQE or LDX server that serves the
     *   link index, used by getIncomingLinks(). Omit it and incoming links are read from the
     *   OSLC server itself.
     * @param {Function} [options.getAuthorization] - Host-supplied credential provider:
     *   async ({ url, forceRefresh }) => string | null. Returns a COMPLETE Authorization header
     *   value (e.g. `Bearer …`) for servers that accept only a token, or null to leave that
     *   request to the built-in mechanisms — one axios instance reaches more than one host, so
     *   inspect `url`. Called before every request; the library caches nothing, so memoize in
     *   the provider and make it single-flight. When it supplies a header, the built-in ladder
     *   stands down for that request and a rejected credential raises CredentialRejectedError
     *   after exactly one `forceRefresh` retry — it never falls back to Basic or ssoCallback.
     *   Not consulted for a server that is not trusted.
     * @param {string[]} [options.trustedOrigins] - Servers that may receive credentials, as URLs
     *   (paths ignored) or `https://*.example.com`. Any other server gets none, whether it was
     *   reached by a link, a redirect, a token_uri or a login form. `ldmBaseUrl` is included.
     *   Without this or `approveOrigin`, no server gets any.
     * @param {Function} [options.approveOrigin] - async ({ origin, url, requestedUrl }) => boolean.
     *   Asked when a server that is not trusted wants credentials. Only `true` approves, and it
     *   trusts that origin for the life of this client. Show the user `origin`, never
     *   `requestedUrl`. Not asked for plain http, except loopback.
     */
    constructor(user, password, configuration_context = null, options = {}) {
        this.userid = user;
        this.password = password;
        this.configuration_context = configuration_context;
        this.ssoCallback = options.ssoCallback ?? null;
        this._ldmBaseUrl = options.ldmBaseUrl || null;
        this._getAuthorization = options.getAuthorization ?? null;
        this._approveOrigin = options.approveOrigin ?? null;
        this._trustedOrigins = compileTrustedOrigins(options.trustedOrigins ?? []);
        if (httpOrigin(this._ldmBaseUrl)) this._trustedOrigins.add(this._ldmBaseUrl);
        /** Approval questions awaiting an answer, by origin, so parallel requests ask once. */
        this._pendingApprovals = new Map();
        /**
         * JAS bearer tokens, keyed by token URI.
         *
         * Without this, every request re-POSTs the user's password to the token endpoint and
         * throws the token away — three round trips per request, with the credential on the
         * wire each time.
         */
        this._jasBearerTokens = new Map();
        /**
         * In-flight token fetches, keyed by token URI — the library's own single-flight, the
         * same constraint the design puts on host providers.
         *
         * Caching alone does not fix the fan-out: N parallel requests that all 401 at once all
         * miss the empty cache and all POST the password concurrently. That happens on every
         * client's first burst and after every invalidation. The first caller starts the POST;
         * the rest await it.
         */
        this._jasBearerTokenFetches = new Map();
        this.rootservices = null;
        this.spc = null;
        this.sp = null;
        this.ownerMap = new Map();
        this.isNodeEnvironment = isNodeEnvironment;
        this._options = options;
        this._initialized = false;

        // Create a base axios client — Node.js cookie jar support is applied
        // lazily in _ensureInitialized() to avoid top-level await.
        const baseConfig = {
            timeout: 30000,
            maxRedirects: 0,
            headers: {
                'Accept': 'application/rdf+xml, text/turtle;q=0.9, application/ld+json;q=0.8, application/json;q=0.7, application/xml;q=0.6, text/xml;q=0.5',
                'OSLC-Core-Version': '2.0'
            },
            validateStatus: status => status === 401 || status < 400
        };

        if (isNodeEnvironment) {
            baseConfig.keepAlive = true;
        } else {
            // Use fetch adapter instead of XMLHttpRequest. The fetch adapter
            // supports per-request redirect control via fetchOptions, which
            // is needed for j_security_check (redirect: 'manual').
            // Default redirect behavior is 'follow' (same as XHR).
            baseConfig.adapter = 'fetch';
            baseConfig.withCredentials = true;
            baseConfig.env = { ...axios.defaults.env, fetch: fetchReportingFinalUrl };
        }
        this.client = axios.create(baseConfig);

        // Add the Configuration-Context header if one is given
        if (configuration_context) {
            this.client.defaults.headers.common['Configuration-Context'] = configuration_context;
        }

        // Request interceptor for Jazz CSRF protection. Jazz rejects mutating
        // requests that lack X-Jazz-CSRF-Prevent with CRLQE0629E / HTTP 403.
        //
        // Applied here rather than per call site because per-call-site was the
        // bug: LDMClient's /discover-links POST never set the header and got a
        // 403 on every incoming-links query, while its sibling /incoming-links
        // POST hardcoded '1'. An interceptor cannot be forgotten by a new caller,
        // and it routes every request through _csrfHeaders, which prefers the
        // JSESSIONID value over the '1' placeholder when a cookie jar is present.
        //
        // A value the caller set explicitly wins (rewrite=false).
        this.client.interceptors.request.use(config => {
            const method = (config.method || 'get').toLowerCase();
            if (method === 'post' || method === 'put' || method === 'delete' || method === 'patch') {
                const csrf = this._csrfHeaders(config.url);
                for (const [name, value] of Object.entries(csrf)) {
                    if (typeof config.headers?.set === 'function') {
                        config.headers.set(name, value, false);
                    } else {
                        config.headers = { [name]: value, ...(config.headers || {}) };
                    }
                }
            }
            return config;
        });

        // The last word on every outgoing request: whatever put a credential on it — the provider,
        // a caller, LDMClient's pre-emptive Basic, a default header — it does not leave for a
        // server that is not trusted. axios runs request interceptors last-registered-first, so
        // this one must be registered BEFORE the provider's in order to run after it.
        this.client.interceptors.request.use(config => {
            if (!this._isTrusted(config.url, config)) removeAuthorization(config);
            delete config._oslcFinalUrl;
            if (!isNodeEnvironment) {
                config.fetchOptions = {
                    ...config.fetchOptions,
                    _oslcFinalUrl: url => { if (url) config._oslcFinalUrl = url; },
                };
            }
            return config;
        });

        // Host-supplied credentials. Called before every request rather than in response to a
        // challenge: servers protected by a bearer token answer with an opaque 401 that
        // carries no usable signal, so the scheme is configured by the host, never negotiated.
        //
        // The library caches nothing — the host memoizes, because only the host knows the
        // credential's lifetime and how to renew it.
        if (this._getAuthorization) {
            this.client.interceptors.request.use(async config => {
                // Not even asked: a provider that ignores `url` would answer for any server.
                if (!this._isTrusted(config.url, config)) return config;
                let header;
                try {
                    header = await this._getAuthorization({
                        url: config.url,
                        forceRefresh: !!config._oslcForceRefresh,
                    });
                } catch (providerError) {
                    // Deliberately not a fallback. Falling through to Basic is what turned
                    // "your token expired" into AUTH_EXHAUSTED and a browser popup opened at
                    // the resource URL.
                    throw new CredentialRejectedError(
                        `Credential provider failed: ${config.url}`,
                        { url: config.url ?? null, cause: providerError }
                    );
                }
                if (!header) {
                    // No credential for this URL — the ladder runs as before. But a redirect
                    // config is cloned from the previous hop, so it can arrive already carrying
                    // that hop's Authorization and provider mark. The provider declined for
                    // THIS url, so the previous host's credential must not travel to it, and
                    // the ladder must not stand down for a request nothing authenticated.
                    if (config._oslcProviderAuth) {
                        if (typeof config.headers?.delete === 'function') config.headers.delete('Authorization');
                        else if (config.headers) delete config.headers.Authorization;
                        delete config._oslcProviderAuth;
                    }
                    return config;
                }

                if (typeof config.headers?.set === 'function') config.headers.set('Authorization', header);
                else config.headers = { ...(config.headers || {}), Authorization: header };

                // axios applies config.auth AFTER request interceptors and would overwrite the
                // header we just set. Cleared only when we supplied one, so the Basic path
                // still works for requests the provider declined.
                delete config.auth;
                config._oslcProviderAuth = true;
                return config;
            });
        }

        // Response interceptor for handling auth challenges.
        // Requests marked with _oslcAuthHandled have already been through auth
        // dispatch (they are retries from the auth handlers) — pass them through.
        this.client.interceptors.response.use(
            async response => {
                if (response?.config?._oslcAuthHandled) {
                    return response;
                }
                return this._handleAuthDispatch(response, 0);
            },
            async error => {
                return Promise.reject(error);
            }
        );
    };

    /**
     * Lazily load Node.js modules and upgrade the axios client with cookie jar
     * support. Called automatically before the first network request.
     */
    async _ensureInitialized() {
        if (this._initialized) return;
        this._initializing ??= this._initialize();
        await this._initializing;
    }

    async _initialize() {
        await ensureNodeModules();
        if (isNodeEnvironment) {
            this.jar = this._options.cookieJar ?? new CookieJar();
            this.client.defaults.jar = this.jar;
            this.client = wrapper(this.client);
        }
        this._initialized = true;
    }

    /**
     * May this server receive this client's credentials without anyone being asked?
     *
     * @param {string} url
     * @returns {boolean}
     */
    isTrustedOrigin(url) {
        return this._isTrusted(url);
    }

    /**
     * Trust a server with this client's credentials from now on. Call this for a server the user
     * or an administrator named — never for one that was merely found in a link.
     *
     * @param {string} url - a URL on the server, or a `https://*.example.com` pattern
     */
    trustOrigin(url) {
        this._trustedOrigins.add(url);
    }

    _originOf(url, config) {
        return httpOrigin(url, config?.baseURL ?? (isNodeEnvironment ? undefined : window.location?.href));
    }

    _isTrusted(url, config) {
        return this._trustedOrigins.matches(this._originOf(url, config));
    }

    /**
     * A server that is not trusted wants credentials: ask the host, if it can be asked.
     *
     * Callers check _isTrusted first rather than awaiting this every time, so a trusted request
     * stays synchronous up to its first network call, which is what coalesces parallel logins.
     *
     * @param {string} url - the URL that would receive them
     * @param {Object} config - the request that led there
     * @returns {Promise<void>} when approved
     * @throws {UntrustedOriginError} otherwise
     */
    async _requireApproval(url, config) {
        const origin = this._originOf(url, config);
        const requestedUrl = config?._oslcRequestedUrl ?? config?.url ?? null;
        if (origin && this._approveOrigin && mayAskAbout(origin)) {
            let pending = this._pendingApprovals.get(origin);
            if (!pending) {
                pending = (async () => {
                    try {
                        const approved = await this._approveOrigin({ origin, url, requestedUrl }) === true;
                        if (approved) this._trustedOrigins.add(origin);
                        return approved;
                    } catch (error) {
                        oslcClientLogHttpError('approveOrigin failed, treating as refused', error);
                        return false;
                    } finally {
                        // A refusal is not remembered: the user may choose to sign in later.
                        this._pendingApprovals.delete(origin);
                    }
                })();
                this._pendingApprovals.set(origin, pending);
            }
            if (await pending) return;
        }

        throw new UntrustedOriginError(
            `Credentials not sent: ${origin ?? url} asked for them but is not a trusted origin. `
            + 'If it belongs to your servers, add it to trustedOrigins.',
            { origin, url, requestedUrl });
    }

    /**
     * Main auth dispatch — inspects response headers/status and routes to the
     * appropriate authentication handler. Re-dispatches after successful auth
     * to handle chained challenges.
     *
     * @param {Object} response - Axios response object
     * @param {number} cycle - Current dispatch cycle (prevents infinite loops)
     * @returns {Promise<Object>} Resolved response or rejection
     */
    async _handleAuthDispatch(response, cycle, attempted = []) {
        if (cycle >= MAX_AUTH_DISPATCH_CYCLES) {
            return this._createAuthExhaustedRejection(response, attempted);
        }

        const originalRequest = response.config;
        const headers = response?.headers || {};
        const wwwAuthenticate = headers['www-authenticate'];
        const authMsg = headers['x-com-ibm-team-repository-web-auth-msg'];
        const status = response?.status;
        const location = headers['location'];

        // Judge the server that sent the challenge, which in a browser may not be the one asked.
        if (this._isAuthChallenge(response)) {
            const challenger = originalRequest?._oslcFinalUrl ?? originalRequest?.url;
            if (!this._isTrusted(challenger, originalRequest)) {
                await this._requireApproval(challenger, originalRequest);
                // The provider was not consulted while this server was untrusted. Now it can be.
                if (this._getAuthorization) {
                    return this.client.request({ ...originalRequest, _oslcAuthHandled: false });
                }
            }
        }

        // A request the provider authenticated does not go through the built-in ladder. Its
        // credential came from the host, so replaying userid/password would both fail and
        // destroy the header the provider set.
        //
        // Only for auth-shaped responses, though. Branch 3 is not an authentication mechanism:
        // with maxRedirects: 0 it is this library's ONLY redirect-following path. Standing down
        // in front of it returned the 302 itself to the caller, and getResource — which throws
        // only at status >= 400 — then read a redirect as if it were the resource.
        if (originalRequest?._oslcProviderAuth && this._isAuthChallenge(response)) {
            return this._handleProviderRejection(response, originalRequest, cycle);
        }

        // 1. JEE Forms auth challenge
        if (authMsg === 'authrequired' && !attempted.includes('jee-forms')) {
            attempted.push('jee-forms');
            try {
                const retryResponse = await this._handleJeeFormsAuth(originalRequest);
                return this._handleAuthDispatch(retryResponse, cycle + 1, attempted);
            } catch (jeeError) {
                oslcClientLogHttpError('JEE form auth failed, trying other methods', jeeError);
                // Fall through to try other auth methods
            }
        }

        // 2. JAS Bearer auth challenge
        if (wwwAuthenticate?.includes('jauth realm') && !attempted.includes('jas-bearer')) {
            const tokenUri = wwwAuthenticate.match(/token_uri="([^"]+)"/)?.[1];
            if (tokenUri) {
                attempted.push('jas-bearer');
                if (!this._isTrusted(tokenUri, originalRequest)) {
                    await this._requireApproval(tokenUri, originalRequest);
                }
                try {
                    const retryResponse = await this._handleJasBearerAuth(originalRequest, tokenUri);
                    return this._handleAuthDispatch(retryResponse, cycle + 1, attempted);
                } catch (error) {
                    // JAS bearer failure is terminal — if the server explicitly offers a token
                    // endpoint and it fails, there's no useful fallback (the token was server-specific).
                    oslcClientLogHttpError('Error during jauth realm authentication', error);
                    return Promise.reject(error);
                }
            }
        }

        // 3. Redirect handling (maxRedirects: 0 means all redirects reach the interceptor)
        if (status >= 300 && status < 400 && location) {
            const absoluteLocation = new URL(location, originalRequest.url).toString();

            if (isIdpUrl(absoluteLocation)) {
                // SSO redirect — route to SSO auth handler
                attempted.push('sso');
                try {
                    const retryResponse = await this._handleSsoAuth(originalRequest, absoluteLocation, cycle);
                    return this._handleAuthDispatch(retryResponse, cycle + 1, attempted);
                } catch (ssoError) {
                    // SSO failed — fall through to exhausted
                    return this._createAuthExhaustedRejection(response, attempted, ssoError);
                }
            } else {
                // Non-IdP redirect — follow it manually (normal redirect behavior)
                const redirectConfig = {
                    ...originalRequest,
                    url: absoluteLocation,
                    _oslcAuthHandled: false,
                    _oslcRequestedUrl: originalRequest._oslcRequestedUrl ?? originalRequest.url,
                };
                // A credential was accepted by the server that redirected, not by this one. If
                // this one is trusted too, it can ask.
                if (this._originOf(absoluteLocation) !== this._originOf(originalRequest.url, originalRequest)) {
                    redirectConfig.headers = typeof originalRequest.headers?.concat === 'function'
                        ? originalRequest.headers.concat() : { ...originalRequest.headers };
                    removeAuthorization(redirectConfig);
                }
                // A forced refresh belongs to the one request that was challenged. Carrying it
                // onto every subsequent hop would make the host re-issue a credential per hop,
                // and would spend the next hop's refresh budget before it is challenged.
                delete redirectConfig._oslcForceRefresh;
                // Avoid re-sending POST body on redirect (302/303 → GET)
                if (status === 302 || status === 303) {
                    redirectConfig.method = 'get';
                    delete redirectConfig.data;
                } else if (originalRequest._oslcCredentialsInBody && !this._isTrusted(absoluteLocation, originalRequest)) {
                    await this._requireApproval(absoluteLocation, originalRequest);
                }
                const redirectResponse = await this.client.request(redirectConfig);
                return redirectResponse; // Goes through interceptor — _oslcAuthHandled is false so auth dispatch runs
            }
        }

        // 4. Basic auth fallback (plain 401 or authrequired that failed JEE)
        if ((status === 401 || authMsg === 'authrequired') && !attempted.includes('basic')) {
            attempted.push('basic');
            originalRequest.auth = {
                username: this.userid,
                password: this.password,
            };
            originalRequest._oslcAuthHandled = true;
            const retryResponse = await this._retryAfterAuth(originalRequest, 'Basic auth');
            if (retryResponse) {
                return this._handleAuthDispatch(retryResponse, cycle + 1, attempted);
            }
            // Fall through — let exhausted rejection handle it
        }

        // 5. Interactive SSO callback as last resort — when all automated methods
        // failed (or none matched) and we still have an auth failure, let the user
        // authenticate interactively via browser window.
        if ((status === 401 || authMsg === 'authrequired') && this.ssoCallback && !attempted.includes('sso-interactive')) {
            attempted.push('sso-interactive');
            // The callback and the retry are reported separately: only the former
            // is an SSO problem. Conflating them is what made a 403 CSRF on the
            // retried request read as "Interactive SSO callback failed".
            let callbackResult = null;
            try {
                callbackResult = await this.ssoCallback(originalRequest.url);
            } catch (ssoError) {
                oslcClientLogHttpError('Interactive SSO callback failed', ssoError);
            }
            if (callbackResult) {
                if (isNodeEnvironment && CookieJar && callbackResult instanceof CookieJar) {
                    this.jar = callbackResult;
                }
                originalRequest._oslcAuthHandled = true;
                delete originalRequest.auth; // Remove failed Basic auth
                const retryResponse = await this._retryAfterAuth(originalRequest, 'Request after interactive SSO');
                if (retryResponse) {
                    return this._handleAuthDispatch(retryResponse, cycle + 1, attempted);
                }
            }
        }

        // No authentication challenge or all methods already attempted
        if (status === 401 && attempted.length > 0) {
            // Still 401 after trying auth methods — all failed
            return this._createAuthExhaustedRejection(response, attempted);
        }

        // Non-401 response (success, or no auth challenge) — return as-is
        return response;
    }

    /**
     * Handle JEE Forms authentication (j_security_check).
     * @param {Object} originalRequest - The original axios request config
     * @returns {Promise<Object>} Response from retrying the original request
     */
    async _handleJeeFormsAuth(originalRequest) {
        let url = new URL(originalRequest.url);
        const paths = url.pathname.split('/');
        url.pathname = paths[1] ? `/${paths[1]}/j_security_check` : '/j_security_check';

        // POST to j_security_check with credentials in body.
        // Override axios default headers (OSLC-Core-Version, Accept) — j_security_check
        // is a plain form submission, not an OSLC request.
        const postConfig = {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Accept': '*/*',
            },
            maxRedirects: 0,
            validateStatus: () => true,
            _oslcAuthHandled: true,
        };

        if (!isNodeEnvironment) {
            postConfig.fetchOptions = { redirect: 'manual' };
        }

        await this.client.post(url.toString(),
            new URLSearchParams({
                'j_username': this.userid,
                'j_password': this.password,
            }).toString(),
            postConfig
        );

        originalRequest._oslcAuthHandled = true;
        return await this.client.request(originalRequest);
    }

    /**
     * Handle JAS Bearer authentication.
     *
     * The token endpoint answers text/plain with no expires_in, so there is no expiry to cache
     * against. The policy is therefore: use a cached token if we have one, and on rejection
     * fetch exactly once more. `refetched` bounds that to one retry per request.
     *
     * @param {Object} originalRequest - The original axios request config
     * @param {string} tokenUri - The token endpoint URI from the www-authenticate header
     * @param {boolean} [refetched=false] - True when the cached token was already rejected
     * @returns {Promise<Object>} Response from retrying the original request
     */
    async _handleJasBearerAuth(originalRequest, tokenUri, refetched = false) {
        let token = this._jasBearerTokens.get(tokenUri);

        if (!token || refetched) {
            token = await this._fetchJasBearerToken(tokenUri);
        }

        originalRequest.headers['Authorization'] = `Bearer ${token}`;
        originalRequest._oslcAuthHandled = true;
        const response = await this.client.request(originalRequest);

        // A cached token the server refuses is stale: discard it and fetch once more.
        if (response?.status === 401 && !refetched) {
            this._jasBearerTokens.delete(tokenUri);
            return this._handleJasBearerAuth(originalRequest, tokenUri, true);
        }
        return response;
    }

    /**
     * POST the user's credentials to a JAS token endpoint, at most once at a time per URI.
     *
     * Concurrent callers join the in-flight fetch rather than starting their own — without
     * this, a client expanding a column fires one password submission per parallel request.
     * The entry is cleared on settle either way, so a failed fetch does not poison the next
     * attempt.
     *
     * @param {string} tokenUri - The token endpoint URI
     * @returns {Promise<string>} the bearer token
     */
    _fetchJasBearerToken(tokenUri) {
        const inFlight = this._jasBearerTokenFetches.get(tokenUri);
        if (inFlight) return inFlight;

        const fetched = (async () => {
            const tokenResponse = await this.client.post(tokenUri,
                new URLSearchParams({
                    username: this.userid,
                    password: this.password,
                }).toString(),
                {
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Accept': 'text/plain',
                    },
                    _oslcCredentialsInBody: true,
                    // A browser follows redirects itself, and repeats the body for a 307 or 308.
                    ...(isNodeEnvironment ? {} : { fetchOptions: { redirect: 'error' } }),
                }
            );
            this._jasBearerTokens.set(tokenUri, tokenResponse.data);
            return tokenResponse.data;
        })();

        const tracked = fetched.finally(() => {
            // Guard the delete: a later fetch may already own the slot.
            if (this._jasBearerTokenFetches.get(tokenUri) === tracked) {
                this._jasBearerTokenFetches.delete(tokenUri);
            }
        });
        this._jasBearerTokenFetches.set(tokenUri, tracked);
        return tracked;
    }

    /**
     * Handle SSO authentication via redirect to an Identity Provider.
     * In Node.js, first attempts programmatic SSO. If that fails and an
     * ssoCallback is available, delegates to the callback.
     *
     * @param {Object} originalRequest - The original axios request config
     * @param {string} idpUrl - The Identity Provider URL from the redirect
     * @param {number} cycle - Current dispatch cycle
     * @returns {Promise<Object>} Response from retrying the original request
     */
    async _handleSsoAuth(originalRequest, idpUrl, cycle) {
        // In Node.js, try programmatic SSO first (follow IdP redirects, submit credentials).
        // isIdpUrl recognises a path, which any server can have, so it says nothing about trust.
        // Refusing here still leaves ssoCallback, which sends nothing this client holds.
        let refusal = null;
        if (isNodeEnvironment) {
            let result = null;
            try {
                if (!this._isTrusted(idpUrl, originalRequest)) {
                    await this._requireApproval(idpUrl, originalRequest);
                }
                result = await this._attemptProgrammaticSso(originalRequest, idpUrl);
            } catch (error) {
                if (!(error instanceof UntrustedOriginError)) throw error;
                refusal = error;
            }
            if (result) {
                return result;
            }
        }

        // If programmatic SSO failed or unavailable, try the ssoCallback
        if (this.ssoCallback) {
            const callbackResult = await this.ssoCallback(idpUrl);
            if (callbackResult) {
                // If callback returned a CookieJar, swap it in
                if (CookieJar && callbackResult instanceof CookieJar) {
                    this.jar = callbackResult;
                }
                // Retry the original request
                originalRequest._oslcAuthHandled = true;
                return await this.client.request(originalRequest);
            }
        }

        throw refusal ?? new Error(`SSO authentication required but not handled: ${idpUrl}`);
    }

    /**
     * Attempt programmatic SSO authentication by following the IdP redirect
     * chain, parsing the login form, and submitting credentials.
     *
     * @param {Object} originalRequest - The original axios request config
     * @param {string} idpUrl - The Identity Provider URL, which the caller has checked is trusted
     * @returns {Promise<Object|null>} Response if successful, null if not supported
     */
    async _attemptProgrammaticSso(originalRequest, idpUrl) {
        const requestedUrl = originalRequest._oslcRequestedUrl ?? originalRequest.url;
        try {
            // Step 1: Follow redirect chain to reach the login page
            let currentUrl = idpUrl;
            let html = null;

            for (let i = 0; i <= MAX_SSO_REDIRECTS; i++) {
                let response;
                try {
                    response = await this.client.get(currentUrl, {
                        maxRedirects: 0,
                        validateStatus: () => true,
                        _oslcRequestedUrl: requestedUrl,
                    });
                    // The response interceptor follows redirects, so this may be another page.
                    currentUrl = response.config?.url ?? currentUrl;
                } catch (error) {
                    // axios may throw on 3xx if base validateStatus rejects it
                    response = error.response;
                    if (!response) return null;
                }

                if (response.status >= 300 && response.status < 400 && response.headers?.location) {
                    // Follow redirect
                    currentUrl = new URL(response.headers.location, currentUrl).toString();
                    continue;
                }

                if (response.status >= 200 && response.status < 300) {
                    html = typeof response.data === 'string' ? response.data : '';
                    break;
                }

                // Unexpected status — bail out
                return null;
            }

            if (!html) return null;

            // Step 2: Parse the login form
            const formData = this._parseLoginForm(html, currentUrl);
            if (!formData) return null;

            // Step 3: POST credentials to the form action
            for (const url of [currentUrl, formData.action]) {
                if (!this._isTrusted(url)) await this._requireApproval(url, originalRequest);
            }
            const params = new URLSearchParams();
            for (const [name, value] of Object.entries(formData.fields)) {
                params.append(name, value);
            }
            params.append(formData.usernameField, this.userid);
            params.append(formData.passwordField, this.password);

            const postResponse = await this.client.post(formData.action, params.toString(), {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                maxRedirects: 5,
                validateStatus: () => true,
                _oslcRequestedUrl: requestedUrl,
                _oslcCredentialsInBody: true,
                // These redirects are followed below the interceptors. A 307 or 308 repeats the
                // body, and there is no waiting for an approval here.
                beforeRedirect: next => {
                    if (next.method !== 'GET' && next.method !== 'HEAD' && !this._isTrusted(next.href)) {
                        throw new Error(`Refused to repeat the login form to ${httpOrigin(next.href)}`);
                    }
                },
            });

            // Step 4: Detect whether credentials were rejected
            const postBody = typeof postResponse.data === 'string' ? postResponse.data : '';
            if (this._isLoginPage(postBody)) {
                // Got another login page — credentials rejected
                return null;
            }

            // Step 5: Success — retry the original request
            return await this.client.request(originalRequest);
        } catch (error) {
            if (error instanceof UntrustedOriginError) throw error;
            console.warn('[_attemptProgrammaticSso] SSO attempt failed:', error.message);
            return null;
        }
    }

    /**
     * Parse an HTML login page to extract form action and input fields.
     *
     * @param {string} html - The HTML content of the login page
     * @param {string} pageUrl - The URL of the page (for resolving relative action URLs)
     * @returns {{ action: string, fields: Object, usernameField: string, passwordField: string } | null}
     */
    _parseLoginForm(html, pageUrl) {
        let doc;
        try {
            doc = new DOMParser().parseFromString(html, 'text/html');
        } catch {
            return null;
        }
        if (!doc) return null;

        // Find a form containing a password input
        const forms = doc.getElementsByTagName('form');
        let targetForm = null;
        for (let i = 0; i < forms.length; i++) {
            const inputs = forms[i].getElementsByTagName('input');
            for (let j = 0; j < inputs.length; j++) {
                const type = (inputs[j].getAttribute('type') || '').toLowerCase();
                if (type === 'password') {
                    targetForm = forms[i];
                    break;
                }
            }
            if (targetForm) break;
        }
        if (!targetForm) return null;

        // Extract action URL
        const rawAction = targetForm.getAttribute('action') || '';
        let action;
        try {
            action = new URL(rawAction, pageUrl).toString();
        } catch {
            return null;
        }

        // Extract hidden fields, username field, and password field
        const fields = {};
        let usernameField = null;
        let passwordField = null;

        const inputs = targetForm.getElementsByTagName('input');
        for (let i = 0; i < inputs.length; i++) {
            const input = inputs[i];
            const type = (input.getAttribute('type') || 'text').toLowerCase();
            const name = input.getAttribute('name');
            if (!name) continue;

            if (type === 'hidden') {
                fields[name] = input.getAttribute('value') || '';
            } else if (type === 'password') {
                passwordField = name;
            } else if (type === 'text' || type === 'email') {
                if (!usernameField) usernameField = name;
            }
        }

        if (!passwordField) return null;

        return { action, fields, usernameField: usernameField || 'username', passwordField };
    }

    /**
     * Check if HTML content appears to be a login page (contains a password input).
     *
     * @param {string} html - The HTML content to check
     * @returns {boolean}
     */
    _isLoginPage(html) {
        if (!html || typeof html !== 'string') return false;
        return /input[^>]+type=["']password["']/i.test(html);
    }

    /**
     * Create a structured AUTH_EXHAUSTED rejection.
     * @param {Object} response - The last response received
     * @param {string[]} attempted - Array of auth method names that were tried
     * @returns {Promise<never>} Rejected promise with structured error
     */
    /**
     * Retry the original request after an auth mechanism has done its work.
     *
     * A failure here is NOT necessarily a failure of that mechanism. The retried
     * request can be rejected on its own merits — 403 CSRF, 404, 500 — and
     * offering different credentials cannot help. Those are surfaced to the
     * caller unchanged; only a 401 (or a transport error with no response) is
     * treated as "this mechanism did not work, try the next one".
     *
     * Reporting non-auth failures under the mechanism's name is what hid a
     * missing X-Jazz-CSRF-Prevent header behind "Interactive SSO callback
     * failed" and an AUTH_EXHAUSTED rejection.
     *
     * @param {Object} originalRequest - axios config to retry
     * @param {string} mechanism - label for logging when the retry is inconclusive
     * @returns {Promise<Object|null>} the response, or null to fall through
     * @throws the underlying error when it is a definitive non-auth rejection
     */
    async _retryAfterAuth(originalRequest, mechanism) {
        try {
            return await this.client.request(originalRequest);
        } catch (error) {
            const retryStatus = error?.response?.status;
            if (retryStatus && retryStatus !== 401) {
                throw error;
            }
            oslcClientLogHttpError(`${mechanism} failed`, error);
            return null;
        }
    }

    _createAuthExhaustedRejection(response, attempted, cause = undefined) {
        const error = new Error('Authentication exhausted — all methods failed', cause ? { cause } : undefined);
        error.code = 'AUTH_EXHAUSTED';
        error.status = response?.status || 401;
        error.attempted = attempted;
        error.ssoDetected = attempted.includes('sso');
        error.url = response?.config?.url;
        return Promise.reject(error);
    }

    /**
     * Is this response a challenge for credentials rather than an answer?
     *
     * Four shapes count, and they are the same four the built-in ladder itself treats as
     * challenges:
     *
     *  - a 401;
     *  - ELM's JEE-forms challenge, which arrives on a NON-401 response carrying
     *    x-com-ibm-team-repository-web-auth-msg: authrequired and a login page as its body —
     *    which is why branch 1 fires regardless of status and branch 4 ORs the two conditions;
     *  - a JAS bearer challenge, WWW-Authenticate: jauth realm="...", which branch 2 likewise
     *    fires on at any status — so it too must be matched without regard to status, or a
     *    jauth challenge on a non-401 would reach _handleJasBearerAuth and POST the user's
     *    password to the token endpoint, overwriting the credential the host supplied;
     *  - a redirect to a known IdP, which is how an SSO challenge appears.
     *
     * Everything else — a plain 200, a 403, a redirect that is not to an IdP — is a real
     * answer and must reach the code that handles it.
     *
     * @param {Object} response - Axios response object
     * @returns {boolean}
     */
    _isAuthChallenge(response) {
        const headers = response?.headers || {};
        const status = response?.status;

        if (status === 401) return true;
        if (headers['x-com-ibm-team-repository-web-auth-msg'] === 'authrequired') return true;
        // Branch 2 matches this header at any status, so the stand-down must match it the
        // same way, or the shapes it covers would not be the shapes the ladder acts on.
        if (headers['www-authenticate']?.includes('jauth realm')) return true;

        const location = headers['location'];
        if (status >= 300 && status < 400 && location) {
            try {
                return isIdpUrl(new URL(location, response?.config?.url).toString());
            } catch {
                return false;   // a Location we cannot resolve is not evidence of an IdP
            }
        }
        return false;
    }

    /**
     * A provider-authenticated request was challenged for credentials.
     *
     * Budget: exactly one forced refresh. Setting _oslcForceRefresh makes the provider
     * interceptor ask the host for a new credential rather than its cached one; a second
     * challenge, or a request that already carried a refreshed credential, is terminal.
     *
     * Terminal means CredentialRejectedError — never a fallback to JEE forms, Basic or
     * ssoCallback, and never handing the challenge back as though it were the resource. A JEE
     * login page returned as a 200 would otherwise be parsed as RDF.
     *
     * @param {Object} response - the challenging response
     * @param {Object} originalRequest - its axios config
     * @param {number} [cycle=0] - dispatch cycle, carried into the re-dispatch of a redirect on
     *                             the refreshed retry so this chain keeps counting rather than
     *                             restarting at 0. It does NOT bound the redirect chain: branch
     *                             3 of dispatch returns this.client.request(redirectConfig),
     *                             and that response re-enters the response interceptor at cycle
     *                             0, so every hop gets a fresh MAX_AUTH_DISPATCH_CYCLES budget.
     *                             TODO: bound redirect chains — pre-existing since 4.1.1.
     */
    async _handleProviderRejection(response, originalRequest, cycle = 0) {
        const wwwAuthenticate = response?.headers?.['www-authenticate'] ?? null;
        // The status the server actually sent. A JEE-forms challenge is not a 401, and
        // reporting it as one would be a lie to the consumer branching on it.
        const status = typeof response?.status === 'number' ? response.status : 401;

        if (!originalRequest._oslcForceRefresh) {
            const retryRequest = {
                ...originalRequest,
                _oslcForceRefresh: true,
                _oslcAuthHandled: true,
            };
            const retryResponse = await this._retryAfterAuth(retryRequest, 'Host-supplied credential');
            // A truthy response is not proof of success: a challenge resolves rather than
            // rejects (401 passes validateStatus, and a JEE-forms challenge is a 200), and the
            // retry carries _oslcAuthHandled so the interceptor hands it straight back.
            if (retryResponse && !this._isAuthChallenge(retryResponse)) {
                // _oslcAuthHandled also kept the retry out of dispatch, so a redirect on the
                // refreshed request has not been followed yet. Hand it back to dispatch.
                if (retryResponse.status >= 300 && retryResponse.status < 400 && retryResponse.headers?.location) {
                    return this._handleAuthDispatch(retryResponse, cycle + 1);
                }
                return retryResponse;
            }
        }

        const reason = status === 401
            ? 'Credential rejected by the server (401)'
            : `Server challenged for credentials the host-supplied credential does not satisfy (${status})`;
        throw new CredentialRejectedError(
            `${reason}: ${originalRequest.url}`,
            { status, url: originalRequest.url ?? null, wwwAuthenticate }
        );
    }

    /**
     * Set the OSLCClient to use a given service provider of the given domain,
     *
     * @param {*} serviceProviderName
     * @param {*} domain
     */
    async use(server_url, serviceProviderName, domain = 'CM') {
        this.base_url = server_url?.endsWith('/') ? server_url.slice(0, -1) : server_url;

        // Read the server's rootservices document
        let resource;
        // Fetch the rootservices document, this is an unprotected resource
        try {
            resource = await this.getResource(`${this.base_url}/rootservices`);
            this.rootservices = new RootServices(resource.getURI(), resource.store, resource.etag);
        } catch (error) {
            oslcClientLogHttpError('Error fetching rootservices', error);
            throw new Error('Failed to fetch rootservices document');
        }

        // Get ServiceProviderCatalog URL from the rootservices resource
        const spcURL = this.rootservices.serviceProviderCatalog(serviceProviders[domain]);
        if (!spcURL) {
            throw new Error(`No ServiceProviderCatalog for ${domain} services`);
        }        
        try {
            resource = await this.getResource(spcURL);
            this.spc = new ServiceProviderCatalog(resource.getURI(), resource.store, resource.etag);
        } catch (error) {
            oslcClientLogHttpError('Error fetching ServiceProviderCatalog', error);
        }

        // Lookup the the serviceProviderName in the ServiceProviderCatalog
        let spURL = this.spc.serviceProvider(serviceProviderName);
        if (!spURL) {
            throw new Error(`${serviceProviderName} not found in service catalog`);
        }        
        resource = await this.getResource(spURL);
        this.sp = new ServiceProvider(resource.getURI(), resource.store, resource.etag);
    }

    /**
     * 
     * @param {*} url The URL of the resource
     * @param {*} oslc_version OSLC version to use, defaults to 2.0
     * @param {*} accept The Accept header value, defaults to 'application/rdf+xml'
     * @returns an OSLCResource object containing the resource data
     */
    async getResource(url, oslc_version = '2.0', accept = 'application/rdf+xml') {
        await this._ensureInitialized();
        const headers = {
            'Accept': accept,
            'OSLC-Core-Version': oslc_version
        };

        let response
        try {
            response = await this.client.get(url, { headers });
        } catch (error) {
            const status = error?.response?.status || error?.status;
            if (status !== 406) {
                oslcClientLogHttpError('Error fetching resource', error);
            }
            throw error;
        }

        if (response?.status >= 400) {
            if (response.status !== 406) {
                oslcClientLogHttpError('Error fetching resource', response);
            }
            throw new Error(`Request failed with status code ${response.status}`);
        }
        const etag = response.headers.etag;
        const contentType = response.headers['content-type'];
        
        // `application/xml` is ambiguous. Jazz process documents really are plain
        // XML; some providers serve RDF/XML under it -- Rhapsody Systems
        // Engineering labels its OSLC resource shapes `application/xml` while
        // the payload is `<rdf:RDF>`.
        //
        // Resolve the ambiguity with what THIS CALL asked for, never by
        // sniffing the body. Sniffing overrides the server's declaration for
        // every caller, including one that genuinely wants XML and could be
        // handed a graph instead. Content negotiation already carries the
        // answer: `application/xml` is a supertype of `application/rdf+xml`, so
        // a caller that negotiated RDF and got the supertype meant RDF. A
        // caller that asked for XML gets XML, exactly as before.
        const requestedRdf = /application\/rdf\+xml|text\/turtle|application\/ld\+json|application\/n-triples/
            .test(accept || '');
        const genericXml = contentType.includes('text/xml') || contentType.includes('application/xml');
        // The media type is required; omitting it throws
        // `the provided mimeType "undefined" is not valid`.
        const xmlType = contentType.includes('text/xml') ? 'text/xml' : 'application/xml';

        if (genericXml && !requestedRdf) {
            return { etag, xml: new DOMParser().parseFromString(response.data, xmlType) };
        }
        if (genericXml) {
            const graph = $rdf.graph();
            try {
                $rdf.parse(response.data, graph, url, 'application/rdf+xml');
            } catch (err) {
                // Not RDF after all -- fall through to the XML reading rather
                // than hand back an empty graph that looks like a resource
                // with no properties.
            }
            if (graph.statements.length > 0) {
                return new OSLCResource(url, graph, etag);
            }
            return { etag, xml: new DOMParser().parseFromString(response.data, xmlType) };
        }
        if (contentType.includes('application/atom+xml')) {
            return { etag, feed: response.data };
        } else {
            // assume the content-type is some RDF representation
            // Create a new graph for this resource
            const graph = $rdf.graph();
            try {
                $rdf.parse(response.data, graph, url, contentType)
            } catch (err) {
                console.error(err)
            }                        
            return new OSLCResource(url, graph, etag);
        }        
        throw new Error(`Unsupported content type: ${contentType}`);
    }


    /**
     * 
     * @param {*} url The URL of the resource
     * @param {*} oslc_version OSLC version to use, defaults to 2.0
     * @param {*} accept The Accept header value, defaults to 'application/rdf+xml'
     * @returns an OSLCResource object containing the resource data
     */
    async getCompactResource(url, oslc_version = '2.0', accept = 'application/x-oslc-compact+xml') {
        await this._ensureInitialized();
        const headers = {
            'Accept': accept,
            'OSLC-Core-Version': oslc_version
        };
        
        let response
        try {
            response = await this.client.get(url, { headers });
        } catch (error) {
            // 4xx errors are expected for compact — resource may not support it
            const status = error?.response?.status || error?.status;
            if (!(status >= 400 && status < 500)) {
                oslcClientLogHttpError('Error fetching Compact resource', error);
            }
            throw error;
        }

        if (response?.status >= 400) {
            if (!(response.status >= 400 && response.status < 500)) {
                oslcClientLogHttpError('Error fetching Compact resource', response);
            }
            throw new Error(`Request failed with status code ${response.status}`);
        }
        const etag = response.headers.etag;
        const contentType = response.headers['content-type'];
        
        // Create a new graph for this resource
        const graph = $rdf.graph();
        // contentType is application/x-oslc-compact+xml, but that is RDF/XML specific to OSLC Compact
        try {
            $rdf.parse(response.data, graph, url, 'application/rdf+xml');
        } catch (parseError) {
            // rdflib may fail on RDF/XML with missing namespace declarations (e.g. ETM responses).
            // Fall back to regex-based title extraction from the raw XML.
            const text = typeof response.data === 'string' ? response.data : '';
            const titleMatch = text.match(/<(?:[a-zA-Z_][\w.-]*:)?title[^>]*>([^<]+)<\/(?:[a-zA-Z_][\w.-]*:)?title>/);
            const shortTitleMatch = text.match(/<(?:[a-zA-Z_][\w.-]*:)?shortTitle[^>]*>([^<]+)<\/(?:[a-zA-Z_][\w.-]*:)?shortTitle>/);
            if (titleMatch || shortTitleMatch) {
                // Inject extracted values into the graph so the Compact class can find them
                const oslcNs = 'http://open-services.net/ns/core#';
                const dctermsNs = 'http://purl.org/dc/terms/';
                const subject = $rdf.sym(url);
                if (titleMatch) {
                    graph.add(subject, $rdf.sym(dctermsNs + 'title'), $rdf.lit(titleMatch[1].trim()));
                }
                if (shortTitleMatch) {
                    graph.add(subject, $rdf.sym(oslcNs + 'shortTitle'), $rdf.lit(shortTitleMatch[1].trim()));
                }
            } else {
                // No title found even via regex — re-throw so caller can handle
                throw parseError;
            }
        }
        return new Compact(url, graph, etag);
    }

    /**
     * Headers for Jazz CSRF protection on write requests (POST/PUT/DELETE).
     * Uses the JSESSIONID cookie value in Node.js when available, else '1'.
     * Servers that do not use Jazz CSRF protection ignore this header.
     * @param {string} url - the request URL (for cookie-jar lookup)
     * @returns {Object} headers to merge into the request
     */
    _csrfHeaders(url) {
        const headers = { 'X-Jazz-CSRF-Prevent': '1' };
        if (isNodeEnvironment && this.jar) {
            try {
                const cookies = this.jar.getCookiesSync(url);
                const sessionCookie = cookies.find(cookie => cookie.key === 'JSESSIONID');
                if (sessionCookie) {
                    headers['X-Jazz-CSRF-Prevent'] = sessionCookie.value;
                }
            } catch (error) {
                console.debug('Could not retrieve JSESSIONID from cookie jar:', error.message);
            }
        }
        return headers;
    }

    /**
     * Update a resource with HTTP PUT (full replace).
     * @param {OSLCResource} resource - the resource to update; resource.etag is
     *   used as If-Match when the eTag argument is omitted
     * @param {string|null} [eTag=null] - explicit If-Match value; overrides
     *   resource.etag; pass '*' for unconditional update
     * @param {string} [oslc_version='2.0']
     * @returns {OSLCResource} the same resource, with etag refreshed from the response
     * @throws {PreconditionFailedError} on 412 (stale ETag)
     * @throws {OSLCError} on any other failure
     */
    async putResource(resource, eTag = null, oslc_version = '2.0') {
        await this._ensureInitialized();
        const graph = resource.store;
        if (!graph) {
            throw new OSLCError('Resource has no data to update', { url: resource.getURI?.() });
        }
        const url = resource.getURI();
        const headers = {
            'OSLC-Core-Version': oslc_version,
            'Content-Type': 'application/rdf+xml; charset=utf-8',
            'Accept': 'application/rdf+xml',
            ...this._csrfHeaders(url)
        };
        const ifMatch = eTag ?? resource.etag;
        if (ifMatch) {
            headers['If-Match'] = ifMatch;
        }
        const body = graph.serialize(null, 'application/rdf+xml');
        let response;
        try {
            response = await this.client.put(url, body, { headers });
        } catch (error) {
            oslcClientLogHttpError('Failed to update resource', error);
            throw oslcErrorFrom(error, url, 'Failed to update resource');
        }
        if (response.status !== 200 && response.status !== 201) {
            oslcClientLogHttpError('Failed to update resource', response);
            throw oslcErrorFrom(response, url, 'Failed to update resource');
        }
        if (response.headers?.etag) {
            resource.etag = response.headers.etag;
        }
        return resource;
    }

    /**
     * Create a resource by POSTing to the creation factory for resourceType.
     * @param {string|Symbol} resourceType - the oslc:resourceType of the factory
     * @param {OSLCResource} resource - the resource content to create
     * @param {string} [oslc_version='2.0']
     * @returns {OSLCResource} the created resource, re-fetched from the Location header
     * @throws {ConflictError} on 409 (e.g. duplicate Slug)
     * @throws {OSLCError} on any other failure, including a missing Location header
     */
    async createResource(resourceType, resource, oslc_version = '2.0') {
        await this._ensureInitialized();
        const graph = resource.store;
        if (!graph) {
            throw new OSLCError('Resource has no data to create');
        }
        const creationFactory = this.sp.getCreationFactory(resourceType);
        if (!creationFactory) {
            throw new OSLCError(`No creation factory found for ${resourceType}`);
        }
        const headers = {
            'Content-Type': 'application/rdf+xml; charset=utf-8',
            'Accept': 'application/rdf+xml; charset=utf-8',
            'OSLC-Core-Version': oslc_version,
            ...this._csrfHeaders(creationFactory)
        };
        const body = graph.serialize(null, 'application/rdf+xml');
        let response;
        try {
            response = await this.client.post(creationFactory, body, { headers });
        } catch (error) {
            oslcClientLogHttpError('Error creating resource', error);
            throw oslcErrorFrom(error, creationFactory, 'Failed to create resource');
        }
        if (response.status !== 200 && response.status !== 201) {
            oslcClientLogHttpError('Failed to create resource', response);
            throw oslcErrorFrom(response, creationFactory, 'Failed to create resource');
        }
        const location = response.headers.location;
        if (!location) {
            throw new OSLCError(
                `Create succeeded (${response.status}) but the server returned no Location header: ${creationFactory}`,
                { status: response.status, url: creationFactory }
            );
        }
        try {
            return await this.getResource(location);
        } catch (error) {
            oslcClientLogHttpError('Created resource could not be re-fetched', error);
            throw oslcErrorFrom(error, location,
                `Resource was created at ${location} but could not be re-fetched — do not retry the create`);
        }
    }

    /**
     * Delete a resource.
     * @param {OSLCResource|string} resourceOrUrl - the resource, or its URL
     * @param {string} [oslc_version='2.0']
     * @returns {undefined}
     * @throws {OSLCError} on failure (status and server message preserved)
     */
    async deleteResource(resourceOrUrl, oslc_version = '2.0') {
        await this._ensureInitialized();
        const url = typeof resourceOrUrl === 'string' ? resourceOrUrl : resourceOrUrl.getURI();
        const headers = {
            'Accept': 'application/rdf+xml; charset=utf-8',
            'OSLC-Core-Version': oslc_version,
            ...this._csrfHeaders(url)
        };
        let response;
        try {
            response = await this.client.delete(url, { headers });
        } catch (error) {
            oslcClientLogHttpError('Error deleting resource', error);
            throw oslcErrorFrom(error, url, 'Failed to delete resource');
        }
        if (response.status !== 200 && response.status !== 204) {
            oslcClientLogHttpError('Failed to delete resource', response);
            throw oslcErrorFrom(response, url, 'Failed to delete resource');
        }
        return undefined;
    }

    async queryResources(resourceType, query) {
        const kb = await this.query(resourceType, query);
		// create an OSLCResource for each result member
		// TODO: getting the members must use the discovered member predicate, rdfs:member is the default
		let resources = [];
		let members = kb.statementsMatching(null, rdfs('member'), null);
		for (let member of members) {
			let memberStatements = kb.statementsMatching(member.object, undefined, undefined);
			let memberKb = $rdf.graph();
			memberKb.add(memberStatements);
			resources.push(new OSLCResource(member.object.value, memberKb));
		}
        return resources;
    }

    async query(resourceType, query) {
        const queryBase = this.sp.getQueryBase(resourceType);
        if (!queryBase) {
            throw new Error(`No query capability found for ${resourceType}`);
        }
        return this.queryWithBase(queryBase, query);
    }

    async queryWithBase(queryBase, query) {
        await this._ensureInitialized();
        const headers = {
            'OSLC-Core-Version': '2.0',
            'Accept': 'application/rdf+xml',
            'X-Jazz-CSRF-Prevent': '1'
        };
        
        const params = new URLSearchParams();
        if (query?.prefix) params.append('oslc.prefix', query.prefix);
        if (query?.select) params.append('oslc.select', query.select);
        if (query?.where) params.append('oslc.where', query.where);
        if (query?.orderBy) params.append('oslc.orderBy', query.orderBy);
        params.append('oslc.paging', 'false');
        
        let url = `${queryBase}?${params.toString()}`;
        let response = await this.client.get(url, { headers });
        if (response.status !== 200) {
            oslcClientLogHttpError('Failed to query resource', response);
            throw new Error(`Failed to query resource. Status: ${response.status}\n${response.data}`);
        }
        const contentType = response.headers['content-type'];
        const store = $rdf.graph();
        try {
            $rdf.parse(response.data, store, url, contentType)
        } catch (err) {
            console.error(err)
        }                                
        let nextPage = store.any(sym(queryBase), oslc('nextPage'), null)?.value;
        while (nextPage) {
            response = await this.client.get(nextPage, { headers });
            try {
                $rdf.parse(response.data, store, url, contentType)
            } catch (err) {
                console.error(err)
            }                                
            nextPage = store.any(sym(nextPage), oslc('nextPage'), null)?.value;
        }
        
        return store;
    }

    async getOwner(url) {
        await this._ensureInitialized();
        if (this.ownerMap.has(url)) {
            return this.ownerMap.get(url);
        }
        
        const headers = { 'Accept': 'application/rdf+xml' };
        const response = await this.client.get(url, { headers });
        
        if (response.status !== 200) {
            oslcClientLogHttpError('Failed to get owner (non-200 response)', response);
            return 'Unknown';
        }        
        const contentLocation = response.headers['content-location'] || url;
        const contentType = response.headers['content-type'];
        const store = $rdf.graph();
        try {
            $rdf.parse(response.data, store, url, contentType)
        } catch (err) {
            console.error(err)
        }                                
        const name = store.any(
            sym(contentLocation), 
            sym('http://xmlns.com/foaf/0.1/name'), 
            null
        )?.value;
        
        if (name) {
            this.ownerMap.set(url, name);
            return name;
        }        
        return 'Unknown';
    }

    /**
     * Get incoming links to the given target resource URLs, returning
     * already-inverted triples (with inverseLinkType).
     * Delegates to LDMClient (composition helper).
     *
     * @param {string[]} targetResourceURLs - URLs of resources to find incoming links for
     * @param {string[]} linkTypes - optional filter of link type URIs
     * @returns {Promise<Array<{targetURL: string, inverseLinkType: string, sourceURL: string}>>}
     */
    async getIncomingLinks(targetResourceURLs, linkTypes = []) {
        if (!this._ldmBaseUrl) return [];
        await this._ensureInitialized();

        const { default: LDMClient } = await import('./LDMClient.js');
        const ldm = new LDMClient(this, this._ldmBaseUrl);
        const triples = await ldm.getIncomingLinks(targetResourceURLs, linkTypes);
        return ldm.invert(triples);
    }

    async getQueryBase(resourceType) {
        const query = `
            PREFIX oslc: ${oslc()}
            SELECT ?qb WHERE {
                ?sp oslc:service ?s .
                ?s oslc:queryCapability ?qc .
                ?qc oslc:resourceType <${resourceType}> .
                ?qc oslc:queryBase ?qb .
            }`;
        
        const results = this.sp.store.querySync(query);
        if (!results?.length) {
            throw new Error(`No query capability found for ${resourceType}`);
        }
        return results[0].qb.value;
    }

    async getCreationFactory(resourceType) {
        const query = `
            PREFIX oslc: <${oslc().uri}>
            SELECT ?cfurl WHERE {
                ?sp oslc:service ?s .
                ?s oslc:creationFactory ?cf .
                ?cf oslc:usage <${resourceType}> .
                ?cf oslc:creation ?cfurl .
            }`;
        
        const results = await this.sp.store.sparqlQuery(query);
        if (!results?.length) {
            throw new Error(`No creation factory found for ${resourceType}`);
        }
        return results[0].cfurl.value;
    }
}