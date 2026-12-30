import { jest } from '@jest/globals';

// The Node-only dependencies are loaded by the first request, once for all clients.
const url = 'http://127.0.0.1:9/nothing-listens-here';
const failure = client => client.getResource(url).then(() => null, error => error);

beforeEach(() => {
  jest.resetModules();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('lets clients make their first requests at the same time', async () => {
  const { default: OSLCClient } = await import('../OSLCClient.js');
  const errors = await Promise.all([new OSLCClient('u', 'p'), new OSLCClient('u', 'p')].map(failure));
  expect(errors.map(error => error.code)).toEqual(['ECONNREFUSED', 'ECONNREFUSED']);
});

it('uses one cookie jar for a client whose first requests are made at the same time', async () => {
  const { default: OSLCClient } = await import('../OSLCClient.js');
  const client = new OSLCClient('u', 'p');
  const errors = await Promise.all([failure(client), failure(client)]);
  expect(client.jar).toBeDefined();
  expect(errors.map(error => error.config?.jar === client.jar)).toEqual([true, true]);
});

it('gives the real reason every time when a dependency cannot be loaded', async () => {
  jest.unstable_mockModule('axios-cookiejar-support', () => {
    throw new Error('this Node.js version cannot load it');
  });
  const { default: OSLCClient } = await import('../OSLCClient.js');
  const client = new OSLCClient('u', 'p');
  expect((await failure(client)).message).toContain('cannot load it');
  expect((await failure(client)).message).toContain('cannot load it');
});
