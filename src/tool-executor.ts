import { MODELS, AGENT_MODELS, aiResponseText } from "./models";
import * as parse5 from "parse5";
import { assertPublicHttpUrl } from "./security";

export interface ToolCallResult {
  result: string;
  data?: any;
  artifact?: { type: string; title: string; content?: string; r2_key?: string; language?: string };
}

const DELEGATE_PROMPTS: Record<string, string> = {
  builder: "You are Ana, a senior software architect. Produce a concrete implementation-oriented answer.",
  researcher: "You are Nova, a research agent. Distinguish facts from inference and cite uncertainty.",
  creative: "You are the Creative Agent. Produce a polished, constraint-faithful draft.",
  analyst: "You are Sirius, an analyst. Quantify tradeoffs and finish with a recommendation.",
};

/**
 * Executes a named tool with provided arguments, supporting web search, browser actions, code execution, and AI capabilities.
 * @param toolName Tool identifier
 * @param args Tool-specific arguments
 * @param env Environment bindings
 * @param ctx Optional context containing userId for authenticated operations
 * @returns Tool execution result with optional artifact
 */
export async function executeTool(toolName: string, args: any, env: any, ctx?: any): Promise<ToolCallResult> {
  switch (toolName) {
    case "web_search": {
      const q = encodeURIComponent(String(args?.query || ""));
      return await browserFetchMarkdown(env, `https://html.duckduckgo.com/html/?q=${q}`);
    }
    case "browser_navigate":
      return await browserFetchMarkdown(env, args.url);
    case "browser_screenshot":
      return await browserScreenshot(env, args.url);
    case "browser_extract":
      return await browserExtract(env, args.url, args.selector);
    case "browser_action":
      return { result: "browser_action is not implemented. Use browser_navigate, browser_extract, or browser_screenshot." };
    case "analyze_image": {
      const r = await env.AI.run(MODELS.vision.fast, { prompt: args.question, image: args.image_url });
      return { result: (r as any).description || aiResponseText(r) || JSON.stringify(r) };
    }
    case "generate_image": {
      const mm: Record<string, string> = {
        "flux-2-dev": MODELS.imageGen.flagship,
        "flux-2-klein-4b": MODELS.imageGen.fast,
        "flux-2-klein-9b": MODELS.imageGen.balanced,
        "flux-1-schnell": MODELS.imageGen.schnell,
        leonardo: MODELS.imageGen.leonardo,
        phoenix: MODELS.imageGen.phoenix,
      };
      const model = mm[args.model] || MODELS.imageGen.balanced;
      const r = await env.AI.run(model, { prompt: args.prompt });
      const key = `images/${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
      const img = (r as any).image || (r as any);
      if (img instanceof Uint8Array || img instanceof ArrayBuffer) {
        await env.BUCKET.put(key, img);
        return { result: `Image saved: ${key}`, artifact: { type: "image", title: args.prompt, r2_key: key } };
      }
      return { result: "Image generated but could not be stored." };
    }
    case "search_knowledge": {
      // Vectors carry no owner, so keep only matches from documents this user owns (D1 documents.user_id).
      if (!ctx?.userId) return { result: "Sign in to search your knowledge base." };
      const emb = await env.AI.run(MODELS.embeddings.primary, { text: [String(args?.query || "")] });
      const v = (emb as any).data?.[0] ?? [];
      const r = await env.VECTORIZE.query(v, { topK: 20, returnMetadata: "all" });
      const docIds = [...new Set((r.matches ?? []).map((m: any) => String(m.metadata?.documentId ?? "")).filter(Boolean))];
      if (!docIds.length) return { result: "No relevant documents found." };
      const owned = await env.DB.prepare(`SELECT id FROM documents WHERE user_id = ? AND id IN (${docIds.map(() => "?").join(", ")})`)
        .bind(ctx.userId, ...docIds)
        .all();
      const ownedIds = new Set((owned.results ?? []).map((row: any) => String(row.id)));
      const mine = (r.matches ?? []).filter((m: any) => m.score > 0.5 && ownedIds.has(String(m.metadata?.documentId ?? ""))).slice(0, 5);
      return { result: mine.map((m: any, i: number) => `[${i + 1}] ${m.metadata?.text ?? ""}`).join("\n\n") || "No relevant documents found." };
    }
    case "ai_search": {
      // The AI Search index is shared, so it is only offered to signed-in users, as on /api/ai-search.
      if (!ctx?.userId) return { result: "Sign in to use AI Search." };
      try {
        return { result: JSON.stringify(await env.AI_SEARCH.search({ query: args.query })) };
      } catch {
        return { result: "AI Search not configured." };
      }
    }
    case "ingest_document": {
      if (!ctx?.userId) return { result: "Sign in to add documents to your knowledge base." };
      const id = crypto.randomUUID();
      const key = `documents/${id}/inline.txt`;
      await env.BUCKET.put(key, args.text);
      await env.DB.prepare("INSERT INTO documents (id, source, source_key, title, status, user_id) VALUES (?, 'upload', ?, ?, 'pending', ?)")
        .bind(id, key, args.title || "Inline text", ctx.userId)
        .run();
      await env.DOC_QUEUE.send({ documentId: id, source: "r2", sourceKey: key, title: args.title || "Inline text", userId: ctx.userId });
      return { result: `Document queued. ID: ${id}` };
    }
    case "create_artifact":
      return { result: `Artifact "${args.title}" created.`, artifact: { type: args.type, title: args.title, content: args.content, language: args.language } };
    case "translate": {
      const r = await env.AI.run(MODELS.translation, { text: args.text, target_lang: args.target_lang, source_lang: "en" });
      return { result: (r as any).translated_text || JSON.stringify(r) };
    }
    case "text_to_speech": {
      const m = args.lang === "es" ? MODELS.tts.es : args.lang === "multi" ? MODELS.tts.multi : MODELS.tts.en;
      const r = await env.AI.run(m, { text: args.text, prompt: "Speak naturally" });
      if ((r as any).audio) {
        const k = `audio/tts/${Date.now()}.mp3`;
        await env.BUCKET.put(k, (r as any).audio);
        return { result: `Audio saved: ${k}` };
      }
      return { result: "TTS completed." };
    }
    case "speech_to_text": {
      const safe = assertPublicHttpUrl(args.audio_url);
      const ar = await fetch(safe.toString(), { redirect: "manual" });
      const ab = await ar.blob();
      const r = await env.AI.run(MODELS.stt.batch, { audio: [...new Uint8Array(await ab.arrayBuffer())] });
      return { result: (r as any).text || JSON.stringify(r) };
    }
    case "save_memory": {
      if (!ctx?.storage) return { result: "Memory not available." };
      await ctx.storage.put(`memory:${args.key}`, args.value);
      return { result: `Memory saved: ${args.key}` };
    }
    case "get_memory": {
      if (ctx?.storage) {
        const v = await ctx.storage.get(`memory:${args.key}`);
        return { result: v || `No memory for: ${args.key}` };
      }
      return { result: "Memory not available." };
    }
    case "delegate_to_agent": {
      const agent = String(args.agent || "");
      const task = String(args.task || "").trim();
      if (!DELEGATE_PROMPTS[agent] || !task) return { result: "delegate_to_agent requires agent (builder|researcher|creative|analyst) and task." };
      const model = AGENT_MODELS[agent as keyof typeof AGENT_MODELS]?.primary || MODELS.chat.fast;
      const r = await env.AI.run(model, {
        messages: [
          { role: "system", content: DELEGATE_PROMPTS[agent] },
          { role: "user", content: task },
        ],
        max_tokens: 2048,
        temperature: 0.4,
      });
      return { result: aiResponseText(r) || JSON.stringify(r) };
    }
    case "run_code": {
      const { runCodeTool } = await import("./code-exec");
      if (!ctx?.userId) return { result: "Authentication required for code execution." };
      return await runCodeTool(args, env, ctx.userId);
    }
    default:
      return { result: `Unknown tool: ${toolName}` };
  }
}

function stripDangerousBlocks(input: string): string {
  const document = parse5.parse(input) as any;
  const blocked = new Set(["script", "style", "noscript"]);

  const walk = (node: any): void => {
    if (!node || !Array.isArray(node.childNodes)) return;
    node.childNodes = node.childNodes.filter((child: any) => {
      const tagName = typeof child?.tagName === "string" ? child.tagName.toLowerCase() : "";
      return !blocked.has(tagName);
    });
    for (const child of node.childNodes) walk(child);
  };

  walk(document);
  return parse5.serialize(document);
}

async function browserFetchMarkdown(env: any, url: string): Promise<ToolCallResult> {
  const safe = assertPublicHttpUrl(url);
  try {
    const r = await env.BROWSER.quickAction("markdown", { url: safe.toString() });
    return { result: (await r.text()).slice(0, 8000) };
  } catch {
    const r = await fetch(safe.toString(), { headers: { "User-Agent": "NexusAI/3.0" }, redirect: "manual" });
    if (r.status >= 300 && r.status < 400) return { result: "Redirects are not followed." };
    const h = await r.text();
    const sanitized = stripDangerousBlocks(h);
    return { result: sanitized.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 8000) };
  }
}

async function browserScreenshot(env: any, url: string): Promise<ToolCallResult> {
  const safe = assertPublicHttpUrl(url);
  try {
    const r = await env.BROWSER.quickAction("screenshot", { url: safe.toString() });
    const k = `screenshots/${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
    await env.BUCKET.put(k, await r.arrayBuffer());
    return { result: `Screenshot saved: ${k}`, artifact: { type: "image", title: `Screenshot of ${safe.toString()}`, r2_key: k } };
  } catch {
    return { result: "Failed to take screenshot." };
  }
}

async function browserExtract(env: any, url: string, selector: string): Promise<ToolCallResult> {
  const safe = assertPublicHttpUrl(url);
  try {
    const r = await env.BROWSER.quickAction("json", { url: safe.toString(), selector });
    return { result: (await r.text()).slice(0, 8000) };
  } catch {
    return { result: "Failed to extract." };
  }
}
