import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { audit } from '../utils/audit'
import { notifyAdmins, notifyPessoas } from '../utils/notify'
import { nomeTipo } from './departamentos'

const SELECT = `SELECT s.id, s.pessoa_id, p.nome, p.foto, p.filial_id, f.nome AS filial, s.departamento_id,
    d.nome AS departamento, d.tipo AS departamento_tipo, s.estado, s.pedido_em, s.decidido_em, s.nota, s.decidido_por, a.nome AS decidido_por_nome,
    (c.id IS NOT NULL) AS tem_conta
  FROM servicos s
  JOIN pessoas p ON p.id = s.pessoa_id
  JOIN departamentos d ON d.id = s.departamento_id
  LEFT JOIN filiais f ON f.id = p.filial_id
  LEFT JOIN pessoas a ON a.id = s.decidido_por
  LEFT JOIN contas c ON c.pessoa_id = p.id`

/** GET /api/servicos/meus — os meus pedidos e serviços (com histórico). */
export const mine = async (req: Request, res: Response) => {
  const rows = await db.any(`${SELECT} WHERE s.pessoa_id = $1 ORDER BY s.pedido_em DESC`, [sessionUser(res).pessoa_id])
  return new HandleResponse(req, res).sucess(rows)
}

/** POST /api/servicos { departamento_ids: number[] } — "Sirvo na casa do Senhor": pedidos pendentes. */
export const request = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const ids: number[] = Array.isArray(req.body.departamento_ids) ? req.body.departamento_ids.map(Number) : []
  if (ids.length === 0) return response.badRequest({ departamento_ids: 'Escolha pelo menos um departamento, ministério ou órgão.' })

  const deps = await db.any("SELECT id, nome FROM departamentos WHERE id IN ($1:csv) AND estado = 'ATIVO'", [ids])
  if (deps.length !== new Set(ids).size) return response.badRequest('Um dos departamentos, ministérios ou órgãos escolhidos não existe.')

  const created = await db.any(
    `INSERT INTO servicos (pessoa_id, departamento_id)
     SELECT $1, unnest($2::int[])
     ON CONFLICT (pessoa_id, departamento_id) WHERE estado IN ('PENDENTE', 'VALIDADO') DO NOTHING
     RETURNING id`,
    [user.pessoa_id, ids]
  )
  if (created.length > 0) {
    void notifyAdmins(
      'servicos.ver',
      'PEDIDO_SERVICO',
      'Novo pedido de serviço',
      `${user.nome} indicou que serve em: ${deps.map((d) => d.nome).join(', ')}.`
    )
  }
  const rows = await db.any(`${SELECT} WHERE s.pessoa_id = $1 ORDER BY s.pedido_em DESC`, [user.pessoa_id])
  return response.created(rows)
}

/** DELETE /api/servicos/:id — o fiel retira um pedido pendente, ou deixa de servir (fica Terminado). */
export const withdraw = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const servico = await db.oneOrNone('SELECT * FROM servicos WHERE id = $1 AND pessoa_id = $2', [req.params.id, user.pessoa_id])
  if (!servico) return response.notFound('Pedido não encontrado.')
  if (servico.estado === 'PENDENTE') {
    await db.none('DELETE FROM servicos WHERE id = $1', [servico.id])
  } else if (servico.estado === 'VALIDADO') {
    await db.none("UPDATE servicos SET estado = 'TERMINADO', decidido_em = now(), decidido_por = $2 WHERE id = $1", [
      servico.id,
      user.pessoa_id,
    ])
  } else {
    return response.badRequest('Este pedido já está fechado.')
  }
  return response.sucess(null)
}

/** GET /api/servicos?estado=PENDENTE&departamento_id=&filial_id= (admin) */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const rows = await db.any(
    `SELECT * FROM (${SELECT.replace('SELECT s.id', 'SELECT count(*) OVER () AS total_count, s.id')}
      WHERE ($<estado> = '' OR s.estado = $<estado>)
        AND ($<departamento_id> = 0 OR s.departamento_id = $<departamento_id>)
        AND ($<filial_id> = 0 OR p.filial_id = $<filial_id>)
      ORDER BY s.pedido_em DESC, s.id DESC LIMIT $<limit> OFFSET $<offset>) x`,
    {
      estado: String(req.query.estado ?? ''),
      departamento_id: Number(req.query.departamento_id) || 0,
      filial_id: Number(req.query.filial_id) || 0,
      limit,
      offset,
    }
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}

/** PATCH /api/servicos/:id/decidir { estado: VALIDADO | REJEITADO, nota? } (admin) */
export const decide = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const estado = req.body.estado
  if (!['VALIDADO', 'REJEITADO'].includes(estado)) return response.badRequest('Decisão inválida.')
  const row = await db.oneOrNone(
    `UPDATE servicos SET estado = $2, nota = $3, decidido_por = $4, decidido_em = now()
     WHERE id = $1 AND estado = 'PENDENTE' RETURNING *`,
    [req.params.id, estado, req.body.nota ? String(req.body.nota) : null, user.pessoa_id]
  )
  if (!row) return response.badRequest('Este pedido não existe ou já foi decidido.')
  const dep = await db.one('SELECT nome, tipo FROM departamentos WHERE id = $1', [row.departamento_id])
  await audit(user.pessoa_id, estado === 'VALIDADO' ? 'VALIDAR_SERVICO' : 'REJEITAR_SERVICO', 'servico', row.id)
  void notifyPessoas(
    [row.pessoa_id],
    'SERVICO_DECIDIDO',
    estado === 'VALIDADO' ? 'Serviço validado' : 'Pedido de serviço não confirmado',
    estado === 'VALIDADO'
      ? `O seu serviço no ${nomeTipo(dep.tipo)} ${dep.nome} foi validado.`
      : `O seu pedido para o ${nomeTipo(dep.tipo)} ${dep.nome} não foi confirmado.${row.nota ? ` Nota: ${row.nota}` : ''}`
  )
  return response.sucess(row)
}

/** POST /api/servicos/atribuir { pessoa_id, departamento_id } (admin) — já validado, também sem conta. */
export const assign = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const pessoa = await db.oneOrNone("SELECT id FROM pessoas WHERE id = $1 AND tipo = 'MEMBRO'", [req.body.pessoa_id])
  const dep = await db.oneOrNone("SELECT id FROM departamentos WHERE id = $1 AND estado = 'ATIVO'", [req.body.departamento_id])
  if (!pessoa || !dep) return response.badRequest('Membro ou departamento inválido.')
  const row = await db.tx(async (t) => {
    const open = await t.oneOrNone(
      "SELECT * FROM servicos WHERE pessoa_id = $1 AND departamento_id = $2 AND estado IN ('PENDENTE', 'VALIDADO')",
      [pessoa.id, dep.id]
    )
    if (open) {
      return t.one(
        "UPDATE servicos SET estado = 'VALIDADO', decidido_por = $2, decidido_em = now() WHERE id = $1 RETURNING *",
        [open.id, user.pessoa_id]
      )
    }
    return t.one(
      `INSERT INTO servicos (pessoa_id, departamento_id, estado, decidido_por, decidido_em)
       VALUES ($1, $2, 'VALIDADO', $3, now()) RETURNING *`,
      [pessoa.id, dep.id, user.pessoa_id]
    )
  })
  await audit(user.pessoa_id, 'ATRIBUIR_SERVICO', 'servico', row.id, { pessoa_id: pessoa.id, departamento_id: dep.id })
  return response.created(row)
}

/** PATCH /api/servicos/:id/terminar (admin) — deixou de servir; o histórico mantém-se. */
export const finish = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const row = await db.oneOrNone(
    `UPDATE servicos SET estado = 'TERMINADO', decidido_por = $2, decidido_em = now(), nota = COALESCE($3, nota)
     WHERE id = $1 AND estado = 'VALIDADO' RETURNING *`,
    [req.params.id, user.pessoa_id, req.body?.nota ?? null]
  )
  if (!row) return new HandleResponse(req, res).badRequest('Só um serviço validado pode ser terminado.')
  await audit(user.pessoa_id, 'TERMINAR_SERVICO', 'servico', row.id)
  return new HandleResponse(req, res).sucess(row)
}
