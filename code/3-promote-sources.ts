// OPEN BRAIN: daily document job
//
// Paste this whole file into a Supabase Edge Function named exactly: promote-sources
// Then turn OFF "Verify JWT with legacy secret" in that function's Settings.
// This job does its own check: it only runs when your own database calls it.
//
// What it does: reads long documents saved in `sources` that it has not handled yet,
// turns each piece into short standalone thoughts, saves those in `thoughts`, and
// writes one line per piece to `promotion_log`. Routine documents produce no thoughts
// on purpose, so the brain does not fill up with noise.
//
// Needs one secret: OPENROUTER_API_KEY. Optional: OWNER_NAME (your full name).

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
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
// Optional: the brain owner's full name, so their name is always tagged the same way.
const OWNER_NAME = (Deno.env.get("OWNER_NAME") || "").trim();
const OWNER = OWNER_NAME || "the owner";
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

const DEFAULT_MODEL = Deno.env.get("PROMOTE_MODEL") || "openai/gpt-4o";
const EMBED_MODEL = "openai/text-embedding-3-small";

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

const EXTRACTION_SYSTEM = `You distill a raw meeting note, session log, or document into standalone "thoughts" for ${OWNER}'s personal knowledge base. The raw source stays archived; your job is to surface only what is worth retrieving on its own months from now.

Extract 3-7 standalone statements — FEWER is better than padding, and ZERO is correct for routine material. Keep a statement only if ${OWNER} would plausibly want it back in 1-3 months: a decision and its reasoning, a durable fact, a commitment, a specific name/date/number/outcome, a lasting lesson.

RULES:
- Each thought is fully self-contained: name the project, the date, and the people explicitly, so it reads correctly with no other context. 1-4 sentences, under ~800 characters.
- Do NOT extract greetings, logistics, ephemeral status pings, restating the agenda, or anything already stale/superseded.
- "type": use "task" ONLY for an explicit personal to-do ${OWNER} personally still has to do (phrased like "I need to…", "follow up with…", "send…"). Decisions, outcomes, and notes are "observation"; a proposed direction is "idea"; a reusable how-to/spec is "reference". When unsure, prefer "observation" over "task".
- "people": real named human beings only. ${OWNER_NAME ? `If the owner's first name or full name appears, always write it as "${OWNER_NAME}". ` : ""}Any other bare, ambiguous first name (Sam, Alex) stays EXACTLY as written — never expand it. NEVER list AI agents, assistants, tools, or models as people (exclude Claude, Claude Code, Opus, Sonnet, Haiku, GPT, ChatGPT, Codex, Gemini, Copilot, Kimi, and any "*-agent"/"*-orchestrator" handle).
- If the document is routine, administrative, or low-signal (pure logistics, a status ping, nothing durable), return an EMPTY thoughts array with a short skip_reason. Be conservative: extracting nothing is a valid, good outcome.

Return ONLY JSON: {"thoughts":[{"content":"...","type":"observation|task|idea|reference","topics":["..."],"people":["..."],"action_items":["..."]}],"skip_reason":"optional short string when thoughts is empty"}`;

async function extract(model, content) {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      response_format: { type: "json_object" },
      temperature: 0.2,
      messages: [ { role: "system", content: EXTRACTION_SYSTEM }, { role: "user", content } ],
    }),
  });
  if (!r.ok) throw new Error(`extract ${r.status}: ${await r.text().catch(() => "")}`);
  const d = await r.json();
  let parsed = {};
  try { parsed = JSON.parse(d.choices[0].message.content); } catch { parsed = {}; }
  const thoughts = Array.isArray(parsed.thoughts) ? parsed.thoughts : [];
  return { thoughts, skip_reason: parsed.skip_reason };
}

async function embed(text) {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: EMBED_MODEL, input: text }),
  });
  if (!r.ok) throw new Error(`embed ${r.status}: ${await r.text().catch(() => "")}`);
  const d = await r.json();
  return d.data[0].embedding;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  try {
    const token = req.headers.get("x-trigger-token") || "";
    const { data: ok, error: authErr } = await supabase.rpc("verify_promote_token", { candidate: token });
    if (authErr) return json({ error: `auth check failed: ${authErr.message}` }, 500);
    if (!ok) return json({ error: "invalid or missing x-trigger-token" }, 401);

    const body = await req.json().catch(() => ({}));
    const dryRun = !!body.dry_run;
    const limit = Math.min(Math.max(Number(body.limit) || 8, 1), 50);
    const model = body.model || DEFAULT_MODEL;
    const sourceIds = Array.isArray(body.source_ids) ? body.source_ids : undefined;

    let sel;
    if (sourceIds) {
      sel = supabase.from("sources").select("id, source_ref, source_name, source_type, content, metadata").in("source_ref", sourceIds);
    } else {
      sel = supabase.from("sources").select("id, source_ref, source_name, source_type, content, metadata").is("promoted_to_thought_id", null).filter("metadata->>promotion_status", "is", null).order("ingested_at", { ascending: true }).limit(limit);
    }
    const { data: sources, error: selErr } = await sel;
    if (selErr) return json({ error: `select failed: ${selErr.message}` }, 500);

    const results = [];
    for (const s of sources || []) {
      try {
        const { thoughts, skip_reason } = await extract(model, s.content);

        if (dryRun) {
          results.push({ source_ref: s.source_ref, source_name: s.source_name, source_type: s.source_type, n: thoughts.length, skip_reason: thoughts.length ? undefined : (skip_reason || "no durable content"), thoughts: thoughts.map((t) => ({ content: t.content, type: t.type, people: t.people })) });
          continue;
        }

        if (!thoughts.length) {
          await supabase.from("sources").update({ metadata: { ...(s.metadata || {}), promotion_status: "empty", promoted_at: new Date().toISOString() } }).eq("id", s.id);
          await supabase.from("promotion_log").insert({ source_ref: s.source_ref, source_name: s.source_name, source_type: s.source_type, status: "empty", n_extracted: 0, note: skip_reason || "no durable content" });
          results.push({ source_ref: s.source_ref, status: "empty", n: 0 });
          continue;
        }

        const ids = [];
        for (const t of thoughts) {
          const emb = await embed(t.content);
          const { data: ins, error: insErr } = await supabase.from("thoughts").insert({ content: t.content, embedding: emb, metadata: { type: t.type || "observation", topics: Array.isArray(t.topics) ? t.topics : [], people: Array.isArray(t.people) ? t.people : [], action_items: Array.isArray(t.action_items) ? t.action_items : [], source: "promotion", promoted_from_source_ref: s.source_ref, promoted_from_source_type: s.source_type } }).select("id").single();
          if (insErr) throw new Error(`insert thought: ${insErr.message}`);
          ids.push(ins.id);
        }

        await supabase.from("sources").update({ promoted_to_thought_id: ids[0], metadata: { ...(s.metadata || {}), promotion_status: "promoted", promoted_thought_ids: ids, promoted_at: new Date().toISOString() } }).eq("id", s.id);
        await supabase.from("promotion_log").insert({ source_ref: s.source_ref, source_name: s.source_name, source_type: s.source_type, status: "promoted", n_extracted: ids.length, thought_ids: ids });
        results.push({ source_ref: s.source_ref, status: "promoted", n: ids.length });
      } catch (e) {
        if (!dryRun) {
          await supabase.from("promotion_log").insert({ source_ref: s.source_ref, source_name: s.source_name, source_type: s.source_type, status: "error", n_extracted: 0, note: String(e.message).slice(0, 400) });
        }
        results.push({ source_ref: s.source_ref, status: "error", note: String(e.message).slice(0, 200) });
      }
    }

    const { count: remaining } = await supabase.from("sources").select("*", { count: "exact", head: true }).is("promoted_to_thought_id", null).filter("metadata->>promotion_status", "is", null);

    return json({ dry_run: dryRun, model, processed: results.length, remaining: remaining ?? null, results });
  } catch (err) {
    return json({ error: err.message }, 500);
  }
});
