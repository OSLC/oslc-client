import * as $rdf from 'rdflib';
import OSLCClient from '../OSLCClient.js';
import LDMClient from '../LDMClient.js';

/**
 * Turtle 1.1 allows both spellings of a directive: `@prefix ex: <…> .` / `@base <…> .`, and the
 * SPARQL style `PREFIX ex: <…>` / `BASE <…>`, which is case-insensitive, has no leading `@`, and has
 * no terminating `.`. Jena accepts both, and the genOSLC servers emit the SPARQL style for every
 * document they serve.
 *
 * rdflib accepted only the `@` form until 2.4.2 (linkeddata/rdflib.js#880). Before that, a response
 * negotiated as Turtle failed on its first line, and every triple in it was lost, so this client
 * carried a rewrite-and-retry workaround (rdf-parse.js). That workaround is gone. These tests now
 * guard the dependency: they fail if the rdflib oslc-client resolves stops parsing the SPARQL style,
 * for example because the version range admits an older release again.
 */
const BASE = 'https://server/domain/VOCAB';
const EX = 'http://example.org/';
const DC = 'http://purl.org/dc/terms/';

function parseTurtle(ttl) {
  const store = $rdf.graph();
  $rdf.parse(ttl, store, BASE, 'text/turtle');
  return store;
}

describe('rdflib parses Turtle 1.1 SPARQL-style directives', () => {
  it('parses PREFIX', () => {
    const store = parseTurtle(`PREFIX ex: <${EX}>\nex:a ex:b ex:c .`);
    expect(store.statements).toHaveLength(1);
    expect(store.statements[0].predicate.value).toBe(`${EX}b`);
  });

  it('applies BASE, and accepts lowercase and a mixture with @prefix', () => {
    const store = parseTurtle([
      '# comment',
      `BASE <${EX}>`,
      '',
      `prefix ex: <${EX}>`,
      `@prefix dc: <${DC}> .`,
      '<a> dc:title "t" .'
    ].join('\n'));
    expect(store.statements).toHaveLength(1);
    // Resolved against BASE, not against the document URL.
    expect(store.statements[0].subject.value).toBe(`${EX}a`);
  });

  /** An LDM answer with no links can be nothing but its prefix declarations. */
  it('parses a document that is only a PREFIX line', () => {
    expect(parseTurtle('PREFIX oslc: <http://open-services.net/ns/core#>\n').statements).toHaveLength(0);
  });

  /** Turtle permits a directive anywhere. The old workaround stopped at the first statement. */
  it('parses a PREFIX that follows the first statement', () => {
    const store = parseTurtle([
      `@prefix ex: <${EX}> .`,
      'ex:a ex:b ex:c .',
      `PREFIX dc: <${DC}>`,
      'ex:a dc:title "t" .'
    ].join('\n'));
    expect(store.statements.map(st => st.predicate.value)).toEqual([`${EX}b`, `${DC}title`]);
  });

  it('leaves a literal that contains a PREFIX line verbatim', () => {
    const store = parseTurtle([
      `PREFIX ex: <${EX}>`,
      'ex:a ex:note """quoting',
      'PREFIX foo: <http://bar/>',
      'as an example.""" .'
    ].join('\n'));
    const literal = store.statementsMatching(
      $rdf.namedNode(`${EX}a`), $rdf.namedNode(`${EX}note`), null)[0].object.value;
    expect(literal).toContain('PREFIX foo: <http://bar/>');
    expect(literal).not.toContain('@prefix');
  });

  it('still rejects Turtle that is broken some other way', () => {
    expect(() => parseTurtle(`PREFIX ex: <${EX}>\nnot turtle`)).toThrow();
  });
});

/**
 * The parse sites that matter catch the parse error and carry on. getResource logs it and returns an
 * empty resource, and LDMClient falls back to the legacy form request. So a regression here shows up
 * as missing data, not as an error, and these tests check the data.
 */
describe('a Turtle response written with PREFIX', () => {
  const RESPONSE = [
    `PREFIX ex: <${EX}>`,
    `PREFIX dc: <${DC}>`,
    '',
    'ex:source dc:references ex:target .'
  ].join('\n');

  it('is parsed by OSLCClient.getResource, not returned as an empty resource', async () => {
    const client = new OSLCClient('u', 'p');
    // Run the real initialisation first; its _initialized guard then makes getResource's own call
    // a no-op, so the stub below survives.
    await client._ensureInitialized();
    client.client = {
      get: async () => ({ status: 200, headers: { 'content-type': 'text/turtle', etag: 'W/"1"' }, data: RESPONSE })
    };

    const resource = await client.getResource(`${EX}source`, '2.0', 'text/turtle');

    const refs = resource.store.statementsMatching(
      resource.store.sym(`${EX}source`), resource.store.sym(`${DC}references`), null);
    expect(refs.map(st => st.object.value)).toEqual([`${EX}target`]);
  });

  it('is parsed from /discover-links on the first request, with no fallback to the legacy form', async () => {
    const posts = [];
    const fakeOslcClient = {
      configuration_context: null,
      client: {
        defaults: { headers: { common: {} } },
        post: async (url, body, config) => {
          posts.push({ url, contentType: config?.headers?.['Content-Type'] });
          if (!url.endsWith('/discover-links')) {
            throw Object.assign(new Error('Not Found'), { response: { status: 404 } });
          }
          return { status: 200, headers: { 'content-type': 'text/turtle' }, data: RESPONSE };
        }
      }
    };
    const ldm = new LDMClient(fakeOslcClient, 'https://server/ldm');

    const links = await ldm.getIncomingLinks([`${EX}target`]);

    expect(links).toEqual([{ sourceURL: `${EX}source`, linkType: `${DC}references`, targetURL: `${EX}target` }]);
    const discoverLinks = posts.filter(p => p.url.endsWith('/discover-links'));
    expect(discoverLinks.map(p => p.contentType)).toEqual(['text/turtle']);
  });
});
