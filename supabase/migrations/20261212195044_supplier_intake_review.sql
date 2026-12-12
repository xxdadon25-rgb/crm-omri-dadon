create table public.supplier_intake_review (
 path text primary key check (path ~ '^bulk-intake-v1/[0-9a-f]{64}--[A-Za-z0-9_-]+$'),
 state text not null check (state in ('verified','possible_duplicate','confirmed_duplicate','existing_document','read_error')),
 hash_verified boolean not null default false,
 image_dhash text check (image_dhash is null or image_dhash ~ '^[0-9a-f]{64}$'),
 image_ahash text check (image_ahash is null or image_ahash ~ '^[0-9a-f]{64}$'),
 width integer, height integer,
 keep_path text,
 note text,
 scanned_at timestamptz not null default now()
);
alter table public.supplier_intake_review enable row level security;
revoke all on public.supplier_intake_review from public, anon, authenticated;
grant select, insert, update on public.supplier_intake_review to authenticated;
create policy "Staff read intake reviews" on public.supplier_intake_review for select to authenticated using (exists (select 1 from public.staff_members where auth_user_id = auth.uid()));
create policy "Staff insert intake reviews" on public.supplier_intake_review for insert to authenticated with check (exists (select 1 from public.staff_members where auth_user_id = auth.uid()));
create policy "Staff update intake reviews" on public.supplier_intake_review for update to authenticated using (exists (select 1 from public.staff_members where auth_user_id = auth.uid())) with check (exists (select 1 from public.staff_members where auth_user_id = auth.uid()));
