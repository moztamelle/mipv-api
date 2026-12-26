import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db, { DbTask } from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { audit } from '../utils/audit'
import { pode } from '../utils/permissoes'
import { Readable } from 'stream'
import { audioUrl, autoThumbnail, driveId, isValidUrl, openableUrl, withPlayer } from '../utils/media-links'
import { CARTAZ, deleteFile, saveImage } from '../utils/storage/storage'

const SELECT = `SELECT m.id, m.titulo, m.tipo, m.link, m.data_culto, m.tipo_culto_id, tc.nome AS tipo_culto,
    m.filial_id, f.nome AS filial, m.pregador_id, COALESCE(pp.nome, m.pregador_nome) AS pregador, m.pregador_nome,
    m.descricao, m.passagem, m.serie_id, s.nome AS serie, m.idioma, m.duracao, m.miniatura_url, m.capa, m.estado,
    m.publicado_por, pb.nome AS publicado_por_nome, m.publicado_em,
    COALESCE((SELECT json_agg(e.nome ORDER BY e.nome) FROM multimedia_etiquetas me JOIN etiquetas e ON e.id = me.etiqueta_id
              WHERE me.multimedia_id = m.id), '[]') AS etiquetas
  FROM multimedia m
  JOIN tipos_culto tc ON tc.id = m.tipo_culto_id
  JOIN filiais f ON f.id = m.filial_id
  LEFT JOIN pessoas pp ON pp.id = m.pregador_id
  LEFT JOIN pessoas pb ON pb.id = m.publicado_por
  LEFT JOIN series s ON s.id = m.serie_id`

/**
 * GET /api/multimedia — público. Filtros: q (título, pregador, passagem, etiqueta), tipo, tipo_culto_id,
 * filial_id, serie_id, pregador, de, ate. Os administradores vêem também rascunhos com ?estado=.
 */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req, 12)
  const q = req.query
  const isAdmin = pode(res.locals.user, 'multimedia.ver')
  const estado = isAdmin && ['RASCUNHO', 'PUBLICADO', 'INATIVO'].includes(String(q.estado)) ? String(q.estado) : 'PUBLICADO'
  const rows = await db.any(
    `${SELECT.replace('SELECT m.id', 'SELECT count(*) OVER () AS total_count, m.id')}
     WHERE m.estado = $<estado>
       AND ($<q> = '' OR m.titulo ILIKE '%' || $<q> || '%' OR COALESCE(pp.nome, m.pregador_nome) ILIKE '%' || $<q> || '%'
            OR m.passagem ILIKE '%' || $<q> || '%'
            OR EXISTS (SELECT 1 FROM multimedia_etiquetas me JOIN etiquetas e ON e.id = me.etiqueta_id
                       WHERE me.multimedia_id = m.id AND e.nome ILIKE '%' || $<q> || '%'))
       AND ($<tipo> = '' OR m.tipo = $<tipo>)
       AND ($<tipo_culto_id> = 0 OR m.tipo_culto_id = $<tipo_culto_id>)
       AND ($<filial_id> = 0 OR m.filial_id = $<filial_id>)
       AND ($<serie_id> = 0 OR m.serie_id = $<serie_id>)
       AND ($<pregador> = '' OR COALESCE(pp.nome, m.pregador_nome) ILIKE '%' || $<pregador> || '%')
       AND ($<de>::date IS NULL OR m.data_culto >= $<de>::date)
       AND ($<ate>::date IS NULL OR m.data_culto <= $<ate>::date)
     ORDER BY ${Number(q.serie_id) ? 'm.data_culto ASC' : 'm.data_culto DESC'}, m.id DESC
     LIMIT $<limit> OFFSET $<offset>`,
    {
      estado,
      q: String(q.q ?? '').trim(),
      tipo: ['AUDIO', 'VIDEO'].includes(String(q.tipo)) ? String(q.tipo) : '',
      tipo_culto_id: Number(q.tipo_culto_id) || 0,
      filial_id: Number(q.filial_id) || 0,
      serie_id: Number(q.serie_id) || 0,
      pregador: String(q.pregador ?? '').trim(),
      de: /^\d{4}-\d{2}-\d{2}$/.test(String(q.de)) ? String(q.de) : null,
      ate: /^\d{4}-\d{2}-\d{2}$/.test(String(q.ate)) ? String(q.ate) : null,
      limit,
      offset,
    }
  )
  const result = paginated(rows, page, limit)
  return new HandleResponse(req, res).sucess({ ...result, data: result.data.map(withPlayer) })
}

/** GET /api/multimedia/:id — público (rascunhos só para administradores). */
export const detail = async (req: Request, res: Response) => {
  const row = await db.oneOrNone(`${SELECT} WHERE m.id = $1`, [req.params.id])
  if (!row || (row.estado !== 'PUBLICADO' && !pode(res.locals.user, 'multimedia.ver'))) {
    return new HandleResponse(req, res).notFound('Conteúdo não encontrado.')
  }
  return new HandleResponse(req, res).sucess(withPlayer(row))
}

/**
 * GET /api/multimedia/:id/audio — público. Entrega o som de um áudio publicado no Google Drive, em partes
 * (Range), para o leitor do site. O navegador não o pode pedir directamente: o Google recusa pedidos de
 * outros sites. Só serve ficheiros do Drive, para a API não ir buscar endereços quaisquer.
 */
export const audio = async (req: Request, res: Response) => {
  const row = await db.oneOrNone(`SELECT link, tipo, estado FROM multimedia WHERE id = $1`, [req.params.id])
  const link = row && row.estado === 'PUBLICADO' && row.tipo === 'AUDIO' ? openableUrl(row.link) : null
  const fonte = link && driveId(link) ? audioUrl(link) : null
  if (!fonte) return new HandleResponse(req, res).notFound('Áudio não encontrado.')

  const abort = new AbortController()
  res.on('close', () => abort.abort())
  let resposta: globalThis.Response
  try {
    resposta = await fetch(fonte, { headers: req.headers.range ? { Range: req.headers.range } : {}, signal: abort.signal })
  } catch {
    if (!res.headersSent) res.status(502).end()
    return
  }
  const tipo = resposta.headers.get('content-type') ?? ''
  if (!resposta.ok || !resposta.body || tipo.startsWith('text/')) {
    abort.abort()
    return res.status(502).json({ message: 'O Google Drive não entregou o áudio. Confirme que o ficheiro está partilhado com qualquer pessoa com o link.' })
  }
  res.status(resposta.status)
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = resposta.headers.get(h)
    if (v) res.setHeader(h, v)
  }
  if (!resposta.headers.get('accept-ranges')) res.setHeader('accept-ranges', 'bytes')
  res.setHeader('cache-control', 'public, max-age=3600')
  Readable.fromWeb(resposta.body as any).on('error', () => res.destroy()).pipe(res)
}

/** Os links (conteúdo e capa) não são validados por agora: só se exige que o do conteúdo esteja preenchido. */
const validate = (body: any): Record<string, string> | null => {
  const errors: Record<string, string> = {}
  if (!String(body.titulo ?? '').trim()) errors.titulo = 'Indique o título.'
  if (!['AUDIO', 'VIDEO'].includes(body.tipo)) errors.tipo = 'Escolha Áudio ou Vídeo.'
  if (!String(body.link ?? '').trim()) errors.link = 'Indique o link.'
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.data_culto ?? ''))) errors.data_culto = 'Indique a data do culto.'
  if (!Number(body.tipo_culto_id)) errors.tipo_culto_id = 'Escolha o tipo de culto.'
  return Object.keys(errors).length ? errors : null
}

const fields = async (body: any) => ({
  titulo: String(body.titulo).trim(),
  tipo: body.tipo,
  link: String(body.link).trim(),
  data_culto: body.data_culto,
  tipo_culto_id: Number(body.tipo_culto_id),
  filial_id: Number(body.filial_id) || (await db.one('SELECT id FROM filiais WHERE e_sede')).id,
  pregador_id: body.pregador_id ? Number(body.pregador_id) : null,
  pregador_nome: body.pregador_id ? null : body.pregador_nome || null,
  descricao: body.descricao || null,
  passagem: body.passagem || null,
  serie_id: body.serie_id ? Number(body.serie_id) : null,
  idioma: body.idioma || null,
  duracao: body.duracao || null,
  miniatura_url: body.miniatura_url || autoThumbnail(String(body.link)),
  estado: body.estado === 'PUBLICADO' ? 'PUBLICADO' : 'RASCUNHO',
})

/** Grava as etiquetas (cria as que não existem). */
const saveTags = async (t: DbTask, multimediaId: number, tags: unknown) => {
  const names = (Array.isArray(tags) ? tags : String(tags ?? '').split(','))
    .map((tag) => String(tag).trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 20)
  await t.none('DELETE FROM multimedia_etiquetas WHERE multimedia_id = $1', [multimediaId])
  if (names.length === 0) return
  await t.none('INSERT INTO etiquetas (nome) SELECT unnest($1::text[]) ON CONFLICT (nome) DO NOTHING', [names])
  await t.none(
    'INSERT INTO multimedia_etiquetas (multimedia_id, etiqueta_id) SELECT $1, id FROM etiquetas WHERE nome = ANY($2::text[])',
    [multimediaId, names]
  )
}

export const create = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const errors = validate(req.body)
  if (errors) return response.badRequest(errors)
  const user = sessionUser(res)
  const data = await fields(req.body)
  const id = await db.tx(async (t) => {
    const row = await t.one(
      `INSERT INTO multimedia (titulo, tipo, link, data_culto, tipo_culto_id, filial_id, pregador_id, pregador_nome,
         descricao, passagem, serie_id, idioma, duracao, miniatura_url, estado, publicado_por)
       VALUES ($<titulo>, $<tipo>, $<link>, $<data_culto>, $<tipo_culto_id>, $<filial_id>, $<pregador_id>, $<pregador_nome>,
         $<descricao>, $<passagem>, $<serie_id>, $<idioma>, $<duracao>, $<miniatura_url>, $<estado>, $<publicado_por>)
       RETURNING id`,
      { ...data, publicado_por: user.pessoa_id }
    )
    await saveTags(t, row.id, req.body.etiquetas)
    await audit(user.pessoa_id, 'CRIAR_MULTIMEDIA', 'multimedia', row.id, { titulo: data.titulo }, t)
    return row.id
  })
  return response.created(withPlayer(await db.one(`${SELECT} WHERE m.id = $1`, [id])))
}

export const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const errors = validate(req.body)
  if (errors) return response.badRequest(errors)
  const id = Number(req.params.id)
  const exists = await db.oneOrNone('SELECT id FROM multimedia WHERE id = $1', [id])
  if (!exists) return response.notFound('Conteúdo não encontrado.')
  const data = await fields(req.body)
  await db.tx(async (t) => {
    await t.none(
      `UPDATE multimedia SET titulo = $<titulo>, tipo = $<tipo>, link = $<link>, data_culto = $<data_culto>,
         tipo_culto_id = $<tipo_culto_id>, filial_id = $<filial_id>, pregador_id = $<pregador_id>,
         pregador_nome = $<pregador_nome>, descricao = $<descricao>, passagem = $<passagem>, serie_id = $<serie_id>,
         idioma = $<idioma>, duracao = $<duracao>, miniatura_url = $<miniatura_url>, estado = $<estado>
       WHERE id = $<id>`,
      { ...data, id }
    )
    await saveTags(t, id, req.body.etiquetas)
    await audit(sessionUser(res).pessoa_id, 'EDITAR_MULTIMEDIA', 'multimedia', id, undefined, t)
  })
  return response.sucess(withPlayer(await db.one(`${SELECT} WHERE m.id = $1`, [id])))
}

/** POST /api/multimedia/:id/capa (campo 'capa') — cartaz carregado; tem prioridade sobre miniatura_url. */
export const uploadCapa = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!req.file) return response.badRequest('Envie uma imagem JPG, PNG ou WebP.')
  const old = await db.oneOrNone('SELECT capa FROM multimedia WHERE id = $1', [req.params.id])
  if (!old) return response.notFound('Conteúdo não encontrado.')
  const name = await saveImage(req.file.buffer, `capa-${Number(req.params.id)}`, 1280, CARTAZ).catch(() => null)
  if (!name) return response.badRequest('Não foi possível ler a imagem.')
  await db.none('UPDATE multimedia SET capa = $2 WHERE id = $1', [req.params.id, name])
  await deleteFile(old.capa)
  return response.sucess({ capa: name })
}

/** DELETE /api/multimedia/:id/capa — volta a usar miniatura_url, se houver. */
export const removeCapa = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const old = await db.oneOrNone('SELECT capa FROM multimedia WHERE id = $1', [req.params.id])
  if (!old) return response.notFound('Conteúdo não encontrado.')
  await db.none('UPDATE multimedia SET capa = NULL WHERE id = $1', [req.params.id])
  await deleteFile(old.capa)
  return response.sucess({ capa: null })
}

/** DELETE /api/multimedia/:id — apaga definitivamente o registo e a capa carregada (o vídeo/áudio no site de origem não muda). */
export const remove = async (req: Request, res: Response) => {
  const row = await db.tx(async (t) => {
    const deleted = await t.oneOrNone('DELETE FROM multimedia WHERE id = $1 RETURNING id, titulo, capa', [Number(req.params.id)])
    if (deleted) {
      await audit(sessionUser(res).pessoa_id, 'ELIMINAR_MULTIMEDIA', 'multimedia', deleted.id, { titulo: deleted.titulo }, t)
    }
    return deleted
  })
  if (!row) return new HandleResponse(req, res).notFound('Conteúdo não encontrado.')
  await deleteFile(row.capa)
  return new HandleResponse(req, res).sucess(null)
}

/** PATCH /api/multimedia/:id/estado { estado: RASCUNHO | PUBLICADO | INATIVO } */
export const setEstado = async (req: Request, res: Response) => {
  const estado = ['RASCUNHO', 'PUBLICADO', 'INATIVO'].includes(req.body.estado) ? req.body.estado : 'RASCUNHO'
  const row = await db.oneOrNone('UPDATE multimedia SET estado = $2 WHERE id = $1 RETURNING id', [req.params.id, estado])
  if (!row) return new HandleResponse(req, res).notFound('Conteúdo não encontrado.')
  await audit(sessionUser(res).pessoa_id, `MULTIMEDIA_${estado}`, 'multimedia', row.id)
  return new HandleResponse(req, res).sucess({ id: row.id, estado })
}

// ---- Tipos de culto, séries e etiquetas ----

export const listTiposCulto = async (req: Request, res: Response) => {
  const todos = req.query.todos === '1' && pode(res.locals.user, 'configuracoes.gerir')
  const rows = await db.any(
    `SELECT t.*, (SELECT count(*)::int FROM multimedia m WHERE m.tipo_culto_id = t.id AND m.estado = 'PUBLICADO') AS total
     FROM tipos_culto t ${todos ? '' : "WHERE t.estado = 'ATIVO'"} ORDER BY t.nome`
  )
  return new HandleResponse(req, res).sucess(rows)
}

export const saveTipoCulto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const nome = String(req.body.nome ?? '').trim()
  if (!nome) return response.badRequest({ nome: 'Indique o nome.' })
  const estado = req.body.estado === 'INATIVO' ? 'INATIVO' : 'ATIVO'
  try {
    const row = req.params.id
      ? await db.oneOrNone('UPDATE tipos_culto SET nome = $2, estado = $3 WHERE id = $1 RETURNING *', [req.params.id, nome, estado])
      : await db.one('INSERT INTO tipos_culto (nome, estado) VALUES ($1, $2) RETURNING *', [nome, estado])
    if (!row) return response.notFound('Tipo de culto não encontrado.')
    await audit(sessionUser(res).pessoa_id, req.params.id ? 'EDITAR_TIPO_CULTO' : 'CRIAR_TIPO_CULTO', 'tipo_culto', row.id)
    return req.params.id ? response.sucess(row) : response.created(row)
  } catch (error: any) {
    if (error?.code === '23505') return response.badRequest({ nome: 'Já existe um tipo de culto com este nome.' })
    throw error
  }
}

export const listSeries = async (req: Request, res: Response) => {
  const rows = await db.any(
    `SELECT s.*, (SELECT count(*)::int FROM multimedia m WHERE m.serie_id = s.id AND m.estado = 'PUBLICADO') AS total
     FROM series s ORDER BY s.criado_em DESC`
  )
  return new HandleResponse(req, res).sucess(rows)
}

export const saveSerie = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const nome = String(req.body.nome ?? '').trim()
  if (!nome) return response.badRequest({ nome: 'Indique o nome da série.' })
  if (req.body.imagem && !isValidUrl(req.body.imagem)) return response.badRequest({ imagem: 'O link da imagem não é válido.' })
  const values = [nome, req.body.descricao || null, req.body.imagem || null]
  const row = req.params.id
    ? await db.oneOrNone('UPDATE series SET nome = $2, descricao = $3, imagem = $4 WHERE id = $1 RETURNING *', [req.params.id, ...values])
    : await db.one('INSERT INTO series (nome, descricao, imagem) VALUES ($1, $2, $3) RETURNING *', values)
  if (!row) return response.notFound('Série não encontrada.')
  await audit(sessionUser(res).pessoa_id, req.params.id ? 'EDITAR_SERIE' : 'CRIAR_SERIE', 'serie', row.id)
  return req.params.id ? response.sucess(row) : response.created(row)
}

export const listEtiquetas = async (req: Request, res: Response) => {
  const rows = await db.any(
    `SELECT e.nome, count(me.multimedia_id)::int AS total FROM etiquetas e
     LEFT JOIN multimedia_etiquetas me ON me.etiqueta_id = e.id GROUP BY e.id ORDER BY total DESC, e.nome LIMIT 100`
  )
  return new HandleResponse(req, res).sucess(rows)
}
