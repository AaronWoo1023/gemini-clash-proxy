import test from 'node:test';
import assert from 'node:assert/strict';
import { RuleEngine, normalizeHost, parseCidr, matchCidr } from '../src/rules.mjs';

test('normalizeHost handles FQDN trailing dot, brackets, and IDN', () => {
  assert.equal(normalizeHost('Baidu.COM.'), 'baidu.com');
  assert.equal(normalizeHost('[::1]'), '::1');
  assert.equal(normalizeHost('中国.cn.'), 'xn--fiqs8s.cn');
});

test('CIDR matching works for IPv4 and IPv6', () => {
  const v4 = parseCidr('10.0.0.0/8');
  assert.equal(matchCidr('10.20.30.40', v4), true);
  assert.equal(matchCidr('11.0.0.1', v4), false);

  const v6 = parseCidr('fd00::/8');
  assert.equal(matchCidr('fd12:3456::1', v6), true);
  assert.equal(matchCidr('2001:db8::1', v6), false);
});

test('RuleEngine priority: excludeRules > extraRules > subscription > builtin', () => {
  const engine = new RuleEngine({
    extraRules: [
      'DOMAIN-SUFFIX,corp.internal,DIRECT',
      'DOMAIN,blocked.example,REJECT',
      'DOMAIN-KEYWORD,forceproxy,PROXY',
    ],
    subscriptionRules: [
      'DOMAIN,sub-proxy-ignored.com,PROXY',
      'DOMAIN,sub-direct.com,DIRECT',
    ],
    excludeRules: ['DOMAIN-SUFFIX,corp.internal'],
  });

  // Excluded falls back to default (null)
  assert.equal(engine.evaluate('app.corp.internal').action, null);
  assert.equal(engine.evaluate('blocked.example').action, 'REJECT');
  assert.equal(engine.evaluate('my-forceproxy-site.com').action, 'PROXY');
  // Subscription PROXY is ignored, only DIRECT/REJECT honored
  assert.equal(engine.evaluate('sub-proxy-ignored.com').action, null);
  assert.equal(engine.evaluate('sub-direct.com').action, 'DIRECT');
  // Built-in CN
  assert.equal(engine.evaluate('www.baidu.com').action, 'DIRECT');
  assert.equal(engine.evaluate('192.168.1.10').action, 'DIRECT');
});

test('RuleEngine records diagnostics for invalid rules instead of dropping silently', () => {
  const engine = new RuleEngine({
    extraRules: ['INVALID_TYPE,foo,DIRECT', 'IP-CIDR,not-a-cidr,DIRECT'],
    subscriptionRules: ['DOMAIN-SUFFIX,openai.com,🤖 ChatGPT Group'],
  });
  assert.equal(engine.diagnostics.length, 2);
});
