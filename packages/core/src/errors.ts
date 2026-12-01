/**
 * Base class for errors the Archil app SDKs throw. `status` is the HTTP status
 * (0 when the request never got a response) and `code` a machine-readable code.
 */
export class ArchilError extends Error {
  readonly status: number;
  readonly code?: string;
  /** The server's request ID, when it sent one. */
  readonly requestId?: string;

  constructor(message: string, status: number, code?: string, requestId?: string) {
    super(message);
    this.name = "ArchilError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}
