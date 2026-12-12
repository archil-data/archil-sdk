import type { ApiClient } from "./client.js";
import * as ops from "./generated/operations.js";
import type { CreateApiTokenRequest, ApiTokenResponse } from "./types.js";

export interface ListTokensOptions {
  limit?: number;
  cursor?: string;
}

export class Tokens {
  /** @internal */
  private readonly _client: ApiClient;

  /** @internal */
  constructor(client: ApiClient) {
    this._client = client;
  }

  async list(opts?: ListTokensOptions): Promise<ApiTokenResponse[]> {
    const { data } = await ops.listApiTokens(this._client, {
      params: { query: { limit: opts?.limit, cursor: opts?.cursor } },
    });
    return (data as { tokens?: ApiTokenResponse[] }).tokens ?? [];
  }

  async create(
    req: CreateApiTokenRequest,
  ): Promise<ApiTokenResponse & { token?: string }> {
    const { data } = await ops.createApiToken(this._client, { body: req });
    return data as ApiTokenResponse & { token?: string };
  }

  /**
   * Replace the ACL tags an API key acts with on disks with ACLs enabled.
   * Later requests made with the key use the new tags. An empty list clears
   * them.
   */
  async setAuthTags(id: string, authTags: string[]): Promise<string[]> {
    const { data } = await ops.updateApiToken(this._client, {
      params: { path: { tokenId: id } },
      body: { authTags },
    });
    return data.authTags;
  }

  async delete(id: string): Promise<void> {
    await ops.deleteApiToken(this._client, { params: { path: { tokenId: id } } });
  }
}
