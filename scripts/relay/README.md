# Myriad Commander private relay (deprecated)

> **Deprecated architecture:** The recommended Termux connection is now the direct Cloudflare Tunnel path started by `mcmd`. It forwards HTTPS straight to MC's loopback MCP server and does not require this relay gateway, an agent, a VPS, a domain, or a shared relay secret. Use `mcmd start`, `mcmd status`, `mcmd logs`, and `mcmd stop` instead.
>
> The relay implementation below is retained for reference and its protocol tests; it is not used by the default launcher.

