---
name: clash-proxy
description: >-
  Manage the on-demand local proxy (toggle on/off, switch auto/on/off modes,
  select nodes, refresh subscriptions, open the Web control panel, fetch URLs
  via proxy, and run connectivity/latency/bandwidth tests).
---

# Clash Proxy Workflow

Use the `clash-proxy` MCP tools to control and use the on-demand local proxy without modifying system proxy settings.

## Common Operations

1. **Check status & Web Panel URL**:
   - Call `proxy_control` with `{"action": "status"}` to see whether the proxy is enabled, current mode (`auto` | `on` | `off`), active inbound port, selected node, and `panelUrl`.
   - Call `proxy_control` with `{"action": "panel"}` to get the local Web Panel URL (`http://127.0.0.1:<port>/`).

2. **Enable / Disable / Switch Mode**:
   - Enable: `proxy_control` (`{"action": "on"}`)
   - Disable (fallback to direct): `proxy_control` (`{"action": "off"}`)
   - Mode: `proxy_control` (`{"action": "mode", "mode": "auto"}` — `auto` checks rules + direct TCP RTT <= 1500ms; `on` proxies everything not matched as `DIRECT`; `off` forces direct).

3. **Manage Subscriptions & Nodes**:
   - Refresh subscription: `proxy_control` (`{"action": "refresh", "subscriptionUrl": "..."}`)
   - Select node: `proxy_control` (`{"action": "node", "node": "<node-name>"}`)

4. **Fetch & Diagnostics**:
   - Fetch URL through proxy/rules: `proxy_fetch` (`{"url": "https://..."}`)
   - Connectivity comparison (direct vs proxy): `proxy_test` (`{"target": "connectivity"}`)
   - Latency test across all nodes: `proxy_test` (`{"target": "latency"}`)
   - Bandwidth test on current/named node: `proxy_test` (`{"target": "bandwidth"}`)
