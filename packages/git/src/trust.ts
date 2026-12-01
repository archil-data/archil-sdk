/**
 * Labels prove nothing: anyone who can create a sandbox in the account can label one as the front. So
 * the API key goes only to a front that proves it was installed with that same key (archil-git
 * docs/bootstrap.md, "Trust"; Go reference `trustFront` in internal/archil/front.go).
 */
import { sha256Hex } from "./crypto.js";
import { ArchilGitError } from "./errors.js";
import { MISSING_DISK, type SandboxExec } from "./exec.js";
import type { ControlPlane } from "./http.js";
import { FRONT_LABELS, FRONT_PORT, ensureRunning, exposePort, listLiveSandboxes, sleep } from "./sandboxes.js";

/** Run in the candidate with `ARCHIL_GIT_PROOF_CHALLENGE` set. Byte for byte the Go `frontProofScript`. */
export const FRONT_PROOF_SCRIPT = `set -eu
challenge=$ARCHIL_GIT_PROOF_CHALLENGE
. /etc/archil-git/env
printf '%s\\n%s\\n%s\\n%s\\n' archil-git-front-proof-v1 "$ARCHIL_GIT_SANDBOX_ID" "$challenge" "\${ARCHIL_API_KEY#key-}" | sha256sum`;

export function frontProof(sandboxId: string, challenge: string, apiKey: string): Promise<string> {
  const message = `archil-git-front-proof-v1\n${sandboxId}\n${challenge}\n${apiKey.replace(/^key-/, "")}\n`;
  return sha256Hex(new TextEncoder().encode(message));
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 32 characters from `[A-Za-z0-9]`, without modulo bias. */
export function newChallenge(): string {
  let out = "";
  while (out.length < 32) {
    for (const b of crypto.getRandomValues(new Uint8Array(48))) {
      if (b < 248 && out.length < 32) out += ALPHABET[b % 62];
    }
  }
  return out;
}

function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export interface VerifyOptions {
  apiKey: string;
  exec: SandboxExec;
  /** How long to retry while the proof can't run (a concurrent enable() may still be installing the front). */
  timeoutMs: number;
  pollMs: number;
  /** Appended to the error when the front answers wrongly, telling the caller what to do. */
  advice: string;
  /** Appended instead when the proof never ran: the front may still be being installed. */
  unprovenAdvice?: string;
}

/**
 * Resolves once sandbox `id` proves it holds this API key. A wrong answer fails at once; a proof that
 * can't run (non-zero exit, process API error) is retried until `timeoutMs`. Throws ArchilGitError
 * `untrusted_front`, naming the sandbox. The key never leaves this process: only the challenge is sent.
 */
export async function verifyFront(id: string, o: VerifyOptions): Promise<void> {
  const untrusted = (why: string, advice = o.advice) =>
    new ArchilGitError(
      `sandbox ${id} is labelled as the archil-git front but ${why}, so it was sent nothing. ${advice}`,
      403,
      "untrusted_front",
    );
  const deadline = Date.now() + o.timeoutMs;
  let last = "no answer";
  for (;;) {
    const challenge = newChallenge();
    try {
      const res = await o.exec({
        sandboxId: id,
        command: FRONT_PROOF_SCRIPT,
        env: { ARCHIL_GIT_PROOF_CHALLENGE: challenge },
        timeoutSeconds: 60,
      });
      if (res.exitCode === 0) {
        const answer = res.output.trim().split(/\s+/)[0] ?? "";
        if (constantTimeEqual(answer, await frontProof(id, challenge, o.apiKey))) return;
        throw untrusted("was not installed with this API key");
      }
      last = `exit ${res.exitCode}`;
    } catch (err) {
      if (err instanceof ArchilGitError && (err.code === "untrusted_front" || err.code === MISSING_DISK)) throw err;
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) {
      throw untrusted(`could not prove it was installed with this API key (last: ${last})`, o.unprovenAdvice ?? o.advice);
    }
    await sleep(o.pollMs);
  }
}

export interface Front {
  endpoint: string;
  sandboxId: string;
}

/**
 * Finds the account's front by its labels (the oldest live one), makes sure it runs, verifies it, and
 * returns its port-proxy URL. Throws `not_enabled` when there is none and `untrusted_front` when the
 * oldest labelled sandbox fails the proof.
 */
export async function findTrustedFront(cp: ControlPlane, o: Omit<VerifyOptions, "advice">): Promise<Front> {
  const [front] = await listLiveSandboxes(cp, FRONT_LABELS);
  if (!front) {
    throw new ArchilGitError(
      "archil-git is not enabled in this account (no sandbox labelled app=archil-git, role=front): call enable()",
      404,
      "not_enabled",
    );
  }
  await ensureRunning(cp, front.sandbox_id, o.pollMs);
  await verifyFront(front.sandbox_id, {
    ...o,
    advice:
      "If you know your install's endpoint, pass it as endpoint (or set ARCHIL_GIT_URL). If you don't recognize the sandbox, delete it and call enable().",
    unprovenAdvice:
      "It may still be being installed by enable(): retry in a minute. If you know your install's endpoint, pass it as endpoint (or set ARCHIL_GIT_URL).",
  });
  return { endpoint: await exposePort(cp, front.sandbox_id, FRONT_PORT), sandboxId: front.sandbox_id };
}
