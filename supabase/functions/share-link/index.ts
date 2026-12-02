// Supabase Edge Function: share-link
// 短链接生成 / 查询，支持两种模式：
//   POST /share-link   body: { payload: "base64url", mode: "read"|"edit" } → { code: "abc123", url: "#/s/abc123" }
//   GET  /share-link?code=abc123 → { payload, mode }
// 部署：supabase functions deploy share-link --no-verify-jwt
// 数据库：create table if not exists share_links (
//   code text primary key, payload text not null, mode text not null,
//   created_at timestamptz default now(), expires_at timestamptz default now() + interval '30 days'
// );

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseKey);

  const url = new URL(req.url);

  if (req.method === "GET") {
    const code = url.searchParams.get("code");
    if (!code) return new Response(JSON.stringify({ error: "code 必填" }), { status: 400, headers: corsHeaders });
    const { data, error } = await supabase.from("share_links").select("*").eq("code", code).maybeSingle();
    if (error || !data) return new Response(JSON.stringify({ error: "短码不存在" }), { status: 404, headers: corsHeaders });
    if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) {
      return new Response(JSON.stringify({ error: "短链接已过期" }), { status: 410, headers: corsHeaders });
    }
    return new Response(JSON.stringify({ payload: data.payload, mode: data.mode }), { headers: corsHeaders });
  }

  if (req.method === "POST") {
    const { payload, mode } = await req.json();
    if (!payload || typeof payload !== "string") {
      return new Response(JSON.stringify({ error: "payload 必填" }), { status: 400, headers: corsHeaders });
    }
    const code = generateCode(6);
    const { error } = await supabase.from("share_links").insert({
      code, payload, mode: mode === "edit" ? "edit" : "read",
    });
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500, headers: corsHeaders });
    return new Response(JSON.stringify({ code, url: `#/s/${code}` }), { headers: corsHeaders });
  }

  return new Response("method not allowed", { status: 405, headers: corsHeaders });
});

function generateCode(len) {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 去掉 I/O/0/1
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}
