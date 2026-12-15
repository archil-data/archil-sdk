import pg from "pg";
import { createDatabase } from "@archildata/postgres";

const db = await createDatabase({ name: "orders" });

const client = new pg.Client(db.connectionString);
await client.connect();

await client.query("CREATE TABLE users (id serial PRIMARY KEY, name text)");
await client.query("INSERT INTO users (name) VALUES ($1), ($2)", [
  "ada",
  "grace",
]);
const { rows } = await client.query("SELECT * FROM users");
console.log(rows);

await client.end();
await db.delete();
