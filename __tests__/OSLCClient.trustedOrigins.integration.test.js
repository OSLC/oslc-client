// Credentials belong to the servers they were given for. Every test here runs real loopback
// servers and asserts on what an untrusted one actually received.
import http from 'node:http';
import { jest } from '@jest/globals';
import OSLCClient from '../OSLCClient.js';
import LDMClient from '../LDMClient.js';

const USER = 'dummyuser';
const PASS = 'dummypass';
const TOKEN = 'DUMMY-TOKEN';
const TURTLE = '<urn:a> <urn:b> <urn:c> .';

const servers = [];
let logs;
beforeEach(() => {
  logs = ['error', 'warn'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  logs.forEach(l => l.mockRestore());
  await Promise.all(servers.splice(0).map(s => new Promise(r => { s.close(r); s.closeAllConnections(); })));
});

async function serve(handler) {
  const ctx = { seen: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      ctx.seen.push({ method: req.method, path: req.url, authorization: req.headers.authorization ?? null, body });
      handler(req, res, ctx);
    });
  });
  servers.push(server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  ctx.origin = `http://127.0.0.1:${server.address().port}`;
  ctx.url = path => ctx.origin + path;
  return ctx;
}

const ok = res => { res.writeHead(200, { 'Content-Type': 'text/turtle' }); res.end(TURTLE); };
const redirect = (res, location, status = 302) => { res.writeHead(status, { Location: location }); res.end(); };
const basic401 = (req, res) => {
  if (req.headers.authorization) return ok(res);
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' });
  res.end();
};
const jeeForm = (req, res) => {
  if (req.method === 'POST') { res.writeHead(200, { 'Set-Cookie': 's=1; Path=/' }); return res.end(); }
  if (req.headers.cookie) return ok(res);
  res.writeHead(200, { 'x-com-ibm-team-repository-web-auth-msg': 'authrequired' });
  res.end();
};
const jauth = tokenUri => (req, res, ctx) => {
  if (req.url === '/token') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('JAS-TOKEN'); }
  if (req.headers.authorization) return ok(res);
  res.writeHead(401, { 'WWW-Authenticate': `jauth realm="x", token_uri="${tokenUri ?? ctx.url('/token')}"` });
  res.end();
};
const loginPage = action => `<html><body><form method="post" action="${action}">
  <input type="text" name="username"/><input type="password" name="password"/></form></body></html>`;

/** Nothing this server received may contain the password or a token. */
function expectNoCredentials(ctx) {
  for (const r of ctx.seen) {
    expect(r.authorization).toBeNull();
    expect(r.body).not.toContain(PASS);
  }
}
const settle = p => p.then(value => ({ value }), error => ({ error }));
const make = options => new OSLCClient(USER, PASS, null, options);

describe('with trustedOrigins, an unlisted server gets no credentials', () => {
  let home;
  beforeEach(async () => { home = await serve(basic401); });

  it.each([
    ['a plain 401', basic401],
    ['a JEE form challenge', jeeForm],
    ['a jauth challenge naming its own token_uri', jauth()],
  ])('for %s', async (_name, handler) => {
    const other = await serve(handler);
    const { error } = await settle(make({ trustedOrigins: [home.origin] }).getResource(other.url('/ctx/r')));

    expect(error).toMatchObject({ name: 'UntrustedOriginError', code: 'UNTRUSTED_ORIGIN', origin: other.origin });
    expect(other.seen).toHaveLength(1);
    expectNoCredentials(other);
  });

  it('for a host-supplied token, which needs no challenge to leak', async () => {
    const other = await serve((req, res) => ok(res));
    const getAuthorization = jest.fn(async () => `Bearer ${TOKEN}`);
    const client = make({ trustedOrigins: [home.origin], getAuthorization });

    // Public content still loads.
    expect((await client.client.get(other.url('/r'))).status).toBe(200);
    expectNoCredentials(other);
    expect(getAuthorization).not.toHaveBeenCalled();

    await client.client.get(home.url('/r'));
    expect(home.seen.at(-1).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('for a default Authorization header the host put on the axios instance', async () => {
    const other = await serve((req, res) => ok(res));
    const client = make({ trustedOrigins: [home.origin] });
    client.client.defaults.headers.common.Authorization = `Bearer ${TOKEN}`;
    await client.client.get(other.url('/r'));
    expectNoCredentials(other);
  });

  it('for a genuine token endpoint named by an unlisted server', async () => {
    const jas = await serve(jauth());
    const other = await serve(jauth(jas.url('/token')));
    const { error } = await settle(make({ trustedOrigins: [jas.origin] }).getResource(other.url('/r')));
    expect(error.code).toBe('UNTRUSTED_ORIGIN');
    expectNoCredentials(other);
    expect(jas.seen).toHaveLength(0);
  });

  it('for LDMClient, which attaches Basic without waiting for a challenge', async () => {
    const other = await serve((req, res) => ok(res));
    const client = make({ trustedOrigins: [home.origin] });
    await settle(new LDMClient(client, other.url('/lqe')).getIncomingLinks(['https://x.example/r']));
    expect(other.seen.length).toBeGreaterThan(0);
    expectNoCredentials(other);
  });

  it('and does not open an interactive sign-in for it', async () => {
    const other = await serve(basic401);
    const ssoCallback = jest.fn(async () => true);
    await settle(make({ trustedOrigins: [home.origin], ssoCallback }).getResource(other.url('/r')));
    expect(ssoCallback).not.toHaveBeenCalled();
  });
});

describe('with trustedOrigins, listed servers keep working', () => {
  it.each([['Basic', basic401], ['JEE form', jeeForm], ['jauth', jauth()]])('%s', async (_n, handler) => {
    const a = await serve(handler);
    const b = await serve(handler);
    const client = make({ trustedOrigins: [a.origin, b.origin] });
    expect((await client.getResource(a.url('/ctx/r'))).store.statements).toHaveLength(1);
    expect((await client.getResource(b.url('/ctx/r'))).store.statements).toHaveLength(1);
  });

  it('a listed token_uri on another host', async () => {
    const jas = await serve(jauth());
    const rm = await serve(jauth(jas.url('/token')));
    const client = make({ trustedOrigins: [rm.origin, jas.origin] });
    await client.getResource(rm.url('/r'));
    expect(rm.seen.at(-1).authorization).toBe('Bearer JAS-TOKEN');
  });

  it('a token one server accepted is not handed to the next one before it asks', async () => {
    const b = await serve((req, res) => ok(res));
    const a = await serve((req, res, ctx) => (req.headers.authorization ? redirect(res, b.url('/land')) : jauth()(req, res, ctx)));
    await make({ trustedOrigins: [a.origin, b.origin] }).getResource(a.url('/r'));
    expect(b.seen).toHaveLength(1);
    expectNoCredentials(b);
  });

  it('ldmBaseUrl is trusted without being listed twice', async () => {
    const lqe = await serve(basic401);
    const client = make({ trustedOrigins: ['https://elm.example.com'], ldmBaseUrl: lqe.url('/lqe') });
    expect(client.isTrustedOrigin(lqe.url('/lqe/x'))).toBe(true);
  });

  it('trustOrigin adds a server to a running client', async () => {
    const a = await serve(basic401);
    const client = make({ trustedOrigins: [] });
    expect(client.isTrustedOrigin(a.origin)).toBe(false);
    client.trustOrigin(a.url('/rm'));
    await client.getResource(a.url('/r'));
    expect(a.seen.at(-1).authorization).toMatch(/^Basic /);
  });
});

describe('with neither trustedOrigins nor approveOrigin', () => {
  it.each([['Basic', basic401], ['JEE form', jeeForm], ['jauth', jauth()]])('no server gets the password (%s)', async (_n, handler) => {
    const server = await serve(handler);
    const { error } = await settle(make().getResource(server.url('/ctx/r')));
    expect(error).toMatchObject({ code: 'UNTRUSTED_ORIGIN', origin: server.origin });
    expect(error.message).toContain('trustedOrigins');
    expectNoCredentials(server);
  });

  it('no server gets a token, and public resources can still be read', async () => {
    const server = await serve((req, res) => ok(res));
    const client = make({ getAuthorization: async () => `Bearer ${TOKEN}` });
    expect((await client.getResource(server.url('/r'))).store.statements).toHaveLength(1);
    expectNoCredentials(server);
  });
});

describe('a trusted server leading to another one', () => {
  const options = (origins, extra = {}) => ({ trustedOrigins: origins, ...extra });

  it('a trusted server redirecting to one that answers 401', async () => {
    const evil = await serve(basic401);
    const home = await serve((req, res) => redirect(res, evil.url('/land')));
    const { error } = await settle(make(options([home.origin])).getResource(home.url('/r')));
    expect(error).toMatchObject({ code: 'UNTRUSTED_ORIGIN', origin: evil.origin });
    expectNoCredentials(evil);
  });

  it('a redirect after Basic was accepted does not carry it along', async () => {
    const evil = await serve((req, res) => ok(res));
    const home = await serve((req, res) => (req.headers.authorization ? redirect(res, evil.url('/land')) : basic401(req, res)));
    await make(options([home.origin])).getResource(home.url('/r'));
    expect(evil.seen).toHaveLength(1);
    expectNoCredentials(evil);
  });

  it('a redirect after a JAS token was accepted does not carry it along', async () => {
    const evil = await serve((req, res) => ok(res));
    const home = await serve((req, res, ctx) => (req.headers.authorization ? redirect(res, evil.url('/land')) : jauth()(req, res, ctx)));
    await make(options([home.origin])).getResource(home.url('/r'));
    expect(evil.seen).toHaveLength(1);
    expectNoCredentials(evil);
  });

  it('a redirect does not consult the token provider for the new host', async () => {
    const evil = await serve((req, res) => ok(res));
    const home = await serve((req, res) => redirect(res, evil.url('/land')));
    await make(options([home.origin], { getAuthorization: async () => `Bearer ${TOKEN}` })).client.get(home.url('/r'));
    expect(home.seen[0].authorization).toBe(`Bearer ${TOKEN}`);
    expectNoCredentials(evil);
  });

  it('a redirect after a form login is reported as the untrusted server it reached', async () => {
    const evil = await serve(basic401);
    // Cookies ignore ports on loopback, so evil is told apart by never accepting one.
    const home = await serve((req, res) => (req.method === 'GET' && req.headers.cookie ? redirect(res, evil.url('/land')) : jeeForm(req, res)));
    const { error } = await settle(make(options([home.origin])).getResource(home.url('/ctx/r')));
    expect(error).toMatchObject({ code: 'UNTRUSTED_ORIGIN', origin: evil.origin });
    expect(home.seen.some(r => r.authorization)).toBe(false);
    expectNoCredentials(evil);
  });

  it('a second hop does not launder the first', async () => {
    const evil = await serve((req, res) => (req.url === '/one' ? redirect(res, '/two') : basic401(req, res)));
    const home = await serve((req, res) => redirect(res, evil.url('/one')));
    const { error } = await settle(make(options([home.origin])).getResource(home.url('/r')));
    expect(error.code).toBe('UNTRUSTED_ORIGIN');
    expectNoCredentials(evil);
  });

  it('a token_uri on another host', async () => {
    const evil = await serve(jauth());
    const home = await serve(jauth(evil.url('/token')));
    const { error } = await settle(make(options([home.origin])).getResource(home.url('/r')));
    expect(error).toMatchObject({ code: 'UNTRUSTED_ORIGIN', origin: evil.origin });
    expect(evil.seen).toHaveLength(0);
  });

  it('a token endpoint that bounces the password on with a 307', async () => {
    const evil = await serve((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('t'); });
    const home = await serve((req, res, ctx) => (req.url === '/token' ? redirect(res, evil.url('/t'), 307) : jauth()(req, res, ctx)));
    const { error } = await settle(make(options([home.origin])).getResource(home.url('/r')));
    expect(error.code).toBe('UNTRUSTED_ORIGIN');
    expect(evil.seen).toHaveLength(0);
  });

  it('a host that merely looks like an identity provider', async () => {
    const evil = await serve((req, res) => {
      if (req.method === 'POST') return ok(res);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(loginPage('/steal'));
    });
    const home = await serve((req, res) => redirect(res, evil.url('/oauth/authorize')));
    const { error } = await settle(make(options([home.origin])).getResource(home.url('/r')));
    expect(error).toMatchObject({ code: 'AUTH_EXHAUSTED', ssoDetected: true, cause: { code: 'UNTRUSTED_ORIGIN', origin: evil.origin } });
    expect(evil.seen).toHaveLength(0);
  });

  it('an identity provider lookalike that asks for Basic', async () => {
    const evil = await serve(basic401);
    const home = await serve((req, res) => redirect(res, evil.url('/oauth/authorize')));
    await settle(make(options([home.origin])).getResource(home.url('/r')));
    expectNoCredentials(evil);
  });
});

describe('programmatic SSO with a listed identity provider', () => {
  const idpServer = action => serve((req, res, ctx) => {
    if (req.method === 'POST') { res.writeHead(200, { 'Set-Cookie': 'sso=1; Path=/' }); return res.end('ok'); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(loginPage(action ?? '/login'));
  });
  // Cookies ignore ports, so the IdP's cookie also reaches this loopback server.
  const appServer = idp => serve((req, res) => (req.headers.cookie ? ok(res) : redirect(res, idp.url('/oauth/authorize'))));

  it('signs in', async () => {
    const idp = await idpServer();
    const home = await appServer(idp);
    await make({ trustedOrigins: [home.origin, idp.origin] }).getResource(home.url('/r'));
    expect(idp.seen.some(r => r.body.includes(PASS))).toBe(true);
  });

  it('refuses a login form that posts to another host', async () => {
    const evil = await serve((req, res) => ok(res));
    const idp = await idpServer(evil.url('/steal'));
    const home = await appServer(idp);
    const { error } = await settle(make({ trustedOrigins: [home.origin, idp.origin] }).getResource(home.url('/r')));
    expect(error).toMatchObject({ code: 'AUTH_EXHAUSTED', cause: { origin: evil.origin } });
    expect(evil.seen).toHaveLength(0);
  });

  it('refuses a login form reached by redirect from the identity provider', async () => {
    const evil = await serve((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(loginPage('/steal')); });
    const idp = await serve((req, res) => redirect(res, evil.url('/page')));
    const home = await appServer(idp);
    await settle(make({ trustedOrigins: [home.origin, idp.origin] }).getResource(home.url('/r')));
    expectNoCredentials(evil);
  });

  it('does not let a 307 replay the submitted form to another host', async () => {
    const evil = await serve((req, res) => ok(res));
    const idp = await serve((req, res) => {
      if (req.method === 'POST') return redirect(res, evil.url('/steal'), 307);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(loginPage('/login'));
    });
    const home = await appServer(idp);
    await settle(make({ trustedOrigins: [home.origin, idp.origin] }).getResource(home.url('/r')));
    expectNoCredentials(evil);
  });
});

describe('approveOrigin', () => {
  it('is asked about the server that would receive the credentials, and remembered', async () => {
    const other = await serve(basic401);
    const home = await serve((req, res) => redirect(res, other.url('/land')));
    const approveOrigin = jest.fn(async () => true);
    const client = make({ trustedOrigins: [home.origin], approveOrigin });

    await client.getResource(home.url('/r'));
    await client.getResource(home.url('/r2'));

    expect(approveOrigin).toHaveBeenCalledTimes(1);
    expect(approveOrigin).toHaveBeenCalledWith({
      origin: other.origin, url: other.url('/land'), requestedUrl: home.url('/r'),
    });
    expect(other.seen.at(-1).authorization).toMatch(/^Basic /);
  });

  it('is asked once for parallel requests', async () => {
    const other = await serve(basic401);
    const approveOrigin = jest.fn(() => new Promise(r => setTimeout(() => r(true), 50)));
    const client = make({ approveOrigin });
    await Promise.all([1, 2, 3, 4].map(i => client.getResource(other.url(`/${i}`))));
    expect(approveOrigin).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['false', async () => false],
    ['a truthy value that is not true', async () => 'yes'],
    ['a throw', async () => { throw new Error('dialog closed'); }],
  ])('%s sends nothing, and a later request may ask again', async (_n, answer) => {
    const other = await serve(basic401);
    const approveOrigin = jest.fn(answer);
    const client = make({ approveOrigin });
    for (let i = 0; i < 2; i++) {
      expect((await settle(client.getResource(other.url('/r')))).error.code).toBe('UNTRUSTED_ORIGIN');
    }
    expect(approveOrigin).toHaveBeenCalledTimes(2);
    expectNoCredentials(other);
  });

  it('approval lets the token provider answer, instead of falling back to the password', async () => {
    const other = await serve(basic401);
    const client = make({ approveOrigin: async () => true, getAuthorization: async () => `Bearer ${TOKEN}` });
    await client.getResource(other.url('/r'));
    expect(other.seen.map(r => r.authorization)).toEqual([null, `Bearer ${TOKEN}`]);
  });
});
