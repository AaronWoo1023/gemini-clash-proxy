import net from 'node:net';
import { domainToASCII } from 'node:url';

const VALID_ACTIONS = new Set(['DIRECT', 'PROXY', 'REJECT']);
const VALID_TYPES = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'IP-CIDR',
  'IP-CIDR6',
  'GEOIP',
  'MATCH',
]);

// Built-in private & reserved IPv4/IPv6 ranges (loopback, RFC1918, link-local, CGNAT, ULA)
const BUILTIN_DIRECT_CIDRS = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
];

// Representative CN domain suffixes for fast offline direct routing
const BUILTIN_CN_SUFFIXES = [
  'cn',
  'xn--fiqs8s', // .中国
  'xn--fiqz9s', // .中國
  'baidu.com',
  'bdstatic.com',
  'qq.com',
  'weixin.qq.com',
  'taobao.com',
  'tmall.com',
  'alicdn.com',
  'aliyun.com',
  'alipay.com',
  'jd.com',
  '360buyimg.com',
  '163.com',
  '126.com',
  'netease.com',
  'bilibili.com',
  'hdslb.com',
  'zhihu.com',
  'douyin.com',
  'toutiao.com',
  'bytedance.com',
  'weibo.com',
  'sina.com.cn',
  'csdn.net',
  'gitee.com',
  'huaweicloud.com',
  'tencent.com',
  'mi.com',
  'xiaomi.com',
  'meituan.com',
  'deepseek.com',
  'volcengine.com',
  'moonshot.cn',
];

export function normalizeHost(rawHost) {
  let h = String(rawHost || '').trim().toLowerCase();
  if (!h) return '';
  // Strip brackets around IPv6
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  // Strip trailing dot for FQDN
  while (h.endsWith('.')) {
    h = h.slice(0, -1);
  }
  if (!net.isIP(h)) {
    const ascii = domainToASCII(h);
    if (ascii) h = ascii.toLowerCase();
  }
  return h;
}

function ipv4ToBigInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (
    (BigInt(parts[0]) << 24n) |
    (BigInt(parts[1]) << 16n) |
    (BigInt(parts[2]) << 8n) |
    BigInt(parts[3])
  );
}

function ipv6ToBigInt(ip) {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  let left = halves[0] ? halves[0].split(':') : [];
  let right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  // Handle IPv4-mapped tail
  if (right.length > 0 && right[right.length - 1].includes('.')) {
    const v4 = ipv4ToBigInt(right.pop());
    if (v4 === null) return null;
    right.push(((v4 >> 16n) & 0xffffn).toString(16));
    right.push((v4 & 0xffffn).toString(16));
  } else if (halves.length === 1 && left.length > 0 && left[left.length - 1].includes('.')) {
    const v4 = ipv4ToBigInt(left.pop());
    if (v4 === null) return null;
    left.push(((v4 >> 16n) & 0xffffn).toString(16));
    left.push((v4 & 0xffffn).toString(16));
  }

  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups = [
    ...left,
    ...Array(Math.max(0, missing)).fill('0'),
    ...right,
  ];
  if (groups.length !== 8) return null;

  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    val = (val << 16n) | BigInt(parseInt(g, 16));
  }
  return val;
}

export function parseCidr(cidrStr) {
  const slash = cidrStr.indexOf('/');
  if (slash === -1) return null;
  const ip = cidrStr.slice(0, slash).trim();
  const prefix = Number(cidrStr.slice(slash + 1).trim());
  if (!Number.isInteger(prefix) || prefix < 0) return null;

  const family = net.isIP(ip);
  if (family === 4) {
    if (prefix > 32) return null;
    const base = ipv4ToBigInt(ip);
    if (base === null) return null;
    const mask = prefix === 0 ? 0n : (~0n << BigInt(32 - prefix)) & 0xffffffffn;
    return { family: 4, network: base & mask, mask };
  }
  if (family === 6) {
    if (prefix > 128) return null;
    const base = ipv6ToBigInt(ip);
    if (base === null) return null;
    const allOnes = (1n << 128n) - 1n;
    const mask = prefix === 0 ? 0n : (allOnes << BigInt(128 - prefix)) & allOnes;
    return { family: 6, network: base & mask, mask };
  }
  return null;
}

export function matchCidr(ip, parsedCidr) {
  const family = net.isIP(ip);
  if (family !== parsedCidr.family) return false;
  const val = family === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
  if (val === null) return false;
  return (val & parsedCidr.mask) === parsedCidr.network;
}

export function parseRuleLine(rawLine, { allowDefaultAction = false } = {}) {
  const line = String(rawLine || '').trim();
  if (!line || line.startsWith('#')) return { skip: true };

  const parts = line.split(',').map((p) => p.trim());
  if (parts.length < 2) {
    return { error: 'Expected at least 2 comma-separated fields' };
  }

  const type = parts[0].toUpperCase();
  if (!VALID_TYPES.has(type)) {
    return { error: `Unsupported rule type: ${parts[0]}` };
  }

  let pattern = '';
  let action = '';
  let noResolve = false;

  if (type === 'MATCH') {
    action = parts[1].toUpperCase();
    if (parts[2]?.toLowerCase() === 'no-resolve') noResolve = true;
  } else {
    if (parts.length < 3) {
      return { error: `Rule ${type} requires pattern and action` };
    }
    pattern = parts[1];
    action = parts[2].toUpperCase();
    if (parts[3]?.toLowerCase() === 'no-resolve') noResolve = true;
  }

  if (!VALID_ACTIONS.has(action)) {
    if (allowDefaultAction) {
      // ok
    } else if (action) {
      return {
        skipSubscriptionGroup: true,
        error: `Invalid action "${parts[type === 'MATCH' ? 1 : 2]}" (expected DIRECT/PROXY/REJECT)`,
      };
    } else {
      return { error: `Missing action` };
    }
  }

  if (type === 'IP-CIDR' || type === 'IP-CIDR6') {
    const cidr = parseCidr(pattern);
    if (!cidr) {
      return { error: `Invalid CIDR: ${pattern}` };
    }
    return {
      rule: { type, pattern, cidr, action, noResolve, raw: line },
    };
  }

  if (type === 'DOMAIN' || type === 'DOMAIN-SUFFIX' || type === 'DOMAIN-KEYWORD') {
    const norm = normalizeHost(pattern);
    if (!norm) return { error: `Invalid domain pattern: ${pattern}` };
    return {
      rule: { type, pattern: norm, action, noResolve, raw: line },
    };
  }

  return {
    rule: { type, pattern: pattern.toUpperCase(), action, noResolve, raw: line },
  };
}

export class RuleEngine {
  constructor({ extraRules = [], subscriptionRules = [], excludeRules = [] } = {}) {
    this.diagnostics = [];
    this.extraRules = this._compileList(extraRules, 'extraRules');
    this.subscriptionRules = this._compileList(subscriptionRules, 'subscription').filter(
      (r) => r.action === 'DIRECT' || r.action === 'REJECT'
    );
    this.excludeRules = this._compileExcludeList(excludeRules);
    this.builtinCidrs = BUILTIN_DIRECT_CIDRS.map((c) => parseCidr(c)).filter(Boolean);
    this.builtinCnSuffixes = new Set(BUILTIN_CN_SUFFIXES);
  }

  _addDiag(line, reason) {
    if (this.diagnostics.length < 100) {
      this.diagnostics.push({ line: String(line), reason });
    }
  }

  _compileList(lines, sourceName) {
    const compiled = [];
    for (const line of lines || []) {
      const res = parseRuleLine(line);
      if (res.skip) continue;
      if (res.skipSubscriptionGroup && sourceName === 'subscription') continue;
      if (res.error) {
        this._addDiag(line, `[${sourceName}] ${res.error}`);
        continue;
      }
      compiled.push(res.rule);
    }
    return compiled;
  }

  _compileExcludeList(lines) {
    const compiled = [];
    for (const line of lines || []) {
      const trimmed = String(line || '').trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const parts = trimmed.split(',').map((p) => p.trim());
      if (parts.length < 2) {
        this._addDiag(trimmed, '[excludeRules] Expected TYPE,PATTERN');
        continue;
      }
      const fake = parts.length === 2 ? `${parts[0]},${parts[1]},DIRECT` : trimmed;
      const res = parseRuleLine(fake, { allowDefaultAction: true });
      if (res.error) {
        this._addDiag(trimmed, `[excludeRules] ${res.error}`);
        continue;
      }
      if (res.rule) compiled.push(res.rule);
    }
    return compiled;
  }

  _matchRule(rule, host, ip) {
    switch (rule.type) {
      case 'DOMAIN':
        return host === rule.pattern;
      case 'DOMAIN-SUFFIX':
        return host === rule.pattern || host.endsWith('.' + rule.pattern);
      case 'DOMAIN-KEYWORD':
        return host.includes(rule.pattern);
      case 'IP-CIDR':
      case 'IP-CIDR6': {
        const targetIp = net.isIP(host) ? host : ip;
        if (!targetIp) return false;
        return matchCidr(targetIp, rule.cidr);
      }
      case 'GEOIP': {
        if (rule.pattern === 'CN') {
          return this._isBuiltinCn(host, ip);
        }
        return false;
      }
      case 'MATCH':
        return true;
      default:
        return false;
    }
  }

  _isBuiltinCn(host, ip) {
    const targetIp = net.isIP(host) ? host : ip;
    if (targetIp) {
      for (const cidr of this.builtinCidrs) {
        if (matchCidr(targetIp, cidr)) return true;
      }
    }
    if (host && !net.isIP(host)) {
      if (this.builtinCnSuffixes.has(host)) return true;
      for (const suffix of this.builtinCnSuffixes) {
        if (host.endsWith('.' + suffix)) return true;
      }
    }
    return false;
  }

  /**
   * Evaluate host/ip against rules.
   * Returns { action: 'DIRECT' | 'PROXY' | 'REJECT' | null, matched: string }
   */
  evaluate(rawHost, resolvedIp = null) {
    const host = normalizeHost(rawHost);
    if (!host) return { action: null, matched: 'none' };

    // 1. Check excludeRules first -> fall back to default strategy (null)
    for (const rule of this.excludeRules) {
      if (this._matchRule(rule, host, resolvedIp)) {
        return { action: null, matched: `exclude:${rule.raw}` };
      }
    }

    // 2. User extraRules
    for (const rule of this.extraRules) {
      if (this._matchRule(rule, host, resolvedIp)) {
        return { action: rule.action, matched: `extra:${rule.raw}` };
      }
    }

    // 3. Subscription rules (only DIRECT / REJECT)
    for (const rule of this.subscriptionRules) {
      if (this._matchRule(rule, host, resolvedIp)) {
        return { action: rule.action, matched: `sub:${rule.raw}` };
      }
    }

    // 4. Built-in CN / private network -> DIRECT
    if (this._isBuiltinCn(host, resolvedIp)) {
      return { action: 'DIRECT', matched: 'builtin:CN/private' };
    }

    // 5. Default: undecided (fallback to mode: rule -> DIRECT, proxy -> PROXY)
    return { action: null, matched: 'default' };
  }
}
