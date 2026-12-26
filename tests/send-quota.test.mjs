import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-send-quota-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		send: join(root, "src/lib/email/send.ts"),
		scheduled: join(root, "src/lib/email/scheduled.ts"),
		db: join(root, "src/db/index.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*"],
	logLevel: "silent",
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const send = await load("send");
const scheduled = await load("scheduled");
const { getDb } = await load("db");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");
const seconds = (date) => Math.floor(date.getTime() / 1000);
const today = () => new Date().toISOString().slice(0, 10);

async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const now = seconds(new Date());
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)").run(now);
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'cloudflare', ?)").run(now);
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 'primary', ?)").run(now);
	const sent = [];
	const queued = [];
	const env = {
		DB: database,
		BUCKET: { put: async () => undefined, get: async () => null, delete: async () => undefined, head: async () => null },
		EMAIL: { send: async (message) => { sent.push(message); return { messageId: `<out-${sent.length}@example.com>` }; } },
		OUTBOUND_QUEUE: { send: async (message) => { queued.push(message); } },
	};
	const input = (overrides = {}) => ({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "anna@example.org", subject: "Hi", text: "hello", ...overrides });
	const seed = (scope, subjectId, count, day = today()) =>
		database.db.prepare("INSERT INTO send_quota_daily (id, day, scope, subject_id, count, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(`${day}|${scope}|${subjectId}`, day, scope, subjectId, count, now);
	const counter = (scope, subjectId, day = today()) =>
		database.db.prepare("SELECT count FROM send_quota_daily WHERE id = ?").get(`${day}|${scope}|${subjectId}`)?.count ?? 0;
	const count = (table) => database.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
	return { env, sent, queued, input, seed, counter, count, raw: database.db };
}

test("a send reserves one slot per recipient for the user and the site", async (t) => {
	const { env, sent, input, counter } = await createFixture(t);
	await send.sendEmail(env, input({ cc: "bob@example.org" }));
	assert.equal(sent.length, 1);
	assert.equal(counter("user", "u1"), 2);
	assert.equal(counter("site", ""), 2);
});

test("the per-user daily cap refuses before anything is stored", async (t) => {
	const { env, sent, input, seed, count } = await createFixture(t);
	seed("user", "u1", 30);
	await assert.rejects(send.sendEmail(env, input()), (error) => {
		assert.equal(error.constructor.name, "SendQuotaError");
		assert.equal(error.code, "SEND_QUOTA_EXCEEDED");
		assert.equal(error.scope, "user");
		assert.equal(error.limit, 30);
		return true;
	});
	assert.equal(count("messages"), 0);
	assert.equal(count("outbound_jobs"), 0);
	assert.equal(sent.length, 0);
});

test("the site daily cap refuses and rolls the user claim back", async (t) => {
	const { env, sent, input, seed, counter, count } = await createFixture(t);
	seed("site", "", 90);
	await assert.rejects(send.sendEmail(env, input()), (error) => {
		assert.equal(error.scope, "site");
		assert.equal(error.limit, 90);
		return true;
	});
	assert.equal(counter("user", "u1"), 0);
	assert.equal(count("messages"), 0);
	assert.equal(sent.length, 0);
});

test("scheduled mail counts against its delivery day, and cancelling frees it", async (t) => {
	const { env, input, counter } = await createFixture(t);
	const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
	const tomorrowDay = tomorrow.toISOString().slice(0, 10);
	const { messageId } = await send.sendEmail(env, input({ scheduledAt: tomorrow }));
	assert.equal(counter("user", "u1", tomorrowDay), 1);
	assert.equal(counter("user", "u1"), 0);
	assert.equal(await scheduled.cancelScheduledSend(getDb(env), messageId), true);
	assert.equal(counter("user", "u1", tomorrowDay), 0);
	assert.equal(counter("site", "", tomorrowDay), 0);
});
