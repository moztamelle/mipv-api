import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { audit } from '../utils/audit'

const COLUMNS = `f.id, f.nome, f.morada, f.cidade, f.contacto, f.responsavel, f.data_fundacao, f.e_sede, f.estado,
  (SELECT count(*)::int FROM pessoas p WHERE p.filial_id = f.id AND p.estado = 'ATIVO' AND p.tipo = 'MEMBRO') AS membros`

// Só para administradores: o que está ligado à filial (pessoas = membros e tutelados, activos ou não)
const ADMIN_COLUMNS = `${COLUMNS},
  (SELECT count(*)::int FROM pessoas p WHERE p.filial_id = f.id) AS pessoas,
  (SELECT count(*)::int FROM eventos e WHERE e.filial_id = f.id AND e.tipo = 'EVENTO') AS eventos,
  (SELECT count(*)::int FROM eventos e WHERE e.filial_id = f.id AND e.tipo = 'ANUNCIO') AS anuncios,
  (SELECT count(*)::int FROM multimedia m WHERE m.filial_id = f.id) AS conteudos`

/** GET /api/filiais — activas (públicas, para o registo). ?todas=1 inclui as inactivas (admin). */
export const list = async (req: Request, res: Response) => {
  const todas = req.query.todas === '1' && res.locals.user?.papel === 'ADMIN'
  const rows = await db.any(
    `SELECT ${todas ? ADMIN_COLUMNS : COLUMNS} FROM filiais f ${todas ? '' : "WHERE f.estado = 'ATIVA'"} ORDER BY f.e_sede DESC, f.nome`
  )
  return new HandleResponse(req, res).sucess(rows)
}

const fields = (body: any) => ({
  nome: String(body.nome).trim(),
  morada: body.morada || null,
  cidade: body.cidade || null,
  contacto: body.contacto || null,
  responsavel: body.responsavel || null,
  data_fundacao: body.data_fundacao || null,
})

export const create = async (req: Request, res: Response) => {
  const row = await db.one(
    `INSERT INTO filiais (nome, morada, cidade, contacto, responsavel, data_fundacao)
     VALUES ($<nome>, $<morada>, $<cidade>, $<contacto>, $<responsavel>, $<data_fundacao>) RETURNING *`,
    fields(req.body)
  )
  await audit(sessionUser(res).pessoa_id, 'CRIAR_FILIAL', 'filial', row.id, { nome: row.nome })
  return new HandleResponse(req, res).created(row)
}

export const update = async (req: Request, res: Response) => {
  const row = await db.oneOrNone(
    `UPDATE filiais SET nome = $<nome>, morada = $<morada>, cidade = $<cidade>, contacto = $<contacto>,
       responsavel = $<responsavel>, data_fundacao = $<data_fundacao> WHERE id = $<id> RETURNING *`,
    { ...fields(req.body), id: Number(req.params.id) }
  )
  if (!row) return new HandleResponse(req, res).notFound('Filial não encontrada.')
  await audit(sessionUser(res).pessoa_id, 'EDITAR_FILIAL', 'filial', row.id)
  return new HandleResponse(req, res).sucess(row)
}

/** PATCH /api/filiais/:id/estado { estado } — a Sede não se desactiva; com membros, só depois de os transferir. */
export const setEstado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const estado = req.body.estado === 'INATIVA' ? 'INATIVA' : 'ATIVA'
  const filial = await db.oneOrNone('SELECT * FROM filiais WHERE id = $1', [req.params.id])
  if (!filial) return response.notFound('Filial não encontrada.')
  if (estado === 'INATIVA') {
    if (filial.e_sede) return response.badRequest('A Sede não pode ser desactivada.')
    const { count } = await db.one(
      "SELECT count(*)::int FROM pessoas WHERE filial_id = $1 AND estado = 'ATIVO'",
      [filial.id]
    )
    if (count > 0) {
      return response.badRequest(
        `Esta filial tem ${count} membro(s) activo(s). Transfira-os para outra filial antes de a desactivar.`
      )
    }
  }
  await db.none('UPDATE filiais SET estado = $2 WHERE id = $1', [filial.id, estado])
  await audit(sessionUser(res).pessoa_id, estado === 'ATIVA' ? 'ATIVAR_FILIAL' : 'DESATIVAR_FILIAL', 'filial', filial.id)
  return response.sucess({ ...filial, estado })
}

/** POST /api/filiais/:id/transferir { destino_id } — passa todos os membros para outra filial. */
export const transferMembers = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const origem = await db.oneOrNone('SELECT nome FROM filiais WHERE id = $1', [req.params.id])
  if (!origem) return response.notFound('Filial não encontrada.')
  const destino = await db.oneOrNone("SELECT id FROM filiais WHERE id = $1 AND estado = 'ATIVA'", [req.body.destino_id])
  if (!destino) return response.badRequest('Escolha uma filial de destino activa.')
  if (Number(req.params.id) === destino.id) return response.badRequest('A filial de destino tem de ser outra.')
  const result = await db.result('UPDATE pessoas SET filial_id = $2 WHERE filial_id = $1', [req.params.id, destino.id])
  await audit(sessionUser(res).pessoa_id, 'TRANSFERIR_MEMBROS', 'filial', Number(req.params.id), {
    nome: origem.nome,
    destino: destino.id,
    total: result.rowCount,
  })
  return response.sucess({ transferidos: result.rowCount })
}

/**
 * DELETE /api/filiais/:id { destino_id? } — elimina definitivamente uma filial (nunca a Sede).
 * Só sem pessoas ligadas; com pessoas, é preciso indicar destino_id, para onde são transferidas antes.
 * Os eventos e a multimédia da filial mantêm-se: passam para o destino ou, sem destino, para a Sede.
 */
export const remove = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  return db.tx(async (t) => {
    // FOR UPDATE: ninguém se regista nesta filial enquanto é eliminada
    const filial = await t.oneOrNone('SELECT id, nome, e_sede FROM filiais WHERE id = $1 FOR UPDATE', [id])
    if (!filial) return response.notFound('Filial não encontrada.')
    if (filial.e_sede) return response.badRequest('A Sede não pode ser eliminada.')

    const { count } = await t.one('SELECT count(*)::int FROM pessoas WHERE filial_id = $1', [id])
    const pedido = Number(req.body?.destino_id) || 0
    if (count > 0 && !pedido) {
      return response.conflict(`Esta filial tem ${count} pessoa(s). Transfira-as ou elimine-as antes de eliminar a filial.`)
    }
    const destino = pedido
      ? await t.oneOrNone("SELECT id, nome FROM filiais WHERE id = $1 AND id <> $2 AND estado = 'ATIVA'", [pedido, id])
      : await t.one('SELECT id, nome FROM filiais WHERE e_sede')
    if (!destino) return response.badRequest('Escolha outra filial de destino, que esteja activa.')

    const { rowCount } = await t.result('UPDATE pessoas SET filial_id = $2 WHERE filial_id = $1', [id, destino.id])
    await t.none('UPDATE eventos SET filial_id = $2 WHERE filial_id = $1', [id, destino.id])
    await t.none('UPDATE multimedia SET filial_id = $2 WHERE filial_id = $1', [id, destino.id])
    await t.none('DELETE FROM filiais WHERE id = $1', [id])
    await audit(
      sessionUser(res).pessoa_id,
      'ELIMINAR_FILIAL',
      'filial',
      id,
      { nome: filial.nome, pessoas_transferidas: rowCount, destino: destino.nome },
      t
    )
    return response.sucess({ transferidos: rowCount, destino: destino.nome })
  })
}
