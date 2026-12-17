// The Archil console's sign-in code sealing, copied from the console's sign-in
// page with only its imports replaced, so the tests check `archil login`
// against the code browsers run. It uses Web Crypto (`crypto.subtle`), `atob`
// and `btoa`, as the page does.

export type CliCallbackFields =
  | {
      state: string;
      apiKey: string;
      keyId?: string;
      region: string;
      baseUrl?: string;
      account?: string;
    }
  | { state: string; error: "access_denied" };

const PREFIX = "archil-login-v1.";
const curve = { name: "ECDH", namedCurve: "P-256" };

// Prepare before minting a credential. Invalid links and browsers without
// Web Crypto should fail without leaving an inaccessible key behind.
export async function prepareLoginCode(publicKey: string, state: string) {
  const encoder = new TextEncoder();
  const decoded = atob(publicKey.replace(/-/g, "+").replace(/_/g, "/"));
  const cli = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(decoded, (char) => char.charCodeAt(0)),
    curve,
    false,
    [],
  );
  const pair = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  const point = await crypto.subtle.exportKey("raw", pair.publicKey);
  const secret = await crypto.subtle.deriveBits(
    { name: "ECDH", public: cli },
    pair.privateKey,
    256,
  );
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveKey",
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(state),
      info: encoder.encode(PREFIX),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );

  return async (fields: CliCallbackFields) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      encoder.encode(JSON.stringify(fields)),
    );
    // The CLI reads a 65-byte uncompressed point, a 12-byte nonce, then
    // the ciphertext with its GCM tag. Only the waiting CLI can decrypt it.
    const data = String.fromCharCode(
      ...new Uint8Array(point),
      ...iv,
      ...new Uint8Array(body),
    );
    return (
      PREFIX +
      btoa(data).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    );
  };
}

/**
 * How the console's page delivers a code to the loopback listener: a fetch
 * POST of the form field `code`, delivered only when the reply is 200 with
 * the state as its body. Returns the response as well, so tests can check
 * the CORS headers a browser would require.
 */
export async function deliverLoginCode(
  callback: string,
  state: string,
  code: string,
  origin: string,
): Promise<{ delivered: boolean; response: Response }> {
  const response = await fetch(callback, {
    method: "POST",
    headers: { Origin: origin },
    body: new URLSearchParams({ code }),
  });
  return { delivered: response.ok && (await response.text()) === state, response };
}
