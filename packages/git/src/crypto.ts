export async function subtleCrypto(): Promise<SubtleCrypto> {
  if (globalThis.crypto?.subtle) return globalThis.crypto.subtle;
  // Node 18 has Web Crypto without the global. The specifier is a variable so
  // browser bundlers don't try to resolve it.
  const nodeCrypto = "node:crypto";
  const mod = (await import(nodeCrypto)) as { webcrypto: Crypto };
  return mod.webcrypto.subtle;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await (await subtleCrypto()).digest("SHA-256", new Uint8Array(data)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
