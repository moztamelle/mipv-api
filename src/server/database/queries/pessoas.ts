import db, { DbTask } from '../connection'

type Conn = DbTask | typeof db

/** Batizado: true (sim), false (não) ou null (não indicado). Aceita booleanos, 'true'/'false' e 'SIM'/'NAO'. */
export const simNao = (v: unknown): boolean | null =>
  v === true || v === 'true' || v === 'SIM' ? true : v === false || v === 'false' || v === 'NAO' ? false : null

export const PESSOA_COLUMNS = `p.id, p.filial_id, f.nome AS filial, p.nome, p.sexo, p.data_nascimento, p.telemovel, p.email,
  p.morada, p.estado_civil, p.batizado, p.nivel_academico, p.ocupacao, p.area_atuacao, p.foto, p.observacoes, p.tipo, p.estado, p.membresia, p.criado_por, p.criado_em,
  date_part('year', age(p.data_nascimento))::int AS idade`

interface Formacao {
  nivel_academico: string | null
  ocupacao: string | null
  area_atuacao: string | null
}

/** Formação e trabalho vindos do pedido. Um campo que não veio (app antiga) mantém o valor actual. */
export const formacaoFields = (body: any, atual?: Partial<Formacao> | null): Formacao => {
  const valor = (campo: keyof Formacao) =>
    body[campo] === undefined ? atual?.[campo] ?? null : String(body[campo] ?? '').trim() || null
  return { nivel_academico: valor('nivel_academico'), ocupacao: valor('ocupacao'), area_atuacao: valor('area_atuacao') }
}

const findById = (id: number, t: Conn = db) =>
  t.oneOrNone(`SELECT ${PESSOA_COLUMNS} FROM pessoas p LEFT JOIN filiais f ON f.id = p.filial_id WHERE p.id = $1`, [id])

const sedeId = async (t: Conn = db): Promise<number> => (await t.one('SELECT id FROM filiais WHERE e_sede')).id

/** Devolve o campo ('telemovel' | 'email') que já pertence a outra pessoa, ou null. */
const contactTaken = async (
  { telemovel, email }: { telemovel?: string | null; email?: string | null },
  exceptId: number | null,
  t: Conn = db
): Promise<'telemovel' | 'email' | null> => {
  if (telemovel) {
    const row = await t.oneOrNone('SELECT 1 FROM pessoas WHERE telemovel = $1 AND id <> $2', [telemovel, exceptId ?? 0])
    if (row) return 'telemovel'
  }
  if (email) {
    const row = await t.oneOrNone('SELECT 1 FROM pessoas WHERE email = $1 AND id <> $2', [email, exceptId ?? 0])
    if (row) return 'email'
  }
  return null
}

/** Tutelados (dependentes) com relação confirmada a este responsável. */
const tuteladosOf = (responsavelId: number, t: Conn = db) =>
  t.any(
    `SELECT ${PESSOA_COLUMNS},
       (SELECT json_agg(json_build_object('id', r2.responsavel_id, 'nome', p2.nome, 'confirmada', r2.confirmada))
          FROM relacoes_familiares r2 JOIN pessoas p2 ON p2.id = r2.responsavel_id
          WHERE r2.dependente_id = p.id) AS responsaveis
     FROM relacoes_familiares r
     JOIN pessoas p ON p.id = r.dependente_id
     LEFT JOIN filiais f ON f.id = p.filial_id
     WHERE r.responsavel_id = $1 AND r.confirmada AND p.tipo = 'DEPENDENTE' AND p.estado = 'ATIVO'
     ORDER BY p.data_nascimento NULLS LAST, p.nome`,
    [responsavelId]
  )

/** O responsável tem relação confirmada com o tutelado. */
const isResponsavel = async (responsavelId: number, dependenteId: number, t: Conn = db) =>
  !!(await t.oneOrNone(
    'SELECT 1 FROM relacoes_familiares WHERE responsavel_id = $1 AND dependente_id = $2 AND confirmada',
    [responsavelId, dependenteId]
  ))

/** Responsáveis confirmados de um tutelado (quem recebe as notificações dele). */
const responsaveisOf = async (dependenteId: number, t: Conn = db): Promise<number[]> =>
  (
    await t.any('SELECT responsavel_id FROM relacoes_familiares WHERE dependente_id = $1 AND confirmada', [
      dependenteId,
    ])
  ).map((r) => r.responsavel_id)

/**
 * O tutelado pertence sempre à filial do responsável (com dois, a do primeiro confirmado). Chama-se depois de
 * mudar a filial de um membro ou as ligações familiares. Sem responsável, o tutelado mantém a filial que tinha.
 */
const syncFilialTutelados = (t: Conn = db) =>
  t.none(
    `UPDATE pessoas d SET filial_id = r.filial_id
     FROM (SELECT DISTINCT ON (rf.dependente_id) rf.dependente_id, p.filial_id
           FROM relacoes_familiares rf JOIN pessoas p ON p.id = rf.responsavel_id
           WHERE rf.confirmada ORDER BY rf.dependente_id, rf.id) r
     WHERE d.id = r.dependente_id AND d.tipo = 'DEPENDENTE' AND d.filial_id IS DISTINCT FROM r.filial_id`
  )

const pessoaDB = { syncFilialTutelados, findById, sedeId, contactTaken, tuteladosOf, isResponsavel, responsaveisOf }

export default pessoaDB
