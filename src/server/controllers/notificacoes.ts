import { Request, Response } from 'express'
import { saveFcmToken } from '../authentication/controller'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'

/** O aviso de um anúncio esconde-se enquanto o anúncio não estiver na app (retirado ou terminado): não abriria nada. */
const VISIVEL = `(n.tipo <> 'ANUNCIO' OR EXISTS (SELECT 1 FROM eventos e WHERE e.id::text = n.dados->>'anuncio_id'
  AND e.estado = 'PUBLICADO' AND e.mostrar_ate >= current_date))`

const countUnread = async (pessoaId: number): Promise<number> =>
  (await db.one(`SELECT count(*)::int FROM notificacoes n WHERE n.pessoa_id = $1 AND NOT n.lida AND ${VISIVEL}`, [pessoaId])).count

/** GET /api/notificacoes — o sino (as mais recentes primeiro) e quantas estão por ler. */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req, 30)
  const user = sessionUser(res)
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, id, tipo, titulo, mensagem, dados, lida, criado_em
     FROM notificacoes n WHERE n.pessoa_id = $1 AND ${VISIVEL} ORDER BY criado_em DESC, id DESC LIMIT $2 OFFSET $3`,
    [user.pessoa_id, limit, offset]
  )
  return new HandleResponse(req, res).sucess({ ...paginated(rows, page, limit), nao_lidas: await countUnread(user.pessoa_id) })
}

export const unreadCount = async (req: Request, res: Response) => {
  return new HandleResponse(req, res).sucess({ nao_lidas: await countUnread(sessionUser(res).pessoa_id) })
}

/** PATCH /api/notificacoes/:id/lida e PATCH /api/notificacoes/lidas (todas) */
export const markRead = async (req: Request, res: Response) => {
  await db.none('UPDATE notificacoes SET lida = TRUE WHERE id = $1 AND pessoa_id = $2', [req.params.id, sessionUser(res).pessoa_id])
  return new HandleResponse(req, res).sucess(null)
}

export const markAllRead = async (req: Request, res: Response) => {
  await db.none('UPDATE notificacoes SET lida = TRUE WHERE pessoa_id = $1 AND NOT lida', [sessionUser(res).pessoa_id])
  return new HandleResponse(req, res).sucess(null)
}

/** PUT /api/fcm-tokens { token, device_info, plataforma } — a app regista o token do aparelho. */
export const saveToken = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const token = String(req.body.token ?? '').trim()
  if (!token) return response.badRequest('Envie o token.')
  await saveFcmToken(sessionUser(res).conta_id, token, String(req.body.device_info ?? ''), String(req.body.plataforma ?? ''))
  return response.sucess(null)
}
