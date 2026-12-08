---
"disk": patch
---

Streaming exec works in Cloudflare Workers: `exec({ stream: true })` opens its connection with an upgrade `fetch`, which can send the API key where the Workers WebSocket constructor cannot. In a Worker outside a Durable Object, create the client inside the request that uses it, since Workers do not let one request use a connection another opened.
