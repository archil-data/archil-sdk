// Compile-only calls. A broad string fallback would make the expected errors disappear.
import type { Disk, DiskServiceTemplateParams } from "../src/index.js";

export async function installTemplates(disk: Disk) {
  const params: DiskServiceTemplateParams["postgres"] = { database: "orders" };
  const db = await disk.services.install({ name: "db", template: "postgres", params });
  await disk.services.update(db.id, { params });
  await disk.services.install({ name: "files", template: "fileserver", params: { auth_mode: "token", browse: false } });
  await disk.services.install({ name: "web", imageId: "img-1", port: 80 });

  // @ts-expect-error Unknown template.
  await disk.services.install({ name: "db", template: "postgress" });
  // @ts-expect-error A valid key for a different template.
  await disk.services.install({ name: "db", template: "postgres", params: { browse: true } });
  const mixed = { name: "db", template: "postgres", port: 80 } as const;
  // @ts-expect-error Templates own the runtime settings, even when options come from a variable.
  await disk.services.install(mixed);
  // @ts-expect-error Only public and token are supported.
  await disk.services.install({ name: "files", template: "fileserver", params: { auth_mode: "private" } });
  // @ts-expect-error The boolean must be sent as a boolean.
  await disk.services.install({ name: "cache", template: "redis", params: { append_only: "false" } });
}

export async function templateHandles(disk: Disk) {
  const db = await disk.services.postgres("db", { database: "app", dataDirectory: "orders" });
  const password: string | undefined = db.secrets.password;
  const files = await disk.services.fileServer("files", { authMode: "token" });
  const changed = await files.update({ browse: false });
  await changed.createToken({ ttl: "1h" });
  await disk.services.redis("cache", { appendOnly: false });
  // @ts-expect-error Invalid template parameter.
  await disk.services.postgres("db", { browse: false });
  // @ts-expect-error The result of an update keeps the original template.
  await changed.update({ password });
  // @ts-expect-error The file server has no password.
  changed.secrets.password;
  // @ts-expect-error The request password is never returned in params.
  db.params.password;
}
