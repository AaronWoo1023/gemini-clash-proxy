import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSubscription } from '../src/yaml.mjs';

test('parseSubscription parses Clash YAML proxies and rules', () => {
  const yaml = `
proxies:
  - name: "HK-01"
    type: ss
    server: 1.2.3.4
    port: 8388
    cipher: aes-256-gcm
    password: secret
  - { name: "US-01", type: socks5, server: 5.6.7.8, port: 1080 }
rules:
  - DOMAIN-SUFFIX,google.com,PROXY
  - GEOIP,CN,DIRECT
  - MATCH,PROXY
`;
  const res = parseSubscription(yaml);
  assert.equal(res.proxies.length, 2);
  assert.equal(res.proxies[0].name, 'HK-01');
  assert.equal(res.proxies[0].cipher, 'aes-256-gcm');
  assert.equal(res.proxies[1].name, 'US-01');
  assert.equal(res.proxies[1].port, 1080);
  assert.equal(res.rules.length, 3);
});

test('parseSubscription decodes \\UXXXXXXXX and \\uXXXX escapes in double-quoted YAML strings', () => {
  const yaml = `
proxies:
  - name: "\\U0001F1EF\\U0001F1F5 Tokyo"
    type: http
    server: 1.2.3.4
    port: 443
`;
  const res = parseSubscription(yaml);
  assert.equal(res.proxies[0].name, '🇯🇵 Tokyo');
});

test('parseSubscription parses Base64 URI list', () => {
  const uris = [
    'ss://YWVzLTI1Ni1nY206c2VjcmV0@1.2.3.4:8388#NodeA',
    'trojan://pass123@example.com:443?sni=example.com#NodeB',
  ].join('\n');
  const b64 = Buffer.from(uris, 'utf8').toString('base64');
  const res = parseSubscription(b64);
  assert.equal(res.proxies.length, 2);
  assert.equal(res.proxies[0].name, 'NodeA');
  assert.equal(res.proxies[0].type, 'ss');
  assert.equal(res.proxies[1].name, 'NodeB');
  assert.equal(res.proxies[1].type, 'trojan');
});

test('parseSubscription parses Base64-encoded Clash YAML and ss:// with @ in password', () => {
  const yaml = `
proxies:
  - { name: "B64-YAML", type: http, server: 127.0.0.1, port: 8080 }
rules:
  - DOMAIN,example.com,DIRECT
`;
  const b64Yaml = Buffer.from(yaml, 'utf8').toString('base64');
  const resYaml = parseSubscription(b64Yaml);
  assert.equal(resYaml.proxies.length, 1);
  assert.equal(resYaml.proxies[0].name, 'B64-YAML');
  assert.equal(resYaml.rules.length, 1);

  const ssRes = parseSubscription('ss://aes-256-gcm:p@ssword@1.2.3.4:8388#AtPass');
  assert.equal(ssRes.proxies.length, 1);
  assert.equal(ssRes.proxies[0].password, 'p@ssword');
  assert.equal(ssRes.proxies[0].server, '1.2.3.4');
  assert.equal(ssRes.proxies[0].port, 8388);
});
