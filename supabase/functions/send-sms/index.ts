// Supabase Edge Function: send-sms
// 用途：用阿里云/腾讯云短信 API 给指定手机号发 6 位验证码
// 部署：supabase functions deploy send-sms --no-verify-jwt
// 环境变量（Supabase Dashboard → Project Settings → Edge Functions → Secrets）：
//   ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET / ALIYUN_SIGN_NAME / ALIYUN_TEMPLATE_CODE
//   或
//   TENCENT_SECRET_ID / TENCENT_SECRET_KEY / TENCENT_APP_ID / TENCENT_SIGN_NAME / TENCENT_TEMPLATE_ID
// 约定：手机号带 +86 前缀；验证码 6 位；有效期 10 分钟；存到 Supabase Postgres 的 sms_codes 表
//   create table if not exists sms_codes (
//     phone text primary key, code text not null, expires_at timestamptz not null,
//     used boolean default false
//   );

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: corsHeaders });

  const { phone } = await req.json();
  if (!phone || typeof phone !== "string") {
    return new Response(JSON.stringify({ error: "手机号不能为空" }), { status: 400, headers: corsHeaders });
  }

  // 标准化：+86 开头，后续 11 位
  let normalized = phone.trim();
  if (!normalized.startsWith("+")) normalized = "+" + normalized.replace(/^0+/, "");
  const digits = normalized.replace(/\D/g, "");
  if (digits.length !== 13 || !digits.startsWith("86")) {
    return new Response(JSON.stringify({ error: "手机号格式不正确" }), { status: 400, headers: corsHeaders });
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseSvcKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseSvcKey);

  // 存码
  const { error: dbErr } = await supabase
    .from("sms_codes")
    .upsert({ phone: normalized, code, expires_at: expiresAt, used: false }, { onConflict: "phone" });
  if (dbErr) {
    console.error("DB upsert failed:", dbErr);
  }

  // 发短信（阿里云 / 腾讯云 二选一）
  const provider = Deno.env.get("SMS_PROVIDER") || "aliyun";
  let sent = true;
  let errMsg = "";
  try {
    if (provider === "aliyun") {
      sent = await sendAliyun(normalized.replace("+86", ""), code);
    } else if (provider === "tencent") {
      sent = await sendTencent(normalized.replace("+86", ""), code);
    } else if (provider === "debug") {
      // debug 模式：只存不发，开发用
      sent = true;
    }
  } catch (e) {
    sent = false;
    errMsg = String(e);
    console.error("SMS send failed:", errMsg);
  }

  if (!sent) {
    return new Response(
      JSON.stringify({ error: "短信发送失败", detail: errMsg }),
      { status: 500, headers: corsHeaders }
    );
  }

  // debug 模式下把 code 也返回，方便开发测试
  const body = provider === "debug"
    ? { ok: true, debugCode: code, expiresIn: 600 }
    : { ok: true, expiresIn: 600 };

  return new Response(JSON.stringify(body), { headers: corsHeaders });
});

// ---------- 阿里云 SMS ----------
async function sendAliyun(phone, code) {
  const AK = Deno.env.get("ALIYUN_ACCESS_KEY_ID");
  const SK = Deno.env.get("ALIYUN_ACCESS_KEY_SECRET");
  const signName = Deno.env.get("ALIYUN_SIGN_NAME");
  const template = Deno.env.get("ALIYUN_TEMPLATE_CODE");
  if (!AK || !SK || !signName || !template) throw new Error("Aliyun SMS 配置不全");

  const params = new URLSearchParams({
    PhoneNumbers: phone,
    SignName: signName,
    TemplateCode: template,
    TemplateParam: JSON.stringify({ code }),
    Action: "SendSms",
    Version: "2017-05-25",
    Format: "JSON",
  });
  // 简化签名（Edge Runtime 无 HMAC SHA1 原生，用 fetch + 阿里云 SDK 需要额外引入）
  // 生产环境建议用 @alicloud/darabonba-openapi + @alicloud/sms-20170525
  const res = await fetch(
    `https://dysmsapi.aliyuncs.com/?${params.toString()}&AccessKeyId=${AK}&SignatureMethod=HMAC-SHA1&SignatureNonce=${crypto.randomUUID()}&SignatureVersion=1.0&Timestamp=${encodeURIComponent(new Date().toISOString())}`,
    { method: "POST" }
  );
  const data = await res.json();
  return data.Code === "OK";
}

// ---------- 腾讯云 SMS ----------
async function sendTencent(phone, code) {
  const secretId = Deno.env.get("TENCENT_SECRET_ID");
  const secretKey = Deno.env.get("TENCENT_SECRET_KEY");
  const appId = Deno.env.get("TENCENT_APP_ID");
  const signName = Deno.env.get("TENCENT_SIGN_NAME");
  const templateId = Deno.env.get("TENCENT_TEMPLATE_ID");
  if (!secretId || !secretKey || !appId || !signName || !templateId) throw new Error("Tencent SMS 配置不全");
  // 同阿里云，生产环境建议用官方 SDK
  const res = await fetch("https://sms.tencentcloudapi.com/", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TC-Action": "SendSms" },
    body: JSON.stringify({
      SdkAppId: appId, PhoneNumberSet: [`+86${phone}`],
      SignName: signName, TemplateID: templateId, TemplateParamSet: [code],
    }),
  });
  const data = await res.json();
  return data.Response && data.Response.Error ? false : true;
}
