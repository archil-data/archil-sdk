---
"disk": patch
---

Starting many sandboxes at once connects to them faster in Node.js: their process connections share one HTTP/2 connection when the server offers WebSockets over HTTP/2, so the client does one DNS lookup and TLS handshake instead of one per sandbox. Against a server without it, each sandbox still gets its own connection.
