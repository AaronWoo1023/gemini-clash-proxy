# gemini-clash-proxy Plugin Rules

This workspace/environment has the `gemini-clash-proxy` plugin loaded, which exposes the `clash-proxy` MCP server (`proxy_control`, `proxy_fetch`, `proxy_test`).

## When to Use Proxy Tools

1. **On-Demand Proxied Fetch (`proxy_fetch`)**:
   - Antigravity's built-in `web_fetch` does not route through this plugin's local proxy.
   - When the user asks to fetch a URL through the proxy, or when `web_fetch` fails/times out on an external host that requires the user's configured proxy, use `proxy_fetch`.
   - Note: `proxy_fetch` automatically enables the proxy if it is currently off and keeps it enabled.
2. **Terminal / Script Proxy Env (`proxy_control` with `action: "env"`)**:
   - When running CLI tools or scripts that need proxy access, call `proxy_control` (`action: "env"`) to get `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` for the local loopback mixed port, and pass them in that command's environment rather than modifying Windows system proxy or WinHTTP.
3. **Web Control Panel (`proxy_control` with `action: "panel"`)**:
   - When the user wants to manage nodes, inspect decision logs, refresh subscriptions, or run visual speed tests, call `proxy_control` (`action: "panel"`) and share the local `http://127.0.0.1:<port>/` URL.

## Disclaimer

This plugin is software-only: it provides no proxy nodes, servers, accounts, or subscriptions. Users are responsible for supplying their own lawful configuration and ensuring compliance with applicable laws and policies.
