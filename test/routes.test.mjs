// Route tests for the restored /api/auth, /api/connectors, /api/plugins and /api/sandbox routes.
// Bundles src/index.ts with esbuild (already installed as a wrangler dependency), stubs the
// Workers-only packages (Durable Object base classes, Sandbox, MCP, voice), and drives the real
// Worker fetch handler with an in-memory D1 (node:sqlite + schema.sql + migrations) and KV.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const STUBBED = /^(agents|agents\/.*|@cloudflare\/sandbox|@cloudflare\/voice|@modelcontextprotocol\/.*|workers-ai-provider|cloudflare:.*)$/;
// Names each stubbed package must export, read from the import statements in src/.
function importedNames(pkg) {
  const names = new Set();
  for (const f of readdirSync("src").filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(join("src", f), "utf8");
    const re = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g;
    for (const m of text.matchAll(re)) {
      if (m[2] !== pkg) continue;
      for (const part of m[1].split(",")) {
        const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        if (name) names.add(name);
      }
    }
  }
  return names;
}

// Fake Sandbox: records calls so tests can assert the normalized path and per-user key.
const sandboxStub = `
export const sandboxCalls = (globalThis.__sandboxCalls = []);
export function getSandbox(_ns, id) {
  return {
    exec: async (command, options) => { sandboxCalls.push({ op: "exec", id, command, options }); return { stdout: "ok", stderr: "", exitCode: 0 }; },
    writeFile: async (path, content) => { sandboxCalls.push({ op: "write", id, path, content }); return { success: true }; },
    readFile: async (path) => { sandboxCalls.push({ op: "read", id, path }); return { success: true, path, content: "hello", encoding: "utf-8" }; },
  };
}
`;

function stubSource(pkg) {
  const names = importedNames(pkg);
  // Mixins like withVoice(Agent) get their base class back; other helpers return a no-op.
  let out = "class Stub {}\nconst fn = (base) => (typeof base === 'function' ? base : () => ({}));\n";
  if (pkg === "@cloudflare/sandbox") { out += sandboxStub; names.delete("getSandbox"); }
  for (const n of names) out += /^[A-Z]/.test(n) ? `export class ${n} extends Stub {}\n` : `export const ${n} = fn;\n`;
  return out + "export default {};\n";
}

let worker;
before(async () => {
  const out = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "silent",
    plugins: [{
      name: "stub-workers-packages",
      setup(b) {
        b.onResolve({ filter: STUBBED }, (args) => ({ path: args.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubSource(args.path), loader: "js" }));
      },
    }],
  });
  const dir = mkdtempSync(join(tmpdir(), "nexus-routes-"));
  const file = join(dir, "worker.mjs");
  writeFileSync(file, out.outputFiles[0].text);
  worker = (await import(pathToFileURL(file).href)).default;
});

function makeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("schema.sql", "utf8"));
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (sql) => stmt(sql), raw: db };
}

function makeKV() {
  const m = new Map();
  return {
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, String(v)); },
    delete: async (k) => { m.delete(k); },
  };
}

function makeEnv() { return { DB: makeD1(), SESSIONS: makeKV(), CACHE: makeKV(), SANDBOX: {} }; }

let ipCounter = 0;
async function call(env, method, path, { body, token, ip } = {}) {
  const headers = { "CF-Connecting-IP": ip ?? `203.0.113.${++ipCounter % 250}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://nexus.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, {});
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function register(env, email) {
  const r = await call(env, "POST", "/api/auth/register", { body: { email, password: "correct horse battery" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}

test("register, login, me, logout round trip", async () => {
  const env = makeEnv();
  const reg = await register(env, "Alice@Example.com");
  assert.equal(reg.email, "alice@example.com");
  assert.ok(reg.token.length >= 32);
  const row = env.DB.raw.prepare("SELECT password_hash FROM users WHERE email = ?").get("alice@example.com");
  assert.match(row.password_hash, /^pbkdf2:100000:/);

  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "alice@example.com", password: "correct horse battery" } })).status, 409);
  assert.equal((await call(env, "POST", "/api/auth/login", { body: { email: "alice@example.com", password: "wrong password!!" } })).status, 401);
  assert.equal((await call(env, "POST", "/api/auth/login", { body: { email: "nobody@example.com", password: "whatever12345" } })).status, 401);
  assert.equal((await call(env, "POST", "/api/auth/login", { body: { email: ["x"], password: { a: 1 } } })).status, 401);

  const login = await call(env, "POST", "/api/auth/login", { body: { email: "ALICE@example.com", password: "correct horse battery" } });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("Cache-Control"), "no-store");

  assert.equal((await call(env, "GET", "/api/auth/me")).status, 401);
  const me = await call(env, "GET", "/api/auth/me", { token: login.data.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.userId, reg.userId);

  assert.equal((await call(env, "POST", "/api/auth/logout", { token: login.data.token })).status, 200);
  assert.equal((await call(env, "GET", "/api/auth/me", { token: login.data.token })).status, 401);
  // The registration session is independent and still valid.
  assert.equal((await call(env, "GET", "/api/auth/me", { token: reg.token })).status, 200);
});

test("register validates input", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "bad", password: "correct horse battery" } })).status, 400);
  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "a@b.co", password: "short" } })).status, 400);
  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "a@b.co" } })).status, 400);
});

test("login is rate limited per IP", async () => {
  const env = makeEnv();
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await call(env, "POST", "/api/auth/login", { ip: "198.51.100.7", body: { email: "x@example.com", password: "guess-number-" + i } })).status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
  assert.equal(statuses[10], 429);
  // A different IP is unaffected.
  assert.equal((await call(env, "POST", "/api/auth/login", { ip: "198.51.100.8", body: { email: "x@example.com", password: "guess-number-x" } })).status, 401);
});

test("connectors are scoped to the installing user", async () => {
  const env = makeEnv();
  const a = await register(env, "a@example.com");
  const b = await register(env, "b@example.com");
  assert.equal((await call(env, "GET", "/api/connectors")).status, 401);
  assert.ok((await call(env, "GET", "/api/connectors", { token: a.token })).data.length > 0);

  const inst = await call(env, "POST", "/api/connectors/install", { token: a.token, body: { connectorId: "github" } });
  assert.equal(inst.status, 201);
  assert.equal(env.DB.raw.prepare("SELECT user_id FROM mcp_connections WHERE id = ?").get(inst.data.id).user_id, a.userId);
  assert.equal((await call(env, "POST", "/api/connectors/install", { token: a.token, body: { connectorId: "nope" } })).status, 404);

  assert.equal((await call(env, "GET", "/api/connectors/installed", { token: a.token })).data.length, 1);
  assert.equal((await call(env, "GET", "/api/connectors/installed", { token: b.token })).data.length, 0);
  assert.equal((await call(env, "GET", `/api/connectors/${inst.data.id}`, { token: a.token })).status, 200);
  assert.equal((await call(env, "GET", `/api/connectors/${inst.data.id}`, { token: b.token })).status, 404);
  assert.equal((await call(env, "GET", "/api/connectors/github", { token: b.token })).data.id, "github");

  assert.equal((await call(env, "DELETE", `/api/connectors/${inst.data.id}`)).status, 401);
  assert.equal((await call(env, "DELETE", `/api/connectors/${inst.data.id}`, { token: b.token })).status, 404);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM mcp_connections").get().n, 1);
  assert.equal((await call(env, "DELETE", `/api/connectors/${inst.data.id}`, { token: a.token })).status, 200);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM mcp_connections").get().n, 0);
});

test("plugins are scoped per user and built-ins are read-only", async () => {
  const env = makeEnv();
  const a = await register(env, "pa@example.com");
  const b = await register(env, "pb@example.com");
  // Legacy global row (NULL user_id) must not leak to anyone.
  env.DB.raw.prepare("INSERT INTO plugins (id, name, tools) VALUES ('legacy', 'Legacy', '[]')").run();

  const builtinCount = (await call(env, "GET", "/api/plugins", { token: a.token })).data.length;
  assert.ok(builtinCount > 0);
  assert.ok(!(await call(env, "GET", "/api/plugins", { token: a.token })).data.some((p) => p.id === "legacy"));

  assert.equal((await call(env, "POST", "/api/plugins", { token: a.token, body: { name: "", tools: [] } })).status, 400);
  assert.equal((await call(env, "POST", "/api/plugins", { token: a.token, body: { name: "x", tools: [{ name: "bad name!" }] } })).status, 400);
  const created = await call(env, "POST", "/api/plugins", { token: a.token, body: { name: "Mine", description: "d", icon: "*", tools: [{ name: "web_search", handler: "web_search" }] } });
  assert.equal(created.status, 201);
  const id = created.data.id;
  assert.equal(env.DB.raw.prepare("SELECT user_id FROM plugins WHERE id = ?").get(id).user_id, a.userId);

  assert.equal((await call(env, "GET", "/api/plugins", { token: a.token })).data.length, builtinCount + 1);
  assert.equal((await call(env, "GET", "/api/plugins", { token: b.token })).data.length, builtinCount);

  assert.equal((await call(env, "PATCH", `/api/plugins/${id}`, { token: b.token, body: { enabled: false } })).status, 404);
  assert.equal((await call(env, "PATCH", `/api/plugins/${id}`, { token: a.token, body: { enabled: "no" } })).status, 400);
  assert.equal((await call(env, "PATCH", `/api/plugins/${id}`, { token: a.token, body: { enabled: false } })).status, 200);
  assert.equal(env.DB.raw.prepare("SELECT enabled FROM plugins WHERE id = ?").get(id).enabled, 0);
  assert.equal((await call(env, "PATCH", "/api/plugins/builtin-0", { token: a.token, body: { enabled: false } })).status, 403);
  assert.equal((await call(env, "PATCH", "/api/plugins/legacy", { token: a.token, body: { enabled: false } })).status, 404);
  assert.equal((await call(env, "DELETE", "/api/plugins/legacy", { token: a.token })).status, 404);

  assert.equal((await call(env, "DELETE", `/api/plugins/${id}`, { token: b.token })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/plugins/${id}`, { token: a.token })).status, 200);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM plugins WHERE id = ?").get(id).n, 0);
});

test("sandbox read/write reject path traversal and stay keyed to the user", async () => {
  const env = makeEnv();
  const a = await register(env, "sa@example.com");
  const calls = globalThis.__sandboxCalls;
  calls.length = 0;
  assert.equal((await call(env, "POST", "/api/sandbox/read", { body: { path: "notes.txt" } })).status, 401);
  for (const bad of ["../etc/passwd", "/etc/passwd", "/workspace/../etc/passwd", "a/../../b", "/workspacex/f", "a\\..\\b", "a\u0000b", "/workspace", "", 42]) {
    const r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: bad } });
    assert.equal(r.status, 400, `read ${JSON.stringify(bad)} -> ${r.status}`);
    const w = await call(env, "POST", "/api/sandbox/write", { token: a.token, body: { path: bad, content: "x" } });
    assert.equal(w.status, 400, `write ${JSON.stringify(bad)} -> ${w.status}`);
  }
  assert.equal(calls.length, 0, "no sandbox call for rejected paths");

  const w = await call(env, "POST", "/api/sandbox/write", { token: a.token, body: { path: "dir/./notes.txt", content: "hi" } });
  assert.equal(w.status, 200);
  assert.deepEqual(calls.at(-1), { op: "write", id: a.userId, path: "/workspace/dir/notes.txt", content: "hi" });
  const r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: "/workspace/dir/notes.txt" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.content, "hello");
  assert.equal(calls.at(-1).path, "/workspace/dir/notes.txt");
  assert.equal((await call(env, "POST", "/api/sandbox/write", { token: a.token, body: { path: "f", content: { not: "string" } } })).status, 400);

  const e = await call(env, "POST", "/api/sandbox/exec", { token: a.token, body: { command: "echo", args: ["a b", "it's; rm -rf /"] } });
  assert.equal(e.status, 200);
  assert.equal(calls.at(-1).command, "echo 'a b' 'it'\\''s; rm -rf /'");
  assert.equal(calls.at(-1).id, a.userId);
  assert.equal((await call(env, "POST", "/api/sandbox/exec", { token: a.token, body: { command: "ls", args: [1] } })).status, 400);
});

test("project delete is owner-only", async () => {
  const env = makeEnv();
  const a = await register(env, "da@example.com");
  const b = await register(env, "db@example.com");
  const p = await call(env, "POST", "/api/projects", { token: a.token, body: { name: "P" } });
  assert.equal((await call(env, "DELETE", `/api/projects/${p.data.id}`, { token: b.token })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/projects/${p.data.id}`, { token: a.token })).status, 200);
  assert.equal((await call(env, "DELETE", `/api/projects/${p.data.id}`, { token: a.token })).status, 404);
});

test("schema.sql and migrations agree on user_id for plugins and mcp_connections", () => {
  const schema = readFileSync("schema.sql", "utf8");
  for (const table of ["plugins", "mcp_connections"]) {
    const block = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\);`))[1];
    assert.match(block, /\buser_id TEXT\b/, `schema.sql ${table}.user_id`);
  }
  const migrations = readdirSync("migrations").map((f) => readFileSync(join("migrations", f), "utf8")).join("\n");
  assert.match(migrations, /ALTER TABLE plugins ADD COLUMN user_id TEXT/);
  assert.match(migrations, /ALTER TABLE mcp_connections ADD COLUMN user_id TEXT/);
});
