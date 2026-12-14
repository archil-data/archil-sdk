import { Archil, type ArchilOptions, type ExecMount, type ExecOptions, type ExecStreamOptions } from "./archil.js";
import type { CreateDiskRequest, ApiTokenResponse, CreateApiTokenRequest, ExecDiskResult } from "./types.js";
import type { CreateDiskResult, ListDisksOptions } from "./disks.js";
import type { Disk } from "./disk.js";
import type { CreateSandboxRequest, ListSandboxesOptions } from "./sandboxes.js";
import type { Sandbox, SandboxWaitOptions } from "./sandbox.js";
import type { SandboxProcess } from "./sandbox-process.js";
import type { ListTokensOptions } from "./tokens.js";
import { Workspace } from "./workspace.js";

export { Archil } from "./archil.js";
export type { ArchilOptions, ExecMount, ExecMountSpec, ExecOptions, ExecStreamOptions } from "./archil.js";
export type { ExecNetwork, ExecVmOptions } from "./exec-options.js";
export type { ArchilTlsOptions } from "./client.js";

export { Disks } from "./disks.js";
export type { ListDisksOptions, CreateDiskResult, DiskListPage } from "./disks.js";

export { Tokens } from "./tokens.js";
export type { ListTokensOptions } from "./tokens.js";

export { Images } from "./images.js";
export type {
  BuildImageOptions,
  BuildImageRequest,
  Image,
  ImageFailureReason,
  ImageStatus,
  RegistryAuth,
} from "./images.js";

export { Sandboxes } from "./sandboxes.js";
export type { CreateSandboxRequest, ListSandboxesOptions } from "./sandboxes.js";

export { Sandbox } from "./sandbox.js";
export {
  DESKTOP_IMAGE,
  DESKTOP_MAX_TTL_SECONDS,
  DESKTOP_MEMORY_MIB,
  DESKTOP_PORT,
  DESKTOP_VCPUS,
  DesktopNotInstalledError,
  SandboxDesktop,
  desktopViewerPath,
} from "./sandbox-desktop.js";
export type { DesktopMouseButton, DesktopScrollDirection } from "./sandbox-desktop.js";
export type {
  SandboxEndpoint,
  SandboxPortToken,
  CreatedSandboxPortToken,
  CreateSandboxPortTokenOptions,
  ListSandboxPortTokensOptions,
  SandboxPortTokenPage,
  SandboxMount,
  SandboxMountSpec,
  SandboxStartOptions,
  SandboxEgressPolicy,
  SandboxEgressRule,
  SandboxEgressTransform,
  SandboxNetwork,
  SandboxNetworkAction,
  SandboxResponse,
  SandboxStatus,
  SandboxTimeoutAction,
  SandboxTimeoutOptions,
  SandboxForkOptions,
  SandboxWaitOptions,
} from "./sandbox.js";
export { SandboxProcess, SandboxProcesses } from "./sandbox-process.js";
export type {
  SandboxProcessConnectOptions,
  SandboxProcessOutput,
  SandboxProcessOutputHandler,
  SandboxProcessResult,
  SandboxProcessStartOptions,
  SandboxProcessStatus,
  SandboxProcessStream,
  SandboxTerminalOptions,
} from "./sandbox-process.js";
export { SandboxFiles } from "./sandbox-files.js";
export type {
  SandboxFileSource,
  SandboxFileUploadOptions,
  SandboxFileWriter,
} from "./sandbox-files.js";

export type { DiskServiceTemplateParams, TemplateOptions, TemplateSecrets } from "./generated/service-templates.js";
export { DiskServices } from "./disk-services.js";
export type {
  DiskService,
  DiskServiceMount,
  DiskServiceTemplateId,
  TemplateService,
  DiskServiceToken,
  CreatedDiskServiceToken,
  InstallDiskServiceOptions,
  UpdateDiskServiceOptions,
} from "./disk-services.js";

export { Disk, DiskMultipart, effectiveUploadPartSize } from "./disk.js";
export type {
  MountOptions,
  CreateBranchOptions,
  DiskExecStreamOptions,
  ExecResult,
  GrepOptions,
  GrepResult,
  GrepMatch,
  GrepGroup,
  GrepGroupLine,
  GrepStoppedReason,
  ListObjectsOptions,
  ListObjectsResult,
  S3Object,
  PutObjectResult,
  ObjectMetadata,
  ShareUrlOptions,
  ShareUrlResult,
  PutObjectOptions,
  AppendObjectOptions,
  PosixCreateAttrs,
  UploadPart,
  MultipartUpload,
  CompletedMultipartUpload,
  PartInfo,
  ListPartsOptions,
  PartListing,
  MultipartUploadSummary,
  ListMultipartUploadsOptions,
  MultipartUploadListing,
  DeleteObjectsOptions,
  DeleteObjectsError,
  DeleteObjectsResult,
} from "./disk.js";

export {
  ArchilError,
  ArchilApiError,
  ArchilS3Error,
  ImageBuildError,
  SandboxFileTransferError,
  SandboxPauseError,
} from "./errors.js";

export { VERSION, USER_AGENT } from "./version.js";

// archil.git: the client is reached only as `archil.git`; these are its types and helpers.
export {
  ArchilGitError,
  Repo,
  TOKEN_ENV,
  authenticatedRemoteUrl,
  credentialHelper,
  gitEnv,
} from "@archildata/git";
export type {
  ArchilGit,
  BlobOptions,
  ChangedFile,
  Commit,
  CommitFile,
  CommitIdentity,
  CommitParams,
  CommitResult,
  Comparison,
  DeleteOptions,
  FileMode,
  ForkParams,
  ForkRef,
  GitCredentials,
  ListReposOptions,
  LogOptions,
  LogPage,
  MintOptions,
  MintedToken,
  Refs,
  RepoData,
  Ref,
  RepoPage,
  Scope,
  Signature,
  Tree,
  TreeEntry,
} from "@archildata/git";

export { Workspace } from "./workspace.js";
export type { WorkspaceExecStreamOptions } from "./workspace.js";
export type { FileSystem } from "./filesystem.js";

export type {
  DiskResponse,
  DiskStatus,
  MountResponse,
  MountConfigResponse,
  DiskMetrics,
  ConnectedClient,
  Delegation,
  Branch,
  AuthorizedUser,
  CreateDiskRequest,
  RootAttrs,
  MountConfig,
  S3Mount,
  GCSMount,
  R2Mount,
  S3CompatibleMount,
  AzureBlobMount,
  DiskUser,
  TokenUser,
  AwsStsUser,
  S3User,
  CreateApiTokenRequest,
  ApiTokenResponse,
  ExecRequest,
} from "./types.js";

// Module-level Archil instance backing the top-level convenience functions.
// Defaults to env-based config (ARCHIL_API_KEY, ARCHIL_REGION); call configure()
// to pass options explicitly or to swap credentials mid-process.

let _options: ArchilOptions | undefined;
let _instance: Archil | undefined;

export function configure(options: ArchilOptions): void {
  _options = options;
  _instance = undefined;
}

function archil(): Archil {
  if (!_instance) {
    _instance = new Archil(_options);
  }
  return _instance;
}

export function createDisk(req: CreateDiskRequest): Promise<CreateDiskResult> {
  return archil().disks.create(req);
}

export function listDisks(opts?: ListDisksOptions): Promise<Disk[]> {
  return archil().disks.list(opts);
}

export function getDisk(id: string): Promise<Disk> {
  return archil().disks.get(id);
}

export function createSandbox(
  req: CreateSandboxRequest = {},
  opts: SandboxWaitOptions = {},
): Promise<Sandbox> {
  return archil().sandboxes.create(req, opts);
}

export function listSandboxes(opts?: ListSandboxesOptions): Promise<Sandbox[]> {
  return archil().sandboxes.list(opts);
}

export function getSandbox(id: string): Promise<Sandbox> {
  return archil().sandboxes.get(id);
}

export function listApiKeys(opts?: ListTokensOptions): Promise<ApiTokenResponse[]> {
  return archil().tokens.list(opts);
}

export function createApiKey(
  req: CreateApiTokenRequest,
): Promise<ApiTokenResponse & { token?: string }> {
  return archil().tokens.create(req);
}

export function deleteApiKey(id: string): Promise<void> {
  return archil().tokens.delete(id);
}

/**
 * Run a command with disks mounted, using the module-level client. See
 * {@link Archil.exec}: it blocks until the command completes, or with
 * `stream: true` resolves once the command has started.
 */
export function exec(opts: ExecOptions): Promise<ExecDiskResult>;
export function exec(opts: ExecStreamOptions): Promise<SandboxProcess>;
export function exec(opts: ExecOptions | ExecStreamOptions): Promise<ExecDiskResult | SandboxProcess> {
  return opts.stream ? archil().exec(opts) : archil().exec(opts);
}

/**
 * Build an agent filesystem toolset spanning several disks, using the
 * module-level client. See {@link Archil.workspace}.
 */
export function workspace(mounts: Record<string, ExecMount>): Workspace {
  return archil().workspace(mounts);
}
