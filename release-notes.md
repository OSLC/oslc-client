
# 5.0.0

**Security release, with a breaking change.** Upgrade if your application can open a URL that
comes from resource content, a user or an AI assistant. To keep signing in, you must now name
your servers in `trustedOrigins`.

## The vulnerability

Earlier versions did not check which server they were signing in to. The client sent the user name
and password it was created with to any server that asked for them. A server could be reached
through a URL passed to the client, a redirect, or a sign-in address (`token_uri`) named in another
server's response. An `Authorization` value from `getAuthorization` was also sent wherever that
function supplied one, including after a redirect, unless the function checked the URL itself.

OSLC resources link to other servers, and those links can be written by anyone who can edit a
resource. Someone who got an application to open a link to a server they control could therefore
receive the user's password or access token.

**Affected:** all versions before 5.0.0. **Severity:** high. **Weakness:** CWE-522, insufficiently
protected credentials.

## The fix

Credentials are now sent only to servers the application trusts. The client checks the scheme, host
and port before every step that would send them, including after each redirect. Other servers can
still be read, but without credentials. If one asks for them, the call fails with
`UntrustedOriginError`.

## Upgrading

- **List your servers in `options.trustedOrigins`.** Without it, sign-in is refused. Include every
  server that handles sign-in, such as JTS, a Jazz Authorization Server or an identity provider on
  another host. `ldmBaseUrl` is included automatically.

      new OSLCClient(user, password, null, { trustedOrigins: ['https://elm.example.com'] })

- **If you cannot know the servers in advance,** use `options.approveOrigin` to ask the user. Show
  them the `origin` that would receive the credentials, not just the link they opened, because a
  familiar link can redirect elsewhere.
- **Do not add a server to the list just because a resource links to it.** That would undo the fix.
- **If an earlier version may have opened links to servers you do not control,** change the
  password, or revoke the token, that it was using.
- **Node.js 20.19, or 22.12 or later, is now required.** Earlier versions cannot load a current
  dependency, so requests failed, often with the misleading "CookieJar is not a constructor".
  The real reason is now reported. Requests made at the same time as a client's first one could
  also fail that way, or lose their session cookies, on any version. That is fixed.

There is no setting that restores the old behaviour. If you cannot upgrade yet, pass the client only
URLs on servers you control. This does not protect against a redirect from one of those servers.

Also new: `client.trustOrigin(url)` and `client.isTrustedOrigin(url)`. See "Trusted servers" in the
README.

## Credit

Reported privately by Dmitry Sergeev (https://github.com/SergeevDmitry), found with mcp-scanner
(https://github.com/devlab-group/mcp-scanner). Thank you.

# 4.3.1

Turtle written with SPARQL-style directives now parses. No API change.

- **rdflib `2.3.5` → `^2.4.2`.** Turtle 1.1 allows `PREFIX ex: <…>` and `BASE <…>` as well as
  `@prefix ex: <…> .` and `@base <…> .`, and Jena-based servers write the SPARQL style. rdflib
  before 2.4.2 rejected it on the first line, so every triple in such a response was lost:
  `getResource` returned an empty resource, and `getIncomingLinks` fell back to the legacy LDM
  form request. rdflib 2.4.2 parses both spellings
  ([linkeddata/rdflib.js#880](https://github.com/linkeddata/rdflib.js/pull/880)).

  Only Turtle responses were affected. The client asks for RDF/XML first by default, so this
  showed up only against servers that cannot produce RDF/XML, or for callers that ask for Turtle.
- **rdflib is a caret range rather than an exact pin**, so an application that also depends on
  rdflib can share one copy instead of installing a second one under oslc-client.

# 4.2.1

Two content-negotiation bug fixes. No API change.

- **`DOMParser.parseFromString` was called with no media type**, so any `text/xml` or
  `application/xml` response threw `the provided mimeType "undefined" is not valid` instead of
  being read. The media type is now passed.
- **RDF/XML served as `application/xml` is now read as RDF** — but only when the call negotiated
  an RDF type. `application/xml` is a supertype of `application/rdf+xml`, so a caller that asked
  for RDF and received the supertype meant RDF; a caller that asked for `application/xml` still
  gets an XML document. The body is never sniffed: that would override the server's declaration
  for every caller, including one that genuinely wants XML. If the RDF parse yields no triples,
  the XML reading is used rather than returning an empty graph that looks like a resource with
  no properties.

  This matters for providers that mislabel RDF: Rhapsody Systems Engineering serves its OSLC
  resource shapes as `application/xml` while the payload is `<rdf:RDF>`. Before this fix a
  consumer got no shape properties at all, which presents as a server with no discoverable
  types rather than as a content-type problem.

# 4.2.0

- **`options.getAuthorization`** — supply an `Authorization` header from the host, for servers
  that accept only bearer tokens. Called before every request; return `null` to use the
  existing mechanisms for that URL. The library caches nothing; providers must be single-flight.
- **`CredentialRejectedError`** — raised when a host-supplied credential is rejected, after one
  forced refresh, or when the provider itself throws. Never falls back to Basic auth, which
  previously turned an expired token into an opaque `AUTH_EXHAUSTED`. It carries the status the
  server actually sent, which is not always a 401: ELM's JEE-forms challenge arrives on a 200,
  a JAS bearer challenge (`WWW-Authenticate: jauth realm=...`) can arrive on any status, and an
  SSO challenge arrives as a redirect to a known identity provider. All four shapes raise the
  error rather than replaying the user's password or invoking `ssoCallback`.
- The built-in auth ladder stands down only for those auth-shaped responses. An ordinary
  redirect on a provider-authenticated request is still followed, with the provider consulted
  again for the new URL — so a credential does not travel to a host the provider declined.
- A request the provider authenticated now has `config.auth` cleared, so axios cannot overwrite
  the supplied header with Basic credentials.
- **JAS bearer authentication no longer replays the user's password on every request.** The
  token is cached per token URI and re-fetched only when the server rejects it, and concurrent
  fetches for one token URI are coalesced into a single POST. Previously every request POSTed
  the password to the token endpoint and then discarded the token, so a client fetching a
  column in parallel submitted the credential once per request.

  The token is still obtained in response to a challenge rather than attached pre-emptively, so
  a request to a JAS-protected server still costs a 401 and a retry. What changed is the token
  fetch between them, which is now skipped whenever a usable token is already held.

# 4.1.1

Incoming-links fixes. Against ELM 7.1.0 SR1, `getIncomingLinks()` could not
succeed with any `ldmBaseUrl` setting; these are the three reasons why.

- `X-Jazz-CSRF-Prevent` is now added by a request interceptor on every
  POST/PUT/DELETE/PATCH, routed through `_csrfHeaders()` so requests prefer the
  JSESSIONID value over the `'1'` placeholder. Previously it was set per call
  site, and `#getIncomingLinksViaLdm` never set it — so every `/discover-links`
  POST got a 403 (CRLQE0629E). A caller-supplied value still wins.
- Endpoint selection no longer keys off `ldmBaseUrl.includes('/lqe')`. The
  `/incoming-links` REST API (servlet mapping `/incoming-links`, ELM 7.1.0+) is
  served by both LQE and LDX, while `/discover-links` is the unrelated OSLC LDM
  specification endpoint. The old test decided by URL spelling AND exclusively,
  so an `/ldx` base was sent only to `/discover-links` (which LDX does not
  serve) and an `/lqe` base only to `/incoming-links`. Both candidates are now
  tried; the URL only ORDERS them, and the endpoint that answers is remembered
  so the probe runs once per client rather than per query.
- Auth no longer takes the blame for non-auth failures. The basic-auth and
  interactive-SSO branches wrapped the retried request in a try/catch that
  labelled anything it caught as that mechanism failing, then fell through to
  `AUTH_EXHAUSTED`. A 403 CSRF therefore surfaced as "Basic auth failed", then
  "Interactive SSO callback failed", then `AUTH_EXHAUSTED` — three misleading
  messages, none naming the cause. New `_retryAfterAuth()`: a retry rejection
  with a status other than 401 is definitive and is surfaced unchanged; only 401
  or a transport error falls through to the next mechanism. JEE-forms and
  JAS-bearer are unchanged — they own their handshakes, so attributing failure
  to the mechanism is accurate there.
- `LDMClient` errors preserve `error.response`, and a plain-text error body is
  reported instead of the bare axios message. LQE returns `text/plain` for some
  failures, so reading only `response.data.error` discarded explanations like
  "Configuration <uri> does not exist in the index or is not a configuration".
- When no endpoint answers, the FIRST candidate's failure is reported rather than
  the last, so the informative message survives instead of the fallback
  endpoint's generic 404.

CONSUMER NOTE: the error-propagation change is the one behavioural difference
that could surprise existing code. A non-auth failure on a request that
triggered authentication (403, 404, 5xx) now propagates to the caller instead of
being converted into an `AUTH_EXHAUSTED` rejection.

# 4.1.0

Write-path extensions for generic OSLC CRUD clients (Resource Navigator):

- New `errors.js` module: `OSLCError` (status, statusText, serverMessage, url),
  `PreconditionFailedError` (412), `ConflictError` (409), and `oslcErrorFrom()`.
  Write methods (`putResource`, `createResource`, `deleteResource`) now throw typed errors. Exported from the package root.
- `putResource(resource, eTag?)`: when `eTag` is omitted, `resource.etag` is used
  as `If-Match` automatically (pass `'*'` for unconditional update); the response
  `ETag` is written back to `resource.etag` on success.
- `X-Jazz-CSRF-Prevent` is now sent on PUT and POST-create, matching DELETE.
- `createResource` throws a clear `OSLCError` when the server returns success
  without a `Location` header.
- `deleteResource` also accepts a plain URL string.
- `ServiceProvider`: new `getCreationFactories(resourceType?)`,
  `getCreationDialogs(resourceType?)`, `getSelectionDialogs(resourceType?)`
  returning full descriptor lists ({url, resourceTypes, resourceShape, label,
  title, hintWidth, hintHeight, usages}) — `usages` lets consumers identify
  special dialogs such as the genoslc Add Link dialog (advertised as a standard
  selection dialog with a distinguishing `oslc:usage`). Existing single-match
  `getCreationFactory` is unchanged.
- Regression tests lock the `Configuration-Context` header onto all write methods.

oslc-client 4.0.0 — Unified browser/Node.js architecture

Breaking Changes:

- LDMClient is now a composition helper, not a subclass of OSLCClient.
  Constructor changed from new LDMClient(user, password, configContext, ldmBaseUrl, options)
  to new LDMClient(oslcClient, ldmBaseUrl). Consumers should use
  OSLCClient.getIncomingLinks() instead of creating LDMClient directly.

- Browser mode uses fetch adapter instead of XMLHttpRequest. Axios configured
  with adapter: 'fetch' in browser environments. This changes redirect handling
  behavior — redirects are no longer followed transparently by default on
  auth-related requests.

New Features:

- OSLCClient.getIncomingLinks(targetUrls, linkTypes) — get incoming links
  directly from OSLCClient. Delegates to LDMClient internally. Requires
  ldmBaseUrl in constructor options. Returns already-inverted links.

- ldmBaseUrl constructor option — configure the LDM/LQE server URL when
  creating an OSLCClient. If not set, getIncomingLinks() returns [].

- Browser-compatible bundling — removed top-level await that prevented
  esbuild/webpack from bundling. Node.js modules loaded lazily via
  ensureNodeModules() / _ensureInitialized().

Auth Improvements:

- Fetch adapter for browser mode — uses adapter: 'fetch' instead of
  XMLHttpRequest. Enables per-request redirect control for j_security_check,
  making JEE Forms auth work from browsers.

- JEE Forms auth in browser — j_security_check POST uses redirect: 'manual'
  to capture response cookies without following the redirect.

- SSO callback on authrequired — interactive SSO callback now fires on
  authrequired responses (not just 401), so it works as a fallback when
  JEE Forms and Basic auth fail.

Bug Fixes:

- SPARQL JSON response parsing for LQE Jena-backed incoming links
- LQE 401 handling — let auth interceptor handle LQE 401s
