-- ============================================================
-- ROMANEIO HBJ: segurança, histórico, pendência e programado x realizado
--
-- ANTES: crie o usuário administrador em Authentication > Users > Add user.
-- Depois cole tudo isto no SQL Editor e clique em RUN.
-- Se algo der errado, nada é alterado. Pode rodar de novo sem problema.
-- ============================================================
begin;

-- ---------- 1) Quem é administrador ----------
create table if not exists public.administradores (
  user_id uuid primary key references auth.users(id) on delete cascade,
  criado_em timestamptz not null default now()
);
alter table public.administradores enable row level security; -- ninguém lê nem altera pelo site

-- O primeiro usuário criado vira administrador.
do $$
declare n int;
begin
  if not exists (select 1 from public.administradores) then
    select count(*) into n from auth.users;
    if n = 0 then
      raise exception 'Nenhum usuário encontrado. Crie primeiro o administrador em Authentication > Users > Add user e rode de novo.';
    elsif n > 1 then
      raise exception 'Há % usuários. Deixe só o do administrador em Authentication > Users e rode de novo.', n;
    end if;
    insert into public.administradores (user_id) select id from auth.users;
  end if;
end $$;

create or replace function public.eh_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.administradores a where a.user_id = auth.uid());
$$;

-- ---------- 2) Colunas novas ----------
alter table public.viagens add column if not exists pendencia_motivo text;
alter table public.viagens add column if not exists programacao_id uuid;
alter table public.viagens add column if not exists atualizado_em timestamptz not null default now();
create index if not exists idx_viagens_atualizado on public.viagens(atualizado_em);

-- ---------- 3) Histórico: gravado pelo próprio banco ----------
create table if not exists public.historico (
  id bigint generated always as identity primary key,
  viagem_id uuid not null,
  romaneio text,
  acao text not null,
  mudancas jsonb,
  quem text,
  quando timestamptz not null default now()
);
create index if not exists idx_historico_viagem on public.historico(viagem_id);
alter table public.historico enable row level security;
grant select on public.historico to authenticated;

create or replace function public.diferencas(antes jsonb, depois jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_object_agg(d.key, jsonb_build_array(antes -> d.key, d.value))
  from jsonb_each(depois) d
  where antes -> d.key is distinct from d.value and d.key not in ('atualizado_em','programacao_id');
$$;

create or replace function public.viagem_antes() returns trigger
language plpgsql set search_path = '' as $$
begin new.atualizado_em := now(); return new; end $$;

create or replace function public.viagem_historico() returns trigger
language plpgsql security definer set search_path = '' as $$
declare m jsonb;
begin
  if tg_op = 'DELETE' then
    insert into public.historico(viagem_id, romaneio, acao, mudancas, quem)
    values (old.id, old.n_controle, 'excluida', to_jsonb(old), auth.jwt() ->> 'email');
    return old;
  end if;
  m := public.diferencas(to_jsonb(old), to_jsonb(new));
  if m is not null then
    insert into public.historico(viagem_id, romaneio, acao, mudancas, quem)
    values (new.id, new.n_controle, 'alterada', m, auth.jwt() ->> 'email');
  end if;
  return new;
end $$;

create or replace function public.carga_historico() returns trigger
language plpgsql security definer set search_path = '' as $$
declare m jsonb;
begin
  if tg_op = 'UPDATE' and new.ordem > 1 then -- a carga 1 já aparece no histórico da viagem
    m := public.diferencas(to_jsonb(old), to_jsonb(new));
    if m is not null then
      insert into public.historico(viagem_id, romaneio, acao, mudancas, quem)
      values (new.viagem_id, new.romaneio, 'carreta ' || new.ordem, m, auth.jwt() ->> 'email');
    end if;
  end if;
  update public.viagens set atualizado_em = now() where id = new.viagem_id; -- avisa o painel
  return new;
end $$;

drop trigger if exists viagem_antes on public.viagens;
create trigger viagem_antes before update on public.viagens for each row execute function public.viagem_antes();
drop trigger if exists viagem_historico on public.viagens;
create trigger viagem_historico after update or delete on public.viagens for each row execute function public.viagem_historico();
drop trigger if exists carga_historico on public.cargas;
create trigger carga_historico after insert or update on public.cargas for each row execute function public.carga_historico();

-- ---------- 4) Correção pelo painel: viagem e cargas juntas, ou nada ----------
create or replace function public.corrigir_viagem(p_id uuid, p_viagem jsonb, p_cargas jsonb) returns void
language plpgsql set search_path = '' as $$
declare v public.viagens; c jsonb; r public.cargas;
begin
  if not public.eh_admin() then raise exception 'Somente o administrador pode corrigir.'; end if;
  v := jsonb_populate_record(null::public.viagens, p_viagem);
  update public.viagens set
    n_controle=v.n_controle, nf=v.nf, origem=v.origem, destino=v.destino, produto=v.produto, peso=v.peso, unidade=v.unidade,
    data_carregamento=v.data_carregamento, data_entrega=v.data_entrega, motorista=v.motorista, placa=v.placa,
    carreta1=v.carreta1, dolly=v.dolly, carreta2=v.carreta2, km_inicial=v.km_inicial, km_final=v.km_final,
    km_rodado=v.km_final - v.km_inicial, recebimento=v.recebimento, observacoes=v.observacoes
  where id = p_id;
  if not found then raise exception 'Viagem não encontrada.'; end if;
  for c in select * from jsonb_array_elements(p_cargas) loop
    r := jsonb_populate_record(null::public.cargas, c);
    update public.cargas set romaneio=r.romaneio, nf=r.nf, peso=r.peso, unidade=r.unidade, produto=r.produto, origem=r.origem, destino=r.destino
    where id = r.id and viagem_id = p_id;
    if not found then raise exception 'Carga não encontrada.'; end if;
  end loop;
end $$;

-- ---------- 5) Permissões: apaga as de teste e cria as definitivas ----------
do $$
declare p record;
begin
  for p in select tablename, policyname from pg_policies where schemaname = 'public'
    and tablename in ('fornecedores','clientes','produtos','motoristas','veiculos','programacao','viagens','cargas','historico','administradores')
  loop execute format('drop policy %I on public.%I', p.policyname, p.tablename); end loop;
end $$;
alter table public.programacao enable row level security;

do $$
declare t text;
begin
  foreach t in array array['fornecedores','clientes','produtos','motoristas','veiculos'] loop
    execute format('create policy "le_ativos" on public.%I for select using (ativo)', t); -- app do motorista
    execute format('create policy "admin_tudo" on public.%I for all to authenticated using (public.eh_admin()) with check (public.eh_admin())', t);
  end loop;
  foreach t in array array['programacao','viagens','cargas'] loop
    execute format('create policy "admin_tudo" on public.%I for all to authenticated using (public.eh_admin()) with check (public.eh_admin())', t);
  end loop;
end $$;

-- motorista: vê a programação de ontem em diante, envia viagem nova e mais nada
create policy "motorista_le" on public.programacao for select using (data_programacao >= current_date - 1);
create policy "motorista_envia" on public.viagens for insert with check (status = 'a_conferir' and pendencia_motivo is null);
create policy "motorista_envia" on public.cargas for insert with check (true);
create policy "admin_le" on public.historico for select to authenticated using (public.eh_admin());

-- ---------- 6) Fotos ----------
drop policy if exists "canhotos_upload" on storage.objects;
drop policy if exists "canhotos_leitura" on storage.objects;
drop policy if exists "canhotos_admin_le" on storage.objects;
drop policy if exists "canhotos_admin_apaga" on storage.objects;
create policy "canhotos_upload" on storage.objects for insert with check (bucket_id = 'canhotos');
create policy "canhotos_admin_le" on storage.objects for select to authenticated using (bucket_id = 'canhotos' and public.eh_admin());
create policy "canhotos_admin_apaga" on storage.objects for delete to authenticated using (bucket_id = 'canhotos' and public.eh_admin());
update storage.buckets set file_size_limit = 26214400, allowed_mime_types = array['image/*'] where id = 'canhotos';

-- ---------- 7) Atualização ao vivo do painel ----------
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['viagens','programacao'] loop
      if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename=t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

commit;
notify pgrst, 'reload schema';

-- Confirmação: tem que aparecer o e-mail do administrador.
select u.email as administrador from public.administradores a join auth.users u on u.id = a.user_id;

-- Para incluir outro administrador depois: crie o usuário e rode, trocando o e-mail:
-- insert into public.administradores (user_id) select id from auth.users where email = 'email@da.pessoa';
