// OPEN BRAIN: main server (version 1.6.1)
//
// Paste this whole file into a Supabase Edge Function named exactly: open-brain-mcp
// Then turn OFF "Verify JWT with legacy secret" in that function's Settings.
// This server does its own check: every request needs your access key.
//
// Needs two secrets: OPENROUTER_API_KEY and MCP_ACCESS_KEY
// Optional secrets:  OWNER_NAME (your full name) and READ_ONLY_KEY (see the guide)

import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { McpServer } from "npm:@modelcontextprotocol/sdk@1.24.3/server/mcp.js";
import { StreamableHTTPTransport } from "npm:@hono/mcp@0.1.1";
import { Hono } from "npm:hono@4.9.2";
import { z } from "npm:zod@3.25.76";
import { createClient } from "npm:@supabase/supabase-js@2.47.10";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
// Supabase gives every function its secret API keys as JSON in SUPABASE_SECRET_KEYS.
// New projects have one called "default". Older projects fall back to the legacy key.
function supabaseSecretKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    const key = keys["default"] || Object.values(keys)[0];
    if (key) return key as string;
  } catch {
    // Not readable: use the legacy key below.
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}
const SUPABASE_SECRET_KEY = supabaseSecretKey();
const OPENROUTER_API_KEY = (Deno.env.get("OPENROUTER_API_KEY") || "").trim();
const MCP_ACCESS_KEY = (Deno.env.get("MCP_ACCESS_KEY") || "").trim();
// Optional read-only key. Not set = no read-only access.
const readOnlyKey = () => (Deno.env.get("READ_ONLY_KEY") || "").trim();
// Optional: the brain owner's full name, so their name is always tagged the same way.
const OWNER_NAME = (Deno.env.get("OWNER_NAME") || "").trim();

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

// Length limit for a single thought.
// Document-grade content belongs in ingest_source, not as one giant thought.
const DEFAULT_MAX_CHARS = 2000;
const LONGFORM_MAX_CHARS = 8000; // for deliberate [SYSTEM] / [IDENTITY] / [REFERENCE] long-form
const LONGFORM_PREFIX = /^\s*\[(SYSTEM|IDENTITY|REFERENCE)\]/;

// Shared length guardrail for capture_thought and update_thought.
// Checks the INCOMING content's prefix; returns a rejection message if too long, else null.
function lengthRejection(content: string): string | null {
  const isLongForm = LONGFORM_PREFIX.test(content);
  const ceiling = isLongForm ? LONGFORM_MAX_CHARS : DEFAULT_MAX_CHARS;
  if (content.length <= ceiling) return null;
  return isLongForm
    ? `Rejected: this [SYSTEM]/[IDENTITY]/[REFERENCE] thought is ${content.length} characters, over the ${LONGFORM_MAX_CHARS}-character ceiling. Split it into standalone thoughts, or move document-grade material to ingest_source.`
    : `Rejected: ${content.length} characters exceeds the ${DEFAULT_MAX_CHARS}-character limit. This looks like document-grade content. Use ingest_source instead, then extract 3-7 standalone thoughts. For deliberate long-form reference, prefix with [REFERENCE] (max 8000 chars).`;
}

// A Postgres/PostgREST fetch failed for a reason OTHER than "no rows" (PGRST116).
// Used so update/delete never report a transient DB/network error as a missing
// thought.
function isTransientFetchError(
  err: { code?: string } | null,
): err is { code?: string; message: string } {
  return !!err && err.code !== "PGRST116";
}

async function getEmbedding(text: string): Promise<number[]> {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/text-embedding-3-small",
      input: text,
    }),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => "");
    throw new Error(`OpenRouter embeddings failed: ${r.status} ${msg}`);
  }
  const d = await r.json();
  return d.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of real, named human beings mentioned (empty if none). ${OWNER_NAME ? `The owner of this brain is "${OWNER_NAME}"; if their first name or full name appears, always write it as "${OWNER_NAME}". ` : ""}If the text uses only a bare, ambiguous first name (for example Sam or Alex), keep it EXACTLY as written -- never expand it to a fuller name that does not literally appear in the text. NEVER list AI agents, assistants, tools, or model names as people. Exclude (do not add): Claude, Claude Code, Claude Opus, Claude Sonnet, Opus, Sonnet, Haiku, GPT, ChatGPT, Codex, Gemini, Copilot, Kimi, and any "*-agent" or "*-orchestrator" handle.
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note". Use "task" ONLY for an explicit personal to-do the user still has to do (phrased like "I need to...", "remember to...", "book...", "send...", "follow up with..."). Do NOT label decisions, meeting notes, session logs, build/status updates, or anything already completed as "task" -- those are "observation" (or "reference" / "idea" if that fits better). When unsure, prefer "observation" over "task".
Only extract what's explicitly there.`,
        },
        { role: "user", content: text },
      ],
    }),
  });
  const d = await r.json();
  try {
    return JSON.parse(d.choices[0].message.content);
  } catch {
    return { topics: ["uncategorized"], type: "observation" };
  }
}

// --- MCP Server Setup ---

// Two server instances, one per key role.
//   fullServer -- every tool. Served to the master key (MCP_ACCESS_KEY).
//   readServer -- only the five read tools. Served to read-only keys (READ_ONLY_KEY).
// Write tools are never registered on readServer, so a read-only key cannot
// list them; the request-level gate in the Hono handler also refuses any
// tools/call for them before it reaches a server (belt and braces).
const SERVER_INFO = { name: "open-brain", version: "1.6.1" };
const fullServer = new McpServer(SERVER_INFO);
const readServer = new McpServer(SERVER_INFO);

const READ_TOOLS = new Set([
  "get_briefing",
  "search_thoughts",
  "list_thoughts",
  "get_thoughts",
  "thought_stats",
]);

// Register a read tool on both servers. Write tools call fullServer.registerTool directly.
// deno-lint-ignore no-explicit-any
const readTool = ((name: string, config: any, cb: any) => {
  if (!READ_TOOLS.has(name)) throw new Error(`readTool used for non-read tool ${name}`);
  readServer.registerTool(name, config, cb);
  return fullServer.registerTool(name, config, cb);
}) as McpServer["registerTool"];

// Tool 1: Hybrid Search (calls unified_brain_search)
readTool(
  "search_thoughts",
  {
    title: "Search Thoughts",
    description:
      "Search captured thoughts and source content by meaning and keywords. Uses hybrid search (semantic + full-text) with freshness weighting. Results include both curated thoughts and raw source chunks from connected systems. Results are ranked; each shows a relevance score relative to the top hit (top = 100).",
    inputSchema: {
      query: z.string().describe("What to search for"),
      limit: z.number().optional().default(10),
    },
  },
  async ({ query, limit }) => {
    try {
      const qEmb = await getEmbedding(query);
      const { data, error } = await supabase.rpc("unified_brain_search", {
        query_embedding: qEmb,
        query_text: query,
        match_count: limit,
      });

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Search error: ${error.message}` }],
          isError: true,
        };
      }

      if (!data || data.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No results found matching "${query}".` }],
        };
      }

      // The raw fused RRF x decay score has a
      // ceiling near 1/61 ~= 0.016, so it is meaningless as a "% match".
      // Show a relevance score relative to the top hit (top = 100) plus the rank.
      const topScore = (data[0]?.similarity as number) || 0;

      const results = data.map(
        (
          t: {
            id: string;
            content: string;
            metadata: Record<string, unknown>;
            similarity: number;
            created_at: string;
            result_type: string;
          },
          i: number
        ) => {
          const m = t.metadata || {};
          const typeLabel = t.result_type === "source" ? "SOURCE" : "THOUGHT";
          const rel = topScore > 0 ? Math.round((t.similarity / topScore) * 100) : 0;
          const parts = [
            `--- Result ${i + 1} [${typeLabel}] (rank #${i + 1}, relevance ${rel}/100) ---`,
            `ID: ${t.id}`,
          ];

          if (t.result_type === "source") {
            if (m.source_name) parts.push(`From: ${m.source_name}`);
            if (m.source_url) parts.push(`URL: ${m.source_url}`);
          }

          parts.push(`Captured: ${new Date(t.created_at).toLocaleDateString()}`);

          if (t.result_type === "thought") {
            parts.push(`Type: ${m.type || "unknown"}`);
            if (Array.isArray(m.topics) && m.topics.length)
              parts.push(`Topics: ${(m.topics as string[]).join(", ")}`);
            if (Array.isArray(m.people) && m.people.length)
              parts.push(`People: ${(m.people as string[]).join(", ")}`);
            if (Array.isArray(m.action_items) && m.action_items.length)
              parts.push(`Actions: ${(m.action_items as string[]).join("; ")}`);
          }

          parts.push(`\n${t.content}`);
          return parts.join("\n");
        }
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Found ${data.length} result(s):\n\n${results.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 2: List Recent
readTool(
  "list_thoughts",
  {
    title: "List Recent Thoughts",
    description:
      "List recently captured thoughts with optional filters by type, topic, person, or time range.",
    inputSchema: {
      limit: z.number().optional().default(10),
      type: z.string().optional().describe("Filter by type: observation, task, idea, reference, person_note"),
      topic: z.string().optional().describe("Filter by topic tag"),
      person: z.string().optional().describe("Filter by person mentioned"),
      days: z.number().optional().describe("Only thoughts from the last N days"),
    },
  },
  async ({ limit, type, topic, person, days }) => {
    try {
      let q = supabase
        .from("thoughts")
        .select("id, content, metadata, created_at")
        .order("created_at", { ascending: false })
        .limit(limit);

      if (type) q = q.contains("metadata", { type });
      if (topic) q = q.contains("metadata", { topics: [topic] });
      if (person) q = q.contains("metadata", { people: [person] });
      if (days) {
        const since = new Date();
        since.setDate(since.getDate() - days);
        q = q.gte("created_at", since.toISOString());
      }

      const { data, error } = await q;

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${error.message}` }],
          isError: true,
        };
      }

      if (!data || !data.length) {
        return { content: [{ type: "text" as const, text: "No thoughts found." }] };
      }

      const results = data.map(
        (
          t: { id: string; content: string; metadata: Record<string, unknown>; created_at: string },
          i: number
        ) => {
          const m = t.metadata || {};
          const tags = Array.isArray(m.topics) ? (m.topics as string[]).join(", ") : "";
          return `${i + 1}. [${new Date(t.created_at).toLocaleDateString()}] (${m.type || "??"}${tags ? " - " + tags : ""})\n   ID: ${t.id}\n   ${t.content}`;
        }
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `${data.length} recent thought(s):\n\n${results.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 3: Stats (with source counts)
readTool(
  "thought_stats",
  {
    title: "Thought Statistics",
    description: "Get a summary of all captured thoughts and source chunks: totals, types, top topics, and people.",
    inputSchema: z.object({}),
  },
  async () => {
    try {
      const { count } = await supabase
        .from("thoughts")
        .select("*", { count: "exact", head: true });

      const { data } = await supabase
        .from("thoughts")
        .select("metadata, created_at")
        .order("created_at", { ascending: false });

      const types: Record<string, number> = {};
      const topics: Record<string, number> = {};
      const people: Record<string, number> = {};

      for (const r of data || []) {
        const m = (r.metadata || {}) as Record<string, unknown>;
        if (m.type) types[m.type as string] = (types[m.type as string] || 0) + 1;
        if (Array.isArray(m.topics))
          for (const t of m.topics) topics[t as string] = (topics[t as string] || 0) + 1;
        if (Array.isArray(m.people))
          for (const p of m.people) people[p as string] = (people[p as string] || 0) + 1;
      }

      const sort = (o: Record<string, number>): [string, number][] =>
        Object.entries(o)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10);

      const lines: string[] = [
        `Total thoughts: ${count}`,
        `Date range: ${
          data?.length
            ? new Date(data[data.length - 1].created_at).toLocaleDateString() +
              " -> " +
              new Date(data[0].created_at).toLocaleDateString()
            : "N/A"
        }`,
        "",
        "Types:",
        ...sort(types).map(([k, v]) => `  ${k}: ${v}`),
      ];

      if (Object.keys(topics).length) {
        lines.push("", "Top topics:");
        for (const [k, v] of sort(topics)) lines.push(`  ${k}: ${v}`);
      }

      if (Object.keys(people).length) {
        lines.push("", "People mentioned:");
        for (const [k, v] of sort(people)) lines.push(`  ${k}: ${v}`);
      }

      // --- Source chunk stats ---
      const { count: sourceCount } = await supabase
        .from("sources")
        .select("*", { count: "exact", head: true });

      const { data: sourceData } = await supabase
        .from("sources")
        .select("source_type, source_name");

      const sourceTypes: Record<string, number> = {};
      for (const s of sourceData || []) {
        sourceTypes[s.source_type] = (sourceTypes[s.source_type] || 0) + 1;
      }

      lines.push("", `Source chunks: ${sourceCount || 0}`);
      if (Object.keys(sourceTypes).length) {
        lines.push("Sources by type:");
        for (const [k, v] of Object.entries(sourceTypes).sort((a, b) => b[1] - a[1])) {
          lines.push(`  ${k}: ${v}`);
        }
      }

      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 4: Capture Thought (with length limit)
fullServer.registerTool(
  "capture_thought",
  {
    title: "Capture Thought",
    description:
      "Save a new thought to the Open Brain. Generates an embedding and extracts metadata automatically. Content is capped at 2000 characters (8000 for deliberate [IDENTITY]/[REFERENCE] long-form). Document-grade content (meeting notes, transcripts, session dumps) must go to ingest_source instead, then be distilled into 3-7 standalone thoughts.",
    inputSchema: {
      content: z.string().describe("The thought to capture -- a standalone statement, under 2000 characters"),
    },
  },
  async ({ content }) => {
    try {
      // --- Length limit ---
      const rejection = lengthRejection(content);
      if (rejection) {
        return { content: [{ type: "text" as const, text: rejection }], isError: true };
      }

      const [embedding, metadata] = await Promise.all([
        getEmbedding(content),
        extractMetadata(content),
      ]);

      const { error } = await supabase.from("thoughts").insert({
        content,
        embedding,
        metadata: { ...metadata, source: "mcp" },
      });

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Failed to capture: ${error.message}` }],
          isError: true,
        };
      }

      const meta = metadata as Record<string, unknown>;
      let confirmation = `Captured as ${meta.type || "thought"}`;
      if (Array.isArray(meta.topics) && meta.topics.length)
        confirmation += ` - ${(meta.topics as string[]).join(", ")}`;
      if (Array.isArray(meta.people) && meta.people.length)
        confirmation += ` | People: ${(meta.people as string[]).join(", ")}`;
      if (Array.isArray(meta.action_items) && meta.action_items.length)
        confirmation += ` | Actions: ${(meta.action_items as string[]).join("; ")}`;

      return {
        content: [{ type: "text" as const, text: confirmation }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 5: Update Thought
fullServer.registerTool(
  "update_thought",
  {
    title: "Update Thought",
    description:
      "Update an existing thought with new content. The old version is archived to thoughts_history. Requires the thought UUID.",
    inputSchema: {
      thought_id: z.string().uuid().describe("The UUID of the thought to update"),
      content: z.string().describe("The new content for this thought"),
    },
  },
  async ({ thought_id, content }) => {
    try {
      // --- Length guardrail on the incoming content (same 2000/8000 rule as capture) ---
      const rejection = lengthRejection(content);
      if (rejection) {
        return { content: [{ type: "text" as const, text: rejection }], isError: true };
      }

      const { data: existing, error: fetchError } = await supabase
        .from("thoughts")
        .select("id, content, embedding, metadata, version, created_at")
        .eq("id", thought_id)
        .single();

      // Distinguish a transient DB/network error from a genuine miss. PostgREST
      // returns PGRST116 when .single() matches 0 rows; anything else is a real
      // failure and must NOT be reported as "not found".
      if (isTransientFetchError(fetchError)) {
        return {
          content: [{ type: "text" as const, text: `Lookup failed for ${thought_id} (transient error -- the thought may still exist, do NOT assume it was deleted): ${fetchError.message}` }],
          isError: true,
        };
      }
      if (!existing) {
        return {
          content: [{ type: "text" as const, text: `Thought not found: ${thought_id}. Verify you are passing the FULL UUID -- get_briefing, list_thoughts, and search_thoughts all print the complete ID.` }],
          isError: true,
        };
      }

      const { error: archiveError } = await supabase
        .from("thoughts_history")
        .insert({
          thought_id: existing.id,
          content: existing.content,
          embedding: existing.embedding,
          metadata: existing.metadata,
          version: existing.version,
          operation: "update",
          original_created_at: existing.created_at,
        });

      if (archiveError) {
        return {
          content: [{ type: "text" as const, text: `Failed to archive: ${archiveError.message}` }],
          isError: true,
        };
      }

      const [newEmbedding, newMetadata] = await Promise.all([
        getEmbedding(content),
        extractMetadata(content),
      ]);

      const { error: updateError } = await supabase
        .from("thoughts")
        .update({
          content,
          embedding: newEmbedding,
          metadata: { ...newMetadata, source: existing.metadata?.source || "mcp" },
          version: existing.version + 1,
          updated_at: new Date().toISOString(),
        })
        .eq("id", thought_id);

      if (updateError) {
        return {
          content: [{ type: "text" as const, text: `Failed to update: ${updateError.message}` }],
          isError: true,
        };
      }

      const meta = newMetadata as Record<string, unknown>;
      let confirmation = `Updated thought (v${existing.version} -> v${existing.version + 1})`;
      if (Array.isArray(meta.topics) && meta.topics.length)
        confirmation += ` - ${(meta.topics as string[]).join(", ")}`;
      if (Array.isArray(meta.people) && meta.people.length)
        confirmation += ` | People: ${(meta.people as string[]).join(", ")}`;

      return {
        content: [{ type: "text" as const, text: confirmation }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 6: Delete Thought
fullServer.registerTool(
  "delete_thought",
  {
    title: "Delete Thought",
    description:
      "Remove a thought from the active brain. Archived to thoughts_history. Requires the thought UUID.",
    inputSchema: {
      thought_id: z.string().uuid().describe("The UUID of the thought to delete"),
    },
  },
  async ({ thought_id }) => {
    try {
      const { data: existing, error: fetchError } = await supabase
        .from("thoughts")
        .select("id, content, embedding, metadata, version, created_at")
        .eq("id", thought_id)
        .single();

      // Same transient-vs-missing distinction as update_thought: only a genuine
      // PGRST116 (0 rows) is "not found"; any other error means the thought's
      // status is unknown and must not be reported as deleted.
      if (isTransientFetchError(fetchError)) {
        return {
          content: [{ type: "text" as const, text: `Lookup failed for ${thought_id} (transient error -- the thought may still exist, do NOT assume it was deleted): ${fetchError.message}` }],
          isError: true,
        };
      }
      if (!existing) {
        return {
          content: [{ type: "text" as const, text: `Thought not found: ${thought_id}. Verify you are passing the FULL UUID -- get_briefing, list_thoughts, and search_thoughts all print the complete ID.` }],
          isError: true,
        };
      }

      const { error: archiveError } = await supabase
        .from("thoughts_history")
        .insert({
          thought_id: existing.id,
          content: existing.content,
          embedding: existing.embedding,
          metadata: existing.metadata,
          version: existing.version,
          operation: "delete",
          original_created_at: existing.created_at,
        });

      if (archiveError) {
        return {
          content: [{ type: "text" as const, text: `Failed to archive: ${archiveError.message}` }],
          isError: true,
        };
      }

      const { error: deleteError } = await supabase
        .from("thoughts")
        .delete()
        .eq("id", thought_id);

      if (deleteError) {
        return {
          content: [{ type: "text" as const, text: `Failed to delete: ${deleteError.message}` }],
          isError: true,
        };
      }

      const preview = existing.content.length > 100
        ? existing.content.substring(0, 100) + "..."
        : existing.content;

      return {
        content: [{ type: "text" as const, text: `Deleted and archived: "${preview}"` }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 7: Ingest Source
fullServer.registerTool(
  "ingest_source",
  {
    title: "Ingest Source Content",
    description:
      "Ingest a chunk of content from a connected source into the sources table. Generates an embedding automatically. Used by automated connectors and for document-grade material (meeting notes, transcripts), not for capturing curated thoughts.",
    inputSchema: {
      content: z.string().describe("The text content of this chunk"),
      source_type: z.string().describe("Origin: gdrive, slack_history, notion, email, granola_meeting, session_log, manual"),
      source_ref: z.string().describe("Unique ID from the source system"),
      source_name: z.string().optional().describe("Human-readable name"),
      source_url: z.string().optional().describe("URL back to the original"),
      chunk_index: z.number().optional().default(0).describe("Position within the document (0-based)"),
      metadata_json: z.string().optional().default("{}").describe("Additional metadata as a JSON string"),
    },
  },
  async ({ content, source_type, source_ref, source_name, source_url, chunk_index, metadata_json }) => {
    try {
      const embedding = await getEmbedding(content);

      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(metadata_json || "{}");
      } catch {
        metadata = {};
      }

      const { error } = await supabase
        .from("sources")
        .upsert({
          content,
          embedding,
          source_type,
          source_ref,
          source_name: source_name || null,
          source_url: source_url || null,
          chunk_index,
          metadata: {
            ...metadata,
            source_type,
            source_name: source_name || null,
            source_url: source_url || null,
          },
          ingested_at: new Date().toISOString(),
        }, {
          onConflict: "source_ref,chunk_index",
        });

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Ingest error: ${error.message}` }],
          isError: true,
        };
      }

      return {
        content: [{
          type: "text" as const,
          text: `Ingested chunk ${chunk_index} from ${source_name || source_ref} (${source_type})`
        }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 8: Get Briefing -- one-call session startup
readTool(
  "get_briefing",
  {
    title: "Get Briefing",
    description:
      "Return the full session-startup briefing in ONE call: all [SYSTEM] instruction thoughts, then all [ACTIVE] project snapshots, plus the total thought count. Call this once at the start of a session instead of running separate [SYSTEM] and [ACTIVE] searches.",
    inputSchema: {},
  },
  async () => {
    try {
      const [{ data: sys, error: sysErr }, { data: act, error: actErr }, { count }] =
        await Promise.all([
          supabase
            .from("thoughts")
            .select("id, content, created_at")
            .like("content", "[SYSTEM]%")
            .order("created_at", { ascending: true }),
          supabase
            .from("thoughts")
            .select("id, content, created_at")
            .like("content", "[ACTIVE]%")
            .order("created_at", { ascending: false }),
          supabase.from("thoughts").select("*", { count: "exact", head: true }),
        ]);

      if (sysErr || actErr) {
        return {
          content: [{ type: "text" as const, text: `Briefing error: ${(sysErr || actErr)!.message}` }],
          isError: true,
        };
      }

      const fmt = (t: { id: string; content: string }) => `ID: ${t.id}\n${t.content}`;
      const sysBlock = (sys && sys.length)
        ? sys.map(fmt).join("\n\n")
        : "(none)";
      const actBlock = (act && act.length)
        ? act.map(fmt).join("\n\n")
        : "(none)";

      const text =
        `OPEN BRAIN BRIEFING\n` +
        `Total thoughts: ${count ?? "?"} | [SYSTEM]: ${sys?.length ?? 0} | [ACTIVE]: ${act?.length ?? 0}\n\n` +
        `===== [SYSTEM] — how to use the brain and how to work with its owner =====\n\n${sysBlock}\n\n` +
        `===== [ACTIVE] — current project snapshots =====\n\n${actBlock}`;

      return { content: [{ type: "text" as const, text }] };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 9: Get Thoughts -- load thoughts by exact ID, full content.
// Search cannot be relied on to surface a named thought (higher-ranked
// [SYSTEM]/[IDENTITY] hits crowd it out), so [SYSTEM] rules that say "load
// these IDs" need a direct lookup. Read-only: no embeddings, no writes.
readTool(
  "get_thoughts",
  {
    title: "Get Thoughts",
    description:
      "Load one or more thoughts by exact ID, with full content. Use when a [SYSTEM] instruction or another thought names specific thought IDs to load. Accepts up to 20 IDs in one call.",
    inputSchema: {
      ids: z
        .array(
          z.string().uuid(
            "Each ID must be a full thought UUID (36 characters, like 123e4567-e89b-42d3-a456-426614174000).",
          ),
        )
        .min(1, "Pass at least one thought ID.")
        .max(20, "get_thoughts accepts at most 20 IDs per call. Split the list across several calls.")
        .describe("Full thought UUIDs to load, 1 to 20"),
    },
  },
  async ({ ids }: { ids: string[] }) => {
    try {
      // Postgres returns lowercase UUIDs; normalize so lookups match.
      const wanted = ids.map((id) => id.toLowerCase());
      const unique = [...new Set(wanted)];

      const { data, error } = await supabase
        .from("thoughts")
        .select("id, content, metadata, created_at, updated_at")
        .in("id", unique);

      // Same rule as update/delete: a failed lookup is not a "not found".
      if (error) {
        return {
          content: [{ type: "text" as const, text: `Lookup failed (transient error -- these thoughts may still exist, do NOT assume they were deleted): ${error.message}` }],
          isError: true,
        };
      }

      type Row = { id: string; content: string; metadata: Record<string, unknown>; created_at: string; updated_at: string | null };
      const found = new Map<string, Row>((data || []).map((t: Row) => [t.id, t]));
      const missing = unique.filter((id) => !found.has(id));

      // For misses, check the archive so the caller can tell "deleted" from "wrong ID".
      const history = new Map<string, { operation: string; archived_at: string }>();
      let historyError: string | null = null;
      if (missing.length) {
        const { data: hist, error: histErr } = await supabase
          .from("thoughts_history")
          .select("thought_id, operation, archived_at")
          .in("thought_id", missing)
          .order("archived_at", { ascending: false });
        if (histErr) historyError = histErr.message;
        // Newest archive row first, so the first one seen per ID is the latest.
        for (const h of hist || []) if (!history.has(h.thought_id)) history.set(h.thought_id, h);
      }

      const blocks = wanted.map((id, i) => {
        const header = `--- ${i + 1} of ${wanted.length} ---`;
        const t = found.get(id);
        if (!t) {
          let why: string;
          if (historyError) {
            why = `Archive check failed, so deletion status is unknown: ${historyError}`;
          } else if (history.has(id)) {
            const h = history.get(id)!;
            why = h.operation === "delete"
              ? `It was deleted on ${new Date(h.archived_at).toLocaleDateString()} (archived in thoughts_history).`
              : `It appears in thoughts_history (last archived as "${h.operation}" on ${new Date(h.archived_at).toLocaleDateString()}) but is not in the active brain.`;
          } else {
            why = "It is not in thoughts_history either, so it never existed in this brain. Check the ID.";
          }
          return `${header}\nID: ${id}\nNOT FOUND. ${why}`;
        }

        const m = t.metadata || {};
        const parts = [
          header,
          `ID: ${t.id}`,
          `Captured: ${new Date(t.created_at).toLocaleDateString()}`,
          `Updated: ${t.updated_at ? new Date(t.updated_at).toLocaleDateString() : "never"}`,
          `Type: ${m.type || "unknown"}`,
        ];
        if (Array.isArray(m.topics) && m.topics.length)
          parts.push(`Topics: ${(m.topics as string[]).join(", ")}`);
        parts.push(`\n${t.content}`);
        return parts.join("\n");
      });

      const loaded = wanted.filter((id) => found.has(id)).length;
      return {
        content: [
          {
            type: "text" as const,
            text: `Loaded ${loaded} of ${wanted.length} requested thought(s).\n\n${blocks.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// --- Hono App with Auth Check ---

const app = new Hono();

// Headers required by any browser-context or connector-backend client.
// mcp-session-id must be exposed or such a client cannot read it (harmless
// while the transport runs stateless, required if sessions are ever enabled).
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "content-type, x-brain-key, mcp-session-id, mcp-protocol-version, accept, authorization",
  "Access-Control-Expose-Headers": "mcp-session-id",
  "Access-Control-Max-Age": "86400",
};

// Pre-auth middleware. Both branches below MUST run before the access-key
// check -- that is the whole point of them.
app.use("*", async (c, next) => {
  // 1. CORS preflight. A browser never sends custom headers (x-brain-key) on an
  //    OPTIONS preflight, so gating preflight behind the key makes every
  //    browser-context client fail before it issues its first real request.
  if (c.req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // 2. OAuth discovery probes must answer 404, NOT 401.
  //    A 401 here tells a connector backend "OAuth is required" without telling
  //    it where, so it tries to register an OAuth client, fails, and surfaces
  //    a "couldn't register with the sign-in service" error.
  //    404 correctly means "no OAuth on this server, use the static key."
  //    Supabase passes the full /functions/v1/<name>/... path through to Hono,
  //    so match on the substring rather than a route pattern.
  if (c.req.path.includes("/.well-known/")) {
    return c.json({ error: "not_found" }, 404, CORS_HEADERS);
  }

  await next();

  // Attach CORS to whatever the handler produced, streaming responses included.
  for (const [k, v] of Object.entries(CORS_HEADERS)) c.res.headers.set(k, v);
});

// Constant-time key comparison. Both sides are hashed first so the
// compare loop always runs over 32 bytes regardless of input length.
async function keyMatches(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

type Role = "full" | "read";

// Access key (full): x-brain-key header or ?key= in the address.
// Read-only key: x-brain-key, ?key=, or Authorization: Bearer <key>. The Bearer
// form exists so a client can keep the key out of the URL; it never grants "full".
async function resolveRole(c: { req: { header: (n: string) => string | undefined; url: string } }): Promise<Role | null> {
  const provided = c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key") || "";
  if (await keyMatches(provided, MCP_ACCESS_KEY)) return "full";
  const readKey = readOnlyKey();
  if (await keyMatches(provided, readKey)) return "read";
  const auth = c.req.header("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (await keyMatches(bearer, readKey)) return "read";
  return null;
}

// JSON-RPC tools/call messages in a POST body (single message or batch).
// deno-lint-ignore no-explicit-any
function toolCalls(body: any): { id: unknown; name: string }[] {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs
    .filter((m) => m && typeof m === "object" && m.method === "tools/call")
    .map((m) => ({ id: m.id ?? null, name: String(m.params?.name ?? "") }));
}

app.all("*", async (c) => {
  const role = await resolveRole(c);
  if (!role) {
    return c.json({ error: "Invalid or missing access key" }, 401);
  }

  if (c.req.method === "POST") {
    // Read a clone so the transport still gets the untouched body.
    // deno-lint-ignore no-explicit-any
    let body: any = null;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      body = null; // not JSON; the transport will reject it
    }
    const calls = toolCalls(body);

    // Audit line: role and tool name only. Never the key, headers or URL.
    for (const call of calls) {
      console.log(JSON.stringify({ event: "tool_call", role, tool: call.name }));
    }

    // Call-time gate, independent of tool listing.
    if (role === "read") {
      const blocked = calls.find((call) => !READ_TOOLS.has(call.name));
      if (blocked) {
        console.log(JSON.stringify({ event: "tool_call_refused", role, tool: blocked.name }));
        return c.json({
          jsonrpc: "2.0",
          id: blocked.id,
          error: {
            code: -32001,
            message: `This key is read-only. "${blocked.name}" is not available. Read tools: ${[...READ_TOOLS].join(", ")}.`,
          },
        }, 200);
      }
    }
  }

  const transport = new StreamableHTTPTransport();
  await (role === "full" ? fullServer : readServer).connect(transport);
  return transport.handleRequest(c);
});

Deno.serve(app.fetch);
