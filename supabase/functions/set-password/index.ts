// Supabase Edge Function: set-password
// 已登录用户给自己设置 / 修改密码（Authorization Bearer access_token）
// 部署：supabase functions deploy set-password

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors() });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: cors() });

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return new Response(JSON.stringify({ error: "未登录" }), { status: 401, headers: cors() });

  const { password } = await req.json();
  if (!password || password.length < 6) {
    return new Response(JSON.stringify({ error: "密码至少 6 位" }), { status: 400, headers: cors() });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader,
      apikey: Deno.env.get("SUPABASE_ANON_KEY")!,
    },
    body: JSON.stringify({ password }),
  });
  const data = await res.json();
  if (!res.ok) {
    return new Response(JSON.stringify({ error: data.msg || data.message || "设置失败" }), {
      status: 400, headers: cors(),
    });
  }
  return new Response(JSON.stringify({ ok: true }), { headers: cors() });
});

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}
