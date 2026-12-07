---
"disk": patch
---

The SDK works in Cloudflare Workers with the `nodejs_compat` flag: it sends API requests with the Workers `fetch` instead of trying to load Node's Undici, which Workers can't run. Streaming exec still requires Node.js or Bun.
