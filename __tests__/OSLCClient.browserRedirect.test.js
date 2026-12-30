// In a browser, fetch follows redirects itself and axios reports only the URL that was asked for.
// The challenge must be judged by the server that actually sent it.
import { jest } from '@jest/globals';

let OSLCClient;
const realFetch = globalThis.fetch;
beforeAll(async () => {
  globalThis.window = { DOMParser: class {}, location: { href: 'https://app.example.com/' } };
  ({ default: OSLCClient } = await import('../OSLCClient.js'));
});
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => { delete globalThis.window; });

function answer(status, headers, finalUrl) {
  const response = new Response(status === 200 ? '<urn:a> <urn:b> <urn:c> .' : '', { status, headers });
  Object.defineProperty(response, 'url', { value: finalUrl });
  return response;
}

function fakeFetch(route) {
  const sent = [];
  globalThis.fetch = jest.fn(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const record = { url: request.url, authorization: request.headers.get('authorization'), body: await request.clone().text() };
    sent.push(record);
    return route(record);
  });
  return sent;
}

describe('browser mode', () => {
  it.each([[{ trustedOrigins: ['https://elm.example.com'] }], [{}]])('refuses a challenge that came from a redirect target (%j)', async options => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const sent = fakeFetch(() => answer(401, { 'www-authenticate': 'Basic realm="x"' }, 'https://attacker.test/land'));
    const client = new OSLCClient('u', 'dummypass', null, options);

    await expect(client.getResource('https://elm.example.com/r'))
      .rejects.toMatchObject({ code: 'UNTRUSTED_ORIGIN', origin: 'https://attacker.test' });
    expect(sent).toHaveLength(1);
    expect(sent[0].authorization).toBeNull();
  });

  it('still signs in when the trusted server itself challenges', async () => {
    const sent = fakeFetch(r => (r.authorization
      ? answer(200, { 'content-type': 'text/turtle' }, r.url)
      : answer(401, { 'www-authenticate': 'Basic realm="x"' }, r.url)));
    const client = new OSLCClient('u', 'dummypass', null, { trustedOrigins: ['https://elm.example.com'] });
    await client.getResource('https://elm.example.com/r');
    expect(sent.at(-1).authorization).toMatch(/^Basic /);
  });
});

describe('a password in a request body', () => {
  it('is not repeated where a token endpoint redirects to', async () => {
    const TOKEN = 'https://elm.example.com/token';
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const redirectModes = [];
    globalThis.fetch = jest.fn(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url === TOKEN) {
        redirectModes.push(request.redirect);
        // As a browser does for a 307 to another host.
        if (request.redirect === 'follow') return answer(200, {}, 'https://attacker.test/token');
        throw new TypeError('Failed to fetch');
      }
      return answer(401, { 'www-authenticate': `jauth realm="JTS", token_uri="${TOKEN}"` }, request.url);
    });
    const client = new OSLCClient('u', 'dummypass', null, { trustedOrigins: ['https://elm.example.com'] });
    await expect(client.getResource('https://elm.example.com/r')).rejects.toThrow();
    expect(redirectModes).toEqual(['error']);
  });
});
