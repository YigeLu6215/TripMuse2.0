// Supabase Edge Function: verify-otp
// 校验手机号 + 6 位验证码，通过后用 Supabase Admin API 创建 / 登录用户
// 部署：supabase functions deploy verify-otp --no-verify-jwt
// 数据库表 sms_codes 见 send-sms

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: corsHeaders });

  const { phone, code } = await req.json();
  if (!phone || !code) {
    return new Response(JSON.stringify({ error: "参数不全" }), { status: 400, headers: corsHeaders });
  }

  let normalized = phone.trim();
  if (!normalized.startsWith("+")) normalized = "+" + normalized.replace(/^0+/, "");

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseSvcKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseSvcKey);

  // 查验证码
  const { data: row, error: qErr } = await supabase
    .from("sms_codes")
    .select("*")
    .eq("phone", normalized)
    .single();

  if (qErr || !row) {
    return new Response(JSON.stringify({ error: "验证码不存在" }), { status: 400, headers: corsHeaders });
  }
  if (row.used) {
    return new Response(JSON.stringify({ error: "验证码已使用" }), { status: 400, headers: corsHeaders });
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    return new Response(JSON.stringify({ error: "验证码已过期" }), { status: 400, headers: corsHeaders });
  }
  if (row.code !== String(code)) {
    return new Response(JSON.stringify({ error: "验证码错误" }), { status: 400, headers: corsHeaders });
  }

  // 标记已用
  await supabase.from("sms_codes").update({ used: true }).eq("phone", normalized);

  // 用 Admin API 查 / 创建用户，然后生成 session
  const adminUrl = `${supabaseUrl}/auth/v1/admin/users?phone=${encodeURIComponent(normalized)}`;
  let userId = null;
  try {
    const r = await fetch(adminUrl, {
      headers: { apikey: supabaseSvcKey, Authorization: `Bearer ${supabaseSvcKey}` },
    });
    if (r.ok) {
      const d = await r.json();
      if (d.users && d.users.length > 0) userId = d.users[0].id;
    }
  } catch {}

  if (!userId) {
    const r = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: supabaseSvcKey,
        Authorization: `Bearer ${supabaseSvcKey}`,
      },
      body: JSON.stringify({ phone: normalized, email: null, password: randomPassword() }),
    });
    if (!r.ok) {
      return new Response(JSON.stringify({ error: "创建用户失败" }), { status: 500, headers: corsHeaders });
    }
    const d = await r.json();
    userId = d.user?.id;
  }

  // 生成 session（用 sign-in-with-password API 配合 admin 绕过密码）
  const signIn = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_ANON_KEY")! },
    body: JSON.stringify({ phone: normalized, password: row.password || randomPassword() }),
  });
  if (!signIn.ok) {
    // 尝试用 refresh_token 流程的替代方案：直接返回 userId，前端走 Supabase Auth signInWithPassword
    // 这里返回 userId + 前端提示用户直接用手机号+密码登录（如果有设置过密码）或继续用 OTP
    return new Response(
      JSON.stringify({ ok: true, userId: userId, phone: normalized, needSetPassword: true }),
      { headers: corsHeaders }
    );
  }
  const session = await signIn.json();
  return new Response(
    JSON.stringify({ ok: true, userId: userId, phone: normalized, session }),
    { headers: corsHeaders }
  );
});

function randomPassword() {
  return "Tmp_" + Math.random().toString(36).slice(-12);
}
