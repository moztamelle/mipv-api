import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { publicoAlvoIds } from '../database/queries/eventos'
import { audit } from '../utils/audit'
import { pode } from '../utils/permissoes'
import { notifyPessoas } from '../utils/notify'
import { CARTAZ, deleteFile, saveImage } from '../utils/storage/storage'

/*
 * Postagens (substituíram os anúncios): título, texto, foto de capa e uma galeria de fotos com descrição.
 * Aparecem no site público e na app depois de publicadas.
 */
const MAX_FOTOS = 40

const SELECT = `p.id, p.titulo, p.descricao, p.capa, p.estado, p.publicado_em, p.criado_em, (p.avisado_em IS NOT NULL) AS avisado,
  (SELECT count(*)::int FROM postagem_fotos f WHERE f.postagem_id = p.id) AS total_fotos
  FROM postagens p`

const FOTOS = `COALESCE((SELECT json_agg(json_build_object('id', f.id, 'imagem', f.imagem, 'descricao', f.descricao) ORDER BY f.ordem, f.id)
  FROM postagem_fotos f WHERE f.postagem_id = p.id), '[]') AS fotos`

const find = (id: number) => db.oneOrNone(`SELECT ${FOTOS}, ${SELECT} WHERE p.id = $1`, [id])

const isAdmin = (res: Response) => pode(res.locals.user, 'postagens.ver')

/** GET /api/postagens — público: as publicadas, as mais recentes primeiro. Administradores: ?estado=TODOS | RASCUNHO | PUBLICADO. */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const estado = isAdmin(res) && ['TODOS', 'RASCUNHO', 'PUBLICADO'].includes(String(req.query.estado)) ? String(req.query.estado) : 'PUBLICADO'
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, ${SELECT}
     WHERE ($<estado> = 'TODOS' OR p.estado = $<estado>)
     ORDER BY COALESCE(p.publicado_em, p.criado_em) DESC, p.id DESC LIMIT $<limit> OFFSET $<offset>`,
    { estado, limit, offset }
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}

/** GET /api/postagens/:id — público; os rascunhos só para administradores. Traz a galeria. */
export const detail = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const postagem = await find(Number(req.params.id))
  return postagem && (postagem.estado === 'PUBLICADO' || isAdmin(res)) ? response.sucess(postagem) : response.notFound('Postagem não encontrada.')
}

const validate = (body: any): Record<string, string> | null => {
  const errors: Record<string, string> = {}
  const titulo = String(body.titulo ?? '').trim()
  if (!titulo) errors.titulo = 'Indique o título.'
  else if (titulo.length > 200) errors.titulo = 'O título pode ter no máximo 200 caracteres.'
  if (!String(body.descricao ?? '').trim()) errors.descricao = 'Escreva a descrição.'
  return Object.keys(errors).length ? errors : null
}

/** Avisa todos os membros com conta, menos quem publica, e só na primeira publicação. */
const announce = async (postagem: { id: number; titulo: string; descricao: string }, autorId: number) => {
  const primeira = await db.oneOrNone(
    'UPDATE postagens SET avisado_em = now() WHERE id = $1 AND avisado_em IS NULL RETURNING id',
    [postagem.id]
  )
  if (!primeira) return
  const texto = postagem.descricao.replace(/\s+/g, ' ')
  const ids = await publicoAlvoIds({ publico_alvo: 'TODOS', filial_id: null, departamento_id: null })
  await notifyPessoas(
    ids.filter((id) => id !== autorId),
    'POSTAGEM',
    `Nova postagem: ${postagem.titulo}`,
    texto.length > 140 ? `${texto.slice(0, 139)}…` : texto,
    { postagem_id: String(postagem.id) }
  )
}

const publish = (id: number) =>
  db.none("UPDATE postagens SET estado = 'PUBLICADO', publicado_em = COALESCE(publicado_em, now()) WHERE id = $1", [id])

/** POST /api/postagens (admin). estado: RASCUNHO (por omissão) ou PUBLICADO. */
export const create = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const errors = validate(req.body)
  if (errors) return response.badRequest(errors)
  const user = sessionUser(res)
  const { id } = await db.one(
    'INSERT INTO postagens (titulo, descricao, criado_por) VALUES ($1, $2, $3) RETURNING id',
    [String(req.body.titulo).trim(), String(req.body.descricao).trim(), user.pessoa_id]
  )
  if (req.body.estado === 'PUBLICADO') await publish(id)
  await audit(user.pessoa_id, 'CRIAR_POSTAGEM', 'postagem', id, { estado: req.body.estado === 'PUBLICADO' ? 'PUBLICADO' : 'RASCUNHO' })
  const postagem = await find(id)
  if (postagem.estado === 'PUBLICADO') void announce(postagem, user.pessoa_id)
  return response.created(postagem)
}

/** PUT /api/postagens/:id (admin) — corrigir uma postagem publicada não volta a avisar ninguém. */
export const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const errors = validate(req.body)
  if (errors) return response.badRequest(errors)
  const row = await db.oneOrNone('UPDATE postagens SET titulo = $2, descricao = $3 WHERE id = $1 RETURNING id', [
    id,
    String(req.body.titulo).trim(),
    String(req.body.descricao).trim(),
  ])
  if (!row) return response.notFound('Postagem não encontrada.')
  await audit(sessionUser(res).pessoa_id, 'EDITAR_POSTAGEM', 'postagem', id)
  return response.sucess(await find(id))
}

/** PATCH /api/postagens/:id/estado { estado: PUBLICADO | RASCUNHO } (admin) — RASCUNHO retira-a do site e da app. */
export const setEstado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const postagem = await find(id)
  if (!postagem) return response.notFound('Postagem não encontrada.')
  const { estado } = req.body
  if (!['PUBLICADO', 'RASCUNHO'].includes(estado) || estado === postagem.estado) {
    return response.badRequest('Esta mudança de estado não é permitida.')
  }
  if (estado === 'PUBLICADO') await publish(id)
  else await db.none("UPDATE postagens SET estado = 'RASCUNHO' WHERE id = $1", [id])
  const user = sessionUser(res)
  await audit(user.pessoa_id, estado === 'PUBLICADO' ? 'PUBLICAR_POSTAGEM' : 'RETIRAR_POSTAGEM', 'postagem', id)
  if (estado === 'PUBLICADO') void announce(postagem, user.pessoa_id)
  return response.sucess(await find(id))
}

/** POST /api/postagens/:id/capa (admin) — cortada em 16:9. */
export const uploadCapa = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!req.file) return response.badRequest('Envie uma imagem JPG ou PNG.')
  const postagem = await db.oneOrNone('SELECT id, capa FROM postagens WHERE id = $1', [Number(req.params.id)])
  if (!postagem) return response.notFound('Postagem não encontrada.')
  const name = await saveImage(req.file.buffer, `postagem-${postagem.id}`, 1280, CARTAZ)
  await db.none('UPDATE postagens SET capa = $2 WHERE id = $1', [postagem.id, name])
  await deleteFile(postagem.capa)
  return response.sucess({ capa: name })
}

const descricaoFoto = (v: unknown) => String(v ?? '').trim().slice(0, 500) || null

/** POST /api/postagens/:id/fotos (admin) — multipart: foto + descricao (opcional). Fica no fim da galeria. */
export const addFoto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!req.file) return response.badRequest('Envie uma imagem JPG ou PNG.')
  const id = Number(req.params.id)
  const postagem = await db.oneOrNone(
    'SELECT p.id, (SELECT count(*)::int FROM postagem_fotos f WHERE f.postagem_id = p.id) AS total FROM postagens p WHERE p.id = $1',
    [id]
  )
  if (!postagem) return response.notFound('Postagem não encontrada.')
  if (postagem.total >= MAX_FOTOS) return response.badRequest(`Uma postagem pode ter no máximo ${MAX_FOTOS} fotos.`)
  const imagem = await saveImage(req.file.buffer, `postagem-${id}-foto`, 1600)
  const foto = await db.one(
    `INSERT INTO postagem_fotos (postagem_id, imagem, descricao, ordem)
     VALUES ($1, $2, $3, (SELECT COALESCE(max(ordem), 0) + 1 FROM postagem_fotos WHERE postagem_id = $1))
     RETURNING id, imagem, descricao`,
    [id, imagem, descricaoFoto(req.body?.descricao)]
  )
  return response.created(foto)
}

/** PATCH /api/postagens/:id/fotos/:fotoId { descricao } (admin) */
export const updateFoto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const foto = await db.oneOrNone(
    'UPDATE postagem_fotos SET descricao = $3 WHERE id = $2 AND postagem_id = $1 RETURNING id, imagem, descricao',
    [Number(req.params.id), Number(req.params.fotoId), descricaoFoto(req.body?.descricao)]
  )
  return foto ? response.sucess(foto) : response.notFound('Foto não encontrada.')
}

/** DELETE /api/postagens/:id/fotos/:fotoId (admin) */
export const removeFoto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const foto = await db.oneOrNone('DELETE FROM postagem_fotos WHERE id = $2 AND postagem_id = $1 RETURNING imagem', [
    Number(req.params.id),
    Number(req.params.fotoId),
  ])
  if (!foto) return response.notFound('Foto não encontrada.')
  await deleteFile(foto.imagem)
  return response.sucess(null)
}

/** PUT /api/postagens/:id/fotos/ordem { ids: number[] } (admin) — a ordem da galeria. */
export const orderFotos = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const ids: number[] = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : []
  await db.tx(async (t) => {
    for (const [i, fotoId] of ids.entries()) {
      await t.none('UPDATE postagem_fotos SET ordem = $3 WHERE id = $2 AND postagem_id = $1', [id, fotoId, i + 1])
    }
  })
  const postagem = await find(id)
  return postagem ? response.sucess(postagem.fotos) : response.notFound('Postagem não encontrada.')
}

/** DELETE /api/postagens/:id (admin) — apaga também a capa, as fotos e os avisos. */
export const remove = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const fotos = await db.any<{ imagem: string }>('SELECT imagem FROM postagem_fotos WHERE postagem_id = $1', [id])
  const row = await db.oneOrNone('DELETE FROM postagens WHERE id = $1 RETURNING id, titulo, capa', [id])
  if (!row) return response.notFound('Postagem não encontrada.')
  await db.none("DELETE FROM notificacoes WHERE tipo = 'POSTAGEM' AND dados->>'postagem_id' = $1", [String(row.id)])
  await deleteFile(row.capa)
  for (const f of fotos) await deleteFile(f.imagem)
  await audit(sessionUser(res).pessoa_id, 'ELIMINAR_POSTAGEM', 'postagem', row.id, { titulo: row.titulo })
  return response.sucess(null)
}
