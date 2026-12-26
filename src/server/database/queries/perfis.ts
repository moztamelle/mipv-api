import { contidas, normalizar, type Permissao, TODAS } from '../../utils/permissoes'
import type { SessionUser } from '../../types'
import db, { DbTask } from '../connection'

type Conn = DbTask | typeof db

/** Perfil de acesso de administrador. O geral tem sempre todas as permissões (também as que se criarem depois). */
export interface Perfil {
  id: number
  nome: string
  descricao: string | null
  geral: boolean
  ativo: boolean
  permissoes: Permissao[]
  /** Quantos administradores o têm. */
  total: number
}

const SELECT = `SELECT pa.id, pa.nome, pa.descricao, pa.geral, pa.ativo,
    ARRAY(SELECT pp.permissao FROM perfil_permissoes pp WHERE pp.perfil_id = pa.id) AS permissoes,
    (SELECT count(*)::int FROM contas x WHERE x.perfil_id = pa.id) AS total
  FROM perfis_acesso pa`

const toPerfil = (row: any): Perfil => ({ ...row, permissoes: row.geral ? [...TODAS] : normalizar(row.permissoes) })

const list = async (): Promise<Perfil[]> => (await db.any(`${SELECT} ORDER BY pa.geral DESC, pa.nome`)).map(toPerfil)

const findById = async (id: number, t: Conn = db): Promise<Perfil | null> => {
  const row = await t.oneOrNone(`${SELECT} WHERE pa.id = $1`, [id])
  return row ? toPerfil(row) : null
}

/** Perfil de um administrador; null se a pessoa não for administradora. */
const findByPessoa = async (pessoaId: number, t: Conn = db): Promise<Perfil | null> => {
  const row = await t.oneOrNone(
    `${SELECT} JOIN contas c ON c.perfil_id = pa.id WHERE c.pessoa_id = $1 AND c.papel = 'ADMIN'`,
    [pessoaId]
  )
  return row ? toPerfil(row) : null
}

const setPermissoes = async (id: number, permissoes: Permissao[], t: Conn) => {
  await t.none('DELETE FROM perfil_permissoes WHERE perfil_id = $1', [id])
  await t.none('INSERT INTO perfil_permissoes (perfil_id, permissao) SELECT $1, unnest($2::text[])', [id, permissoes])
}

/** Quem não é administrador geral só mexe em perfis (e em quem os tem) com permissões contidas nas suas. */
export const alcanca = (user: SessionUser, perfil: Pick<Perfil, 'geral' | 'permissoes'> | null) =>
  !perfil || !!user.perfil?.geral || (!perfil.geral && contidas(perfil.permissoes, user.permissoes))

/**
 * Condição SQL: a conta (com este alias) tem a permissão. `parametro` é o marcador do pg-promise, ex.: '$1'.
 */
export const contaPodeSql = (alias: string, parametro: string) =>
  `EXISTS (SELECT 1 FROM perfis_acesso pa WHERE pa.id = ${alias}.perfil_id AND (pa.geral
     OR EXISTS (SELECT 1 FROM perfil_permissoes pp WHERE pp.perfil_id = pa.id AND pp.permissao = ${parametro})))`

const perfisDB = { list, findById, findByPessoa, setPermissoes }

export default perfisDB
