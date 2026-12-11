// Against a real Postgres, as an admin like RDS's (CREATEROLE, CREATEDB, not a superuser):
//   BOOTSTRAP_TEST_ADMIN_URL=postgres://rds_sim:rds_sim@localhost:54329/postgres npm test
// Skipped without it. Creates and then drops database bootstrap_test and role bootstrap_test_app.
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { bootstrap } from "./db-bootstrap.ts";

const adminUrl = process.env.BOOTSTRAP_TEST_ADMIN_URL;
const target = { database: "bootstrap_test", role: "bootstrap_test_app", password: "first 'quoted' pass" };

const as = async (user: string, password: string, database: string) => {
  const url = new URL(adminUrl!);
  Object.assign(url, { username: encodeURIComponent(user), password: encodeURIComponent(password), pathname: `/${database}` });
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
};

test("creates the role and an owned database, is idempotent, and rotates the password", { skip: !adminUrl }, async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await bootstrap(adminUrl!, target);
    await bootstrap(adminUrl!, target); // second run: no error, nothing new

    const { rows } = await admin.query("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1", [target.database]);
    assert.equal(rows[0]?.owner, target.role);

    // The role owns the database, so it can create tables in it (Payload's migrations).
    const app = await as(target.role, target.password, target.database);
    await app.query("CREATE TABLE t (id int)");
    await app.end();

    await bootstrap(adminUrl!, { ...target, password: "rotated" });
    await assert.rejects(as(target.role, target.password, target.database));
    await (await as(target.role, "rotated", target.database)).end();
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${target.database}`);
    await admin.query(`DROP ROLE IF EXISTS ${target.role}`);
    await admin.end();
  }
});
