-- pg_net was created in `public`; Supabase advises against extensions there.
-- Its own objects live in the `net` schema either way, and nothing has used
-- it yet. It can't be moved, only recreated.
drop extension if exists pg_net;
create extension pg_net with schema extensions;
