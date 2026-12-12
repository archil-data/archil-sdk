import { Command } from "./command.js";
import { isProfileCommand, resolveProgramCredentials } from "./common.js";
import { renderTable } from "./output.js";
import { optionalInteger } from "./sandbox-options.js";
import { createUi, printError } from "./ui.js";
import {
  ArchilApiError,
  configure,
  createApiKey,
  createDisk,
  deleteApiKey,
  getDisk,
  listApiKeys,
  listDisks,
  setApiKeyAuthTags,
} from "../index.js";
import type { AclEntry, AclEntryInput, CreateDiskRequest, MountResponse, AuthorizedUser, ConnectedClient } from "../types.js";
import type { Disk } from "../disk.js";

const DISK_COMMANDS = ["list", "get", "create", "delete", "exec", "grep", "acl", "api-keys", "profile", "help"];

/** A comma-separated tag list; the empty string is no tags. */
function parseTags(value: string): string[] {
  return value.split(",").map((tag) => tag.trim()).filter((tag) => tag !== "");
}

function aclTable(entries: AclEntry[]): string {
  return renderTable(
    entries.map((entry) => [entry.aclId, entry.path, entry.mode === "" ? "-" : entry.mode, entry.tags.join(",")]),
    ["acl id", "path", "mode", "tags"],
  );
}

/**
 * Adds the disk commands to `command`. Credentials come from the global
 * options on `credentialsFrom`, which is `command` itself for the standalone
 * `disk` CLI and the root program when nested as `archil disk`.
 */
export function addDiskCommands(command: Command, credentialsFrom: Command, { legacy = false }: { legacy?: boolean } = {}): void {
  const ui = createUi(process.stderr);
  command.hook("preAction", async (_thisCommand, actionCommand) => {
    if (isProfileCommand(actionCommand)) return;
    const resolved = await resolveProgramCredentials(credentialsFrom);
    configure({ apiKey: resolved.apiKey, region: resolved.region, baseUrl: resolved.baseUrl });
  });

  function fail(err: unknown): never {
    printError(err, process.stderr, legacy ? "disk" : "archil", { legacy });
    process.exit(1);
  }

  function isDiskId(s: string): boolean {
    return /^(dsk-|fs-)[0-9a-fA-F]+$/.test(s);
  }

  async function resolveDisk(idOrName: string): Promise<Disk> {
    if (isDiskId(idOrName)) {
      return getDisk(idOrName);
    }
    const matches = await listDisks({ name: idOrName });
    if (matches.length === 0) {
      throw new ArchilApiError(`No disk found with name '${idOrName}'`, 404);
    }
    if (matches.length > 1) {
      throw new ArchilApiError(
        `Multiple disks match name '${idOrName}' — pass a disk id (dsk-...) instead`,
        400,
      );
    }
    return matches[0];
  }

  function formatBytes(n: number | undefined): string | undefined {
    if (n === undefined || n === null) return undefined;
    if (n < 1024) return `${n} B`;
    const units = ["KB", "MB", "GB", "TB", "PB"];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
  }

  function section(title: string, body: string): void {
    console.log("");
    console.log(title);
    console.log(body);
  }

  function printDisk(d: Disk): void {
    console.log(`${d.organization}/${d.name}  (${d.id})`);

    const kv: Array<[string, string | undefined]> = [
      ["status", d.status],
      ["provider", d.provider],
      ["region", d.region],
      ["created", d.createdAt],
      ["last mounted", d.lastMountedAt],
      ["active data", formatBytes(d.activeDataBytes)],
      ["total data", formatBytes(d.totalDataBytes)],
      ["monthly usage", d.monthlyUsage],
    ];
    const visible = kv
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => [k, String(v)]);
    console.log("");
    console.log(renderTable(visible));

    if (d.mounts && d.mounts.length > 0) {
      const rows = (d.mounts as MountResponse[]).map((m) => [
        m.type ?? "?",
        m.name ?? m.path ?? "",
        m.accessMode ?? "",
      ]);
      section("Mounts", renderTable(rows, ["type", "location", "mode"]));
    }

    if (d.authorizedUsers && d.authorizedUsers.length > 0) {
      const rows = (d.authorizedUsers as AuthorizedUser[]).map((u) => {
        if (u.type === "token") {
          return ["token", u.nickname ?? "(no name)", u.tokenSuffix ? `-${u.tokenSuffix}` : ""];
        }
        return [u.type ?? "?", u.identifier ?? u.principal ?? "", ""];
      });
      section("Authorized users", renderTable(rows, ["type", "name / identifier", "suffix"]));
    }

    if (d.connectedClients && d.connectedClients.length > 0) {
      const rows = (d.connectedClients as ConnectedClient[]).map((c) => [
        c.id ?? "",
        c.ipAddress ?? "",
        c.connectedAt ?? "",
      ]);
      section("Connected clients", renderTable(rows, ["id", "ip", "connected at"]));
    }
  }

  command
    .command("list")
    .description("List disks in the current region")
    .option("--limit <n>", "Maximum number of disks to return", (v) => parseInt(v, 10))
    .option("-o, --output <format>", "Output format: table | json", "table")
    .action(async (opts: { limit?: number; output: string }) => {
      try {
        const disks = await ui.step("Loading disks", () => listDisks({ limit: opts.limit }), (found) => `Found ${found.length} disk${found.length === 1 ? "" : "s"}`);
        if (opts.output === "json") {
          console.log(JSON.stringify(disks, null, 2));
          return;
        }
        if (disks.length === 0) {
          console.log("No disks found.");
          return;
        }
        const rows = disks.map((d) => [d.id, `${d.organization}/${d.name}`, d.status]);
        console.log(renderTable(rows, ["id", "name", "status"]));
      } catch (err) {
        fail(err);
      }
    });

  command
    .command("get <id|name>")
    .description("Show details for a disk (accepts a disk id or name)")
    .option("-o, --output <format>", "Output format: table | json", "table")
    .action(async (idOrName: string, opts: { output: string }) => {
      try {
        const d = await ui.step(`Loading ${idOrName}`, () => resolveDisk(idOrName), (disk) => `Loaded ${disk.name}`);
        if (opts.output === "json") {
          console.log(JSON.stringify(d, null, 2));
        } else {
          printDisk(d);
        }
      } catch (err) {
        fail(err);
      }
    });

  command
    .command("create <name>")
    .description("Create a new disk")
    .option(
      "--acl <json>",
      'Enable ACLs with these entries, a JSON list such as \'[{"path":"/","tags":[],"mode":"lr"}]\'. ACLs cannot be enabled later',
    )
    .action(async (name: string, opts: { acl?: string }) => {
      try {
        const acl = opts.acl === undefined ? undefined : (JSON.parse(opts.acl) as AclEntryInput[]);
        const result = await ui.step(`Creating disk ${name}`, () => createDisk({ name, acl } as CreateDiskRequest), `Created disk ${ui.style.bold(name)}`);
        console.log(`Created disk ${result.disk.organization}/${result.disk.name}`);
        console.log(`  id:     ${result.disk.id}`);
        console.log(`  status: ${result.disk.status}`);
        if (result.token) {
          console.log("");
          console.log("Disk token (save this — it cannot be retrieved again):");
          console.log(`  ${result.token}`);
          if (result.tokenIdentifier) {
            console.log(`  identifier: ${result.tokenIdentifier}`);
          }
        }
      } catch (err) {
        fail(err);
      }
    });

  command
    .command("delete <id|name>")
    .description("Delete a disk (accepts a disk id or name)")
    .action(async (idOrName: string) => {
      try {
        const d = await resolveDisk(idOrName);
        await ui.step(`Deleting ${d.name}`, () => d.delete(), `Deleted ${ui.style.bold(d.name)}`);
        console.log(`Deleted ${d.organization}/${d.name} (${d.id})`);
      } catch (err) {
        fail(err);
      }
    });

  command
    .command("exec <id|name> <command...>")
    .description("Run a command in a container with the disk mounted, return stdout/stderr/exit code (accepts a disk id or name)")
    .option("--auth-tags <tags>", "ACL tags to mount the disk with, comma-separated (default: the API key's own)", parseTags)
    .action(async (idOrName: string, cmd: string[], opts: { authTags?: string[] }) => {
      try {
        const d = await resolveDisk(idOrName);
        const result = await ui.step(`Running in ${d.name}`, () => d.exec(cmd.join(" "), { authTags: opts.authTags }), (ran) => `Ran in ${d.name} (exit ${ran.exitCode})`);
        if (result.stdout) process.stdout.write(result.stdout);
        if (result.stderr) process.stderr.write(result.stderr);
        process.exit(result.exitCode);
      } catch (err) {
        fail(err);
      }
    });

  command
    .command("grep <pattern> <target>")
    .description(
      "Constant-time parallel server-side grep across a disk. <target> is " +
        "<id|name>[/<path>] — the path after the first '/' is the directory to " +
        "search (defaults to the disk root). Accepts a disk id or name.",
    )
    .option("--no-recursive", "Search only the given directory, not its subdirectories (recursive is the default)")
    .option("--max-duration <seconds>", "Wall-clock deadline for the whole search")
    .option("--concurrency <n>", "Max parallel grep workers (clamped to fleet capacity)")
    .option("--max-results <n>", "Stop once this many matches are collected")
    .option("-i, --ignore-case", "Match case-insensitively")
    .option("-U, --multiline", "Let matches span lines")
    .option("-g, --glob <glob>", "Include files matching the glob, or exclude with a leading ! (repeatable)", (value, previous: string[]) => [...previous, value], [])
    .option("-t, --type <type>", "Only search files of this type, e.g. py (repeatable)", (value, previous: string[]) => [...previous, value], [])
    .option("-T, --type-not <type>", "Skip files of this type (repeatable)", (value, previous: string[]) => [...previous, value], [])
    .option("-A, --after-context <n>", "Lines of context after each match (max 10)")
    .option("-B, --before-context <n>", "Lines of context before each match (max 10)")
    .option("-C, --context <n>", "Lines of context before and after each match (max 10)")
    .option("-o, --output <format>", "Output format: text | json", "text")
    .action(
      async (
        pattern: string,
        target: string,
        opts: {
          recursive?: boolean;
          maxDuration?: string;
          concurrency?: string;
          maxResults?: string;
          ignoreCase?: boolean;
          multiline?: boolean;
          glob: string[];
          type: string[];
          typeNot: string[];
          afterContext?: string;
          beforeContext?: string;
          context?: string;
          output: string;
        },
      ) => {
        try {
          // The control plane's limits, checked before resolving the disk.
          const context = optionalInteger(opts.context, "Context", 0, 10);
          const contextBefore = optionalInteger(opts.beforeContext, "Before context", 0, 10) ?? context;
          const contextAfter = optionalInteger(opts.afterContext, "After context", 0, 10) ?? context;
          const maxDurationSeconds = optionalInteger(opts.maxDuration, "Max duration", 1, 30);
          const concurrency = optionalInteger(opts.concurrency, "Concurrency", 1, 100);
          const maxResults = optionalInteger(opts.maxResults, "Max results", 1, 10_000);
          const slash = target.indexOf("/");
          const idOrName = slash === -1 ? target : target.slice(0, slash);
          const directory = slash === -1 ? "" : target.slice(slash + 1);
          const d = await resolveDisk(idOrName);
          const res = await d.grep({
            directory,
            pattern,
            recursive: opts.recursive !== false,
            maxDurationSeconds,
            concurrency,
            maxResults,
            ignoreCase: opts.ignoreCase,
            multiline: opts.multiline,
            globs: opts.glob,
            types: opts.type,
            typesNot: opts.typeNot,
            contextBefore,
            contextAfter,
          });
          if (opts.output === "json") {
            console.log(JSON.stringify(res, null, 2));
          } else {
            if (res.groups) {
              res.groups.forEach((g, i) => {
                if (i > 0) console.log("--");
                for (const l of g.lines) {
                  const sep = l.match ? ":" : "-";
                  console.log(`${g.file}${sep}${l.line}${sep}${l.text}`);
                }
              });
            } else {
              for (const m of res.matches) {
                // A multiline match's text holds every line it covers.
                m.text.split("\n").forEach((text, k) => console.log(`${m.file}:${m.line + k}:${text}`));
              }
            }
            // grep-style: matches on stdout, run summary on stderr.
            console.error(
              `${res.matches.length} match${res.matches.length === 1 ? "" : "es"} · ` +
                `${res.filesScanned} files scanned · ${res.containersDispatched} containers · ` +
                `${res.durationMs}ms · ${res.stoppedReason}`,
            );
            if (res.stoppedReason !== "completed") {
              console.error(
                `warning: search did not complete (${res.stoppedReason}); results may be partial`,
              );
            }
          }
          // grep exit-code convention: 0 = matches found, 1 = none.
          process.exit(res.matches.length > 0 ? 0 : 1);
        } catch (err) {
          fail(err);
        }
      },
    );

  const acl = command.command("acl").description("Manage a disk's ACL: what credentials with given tags may do under a path");
  const modeHelp = "letters from l (list), r (read), d (delete or rename), w (write); '' grants nothing";

  acl
    .command("list <id|name>")
    .description("List a disk's ACL entries")
    .option("-o, --output <format>", "Output format: table | json", "table")
    .action(async (idOrName: string, opts: { output: string }) => {
      try {
        const entries = await (await resolveDisk(idOrName)).listAclEntries();
        if (opts.output === "json") {
          console.log(JSON.stringify(entries, null, 2));
        } else if (entries.length === 0) {
          console.log("No ACL entries.");
        } else {
          console.log(aclTable(entries));
        }
      } catch (err) {
        fail(err);
      }
    });

  acl
    .command("add <id|name> <path> <mode>")
    .description(`Add an ACL entry. <mode>: ${modeHelp}`)
    .option("--tags <tags>", "Tags a credential must all hold for the entry to apply, comma-separated (default: everyone)", parseTags)
    .action(async (idOrName: string, path: string, mode: string, opts: { tags?: string[] }) => {
      try {
        const entry = await (await resolveDisk(idOrName)).createAclEntry({ path, mode, tags: opts.tags ?? [] });
        console.log(aclTable([entry]));
      } catch (err) {
        fail(err);
      }
    });

  acl
    .command("replace <id|name> <aclId> <path> <mode>")
    .description(`Replace an ACL entry's path, tags and mode. <mode>: ${modeHelp}`)
    .option("--tags <tags>", "Tags a credential must all hold for the entry to apply, comma-separated (default: everyone)", parseTags)
    .action(async (idOrName: string, aclId: string, path: string, mode: string, opts: { tags?: string[] }) => {
      try {
        const entry = await (await resolveDisk(idOrName)).replaceAclEntry(aclId, { path, mode, tags: opts.tags ?? [] });
        console.log(aclTable([entry]));
      } catch (err) {
        fail(err);
      }
    });

  acl
    .command("delete <id|name> <aclId>")
    .description("Delete an ACL entry")
    .action(async (idOrName: string, aclId: string) => {
      try {
        await (await resolveDisk(idOrName)).deleteAclEntry(aclId);
        console.log(`Deleted ACL entry ${aclId}`);
      } catch (err) {
        fail(err);
      }
    });

  const keys = command.command("api-keys").description("Manage Archil API keys (account-level credentials)");

  keys
    .command("list")
    .description("List API keys")
    .option("--limit <n>", "Maximum number of keys to return", (v) => parseInt(v, 10))
    .action(async (opts: { limit?: number }) => {
      try {
        const ks = await listApiKeys({ limit: opts.limit });
        if (ks.length === 0) {
          console.log("No API keys found.");
          return;
        }
        for (const k of ks) {
          console.log(`${k.id ?? "-"}\t${k.name ?? "-"}\t${k.createdAt ?? ""}`);
        }
      } catch (err) {
        fail(err);
      }
    });

  keys
    .command("create <name>")
    .description("Create a new API key (the key value is shown once)")
    .option("--description <description>", "Optional description")
    .option("--auth-tags <tags>", "ACL tags the key acts with on disks with ACLs enabled, comma-separated", parseTags)
    .action(async (name: string, opts: { description?: string; authTags?: string[] }) => {
      try {
        const k = await createApiKey({ name, description: opts.description, authTags: opts.authTags });
        console.log(`Created API key ${name} (${k.id ?? "?"})`);
        if (k.token) {
          console.log("");
          console.log("API key value (save this — it cannot be retrieved again):");
          console.log(`  ${k.token}`);
        }
      } catch (err) {
        fail(err);
      }
    });

  keys
    .command("set-auth-tags <id> <tags>")
    .description("Replace the ACL tags an API key acts with, comma-separated ('' clears them)")
    .action(async (id: string, tags: string) => {
      try {
        const saved = await setApiKeyAuthTags(id, parseTags(tags));
        console.log(`API key ${id} now has ${saved.length === 0 ? "no ACL tags" : `ACL tags ${saved.join(",")}`}`);
      } catch (err) {
        fail(err);
      }
    });

  keys
    .command("delete <id>")
    .description("Delete an API key")
    .action(async (id: string) => {
      try {
        await deleteApiKey(id);
        console.log(`Deleted API key ${id}`);
      } catch (err) {
        fail(err);
      }
    });
}

/**
 * Rewrites the `<id> exec <cmd...>` sugar into `exec <id> <cmd...>`. `start` is
 * the index in `argv` of the first argument after the disk command itself.
 */
export function rewriteDiskExecSugar(argv: string[], start = 2): string[] {
  const head = argv[start];
  const next = argv[start + 1];
  if (head && next === "exec" && !DISK_COMMANDS.includes(head) && !head.startsWith("-")) {
    return [...argv.slice(0, start), "exec", head, ...argv.slice(start + 2)];
  }
  return argv;
}
