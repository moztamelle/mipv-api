import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { audit } from '../utils/audit'
import { pode } from '../utils/permissoes'

export const TIPOS = ['DEPARTAMENTO', 'MINISTERIO', 'ORGAO'] as const
export type Tipo = (typeof TIPOS)[number]
/** "departamento", "ministério" ou "órgão", para as mensagens. */
export const nomeTipo = (tipo?: string) => (tipo === 'MINISTERIO' ? 'ministério' : tipo === 'ORGAO' ? 'órgão' : 'departamento')
/** "deste departamento", "deste ministério", "deste órgão". */
const deste = (tipo?: string) => `deste ${nomeTipo(tipo)}`

/** Cargos de um departamento, por ordem; cada um é uma pessoa que serve nesse departamento. */
export const CARGOS = [
  { campo: 'coordenador', nome: 'Coordenador' },
  { campo: 'auxiliar', nome: 'Auxiliar' },
  { campo: 'assistente', nome: 'Observador' },
] as const

/** GET /api/departamentos — activos; ?todos=1 inclui inactivos (admin); ?tipo=DEPARTAMENTO|MINISTERIO|ORGAO filtra. */
export const list = async (req: Request, res: Response) => {
  const todos = req.query.todos === '1' && pode(res.locals.user, 'estrutura.ver')
  // O nome de quem tem cargo é público (aparece no site); a ligação à pessoa e a foto só com sessão
  const cargos = CARGOS.map(({ campo: c }) =>
    res.locals.user
      ? `d.${c}_id, ${c}.nome AS ${c}, ${c}.foto AS ${c}_foto`
      : `NULL::int AS ${c}_id, ${c}.nome AS ${c}, NULL AS ${c}_foto`
  ).join(', ')
  const rows = await db.any(
    `SELECT d.id, d.nome, d.descricao, d.estado, d.tipo, ${cargos},
       (SELECT count(*)::int FROM servicos s WHERE s.departamento_id = d.id AND s.estado = 'VALIDADO') AS servos
       ${todos ? `, (SELECT count(*)::int FROM servicos s WHERE s.departamento_id = d.id AND s.estado = 'PENDENTE') AS pedidos,
       (SELECT count(*)::int FROM eventos e WHERE e.departamento_id = d.id AND e.tipo = 'EVENTO') AS eventos` : ''}
     FROM departamentos d
     ${CARGOS.map(({ campo: c }) => `LEFT JOIN pessoas ${c} ON ${c}.id = d.${c}_id`).join(' ')}
     WHERE ($<todos> OR d.estado = 'ATIVO') AND ($<tipo> = '' OR d.tipo = $<tipo>)
     ORDER BY d.nome`,
    { todos, tipo: TIPOS.includes(req.query.tipo as Tipo) ? String(req.query.tipo) : '' }
  )
  return new HandleResponse(req, res).sucess(rows)
}

/** GET /api/departamentos/:id/servos?q= (admin) — quem serve neste departamento, para escolher os cargos. */
export const servos = async (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').trim()
  const rows = await db.any(
    `SELECT p.id, p.nome, p.foto, p.telemovel, p.email FROM servicos s JOIN pessoas p ON p.id = s.pessoa_id
     WHERE s.departamento_id = $1 AND s.estado = 'VALIDADO' AND p.estado = 'ATIVO'
       AND ($2 = '' OR p.nome ILIKE '%' || $2 || '%' OR p.telemovel ILIKE '%' || $2 || '%')
     ORDER BY p.nome LIMIT 50`,
    [Number(req.params.id), q]
  )
  return new HandleResponse(req, res).sucess(rows)
}

const idOuNull = (v: unknown) => (v ? Number(v) : null)
const fields = (body: any) => ({
  nome: String(body.nome).trim(),
  tipo: (TIPOS.includes(body.tipo) ? body.tipo : 'DEPARTAMENTO') as Tipo,
  descricao: body.descricao || null,
  coordenador_id: idOuNull(body.coordenador_id),
  auxiliar_id: idOuNull(body.auxiliar_id),
  assistente_id: idOuNull(body.assistente_id),
})
type Campos = ReturnType<typeof fields>

/**
 * Cada cargo é opcional, tem de ser de uma pessoa que serve neste departamento e não se repete.
 * Num departamento novo ainda ninguém serve, por isso não pode ter cargos. O que já estava guardado mantém-se.
 */
const erroCargos = async (data: Campos, depId: number | null, antes: Partial<Campos> = {}) => {
  const aqui = deste(data.tipo)
  const erros: Record<string, string> = {}
  const vistos = new Map<number, string>()
  for (const { campo, nome } of CARGOS) {
    const id = data[`${campo}_id`]
    if (!id) continue
    if (vistos.has(id)) {
      erros[`${campo}_id`] = `Esta pessoa já é ${vistos.get(id)!.toLowerCase()} ${aqui}.`
      continue
    }
    vistos.set(id, nome)
    if (id === antes[`${campo}_id`]) continue
    const serve =
      depId &&
      (await db.one(
        "SELECT EXISTS (SELECT 1 FROM servicos WHERE pessoa_id = $1 AND departamento_id = $2 AND estado = 'VALIDADO') AS ok",
        [id, depId]
      )).ok
    if (!serve) erros[`${campo}_id`] = `O ${nome.toLowerCase()} tem de ser uma pessoa que serve n${aqui.slice(1)}.`
  }
  return Object.keys(erros).length ? erros : null
}

export const create = async (req: Request, res: Response) => {
  const data = fields(req.body)
  const erros = await erroCargos(data, null)
  if (erros) return new HandleResponse(req, res).badRequest(erros)
  const row = await db.one(
    `INSERT INTO departamentos (nome, tipo, descricao, coordenador_id, auxiliar_id, assistente_id)
     VALUES ($<nome>, $<tipo>, $<descricao>, $<coordenador_id>, $<auxiliar_id>, $<assistente_id>) RETURNING *`,
    data
  )
  await audit(sessionUser(res).pessoa_id, 'CRIAR_DEPARTAMENTO', 'departamento', row.id, { nome: row.nome, tipo: row.tipo })
  return new HandleResponse(req, res).created(row)
}

export const update = async (req: Request, res: Response) => {
  const id = Number(req.params.id)
  const data = fields(req.body)
  const antes = await db.oneOrNone('SELECT coordenador_id, auxiliar_id, assistente_id FROM departamentos WHERE id = $1', [id])
  if (!antes) return new HandleResponse(req, res).notFound('Departamento não encontrado.')
  const erros = await erroCargos(data, id, antes)
  if (erros) return new HandleResponse(req, res).badRequest(erros)
  const row = await db.oneOrNone(
    `UPDATE departamentos SET nome = $<nome>, tipo = $<tipo>, descricao = $<descricao>, coordenador_id = $<coordenador_id>,
       auxiliar_id = $<auxiliar_id>, assistente_id = $<assistente_id>
     WHERE id = $<id> RETURNING *`,
    { ...data, id }
  )
  if (!row) return new HandleResponse(req, res).notFound('Departamento não encontrado.')
  await audit(sessionUser(res).pessoa_id, 'EDITAR_DEPARTAMENTO', 'departamento', row.id)
  return new HandleResponse(req, res).sucess(row)
}

export const setEstado = async (req: Request, res: Response) => {
  const estado = req.body.estado === 'INATIVO' ? 'INATIVO' : 'ATIVO'
  const row = await db.oneOrNone('UPDATE departamentos SET estado = $2 WHERE id = $1 RETURNING *', [req.params.id, estado])
  if (!row) return new HandleResponse(req, res).notFound('Departamento não encontrado.')
  await audit(sessionUser(res).pessoa_id, estado === 'ATIVO' ? 'ATIVAR_DEPARTAMENTO' : 'DESATIVAR_DEPARTAMENTO', 'departamento', row.id)
  return new HandleResponse(req, res).sucess(row)
}

/** DELETE /api/departamentos/:id (admin) — só sem associações: ninguém a servir, pedidos pendentes, eventos nem anúncios. */
export const remove = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  return db.tx(async (t) => {
    // FOR UPDATE: ninguém associa nada a este departamento enquanto é eliminado
    const dep = await t.oneOrNone('SELECT id, nome, tipo FROM departamentos WHERE id = $1 FOR UPDATE', [id])
    if (!dep) return response.notFound('Departamento não encontrado.')
    const { pessoas, eventos } = await t.one(
      `SELECT (SELECT count(DISTINCT pessoa_id)::int FROM servicos WHERE departamento_id = $1 AND estado IN ('VALIDADO', 'PENDENTE')) AS pessoas,
         (SELECT count(*)::int FROM eventos WHERE departamento_id = $1) AS eventos`,
      [id]
    )
    if (pessoas + eventos > 0) {
      return response.conflict(`Não é possível eliminar: o ${nomeTipo(dep.tipo)} tem ${pessoas} pessoa(s) e ${eventos} evento(s) associados.`)
    }
    // Só restam serviços terminados ou rejeitados: o histórico vai com o departamento
    await t.none('DELETE FROM servicos WHERE departamento_id = $1', [id])
    await t.none('DELETE FROM departamentos WHERE id = $1', [id])
    await audit(sessionUser(res).pessoa_id, 'ELIMINAR_DEPARTAMENTO', 'departamento', id, { nome: dep.nome }, t)
    return response.sucess(null)
  })
}
