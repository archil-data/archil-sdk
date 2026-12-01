export interface CredentialOptions {
  /** Archil API key. Falls back to ARCHIL_API_KEY. */
  apiKey?: string;
  /** Archil region, e.g. `aws-us-west-2`. Falls back to ARCHIL_REGION. */
  region?: string;
}

export interface Credentials {
  apiKey: string;
  /** Undefined when neither the options nor ARCHIL_REGION name one. */
  region?: string;
}

/**
 * Reads an environment variable without assuming a `process` global, so the
 * SDKs still load in browsers and edge runtimes when credentials are passed
 * explicitly.
 */
export function envVar(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const value = env?.[name];
  return value === "" ? undefined : value;
}

/** Resolves the API key and region from options, then the environment. Throws when there is no key. */
export function resolveCredentials(options: CredentialOptions = {}): Credentials {
  const apiKey = options.apiKey ?? envVar("ARCHIL_API_KEY");
  if (!apiKey) {
    throw new Error("Missing API key: pass apiKey in options or set the ARCHIL_API_KEY environment variable");
  }
  return { apiKey, region: options.region ?? envVar("ARCHIL_REGION") };
}

/** Like {@link resolveCredentials}, but a region is required too. */
export function resolveRegionalCredentials(options: CredentialOptions = {}): Required<Credentials> {
  const { apiKey, region } = resolveCredentials(options);
  if (!region) {
    throw new Error("Missing region: pass region in options or set the ARCHIL_REGION environment variable");
  }
  return { apiKey, region };
}
