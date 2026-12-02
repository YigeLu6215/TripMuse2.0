-- TripMuse 后端所需表结构（Supabase SQL Editor 里依次执行）
-- =============================================================

-- 1) 短信验证码表（send-sms Edge Function 写入，verify-otp 读取）
create table if not exists sms_codes (
  phone       text primary key,
  code        text not null,
  expires_at  timestamptz not null,
  used        boolean default false
);

-- 2) 短链接表（share-link Edge Function 读写，过期后可清理）
create table if not exists share_links (
  code        text primary key,
  payload     text not null,
  mode        text not null check (mode in ('read','edit')),
  created_at  timestamptz default now(),
  expires_at  timestamptz default now() + interval '30 days'
);

-- 可选：过期短链接清理（每天跑一次即可，Edge Function 里也可以直接过滤）
create or replace function purge_expired_shares() returns trigger as $$
begin
  delete from share_links where expires_at < now();
  return null;
end;
$$ language plpgsql;
