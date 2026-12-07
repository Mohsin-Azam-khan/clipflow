-- Clipflow schema. All tables are private: row level security is on with no policies,
-- so only the edge function (service role / database role) can read or write them.

create table if not exists settings (key text primary key, value text not null);

create table if not exists campaigns (
  id serial primary key,
  name text unique not null,
  brief text not null default '',
  hashtags text not null default '',
  platforms text not null default 'tiktok,instagram,youtube',
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists sources (
  id serial primary key,
  campaign_id int not null references campaigns(id),
  url text not null,
  -- pending -> (needs_picks -> picked ->) done | failed
  status text not null default 'pending',
  error text not null default '',
  title text not null default '',
  words jsonb,
  picks jsonb,
  claimed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists clips (
  id serial primary key,
  source_id int not null references sources(id),
  campaign_id int not null references campaigns(id),
  start_s real, end_s real,
  hook text not null default '', caption text not null default '',
  reason text not null default '', score real not null default 0,
  file text not null, cover text not null default '',
  -- review, approved, rejected, posted, failed
  status text not null default 'review',
  created_at timestamptz not null default now(),
  decided_at timestamptz, posted_at timestamptz, purged boolean not null default false
);

create table if not exists posts (
  id serial primary key,
  clip_id int not null references clips(id),
  service text not null, channel_id text not null default '',
  buffer_post_id text not null default '', status text not null, error text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists slots_used (day text not null, slot text not null, primary key (day, slot));

alter table settings enable row level security;
alter table campaigns enable row level security;
alter table sources enable row level security;
alter table clips enable row level security;
alter table posts enable row level security;
alter table slots_used enable row level security;

insert into settings (key, value) values
  ('installed_at', extract(epoch from now())::text),
  ('mode', 'trial'),            -- trial, review, auto, paused
  ('trial_days', '7'),
  ('channels', '{}'),
  ('slots', '09:00,13:00,19:00'),
  ('slot_timezone', 'America/New_York')
on conflict (key) do nothing;
