// Creates the CMS's database and role on the shared platform Postgres, as the RDS admin. Invoked by
// every `sst deploy` (sst.config.ts, DbBootstrapRun) before the server takes new code. Idempotent:
// creates role cms_app if missing and sets its password from SSM on every run (so rotating is
// "update the parameter, deploy"), then creates database cms owned by cms_app if missing. The
// schema is Payload's: the server applies src/migrations on start (prodMigrations).
import pg from "pg";
import { extensionGet, loadSsmEnv } from "../../../src/lib/ssm-env.ts";

type Target = { database: string; role: string; password: string };

/** A connection URL like the server's (payload.config.ts databaseUrl), for any user and database. */
export function connectionUrl(env: Record<string, string | undefined>, user: string, password: string, database: string): string {
  const url = new URL(`postgres://${env.DB_HOST}:${env.DB_PORT || "5432"}/${encodeURIComponent(database)}`);
  url.username = encodeURIComponent(user);
  url.password = encodeURIComponent(password);
  url.searchParams.set("sslmode", env.DB_SSLMODE || "require");
  return url.toString();
}

export async function bootstrap(adminUrl: string, { database, role, password }: Target): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const r = client.escapeIdentifier(role);
    // CREATE/ALTER ROLE take no bind parameters; escapeLiteral quotes the password client-side.
    const { rowCount: roleExists } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    await client.query(`${roleExists ? "ALTER" : "CREATE"} ROLE ${r} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
    const { rowCount: dbExists } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (!dbExists) {
      // Postgres 16+ lets a non-superuser (RDS's admin) give a database to a role only if it may SET
      // ROLE to it; creating the role granted ADMIN, so the admin can grant itself that membership.
      await client.query(`GRANT ${r} TO CURRENT_USER`);
      await client.query(`CREATE DATABASE ${client.escapeIdentifier(database)} OWNER ${r}`);
    }
  } finally {
    await client.end();
  }
}

export async function handler(): Promise<{ database: string; role: string }> {
  await loadSsmEnv(); // DB_PASSWORD
  const env = process.env;
  for (const name of ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD", "ADMIN_SECRET_ARN"]) {
    if (!env[name]) throw new Error(`${name} is not set`);
  }
  const secret = (await extensionGet(`/secretsmanager/get?secretId=${encodeURIComponent(env.ADMIN_SECRET_ARN!)}`)) as { SecretString?: string };
  let admin: { username?: string; password?: string } = {};
  try {
    admin = JSON.parse(secret.SecretString ?? "");
  } catch {
    // Not rethrown: the parse error would quote the secret.
  }
  if (!admin.username || !admin.password) throw new Error("the admin secret is not JSON with username and password");
  const target = { database: env.DB_NAME!, role: env.DB_USER!, password: env.DB_PASSWORD! };
  await bootstrap(connectionUrl(env, admin.username, admin.password, "postgres"), target);
  return { database: target.database, role: target.role };
}
