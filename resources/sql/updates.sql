-- Dados iniciais e migrações. Corre a cada arranque, depois do db-structure.sql, numa só
-- transacção. Tem de ser idempotente: cada bloco verifica se já foi aplicado.

-- A Sede vem criada de origem e não pode ser desactivada
INSERT INTO filiais (nome, e_sede, estado)
SELECT 'Sede', TRUE, 'ATIVA'
WHERE NOT EXISTS (SELECT 1 FROM filiais WHERE e_sede);

-- Tipos de culto iniciais (lista configurável no site de administração)
INSERT INTO tipos_culto (nome)
SELECT nome FROM (VALUES
  ('Culto de domingo'), ('Culto de oração'), ('Vigília'), ('Conferência'), ('Estudo bíblico')
) AS t (nome)
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE name = 'tipos_culto_iniciais')
ON CONFLICT (nome) DO NOTHING;

-- Departamentos de exemplo da especificação
INSERT INTO departamentos (nome)
SELECT nome FROM (VALUES
  ('Louvor'), ('Intercessão'), ('Jovens'), ('Mulheres'), ('Crianças'), ('Diaconia'), ('Multimédia'), ('Receção')
) AS d (nome)
WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE name = 'tipos_culto_iniciais');

INSERT INTO schema_migrations (name) VALUES ('tipos_culto_iniciais') ON CONFLICT DO NOTHING;

-- O tutelado pertence à filial do responsável (com dois, a do primeiro confirmado): acerta os registos antigos
UPDATE pessoas d SET filial_id = r.filial_id
FROM (SELECT DISTINCT ON (rf.dependente_id) rf.dependente_id, p.filial_id
      FROM relacoes_familiares rf JOIN pessoas p ON p.id = rf.responsavel_id
      WHERE rf.confirmada ORDER BY rf.dependente_id, rf.id) r
WHERE d.id = r.dependente_id AND d.tipo = 'DEPENDENTE' AND d.filial_id IS DISTINCT FROM r.filial_id;

-- Perfis de acesso: os administradores que já existiam podiam tudo, por isso ficam administradores gerais.
-- Daqui em diante a base de dados não aceita um administrador sem perfil, nem um fiel com perfil.
INSERT INTO perfis_acesso (nome, descricao, geral)
SELECT 'Administrador geral', 'Pode ver e fazer tudo, e gere os perfis de acesso.', TRUE
WHERE NOT EXISTS (SELECT 1 FROM perfis_acesso WHERE geral);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contas_perfil_do_papel') THEN
    UPDATE contas SET perfil_id = (SELECT id FROM perfis_acesso WHERE geral) WHERE papel = 'ADMIN' AND perfil_id IS NULL;
    ALTER TABLE contas ADD CONSTRAINT contas_perfil_do_papel CHECK ((papel = 'ADMIN') = (perfil_id IS NOT NULL));
  END IF;
END $$;
