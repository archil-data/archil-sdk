// A minimal push-webhook receiver on node:http. Register its public URL once:
//
//   const { secret } = await archil.git.webhook.set({ url: "https://your-host.example.com/hooks/git" });
//
// then run it with that secret: ARCHIL_GIT_WEBHOOK_SECRET=whsec_... npx tsx examples/git/webhook-server.ts
// In your code, import these from "archil/webhooks".
import { createServer } from "node:http";
import { EVENT_ID_HEADER, SIGNATURE_HEADER, WebhookVerificationError, verifyWebhook } from "../../src/webhooks.js";

const secret = process.env.ARCHIL_GIT_WEBHOOK_SECRET;
if (!secret) throw new Error("set ARCHIL_GIT_WEBHOOK_SECRET");
const seen = new Set<string>(); // deliveries are at least once; use a durable store in production

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks); // verify the raw bytes, not re-serialized JSON
  try {
    const event = await verifyWebhook(body, req.headers[SIGNATURE_HEADER.toLowerCase()] as string | undefined, secret);
    if (!seen.has(event.id)) {
      seen.add(event.id);
      for (const u of event.data.updates) console.log(`${event.data.repoId} ${u.ref}: ${u.before} -> ${u.after}`);
    }
    res.writeHead(204).end();
  } catch (err) {
    if (!(err instanceof WebhookVerificationError)) throw err;
    console.warn(`rejected delivery ${req.headers[EVENT_ID_HEADER.toLowerCase()]}: ${err.message}`);
    res.writeHead(401).end();
  }
}).listen(8787, () => console.log("listening on :8787"));
