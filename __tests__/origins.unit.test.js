import { httpOrigin, compileTrustedOrigins, mayAskAbout } from '../origins.js';

const trusts = (entries, url) => compileTrustedOrigins(entries).matches(httpOrigin(url));

describe('httpOrigin', () => {
  it('normalises case, default ports and paths', () => {
    expect(httpOrigin('HTTPS://ELM.Example.com:443/rm/x')).toBe('https://elm.example.com');
  });
  it('is null for anything that is not an http(s) URL', () => {
    for (const bad of [null, undefined, '', '/rm/x', 'urn:x', 'file:///etc/passwd', 'data:text/plain,x']) {
      expect(httpOrigin(bad)).toBeNull();
    }
  });
});

describe('compileTrustedOrigins', () => {
  it('compares scheme, host and port, and ignores the path', () => {
    const list = ['https://elm.example.com/rm'];
    expect(trusts(list, 'https://elm.example.com/ccm/x')).toBe(true);
    expect(trusts(list, 'http://elm.example.com/rm')).toBe(false);
    expect(trusts(list, 'https://elm.example.com:9443/rm')).toBe(false);
  });

  it('is not fooled by lookalike URLs', () => {
    const list = ['https://elm.example.com'];
    for (const url of [
      'https://elm.example.com.attacker.test/',
      'https://elm.example.com@attacker.test/',
      'https://attacker.test/https://elm.example.com',
      'https://attacker.test/?x=elm.example.com',
      'https://elm-example.com/',
    ]) expect(trusts(list, url)).toBe(false);
  });

  it('supports a leading *. for subdomains only', () => {
    const list = ['https://*.elm.example.com'];
    expect(trusts(list, 'https://rm.elm.example.com/x')).toBe(true);
    expect(trusts(list, 'https://a.b.elm.example.com/x')).toBe(true);
    expect(trusts(list, 'https://elm.example.com/x')).toBe(false);
    expect(trusts(list, 'https://evilelm.example.com/x')).toBe(false);
    expect(trusts(list, 'http://rm.elm.example.com/x')).toBe(false);
    expect(trusts(list, 'https://rm.elm.example.com:8443/x')).toBe(false);
  });

  it('rejects entries it cannot honour rather than ignoring them', () => {
    for (const bad of ['*', 'https://*', 'https://*.com', 'elm.example.com', 'https://a.*.example.com', '', null]) {
      expect(() => compileTrustedOrigins([bad])).toThrow(TypeError);
    }
    expect(() => compileTrustedOrigins('https://elm.example.com')).toThrow(TypeError);
  });
});

describe('mayAskAbout', () => {
  it('never offers a plain http server for approval, except loopback', () => {
    expect(mayAskAbout('https://elm.example.com')).toBe(true);
    expect(mayAskAbout('http://elm.example.com')).toBe(false);
    expect(mayAskAbout('http://localhost:8080')).toBe(true);
    expect(mayAskAbout('http://127.0.0.1:8080')).toBe(true);
    expect(mayAskAbout('http://127.0.0.1.attacker.test')).toBe(false);
  });
});
