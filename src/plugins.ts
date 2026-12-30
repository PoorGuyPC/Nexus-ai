export interface Plugin { id: string; name: string; description: string; icon: string; tools: any[]; enabled: boolean; installedAt: string; }

export const BUILTIN_PLUGINS: Omit<Plugin, "id" | "installedAt">[] = [
  { name: "Web Research", description: "Enhanced web research", icon: "🔬", enabled: true, tools: [{ name: "web_search", handler: "web_search" }, { name: "browser_navigate", handler: "browser_navigate" }, { name: "browser_screenshot", handler: "browser_screenshot" }] },
  { name: "Code Runner", description: "Execute Python/JS/TS in sandboxes", icon: "💻", enabled: true, tools: [{ name: "run_code", handler: "run_code" }] },
  { name: "Image Studio", description: "Generate and analyze images", icon: "🎨", enabled: true, tools: [{ name: "generate_image", handler: "generate_image" }, { name: "analyze_image", handler: "analyze_image" }] },
  { name: "Knowledge Base", description: "RAG knowledge base", icon: "📚", enabled: true, tools: [{ name: "search_knowledge", handler: "search_knowledge" }, { name: "ai_search", handler: "ai_search" }, { name: "ingest_document", handler: "ingest_document" }] },
  { name: "Translator", description: "Translate 100+ languages", icon: "🌍", enabled: true, tools: [{ name: "translate", handler: "translate" }] },
  { name: "Voice", description: "TTS and STT", icon: "🗣️", enabled: true, tools: [{ name: "text_to_speech", handler: "text_to_speech" }, { name: "speech_to_text", handler: "speech_to_text" }] },
  { name: "Artifact Creator", description: "Create code, HTML, SVG, documents", icon: "📦", enabled: true, tools: [{ name: "create_artifact", handler: "create_artifact" }] },
];

function pluginError(message: string, status = 400): Error { return Object.assign(new Error(message), { status }); }

/** Built-in catalog entries, exposed with stable read-only ids (builtin-0 ...). */
export function builtinPlugins(): Plugin[] {
  return BUILTIN_PLUGINS.map((p, i) => ({ ...p, id: `builtin-${i}`, installedAt: "builtin" }));
}

export function isBuiltinPluginId(id: string): boolean { return /^builtin-\d+$/.test(id); }

/**
 * Lists the built-in catalog plus the plugins this user installed (enabled or not).
 * Rows are always filtered by user_id; legacy rows with NULL user_id are never returned.
 */
export async function listPlugins(db: D1Database, userId: string): Promise<Plugin[]> {
  let mine: Plugin[] = [];
  try {
    const r = await db.prepare("SELECT * FROM plugins WHERE user_id = ? ORDER BY installed_at DESC").bind(userId).all();
    mine = r.results.map((p: any) => ({ id: p.id, name: p.name, description: p.description, icon: p.icon, tools: safeTools(p.tools), enabled: p.enabled === 1 || p.enabled === true, installedAt: p.installed_at }));
  } catch {}
  return [...builtinPlugins(), ...mine];
}

/** Enabled plugins for one user: built-ins plus their enabled rows. */
export async function getEnabledPlugins(db: D1Database, userId: string): Promise<Plugin[]> {
  return (await listPlugins(db, userId)).filter((p) => p.enabled);
}

function safeTools(raw: unknown): any[] { try { const v = JSON.parse(String(raw || "[]")); return Array.isArray(v) ? v : []; } catch { return []; } }

export interface PluginInput { name: string; description: string; icon: string; tools: { name: string; handler: string }[]; enabled: boolean; }

/** Validates a client-supplied plugin definition (types, lengths, tool list shape). */
export function validatePluginInput(raw: any): PluginInput {
  if (!raw || typeof raw !== "object") throw pluginError("plugin body required");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 100) throw pluginError("name required (1-100 chars)");
  const description = raw.description == null ? "" : String(raw.description);
  if (description.length > 500) throw pluginError("description too long");
  const icon = raw.icon == null ? "" : String(raw.icon);
  if (icon.length > 16) throw pluginError("icon too long");
  const toolsRaw = raw.tools == null ? [] : raw.tools;
  if (!Array.isArray(toolsRaw) || toolsRaw.length > 50) throw pluginError("tools must be an array of at most 50 entries");
  const tools = toolsRaw.map((t: any) => {
    const tn = typeof t?.name === "string" ? t.name.trim() : "";
    const th = typeof t?.handler === "string" ? t.handler.trim() : tn;
    if (!/^[a-z][a-z0-9_]{0,63}$/i.test(tn) || !/^[a-z][a-z0-9_]{0,63}$/i.test(th)) throw pluginError("each tool needs a name and handler of letters, digits or _");
    return { name: tn, handler: th };
  });
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== "boolean") throw pluginError("enabled must be a boolean");
  return { name, description, icon, tools, enabled };
}

export async function installPlugin(db: D1Database, userId: string, plugin: PluginInput): Promise<string> {
  const id = crypto.randomUUID();
  await db.prepare("INSERT INTO plugins (id, name, description, icon, tools, enabled, installed_at, user_id) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?)").bind(id, plugin.name, plugin.description, plugin.icon, JSON.stringify(plugin.tools), plugin.enabled ? 1 : 0, userId).run();
  return id;
}

/** Enables/disables one of the user's plugins. Returns false when no row with that id belongs to the user. */
export async function togglePlugin(db: D1Database, userId: string, id: string, enabled: boolean): Promise<boolean> {
  const r = await db.prepare("UPDATE plugins SET enabled = ? WHERE id = ? AND user_id = ?").bind(enabled ? 1 : 0, id, userId).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Removes one of the user's plugins. Returns false when no row with that id belongs to the user. */
export async function uninstallPlugin(db: D1Database, userId: string, id: string): Promise<boolean> {
  const r = await db.prepare("DELETE FROM plugins WHERE id = ? AND user_id = ?").bind(id, userId).run();
  return (r.meta?.changes ?? 0) > 0;
}
