/**
 * Lightweight Clash YAML & URI subscription parser (zero external dependencies).
 * Supports:
 * - Clash YAML (`proxies`, `proxy-groups`, `rules`)
 * - Base64-encoded or plain-text URI lists (`ss://`, `trojan://`, `vmess://`, `vless://`, `http://`, `https://`, `socks5://`)
 */

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    if (s.startsWith("'")) {
      return inner.replace(/''/g, "'");
    }
    return inner
      .replace(/\\U([0-9a-fA-F]{8})/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return s;
}

function splitTopLevel(str, sep = ',') {
  const parts = [];
  let cur = '';
  let depthBrace = 0;
  let depthBracket = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== '\\') inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '{') depthBrace++;
      else if (ch === '}') depthBrace--;
      else if (ch === '[') depthBracket++;
      else if (ch === ']') depthBracket--;
      else if (ch === sep && depthBrace === 0 && depthBracket === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}

function parseFlowValue(str) {
  const s = str.trim();
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const part of splitTopLevel(inner, ',')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      const k = parseScalar(part.slice(0, idx));
      const vRaw = part.slice(idx + 1).trim();
      obj[String(k)] = parseFlowValue(vRaw);
    }
    return obj;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map((p) => parseFlowValue(p));
  }
  return parseScalar(s);
}

function findUnquotedColon(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble) {
      if (i + 1 === str.length || /\s/.test(str[i + 1])) return i;
    }
  }
  return -1;
}

export function parseYaml(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const tokens = [];
  for (const rawLine of lines) {
    const cleaned = stripComment(rawLine);
    if (!cleaned.trim()) continue;
    const indent = cleaned.search(/\S/);
    tokens.push({ indent, text: cleaned.trim() });
  }

  let idx = 0;

  function parseBlock(minIndent) {
    if (idx >= tokens.length) return null;
    if (tokens[idx].text.startsWith('- ') || tokens[idx].text === '-') {
      return parseSequence(tokens[idx].indent);
    }
    return parseMapping(tokens[idx].indent);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (idx < tokens.length && tokens[idx].indent === seqIndent) {
      const tok = tokens[idx];
      if (!tok.text.startsWith('- ') && tok.text !== '-') break;
      const rest = tok.text.slice(1).trim();
      idx++;
      if (!rest) {
        if (idx < tokens.length && tokens[idx].indent > seqIndent) {
          arr.push(parseBlock(tokens[idx].indent));
        } else {
          arr.push(null);
        }
      } else if (rest.startsWith('{') || rest.startsWith('[')) {
        arr.push(parseFlowValue(rest));
      } else {
        const colonIdx = findUnquotedColon(rest);
        if (colonIdx !== -1) {
          // Inline mapping inside sequence item: `- name: foo`
          const key = String(parseScalar(rest.slice(0, colonIdx)));
          const valStr = rest.slice(colonIdx + 1).trim();
          const obj = {};
          const itemIndent = seqIndent + 2;
          if (valStr) {
            obj[key] = parseFlowValue(valStr);
          } else if (idx < tokens.length && tokens[idx].indent > itemIndent) {
            obj[key] = parseBlock(tokens[idx].indent);
          } else {
            obj[key] = null;
          }
          // Continue reading sibling keys at indent >= itemIndent (usually seqIndent + 2)
          if (idx < tokens.length && tokens[idx].indent > seqIndent) {
            const extra = parseMapping(tokens[idx].indent);
            if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
              Object.assign(obj, extra);
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseFlowValue(rest));
        }
      }
    }
    return arr;
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (idx < tokens.length && tokens[idx].indent === mapIndent) {
      const tok = tokens[idx];
      if (tok.text.startsWith('- ') || tok.text === '-') break;
      const colonIdx = findUnquotedColon(tok.text);
      if (colonIdx === -1) {
        idx++;
        continue;
      }
      const key = String(parseScalar(tok.text.slice(0, colonIdx)));
      const valStr = tok.text.slice(colonIdx + 1).trim();
      idx++;
      if (valStr) {
        obj[key] = parseFlowValue(valStr);
      } else if (idx < tokens.length && tokens[idx].indent > mapIndent) {
        obj[key] = parseBlock(tokens[idx].indent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  if (tokens.length === 0) return {};
  return parseBlock(tokens[0].indent);
}

function decodeBase64Safe(str) {
  const normalized = str.trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 ? '='.repeat(4 - (normalized.length % 4)) : '';
  return Buffer.from(normalized + pad, 'base64').toString('utf8');
}

function parseUriLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;

  try {
    if (trimmed.startsWith('ss://')) {
      const hashIdx = trimmed.indexOf('#');
      const name = hashIdx !== -1 ? decodeURIComponent(trimmed.slice(hashIdx + 1)) : 'ss-node';
      const body = (hashIdx !== -1 ? trimmed.slice(5, hashIdx) : trimmed.slice(5)).split('?')[0];
      let method, password, server, port;
      if (body.includes('@')) {
        const atIdx = body.lastIndexOf('@');
        const userInfo = body.slice(0, atIdx);
        const hostPort = body.slice(atIdx + 1);
        const decoded = userInfo.includes(':') ? userInfo : decodeBase64Safe(userInfo);
        const colon = decoded.indexOf(':');
        method = decoded.slice(0, colon);
        password = decoded.slice(colon + 1);
        const lastColon = hostPort.lastIndexOf(':');
        server = hostPort.slice(0, lastColon).replace(/^\[|\]$/g, '');
        port = Number(hostPort.slice(lastColon + 1));
      } else {
        const decoded = decodeBase64Safe(body);
        const atIdx = decoded.lastIndexOf('@');
        const userInfo = decoded.slice(0, atIdx);
        const hostPort = decoded.slice(atIdx + 1);
        const colon = userInfo.indexOf(':');
        method = userInfo.slice(0, colon);
        password = userInfo.slice(colon + 1);
        const lastColon = hostPort.lastIndexOf(':');
        server = hostPort.slice(0, lastColon).replace(/^\[|\]$/g, '');
        port = Number(hostPort.slice(lastColon + 1));
      }
      if (!server || !port) return null;
      return { name, type: 'ss', server, port, cipher: method, password };
    }

    if (trimmed.startsWith('trojan://')) {
      const u = new URL(trimmed);
      const name = decodeURIComponent(u.hash.slice(1)) || `${u.hostname}:${u.port}`;
      return {
        name,
        type: 'trojan',
        server: u.hostname,
        port: Number(u.port || 443),
        password: decodeURIComponent(u.username),
        sni: u.searchParams.get('sni') || u.searchParams.get('peer') || u.hostname,
        'skip-cert-verify': u.searchParams.get('allowInsecure') === '1',
      };
    }

    if (trimmed.startsWith('vmess://')) {
      const json = JSON.parse(decodeBase64Safe(trimmed.slice(8)));
      return {
        name: json.ps || `${json.add}:${json.port}`,
        type: 'vmess',
        server: json.add,
        port: Number(json.port),
        uuid: json.id,
        alterId: Number(json.aid || 0),
        cipher: json.scy || 'auto',
        network: json.net || 'tcp',
        tls: json.tls === 'tls',
        servername: json.sni || json.host || json.add,
        'ws-opts': json.net === 'ws' ? { path: json.path || '/', headers: json.host ? { Host: json.host } : {} } : undefined,
      };
    }

    if (trimmed.startsWith('vless://')) {
      const u = new URL(trimmed);
      const name = decodeURIComponent(u.hash.slice(1)) || `${u.hostname}:${u.port}`;
      return {
        name,
        type: 'vless',
        server: u.hostname,
        port: Number(u.port || 443),
        uuid: decodeURIComponent(u.username),
        network: u.searchParams.get('type') || 'tcp',
        tls: u.searchParams.get('security') === 'tls',
        servername: u.searchParams.get('sni') || u.hostname,
        'ws-opts':
          u.searchParams.get('type') === 'ws'
            ? {
                path: u.searchParams.get('path') || '/',
                headers: u.searchParams.get('host') ? { Host: u.searchParams.get('host') } : {},
              }
            : undefined,
      };
    }

    if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('socks5://')) {
      const u = new URL(trimmed);
      const type = u.protocol === 'socks5:' ? 'socks5' : u.protocol === 'https:' ? 'https' : 'http';
      const name = decodeURIComponent(u.hash.slice(1)) || `${u.hostname}:${u.port}`;
      return {
        name,
        type,
        server: u.hostname,
        port: Number(u.port || (type === 'https' ? 443 : type === 'http' ? 80 : 1080)),
        username: u.username ? decodeURIComponent(u.username) : undefined,
        password: u.password ? decodeURIComponent(u.password) : undefined,
        tls: type === 'https',
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function parseSubscription(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { proxies: [], rules: [] };

  const isYamlText = (s) => /^(proxies|proxy-groups|rules|port|mixed-port):/m.test(s);
  const extractYaml = (s) => {
    const doc = parseYaml(s);
    const proxies = Array.isArray(doc?.proxies)
      ? doc.proxies.filter((p) => p && typeof p === 'object' && p.server && p.port)
      : [];
    const rules = Array.isArray(doc?.rules) ? doc.rules.map(String) : [];
    return { proxies, rules };
  };

  // Try Clash YAML first if it looks like YAML with proxies/rules
  if (isYamlText(text)) {
    return extractYaml(text);
  }

  // Try URI list or Base64-encoded YAML / URI list
  let uriText = text;
  if (!/^(ss|vmess|vless|trojan|http|https|socks5):\/\//m.test(uriText)) {
    try {
      const decoded = decodeBase64Safe(text);
      if (isYamlText(decoded)) {
        return extractYaml(decoded);
      }
      if (/^(ss|vmess|vless|trojan|http|https|socks5):\/\//m.test(decoded)) {
        uriText = decoded;
      }
    } catch {
      // ignore
    }
  }

  const proxies = [];
  for (const line of uriText.split(/\r?\n/)) {
    const node = parseUriLine(line);
    if (node) proxies.push(node);
  }
  return { proxies, rules: [] };
}
