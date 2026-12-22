import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { publicoAlvoIds } from '../database/queries/eventos'
import { audit } from '../utils/audit'
import { toLocalTimestamp } from '../utils/format'
import { isValidUrl } from '../utils/media-links'
import { notifyPessoas } from '../utils/notify'
import { CARTAZ, deleteFile, saveImage } from '../utils/storage/storage'
import { PUBLICOS } from './eventos'

/*
 * Anúncios: estão na tabela eventos com tipo = 'ANUNCIO'. São só informativos: não têm inscrições, vagas nem
 * lembretes, e as rotas de /api/eventos não os vêem.
 */
const SELECT = `e.id, e.titulo, e.descricao, e.inicio, e.local, e.link_online, e.imagem, e.filial_id, f.nome AS filial,
  e.publico_alvo, e.departamento_id, d.nome AS departamento, e.mostrar_ate, e.estado, e.criado_em, (e.avisado_em IS NOT NULL) AS avisado
  FROM eventos e LEFT JOIN filiais f ON f.id = e.filial_id LEFT JOIN departamentos d ON d.id = e.departamento_id
  WHERE e.tipo = 'ANUNCIO'`

const find = (id: number) => db.oneOrNone(`SELECT ${SELECT} AND e.id = $1`, [id])

/** Hoje em Maputo, 'AAAA-MM-DD'. */
const today = () => String(toLocalTimestamp(new Date().toISOString())).slice(0, 10)

/**
 * GET /api/anuncios?filial_id= — público: publicados e ainda dentro do prazo, os mais recentes primeiro.
 * Os administradores escolhem o estado com ?estado=RASCUNHO | PUBLICADO | CONCLUIDO.
 */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const admin = res.locals.user?.papel === 'ADMIN'
  const todos = admin && req.query.estado === 'TODOS'
  const porEstado = admin && ['RASCUNHO', 'PUBLICADO', 'CONCLUIDO'].includes(String(req.query.estado))
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, ${SELECT}
       AND ($<todos> OR (e.estado = $<estado> AND ($<porEstado> OR e.mostrar_ate >= current_date)))
       AND ($<filial_id> = 0 OR e.filial_id = $<filial_id> OR e.filial_id IS NULL)
     ORDER BY e.criado_em DESC, e.id DESC LIMIT $<limit> OFFSET $<offset>`,
    {
      estado: porEstado ? String(req.query.estado) : 'PUBLICADO',
      porEstado,
      todos,
      filial_id: Number(req.query.filial_id) || 0,
      limit,
      offset,
    }
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}

/** GET /api/anuncios/:id — público; rascunhos e terminados só para administradores. */
export const detail = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const anuncio = await find(Number(req.params.id))
  const visivel = anuncio && (res.locals.user?.papel === 'ADMIN' || (anuncio.estado === 'PUBLICADO' && anuncio.mostrar_ate >= today()))
  return visivel ? response.sucess(anuncio) : response.notFound('Anúncio não encontrado.')
}

const validate = async (body: any, before?: any): Promise<Record<string, string> | null> => {
  const errors: Record<string, string> = {}
  if (!String(body.titulo ?? '').trim()) errors.titulo = 'Indique o título.'
  if (!String(body.descricao ?? '').trim()) errors.descricao = 'Escreva o anúncio.'
  if (body.inicio && !toLocalTimestamp(body.inicio)) errors.inicio = 'A data não é válida.'
  if (body.link_online && !isValidUrl(body.link_online)) errors.link_online = 'O link não é válido.'
  if (!PUBLICOS.includes(body.publico_alvo ?? 'TODOS')) errors.publico_alvo = 'Público-alvo inválido.'

  const ate = String(body.mostrar_ate ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ate) || isNaN(new Date(ate).getTime())) errors.mostrar_ate = 'Indique até quando se mostra o anúncio.'
  else if (ate < today()) errors.mostrar_ate = 'Esta data já passou.'
  else if (!errors.inicio && body.inicio && ate < String(toLocalTimestamp(body.inicio)).slice(0, 10)) {
    errors.mostrar_ate = 'Não pode ser antes da data anunciada.'
  }

  // O departamento que o anúncio já tinha mantém-se válido, mesmo que tenha sido desactivado
  const depId = Number(body.departamento_id)
  if (!depId) errors.departamento_id = 'Escolha o departamento.'
  else if (depId !== before?.departamento_id) {
    const dep = await db.oneOrNone("SELECT id FROM departamentos WHERE id = $1 AND estado = 'ATIVO'", [depId])
    if (!dep) errors.departamento_id = 'Escolha um departamento activo.'
  }
  return Object.keys(errors).length ? errors : null
}

const fields = (body: any) => ({
  titulo: String(body.titulo).trim(),
  descricao: String(body.descricao).trim(),
  inicio: toLocalTimestamp(body.inicio),
  local: String(body.local ?? '').trim() || null,
  link_online: body.link_online || null,
  filial_id: body.filial_id ? Number(body.filial_id) : null,
  publico_alvo: body.publico_alvo || 'TODOS',
  departamento_id: Number(body.departamento_id),
  mostrar_ate: body.mostrar_ate,
})

/** Avisa o público-alvo, menos quem publica, e só na primeira publicação: retirar e voltar a publicar não repete o aviso. */
const announce = async (anuncio: any, autorId: number) => {
  const primeira = await db.oneOrNone('UPDATE eventos SET avisado_em = now() WHERE id = $1 AND avisado_em IS NULL RETURNING id', [anuncio.id])
  if (!primeira) return
  const texto = anuncio.descricao.replace(/\s+/g, ' ')
  await notifyPessoas(
    (await publicoAlvoIds(anuncio)).filter((id) => id !== autorId),
    'ANUNCIO',
    `Novo anúncio: ${anuncio.titulo}`,
    texto.length > 140 ? `${texto.slice(0, 139)}…` : texto,
    { anuncio_id: String(anuncio.id) }
  )
}

/** POST /api/anuncios (admin). estado: RASCUNHO ou PUBLICADO (publicar avisa o público-alvo). */
export const create = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const errors = await validate(req.body)
  if (errors) return response.badRequest(errors)
  const user = sessionUser(res)
  const estado = req.body.estado === 'PUBLICADO' ? 'PUBLICADO' : 'RASCUNHO'
  const { id } = await db.one(
    `INSERT INTO eventos (tipo, titulo, descricao, inicio, local, link_online, filial_id, publico_alvo, departamento_id, mostrar_ate, estado, criado_por)
     VALUES ('ANUNCIO', $<titulo>, $<descricao>, $<inicio>, $<local>, $<link_online>, $<filial_id>, $<publico_alvo>, $<departamento_id>,
       $<mostrar_ate>, $<estado>, $<criado_por>) RETURNING id`,
    { ...fields(req.body), estado, criado_por: user.pessoa_id }
  )
  await audit(user.pessoa_id, 'CRIAR_ANUNCIO', 'anuncio', id, { estado })
  const anuncio = await find(id)
  if (estado === 'PUBLICADO') void announce(anuncio, user.pessoa_id)
  return response.created(anuncio)
}

/** PUT /api/anuncios/:id (admin) — corrigir um anúncio publicado não volta a avisar ninguém. */
export const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const before = await find(id)
  if (!before) return response.notFound('Anúncio não encontrado.')
  if (before.estado === 'CONCLUIDO') return response.badRequest('Este anúncio já terminou. Passe-o a rascunho para o editar.')
  const errors = await validate(req.body, before)
  if (errors) return response.badRequest(errors)
  await db.none(
    `UPDATE eventos SET titulo = $<titulo>, descricao = $<descricao>, inicio = $<inicio>, local = $<local>, link_online = $<link_online>,
       filial_id = $<filial_id>, publico_alvo = $<publico_alvo>, departamento_id = $<departamento_id>, mostrar_ate = $<mostrar_ate>
     WHERE id = $<id>`,
    { ...fields(req.body), id }
  )
  await audit(sessionUser(res).pessoa_id, 'EDITAR_ANUNCIO', 'anuncio', id)
  return response.sucess(await find(id))
}

/** PATCH /api/anuncios/:id/estado { estado: PUBLICADO | RASCUNHO } (admin) — RASCUNHO retira-o da app. */
export const setEstado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const anuncio = await find(id)
  if (!anuncio) return response.notFound('Anúncio não encontrado.')
  const { estado } = req.body
  if (!(anuncio.estado === 'RASCUNHO' ? estado === 'PUBLICADO' : estado === 'RASCUNHO')) {
    return response.badRequest('Esta mudança de estado não é permitida.')
  }
  if (estado === 'PUBLICADO' && anuncio.mostrar_ate < today()) {
    return response.badRequest('A data "Mostrar até" já passou. Mude-a antes de publicar.')
  }
  await db.none('UPDATE eventos SET estado = $2 WHERE id = $1', [id, estado])
  await audit(sessionUser(res).pessoa_id, estado === 'PUBLICADO' ? 'PUBLICAR_ANUNCIO' : 'RETIRAR_ANUNCIO', 'anuncio', id)
  if (estado === 'PUBLICADO') void announce(anuncio, sessionUser(res).pessoa_id)
  return response.sucess({ ...anuncio, estado })
}

/** POST /api/anuncios/:id/imagem (admin) */
export const uploadImage = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!req.file) return response.badRequest('Envie uma imagem JPG ou PNG.')
  const anuncio = await find(Number(req.params.id))
  if (!anuncio) return response.notFound('Anúncio não encontrado.')
  const name = await saveImage(req.file.buffer, `anuncio-${anuncio.id}`, 1280, CARTAZ)
  await db.none('UPDATE eventos SET imagem = $2 WHERE id = $1', [anuncio.id, name])
  await deleteFile(anuncio.imagem)
  return response.sucess({ imagem: name })
}

/** DELETE /api/anuncios/:id (admin) */
export const remove = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const row = await db.oneOrNone("DELETE FROM eventos WHERE id = $1 AND tipo = 'ANUNCIO' RETURNING id, titulo, imagem", [Number(req.params.id)])
  if (!row) return response.notFound('Anúncio não encontrado.')
  // Os avisos deste anúncio deixariam de abrir alguma coisa
  await db.none("DELETE FROM notificacoes WHERE tipo = 'ANUNCIO' AND dados->>'anuncio_id' = $1", [String(row.id)])
  await deleteFile(row.imagem)
  await audit(sessionUser(res).pessoa_id, 'ELIMINAR_ANUNCIO', 'anuncio', row.id, { titulo: row.titulo })
  return response.sucess(null)
}
