import { jsonSchema, stepCountIs, streamText, tool } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { getToolsForAgent } from "./tools";
import { executeTool } from "./tool-executor";
import { aiResponseText } from "./models";

/** Most model turns a single chat request may take while it calls tools. */
export const MAX_TOOL_STEPS = 4;

export interface StreamConfig {
  model: string;
  systemPrompt: string;
  messages: any[];
  tools?: any[];
  agentType: string;
  env: any;
  userId?: string;
  /** Durable Object storage for save_memory/get_memory; absent on the stateless /api/chat path. */
  storage?: any;
  onToken?: (t: string) => void;
  onToolCall?: (t: string, a: any) => void;
  onToolResult?: (t: string, r: string) => void;
  onArtifact?: (a: any) => void;
  onComplete?: (t: string, u: any) => void | Promise<void>;
  onError?: (e: string) => void;
}

/** Streams AI chat completion with bounded tool execution and a non-streaming fallback. */
export async function streamChat(config: StreamConfig): Promise<void> {
  const workersai = createWorkersAI({ binding: config.env.AI });
  const tools = config.tools || getToolsForAgent(config.agentType);
  let completed = false;
  try {
    let streamError: unknown;
    const result = streamText({
      model: workersai(config.model),
      system: config.systemPrompt,
      messages: config.messages,
      // Tools carry execute() so the SDK feeds each result back to the model for the next step,
      // instead of the model never seeing what its tool call returned.
      tools: Object.fromEntries(
        tools.map((t) => [
          t.name,
          tool({
            description: t.description,
            inputSchema: jsonSchema(t.parameters),
            execute: async (input: unknown) => {
              const tr = await executeTool(t.name, input ?? {}, config.env, { userId: config.userId, storage: config.storage });
              if (tr.artifact) config.onArtifact?.(tr.artifact);
              return tr.result;
            },
          }),
        ]),
      ),
      stopWhen: stepCountIs(MAX_TOOL_STEPS),
      // On the last allowed step, offer no tools, so the model has to answer with what it has
      // rather than make a call whose result it would never see (which ended in an empty reply).
      prepareStep: ({ stepNumber }) => (stepNumber >= MAX_TOOL_STEPS - 1 ? { activeTools: [] } : undefined),
      maxOutputTokens: 4096,
      temperature: 0.7,
      onError: ({ error }) => {
        streamError = error;
      },
    });
    let fullText = "";
    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta": {
          const text = (part as any).textDelta ?? (part as any).text ?? "";
          fullText += text;
          config.onToken?.(text);
          break;
        }
        case "tool-call": {
          const toolName = String((part as any).toolName || "");
          if (!toolName) break;
          config.onToolCall?.(toolName, (part as any).input ?? (part as any).args ?? {});
          break;
        }
        case "tool-result": {
          const toolName = String((part as any).toolName || "");
          const output = (part as any).output ?? (part as any).result ?? "";
          config.onToolResult?.(toolName, (typeof output === "string" ? output : JSON.stringify(output)).slice(0, 500));
          break;
        }
        case "tool-error": {
          // A throwing execute() comes back as tool-error; the SDK hands the error to the model,
          // and the client still gets a tool_result so its tool call doesn't hang.
          const toolName = String((part as any).toolName || "");
          const e = (part as any).error;
          config.onToolResult?.(toolName, `Error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
          break;
        }
        case "error":
          throw (part as any).error;
        case "finish":
          completed = true;
          {
            // totalUsage sums every step; usage is the older single-step field.
            const u = (part as any).totalUsage ?? (part as any).usage ?? {};
            await config.onComplete?.(fullText, {
              input_tokens: u.inputTokens || u.promptTokens || 0,
              output_tokens: u.outputTokens || u.completionTokens || 0,
            });
          }
          break;
      }
    }
    if (streamError) throw streamError;
    if (!completed) {
      completed = true;
      await config.onComplete?.(fullText, { input_tokens: 0, output_tokens: 0 });
    }
  } catch (err) {
    if (completed) {
      config.onError?.(`Streaming failed: ${String(err)}`);
      return;
    }
    try {
      const result = await config.env.AI.run(config.model, {
        messages: [{ role: "system", content: config.systemPrompt }, ...config.messages],
        tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
        max_tokens: 4096,
        temperature: 0.7,
      });
      const responseText = aiResponseText(result);
      config.onToken?.(responseText);
      await config.onComplete?.(responseText, {
        input_tokens: (result as any).usage?.prompt_tokens || 0,
        output_tokens: (result as any).usage?.completion_tokens || 0,
      });
    } catch (e) {
      config.onError?.(`Fallback failed: ${String(e)}`);
    }
  }
}

export function sseSend(controller: ReadableStreamDefaultController, event: string, data: Record<string, unknown>): void {
  const payload = { type: event, ...data };
  controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
}
