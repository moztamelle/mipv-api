-- Esquema completo da base de dados da plataforma da igreja.
-- Idempotente: corre a cada arranque da API (ver src/server/database/connection.ts), antes do
-- updates.sql. Uma tabela ou coluna nova entra aqui com IF NOT EXISTS; alterações a dados
-- existentes vão para o updates.sql.

-- Filiais (a Sede vem criada de origem no updates.sql)
CREATE TABLE IF NOT EXISTS filiais (
  id SERIAL PRIMARY KEY,
  nome VARCHAR(120) NOT NULL,
  morada VARCHAR(255),
  cidade VARCHAR(120),
  contacto VARCHAR(60),
  responsavel VARCHAR(120),
  e_sede BOOLEAN NOT NULL DEFAULT FALSE,
  estado VARCHAR(10) NOT NULL DEFAULT 'ATIVA' CHECK (estado IN ('ATIVA', 'INATIVA')),
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS filiais_uma_sede ON filiais (e_sede) WHERE e_sede;

-- Pessoa: membro da igreja ou tutelado (dependente). Pode existir sem conta.
CREATE TABLE IF NOT EXISTS pessoas (
  id SERIAL PRIMARY KEY,
  filial_id INTEGER REFERENCES filiais (id),
  nome VARCHAR(150) NOT NULL,
  sexo CHAR(1) CHECK (sexo IN ('M', 'F')),
  data_nascimento DATE,
  telemovel VARCHAR(20),
  email VARCHAR(150),
  morada VARCHAR(255),
  estado_civil VARCHAR(20) CHECK (estado_civil IN ('SOLTEIRO', 'CASADO', 'UNIAO_DE_FACTO', 'DIVORCIADO', 'VIUVO')),
  data_batismo DATE,
  foto VARCHAR(255),
  observacoes TEXT,
  tipo VARCHAR(10) NOT NULL DEFAULT 'MEMBRO' CHECK (tipo IN ('MEMBRO', 'DEPENDENTE')),
  estado VARCHAR(10) NOT NULL DEFAULT 'ATIVO' CHECK (estado IN ('ATIVO', 'INATIVO')),
  criado_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pessoas_telemovel_unico ON pessoas (telemovel) WHERE telemovel IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pessoas_email_unico ON pessoas (email) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS pessoas_filial ON pessoas (filial_id);
-- Prova de Membresia: FALSE enquanto a pessoa não confirma o último pedido do administrador
ALTER TABLE pessoas ADD COLUMN IF NOT EXISTS membresia BOOLEAN NOT NULL DEFAULT TRUE;
-- Formação e trabalho: só dos membros (nos tutelados ficam vazios). Os valores validam-se na API (authentication/schema.ts)
ALTER TABLE pessoas ADD COLUMN IF NOT EXISTS nivel_academico VARCHAR(20);
ALTER TABLE pessoas ADD COLUMN IF NOT EXISTS ocupacao VARCHAR(30);
ALTER TABLE pessoas ADD COLUMN IF NOT EXISTS area_atuacao VARCHAR(150);

-- Conta (login) de uma pessoa. O login é o email (minúsculas) ou o telemóvel em E.164.
CREATE TABLE IF NOT EXISTS contas (
  id SERIAL PRIMARY KEY,
  pessoa_id INTEGER NOT NULL UNIQUE REFERENCES pessoas (id) ON DELETE CASCADE,
  login VARCHAR(150) NOT NULL UNIQUE,
  password VARCHAR(100) NOT NULL,
  papel VARCHAR(10) NOT NULL DEFAULT 'FIEL' CHECK (papel IN ('FIEL', 'ADMIN')),
  status VARCHAR(12) NOT NULL DEFAULT 'PENDENTE' CHECK (status IN ('PENDENTE', 'CONFIRMADA', 'BLOQUEADA')),
  hash_confirmation VARCHAR(200),
  hash_created_at TIMESTAMP,
  deve_trocar_senha BOOLEAN NOT NULL DEFAULT FALSE,
  login_failures INTEGER NOT NULL DEFAULT 0,
  login_locked_until TIMESTAMP,
  code_failures INTEGER NOT NULL DEFAULT 0,
  code_locked_until TIMESTAMP,
  ultimo_acesso TIMESTAMP,
  -- Administradores: receber um aviso a cada inscrição ou cancelamento (pode ser desligado)
  notificar_inscricoes BOOLEAN NOT NULL DEFAULT TRUE,
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);

-- Tokens FCM dos aparelhos (pushes)
CREATE TABLE IF NOT EXISTS fcm_tokens (
  id SERIAL PRIMARY KEY,
  conta_id INTEGER NOT NULL REFERENCES contas (id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  device_info VARCHAR(255),
  plataforma VARCHAR(10) CHECK (plataforma IN ('android', 'ios', 'web')),
  last_active TIMESTAMP NOT NULL DEFAULT now()
);

-- Responsável -> tutelado. O segundo responsável entra por convite (confirmada = false até aceitar).
CREATE TABLE IF NOT EXISTS relacoes_familiares (
  id SERIAL PRIMARY KEY,
  responsavel_id INTEGER NOT NULL REFERENCES pessoas (id) ON DELETE CASCADE,
  dependente_id INTEGER NOT NULL REFERENCES pessoas (id) ON DELETE CASCADE,
  confirmada BOOLEAN NOT NULL DEFAULT FALSE,
  convidado_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  criado_em TIMESTAMP NOT NULL DEFAULT now(),
  UNIQUE (responsavel_id, dependente_id)
);

CREATE TABLE IF NOT EXISTS departamentos (
  id SERIAL PRIMARY KEY,
  nome VARCHAR(120) NOT NULL,
  descricao TEXT,
  responsavel_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  estado VARCHAR(10) NOT NULL DEFAULT 'ATIVO' CHECK (estado IN ('ATIVO', 'INATIVO')),
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);

-- Serviço na casa do Senhor: pedido do fiel e decisão do administrador, com histórico
CREATE TABLE IF NOT EXISTS servicos (
  id SERIAL PRIMARY KEY,
  pessoa_id INTEGER NOT NULL REFERENCES pessoas (id) ON DELETE CASCADE,
  departamento_id INTEGER NOT NULL REFERENCES departamentos (id),
  estado VARCHAR(12) NOT NULL DEFAULT 'PENDENTE' CHECK (estado IN ('PENDENTE', 'VALIDADO', 'REJEITADO', 'TERMINADO')),
  pedido_em TIMESTAMP NOT NULL DEFAULT now(),
  decidido_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  decidido_em TIMESTAMP,
  nota TEXT
);
-- Um só pedido em aberto (pendente ou validado) por pessoa e departamento
CREATE UNIQUE INDEX IF NOT EXISTS servicos_um_ativo ON servicos (pessoa_id, departamento_id)
  WHERE estado IN ('PENDENTE', 'VALIDADO');

-- Multimédia (só links)
CREATE TABLE IF NOT EXISTS tipos_culto (
  id SERIAL PRIMARY KEY,
  nome VARCHAR(100) NOT NULL UNIQUE,
  estado VARCHAR(10) NOT NULL DEFAULT 'ATIVO' CHECK (estado IN ('ATIVO', 'INATIVO'))
);

CREATE TABLE IF NOT EXISTS series (
  id SERIAL PRIMARY KEY,
  nome VARCHAR(150) NOT NULL,
  descricao TEXT,
  imagem VARCHAR(500),
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS multimedia (
  id SERIAL PRIMARY KEY,
  titulo VARCHAR(200) NOT NULL,
  tipo VARCHAR(5) NOT NULL CHECK (tipo IN ('AUDIO', 'VIDEO')),
  link TEXT NOT NULL,
  data_culto DATE NOT NULL,
  tipo_culto_id INTEGER NOT NULL REFERENCES tipos_culto (id),
  filial_id INTEGER NOT NULL REFERENCES filiais (id),
  pregador_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  pregador_nome VARCHAR(150),
  descricao TEXT,
  passagem VARCHAR(120),
  serie_id INTEGER REFERENCES series (id) ON DELETE SET NULL,
  idioma VARCHAR(40),
  duracao VARCHAR(20),
  miniatura_url TEXT,
  capa VARCHAR(255),
  estado VARCHAR(10) NOT NULL DEFAULT 'RASCUNHO' CHECK (estado IN ('RASCUNHO', 'PUBLICADO', 'INATIVO')),
  publicado_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  publicado_em TIMESTAMP NOT NULL DEFAULT now()
);
-- Bases já criadas: capa carregada (ficheiro em storage, tem prioridade sobre miniatura_url) e links sem limite de tamanho
ALTER TABLE multimedia ADD COLUMN IF NOT EXISTS capa VARCHAR(255);
ALTER TABLE multimedia ALTER COLUMN link TYPE TEXT;
ALTER TABLE multimedia ALTER COLUMN miniatura_url TYPE TEXT;
CREATE INDEX IF NOT EXISTS multimedia_data ON multimedia (data_culto DESC);

CREATE TABLE IF NOT EXISTS etiquetas (
  id SERIAL PRIMARY KEY,
  nome VARCHAR(60) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS multimedia_etiquetas (
  multimedia_id INTEGER NOT NULL REFERENCES multimedia (id) ON DELETE CASCADE,
  etiqueta_id INTEGER NOT NULL REFERENCES etiquetas (id) ON DELETE CASCADE,
  PRIMARY KEY (multimedia_id, etiqueta_id)
);

-- Eventos
CREATE TABLE IF NOT EXISTS eventos (
  id SERIAL PRIMARY KEY,
  titulo VARCHAR(200) NOT NULL,
  descricao TEXT NOT NULL,
  inicio TIMESTAMP NOT NULL,
  fim TIMESTAMP,
  filial_id INTEGER REFERENCES filiais (id), -- vazio = todas as filiais
  local VARCHAR(255) NOT NULL,
  link_online VARCHAR(500),
  imagem VARCHAR(255),
  publico_alvo VARCHAR(15) NOT NULL DEFAULT 'TODOS'
    CHECK (publico_alvo IN ('TODOS', 'JOVENS', 'MULHERES', 'HOMENS', 'CRIANCAS', 'CASAIS', 'DEPARTAMENTO')),
  departamento_id INTEGER REFERENCES departamentos (id), -- obrigatório na API; vazio só em eventos antigos
  vagas INTEGER CHECK (vagas IS NULL OR vagas > 0),
  prazo_inscricao TIMESTAMP,
  permite_tutelados BOOLEAN NOT NULL DEFAULT FALSE,
  responsavel_contacto VARCHAR(150),
  estado VARCHAR(10) NOT NULL DEFAULT 'RASCUNHO' CHECK (estado IN ('RASCUNHO', 'PUBLICADO', 'CANCELADO', 'CONCLUIDO')),
  criado_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);
-- Anúncios: a mesma tabela, só informativos (sem inscrições). Data e local opcionais; saem da app depois de mostrar_ate
ALTER TABLE eventos ADD COLUMN IF NOT EXISTS tipo VARCHAR(10) NOT NULL DEFAULT 'EVENTO';
ALTER TABLE eventos ADD COLUMN IF NOT EXISTS mostrar_ate DATE;
-- Anúncio: quando se avisou o público-alvo (só na primeira publicação)
ALTER TABLE eventos ADD COLUMN IF NOT EXISTS avisado_em TIMESTAMP;
ALTER TABLE eventos ALTER COLUMN inicio DROP NOT NULL;
ALTER TABLE eventos ALTER COLUMN local DROP NOT NULL;
ALTER TABLE eventos DROP CONSTRAINT IF EXISTS eventos_tipo_campos;
ALTER TABLE eventos ADD CONSTRAINT eventos_tipo_campos CHECK (
  (tipo = 'EVENTO' AND inicio IS NOT NULL AND local IS NOT NULL) OR (tipo = 'ANUNCIO' AND mostrar_ate IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS eventos_inicio ON eventos (inicio);

-- Responsáveis de um evento: pessoas que servem (a API valida ao associar)
CREATE TABLE IF NOT EXISTS evento_responsaveis (
  evento_id INTEGER NOT NULL REFERENCES eventos (id) ON DELETE CASCADE,
  pessoa_id INTEGER NOT NULL REFERENCES pessoas (id) ON DELETE CASCADE,
  PRIMARY KEY (evento_id, pessoa_id)
);

-- Inscrição de uma pessoa num evento. inscrito_por: quem fez a inscrição (o próprio, admin ou servo).
CREATE TABLE IF NOT EXISTS inscricoes (
  id SERIAL PRIMARY KEY,
  evento_id INTEGER NOT NULL REFERENCES eventos (id) ON DELETE CASCADE,
  pessoa_id INTEGER NOT NULL REFERENCES pessoas (id) ON DELETE CASCADE,
  estado VARCHAR(12) NOT NULL CHECK (estado IN ('PARTICIPA', 'INTERESSADO', 'LISTA_ESPERA', 'CANCELADO')),
  inscrito_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  presente BOOLEAN,
  criado_em TIMESTAMP NOT NULL DEFAULT now(),
  atualizado_em TIMESTAMP NOT NULL DEFAULT now(),
  UNIQUE (evento_id, pessoa_id)
);

-- Tutelados incluídos numa inscrição. evento_id repetido para o mesmo tutelado não entrar duas
-- vezes no mesmo evento (por exemplo, inscrito pelo pai e pela mãe).
CREATE TABLE IF NOT EXISTS inscricao_dependentes (
  inscricao_id INTEGER NOT NULL REFERENCES inscricoes (id) ON DELETE CASCADE,
  evento_id INTEGER NOT NULL REFERENCES eventos (id) ON DELETE CASCADE,
  dependente_id INTEGER NOT NULL REFERENCES pessoas (id) ON DELETE CASCADE,
  presente BOOLEAN,
  PRIMARY KEY (inscricao_id, dependente_id),
  UNIQUE (evento_id, dependente_id)
);

-- Ao eliminar uma pessoa, a participação nos eventos já realizados fica contada, sem nome (pessoa_id ou
-- dependente_id a NULL). titular_participa = FALSE: a pessoa foi eliminada antes do evento e só vão os tutelados.
ALTER TABLE inscricoes ALTER COLUMN pessoa_id DROP NOT NULL;
ALTER TABLE inscricoes ADD COLUMN IF NOT EXISTS titular_participa BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE inscricao_dependentes DROP CONSTRAINT IF EXISTS inscricao_dependentes_pkey;
ALTER TABLE inscricao_dependentes ALTER COLUMN dependente_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS inscricao_dependentes_inscricao ON inscricao_dependentes (inscricao_id);

-- Lembretes já enviados (para não repetir)
CREATE TABLE IF NOT EXISTS lembretes_enviados (
  evento_id INTEGER NOT NULL REFERENCES eventos (id) ON DELETE CASCADE,
  tipo VARCHAR(10) NOT NULL CHECK (tipo IN ('VESPERA', 'DIA')),
  enviado_em TIMESTAMP NOT NULL DEFAULT now(),
  PRIMARY KEY (evento_id, tipo)
);

-- Notificações (sino). Os pushes saem ao mesmo tempo, pela fila do Redis.
CREATE TABLE IF NOT EXISTS notificacoes (
  id SERIAL PRIMARY KEY,
  pessoa_id INTEGER NOT NULL REFERENCES pessoas (id) ON DELETE CASCADE,
  tipo VARCHAR(30) NOT NULL,
  titulo VARCHAR(200) NOT NULL,
  mensagem TEXT NOT NULL,
  dados JSONB,
  lida BOOLEAN NOT NULL DEFAULT FALSE,
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notificacoes_pessoa ON notificacoes (pessoa_id, criado_em DESC);

-- Pedidos de eliminação de conta feitos pelo fiel (tratados por um administrador)
CREATE TABLE IF NOT EXISTS pedidos_eliminacao (
  id SERIAL PRIMARY KEY,
  pessoa_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  nome VARCHAR(150) NOT NULL,
  motivo TEXT,
  estado VARCHAR(10) NOT NULL DEFAULT 'PENDENTE' CHECK (estado IN ('PENDENTE', 'CONCLUIDO', 'RECUSADO')),
  pedido_em TIMESTAMP NOT NULL DEFAULT now(),
  tratado_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  tratado_em TIMESTAMP
);

-- Mensagens dos fiéis à administração: pedido de assistência, sugestão ou ocorrência
CREATE TABLE IF NOT EXISTS mensagens (
  id SERIAL PRIMARY KEY,
  tipo VARCHAR(15) NOT NULL,
  texto TEXT NOT NULL,
  autor_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  estado VARCHAR(10) NOT NULL DEFAULT 'NOVA' CHECK (estado IN ('NOVA', 'TRATADA')),
  criado_em TIMESTAMP NOT NULL DEFAULT now(),
  tratada_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  tratada_em TIMESTAMP
);
ALTER TABLE mensagens ALTER COLUMN tipo TYPE VARCHAR(15);
ALTER TABLE mensagens DROP CONSTRAINT IF EXISTS mensagens_tipo_check;
ALTER TABLE mensagens ADD CONSTRAINT mensagens_tipo_check CHECK (tipo IN ('ASSISTENCIA', 'SUGESTAO', 'OCORRENCIA', 'SITE'));
CREATE INDEX IF NOT EXISTS mensagens_data ON mensagens (criado_em DESC);
CREATE INDEX IF NOT EXISTS mensagens_autor ON mensagens (autor_id, criado_em DESC);

-- Auditoria das acções dos administradores (e dos servos, nas inscrições)
CREATE TABLE IF NOT EXISTS auditoria (
  id SERIAL PRIMARY KEY,
  autor_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  acao VARCHAR(60) NOT NULL,
  entidade VARCHAR(40) NOT NULL,
  entidade_id INTEGER,
  detalhes JSONB,
  data TIMESTAMP NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auditoria_data ON auditoria (data DESC);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name VARCHAR(120) PRIMARY KEY,
  aplicada_em TIMESTAMP NOT NULL DEFAULT now()
);

-- Mensagem anónima: a administração não vê quem a enviou; o autor fica guardado só para a própria pessoa
-- a ver em "As minhas mensagens" e para o limite por hora.
ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS anonima BOOLEAN NOT NULL DEFAULT FALSE;

-- Data de fundação da filial (opcional)
ALTER TABLE filiais ADD COLUMN IF NOT EXISTS data_fundacao DATE;

-- Cargos do departamento: cada um é uma pessoa que serve nesse departamento (opcionais, um por cargo)
ALTER TABLE departamentos ADD COLUMN IF NOT EXISTS coordenador_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL;
ALTER TABLE departamentos ADD COLUMN IF NOT EXISTS auxiliar_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL;
ALTER TABLE departamentos ADD COLUMN IF NOT EXISTS assistente_id INTEGER REFERENCES pessoas (id) ON DELETE SET NULL;
-- O antigo "responsável" passa a coordenador
UPDATE departamentos SET coordenador_id = responsavel_id WHERE coordenador_id IS NULL AND responsavel_id IS NOT NULL;
UPDATE departamentos SET responsavel_id = NULL WHERE responsavel_id IS NOT NULL;

-- Quem deixa de servir num departamento perde o cargo que lá tinha
CREATE OR REPLACE FUNCTION servicos_limpar_cargos() RETURNS trigger AS $$
BEGIN
  IF OLD.estado = 'VALIDADO' AND NEW.estado <> 'VALIDADO' THEN
    UPDATE departamentos SET
      coordenador_id = CASE WHEN coordenador_id = NEW.pessoa_id THEN NULL ELSE coordenador_id END,
      auxiliar_id = CASE WHEN auxiliar_id = NEW.pessoa_id THEN NULL ELSE auxiliar_id END,
      assistente_id = CASE WHEN assistente_id = NEW.pessoa_id THEN NULL ELSE assistente_id END
    WHERE id = NEW.departamento_id;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS servicos_limpar_cargos ON servicos;
CREATE TRIGGER servicos_limpar_cargos AFTER UPDATE OF estado ON servicos FOR EACH ROW EXECUTE FUNCTION servicos_limpar_cargos();

-- Documentos do ministério: vêem e submetem os administradores e quem serve. Os tipos são criados pelos administradores.
CREATE TABLE IF NOT EXISTS tipos_documento (
  id SERIAL PRIMARY KEY,
  nome VARCHAR(100) NOT NULL,
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS tipos_documento_nome ON tipos_documento (lower(nome));

CREATE TABLE IF NOT EXISTS documentos (
  id SERIAL PRIMARY KEY,
  tipo_id INTEGER NOT NULL REFERENCES tipos_documento (id),
  nome VARCHAR(200) NOT NULL,
  descricao TEXT NOT NULL,
  notas TEXT,
  data_expediente DATE NOT NULL,
  ficheiro VARCHAR(120) NOT NULL,      -- nome em disco (storage/documentos)
  ficheiro_nome VARCHAR(255) NOT NULL, -- nome original, para descarregar
  formato VARCHAR(10) NOT NULL CHECK (formato IN ('IMAGEM', 'PDF', 'WORD', 'EXCEL')),
  tamanho INTEGER NOT NULL,
  submetido_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  submetido_em TIMESTAMP NOT NULL DEFAULT now(),
  atualizado_em TIMESTAMP
);
CREATE INDEX IF NOT EXISTS documentos_data ON documentos (submetido_em DESC);
CREATE INDEX IF NOT EXISTS documentos_tipo ON documentos (tipo_id);
-- Nenhum documento se apaga: descarta-se. Depois de aceite não se edita, até um administrador o deixar pendente.
ALTER TABLE documentos ADD COLUMN IF NOT EXISTS situacao VARCHAR(10) NOT NULL DEFAULT 'PENDENTE' CHECK (situacao IN ('PENDENTE', 'ACEITE'));
ALTER TABLE documentos ADD COLUMN IF NOT EXISTS estado VARCHAR(12) NOT NULL DEFAULT 'ATIVO' CHECK (estado IN ('ATIVO', 'DESCARTADO'));

-- Mensagens do formulário de contactos do site: quem escreve não tem conta, deixa só o nome e o assunto
ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS contacto_nome VARCHAR(100);
ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS assunto VARCHAR(150);

-- Postagens (substituem os anúncios): título, texto, foto de capa e uma galeria de fotos, cada uma com descrição.
-- Rascunho até se publicar; a primeira publicação avisa todos os membros com conta.
CREATE TABLE IF NOT EXISTS postagens (
  id SERIAL PRIMARY KEY,
  titulo VARCHAR(200) NOT NULL,
  descricao TEXT NOT NULL,
  capa VARCHAR(255),
  estado VARCHAR(10) NOT NULL DEFAULT 'RASCUNHO' CHECK (estado IN ('RASCUNHO', 'PUBLICADO')),
  publicado_em TIMESTAMP, -- a primeira publicação (ordena o site e a app)
  avisado_em TIMESTAMP,
  criado_por INTEGER REFERENCES pessoas (id) ON DELETE SET NULL,
  criado_em TIMESTAMP NOT NULL DEFAULT now(),
  anuncio_origem INTEGER UNIQUE -- o anúncio de onde veio, na passagem dos anúncios a postagens
);
CREATE INDEX IF NOT EXISTS postagens_publicadas ON postagens (publicado_em DESC) WHERE estado = 'PUBLICADO';

CREATE TABLE IF NOT EXISTS postagem_fotos (
  id SERIAL PRIMARY KEY,
  postagem_id INTEGER NOT NULL REFERENCES postagens (id) ON DELETE CASCADE,
  imagem VARCHAR(255) NOT NULL,
  descricao VARCHAR(500),
  ordem INTEGER NOT NULL DEFAULT 0,
  criado_em TIMESTAMP NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS postagem_fotos_postagem ON postagem_fotos (postagem_id, ordem);

-- Passagem dos anúncios a postagens (só faz alguma coisa enquanto houver anúncios). Os terminados ficam em rascunho.
INSERT INTO postagens (titulo, descricao, capa, estado, publicado_em, avisado_em, criado_por, criado_em, anuncio_origem)
SELECT titulo, descricao, imagem, CASE WHEN estado = 'PUBLICADO' THEN 'PUBLICADO' ELSE 'RASCUNHO' END,
  CASE WHEN estado = 'PUBLICADO' OR avisado_em IS NOT NULL THEN COALESCE(avisado_em, criado_em) END, avisado_em, criado_por, criado_em, id
FROM eventos WHERE tipo = 'ANUNCIO'
ON CONFLICT (anuncio_origem) DO NOTHING;
UPDATE notificacoes n SET tipo = 'POSTAGEM', titulo = regexp_replace(n.titulo, '^Novo anúncio: ', 'Nova postagem: '),
  dados = jsonb_build_object('postagem_id', p.id::text)
FROM postagens p WHERE n.tipo = 'ANUNCIO' AND n.dados->>'anuncio_id' = p.anuncio_origem::text;
UPDATE auditoria a SET entidade = 'postagem', entidade_id = p.id, acao = replace(a.acao, '_ANUNCIO', '_POSTAGEM')
FROM postagens p WHERE a.entidade = 'anuncio' AND a.entidade_id = p.anuncio_origem;
DELETE FROM notificacoes WHERE tipo = 'ANUNCIO';
DELETE FROM eventos WHERE tipo = 'ANUNCIO';
DROP INDEX IF EXISTS notificacoes_anuncio;
CREATE INDEX IF NOT EXISTS notificacoes_postagem ON notificacoes ((dados->>'postagem_id')) WHERE tipo = 'POSTAGEM';

-- Evento só para quem serve na igreja (serviço validado num departamento): os outros não o vêem nem se inscrevem
ALTER TABLE eventos ADD COLUMN IF NOT EXISTS apenas_servos BOOLEAN NOT NULL DEFAULT FALSE;

-- Departamentos, ministérios e órgãos vivem na mesma tabela: só muda o tipo.
-- Em todos se pode servir, ter cargos e organizar eventos.
ALTER TABLE departamentos ADD COLUMN IF NOT EXISTS tipo VARCHAR(12) NOT NULL DEFAULT 'DEPARTAMENTO';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'departamentos_tipo_check') THEN
    ALTER TABLE departamentos ADD CONSTRAINT departamentos_tipo_check CHECK (tipo IN ('DEPARTAMENTO', 'MINISTERIO', 'ORGAO'));
  END IF;
END $$;

-- Batismo: em vez da data, só se é batizado (TRUE), não (FALSE) ou não indicado (NULL).
-- Na primeira vez, quem tinha data de batismo fica batizado. A coluna data_batismo fica, mas já não se usa.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pessoas' AND column_name = 'batizado') THEN
    ALTER TABLE pessoas ADD COLUMN batizado BOOLEAN;
    UPDATE pessoas SET batizado = TRUE WHERE data_batismo IS NOT NULL;
  END IF;
END $$;


-- Perfis de acesso dos administradores: o que cada um pode ver e fazer na administração. As permissões existem no
-- código (catálogo em src/server/utils/permissoes.ts); quem tem cada uma define-se aqui, no site.
CREATE TABLE IF NOT EXISTS perfis_acesso (
  id SERIAL PRIMARY KEY,
  nome VARCHAR(80) NOT NULL,
  descricao VARCHAR(500),
  -- Administrador geral: tem sempre todas as permissões; há só um perfil destes
  geral BOOLEAN NOT NULL DEFAULT FALSE,
  -- Desactivado: já não se atribui (quem o tem mantém-no)
  ativo BOOLEAN NOT NULL DEFAULT TRUE,
  criado_em TIMESTAMP NOT NULL DEFAULT now(),
  atualizado_em TIMESTAMP NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS perfis_acesso_nome ON perfis_acesso (lower(nome));
CREATE UNIQUE INDEX IF NOT EXISTS perfis_acesso_um_geral ON perfis_acesso (geral) WHERE geral;
CREATE TABLE IF NOT EXISTS perfil_permissoes (
  perfil_id INTEGER NOT NULL REFERENCES perfis_acesso (id) ON DELETE CASCADE,
  permissao VARCHAR(60) NOT NULL,
  PRIMARY KEY (perfil_id, permissao)
);
-- Só os administradores têm perfil
ALTER TABLE contas ADD COLUMN IF NOT EXISTS perfil_id INTEGER REFERENCES perfis_acesso (id);
CREATE INDEX IF NOT EXISTS contas_perfil ON contas (perfil_id) WHERE perfil_id IS NOT NULL;
