import { Request, Response } from 'express'
import { HandleResponse, HTTP_STATUS } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import type { SessionUser } from '../types'
import db, { DbTask } from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import {
  EVENTO_COLUMNS,
  EVENTO_FROM,
  findEvento,
  inscritosIds,
  OCUPADAS_SQL,
  eServo,
  publicoAlvoIds,
  vePorServir,
  visivelSql,
  withAvailability,
} from '../database/queries/eventos'
import pessoaDB from '../database/queries/pessoas'
import { contaPodeSql } from '../database/queries/perfis'
import { audit } from '../utils/audit'
import { pode } from '../utils/permissoes'
import { formatDate, formatTime, toLocalTimestamp } from '../utils/format'
import { isValidUrl } from '../utils/media-links'
import { notifyPessoas } from '../utils/notify'
import { CARTAZ, deleteFile, saveImage } from '../utils/storage/storage'

export const PUBLICOS = ['TODOS', 'JOVENS', 'MULHERES', 'HOMENS', 'CRIANCAS', 'CASAIS', 'DEPARTAMENTO']

/** A minha inscrição num evento (estado e tutelados incluídos), ou null. */
const myInscription = (eventoId: number, pessoaId: number) =>
  db.oneOrNone(
    `SELECT i.id, i.estado, i.criado_em, i.titular_participa,
       COALESCE((SELECT json_agg(json_build_object('id', d.id, 'nome', d.nome)) FROM inscricao_dependentes idp
                 JOIN pessoas d ON d.id = idp.dependente_id WHERE idp.inscricao_id = i.id), '[]') AS tutelados
     FROM inscricoes i WHERE i.evento_id = $1 AND i.pessoa_id = $2 AND i.estado <> 'CANCELADO'`,
    [eventoId, pessoaId]
  )

/**
 * GET /api/eventos — com sessão. ?periodo=proximos (por omissão) | passados; filial_id; publico_alvo.
 * Os administradores vêem também rascunhos e cancelados com ?estado= (TODOS: todos os estados).
 */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const q = req.query
  const isAdmin = pode(res.locals.user, 'eventos.ver')
  const passados = q.periodo === 'passados'
  // ?estado=TODOS (admin): a lista completa, do mais recente ao mais antigo
  const tudo = isAdmin && q.estado === 'TODOS'
  const estados = tudo
    ? ['RASCUNHO', 'PUBLICADO', 'CANCELADO', 'CONCLUIDO']
    : isAdmin && ['RASCUNHO', 'PUBLICADO', 'CANCELADO', 'CONCLUIDO'].includes(String(q.estado))
      ? [String(q.estado)]
      : passados
        ? ['PUBLICADO', 'CONCLUIDO']
        : ['PUBLICADO']
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, ${EVENTO_COLUMNS} ${EVENTO_FROM}
     WHERE e.tipo = 'EVENTO' AND e.estado IN ($<estados:csv>)
       AND ($<todos> OR ${passados ? 'COALESCE(e.fim, e.inicio) < now()' : 'COALESCE(e.fim, e.inicio) >= now()'})
       AND ($<filial_id> = 0 OR e.filial_id = $<filial_id> OR e.filial_id IS NULL)
       AND ($<publico> = '' OR e.publico_alvo = $<publico>)
       AND ${visivelSql(res.locals.user)}
     ORDER BY e.inicio ${passados || tudo ? 'DESC' : 'ASC'}, e.id
     LIMIT $<limit> OFFSET $<offset>`,
    {
      estados,
      // Na lista de administração com um estado escolhido, não se filtra pela data
      todos: tudo || (isAdmin && estados.length === 1 && q.estado !== undefined),
      filial_id: Number(q.filial_id) || 0,
      publico: PUBLICOS.includes(String(q.publico_alvo)) ? String(q.publico_alvo) : '',
      limit,
      offset,
    }
  )
  const result = paginated(rows, page, limit)
  return new HandleResponse(req, res).sucess({ ...result, data: result.data.map((e: any) => hideResponsaveis(withAvailability(e), res.locals.user)) })
}

/** GET /api/eventos/:id — com sessão; inclui a minha inscrição. */
export const detail = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const evento = await findEvento(Number(req.params.id))
  const user = res.locals.user as SessionUser | undefined
  // Os eventos só para quem serve não existem para os outros
  if (!evento || (evento.estado === 'RASCUNHO' && !pode(user, 'eventos.ver')) || (evento.apenas_servos && !vePorServir(user))) {
    return response.notFound('Evento não encontrado.')
  }
  return response.sucess({
    ...hideResponsaveis(withAvailability(evento), user),
    minha_inscricao: user ? await myInscription(evento.id, user.pessoa_id) : null,
  })
}

/** GET /api/eventos/meus?periodo=proximos|passados — os eventos onde participo ou tenho interesse. */
export const mine = async (req: Request, res: Response) => {
  const passados = req.query.periodo === 'passados'
  const rows = await db.any(
    `SELECT ${EVENTO_COLUMNS}, i.estado AS minha_inscricao_estado, i.titular_participa, i.id AS inscricao_id,
       COALESCE((SELECT json_agg(json_build_object('id', d.id, 'nome', d.nome)) FROM inscricao_dependentes idp
                 JOIN pessoas d ON d.id = idp.dependente_id WHERE idp.inscricao_id = i.id), '[]') AS tutelados
     ${EVENTO_FROM} JOIN inscricoes i ON i.evento_id = e.id AND i.pessoa_id = $1 AND i.estado <> 'CANCELADO'
     WHERE e.estado <> 'RASCUNHO' AND ${passados ? 'COALESCE(e.fim, e.inicio) < now()' : 'COALESCE(e.fim, e.inicio) >= now()'}
     ORDER BY e.inicio ${passados ? 'DESC' : 'ASC'}`,
    [sessionUser(res).pessoa_id]
  )
  return new HandleResponse(req, res).sucess(rows.map(withAvailability))
}

/** GET /api/eventos/responsavel — os eventos por que respondo, dos mais recentes aos mais antigos. */
export const responsible = async (req: Request, res: Response) => {
  const rows = await db.any(
    `SELECT ${EVENTO_COLUMNS} ${EVENTO_FROM}
     JOIN evento_responsaveis meu ON meu.evento_id = e.id AND meu.pessoa_id = $1
     WHERE e.tipo = 'EVENTO' AND e.estado <> 'RASCUNHO' ORDER BY e.inicio DESC, e.id LIMIT 100`,
    [sessionUser(res).pessoa_id]
  )
  return new HandleResponse(req, res).sucess(rows.map(withAvailability))
}

const validate = (body: any): Record<string, string> | null => {
  const errors: Record<string, string> = {}
  if (!String(body.titulo ?? '').trim()) errors.titulo = 'Indique o título.'
  if (!String(body.descricao ?? '').trim()) errors.descricao = 'Indique a descrição.'
  const inicio = new Date(body.inicio)
  if (!body.inicio || isNaN(inicio.getTime())) errors.inicio = 'Indique a data e a hora de início.'
  if (body.fim && (isNaN(new Date(body.fim).getTime()) || new Date(body.fim) <= inicio)) {
    errors.fim = 'O fim tem de ser depois do início.'
  }
  if (!String(body.local ?? '').trim()) errors.local = 'Indique o local (ou "Online").'
  if (body.link_online && !isValidUrl(body.link_online)) errors.link_online = 'O link não é válido.'
  if (!PUBLICOS.includes(body.publico_alvo ?? 'TODOS')) errors.publico_alvo = 'Público-alvo inválido.'
  if (!Number(body.departamento_id)) errors.departamento_id = 'Escolha o departamento.'
  if (body.vagas !== undefined && body.vagas !== null && body.vagas !== '' && !(Number(body.vagas) > 0)) {
    errors.vagas = 'As vagas têm de ser um número maior que zero (ou vazio, sem limite).'
  }
  if (body.prazo_inscricao && new Date(body.prazo_inscricao) > inicio) {
    errors.prazo_inscricao = 'A data limite tem de ser antes do início do evento.'
  }
  return Object.keys(errors).length ? errors : null
}

const apenasServos = (body: any) => body.apenas_servos === true || body.apenas_servos === 'true'

const fields = (body: any) => ({
  titulo: String(body.titulo).trim(),
  descricao: String(body.descricao).trim(),
  inicio: toLocalTimestamp(body.inicio),
  fim: toLocalTimestamp(body.fim),
  filial_id: body.filial_id ? Number(body.filial_id) : null,
  local: String(body.local).trim(),
  link_online: body.link_online || null,
  publico_alvo: body.publico_alvo || 'TODOS',
  departamento_id: Number(body.departamento_id),
  vagas: body.vagas ? Number(body.vagas) : null,
  prazo_inscricao: toLocalTimestamp(body.prazo_inscricao),
  apenas_servos: apenasServos(body),
  // Num evento só para quem serve não há tutelados (não servem)
  permite_tutelados: !apenasServos(body) && (body.permite_tutelados === true || body.permite_tutelados === 'true'),
  responsavel_contacto: body.responsavel_contacto || null,
})

/** Ids dos responsáveis pedidos, sem repetidos. undefined: o pedido não mexe nos responsáveis. */
const responsaveisIds = (body: any): number[] | undefined =>
  Array.isArray(body.responsaveis) ? [...new Set<number>(body.responsaveis.map(Number).filter(Boolean))] : undefined

/**
 * O departamento tem de estar activo e os responsáveis têm de servir. O que o evento já tinha (before) mantém-se
 * válido: um departamento desactivado ou um servo que terminou não impedem de editar o resto.
 */
const validateRelations = async (body: any, before?: any): Promise<Record<string, string> | null> => {
  const errors: Record<string, string> = {}
  const depId = Number(body.departamento_id)
  if (depId !== before?.departamento_id) {
    const dep = await db.oneOrNone("SELECT id FROM departamentos WHERE id = $1 AND estado = 'ATIVO'", [depId])
    if (!dep) errors.departamento_id = 'Escolha um departamento activo.'
  }
  const actuais: number[] = (before?.responsaveis ?? []).map((r: { id: number }) => r.id)
  const novos = (responsaveisIds(body) ?? []).filter((id) => !actuais.includes(id))
  if (novos.length) {
    const { count } = await db.one(
      `SELECT count(*)::int FROM pessoas p WHERE p.id = ANY($1::int[]) AND p.estado = 'ATIVO'
         AND EXISTS (SELECT 1 FROM servicos s WHERE s.pessoa_id = p.id AND s.estado = 'VALIDADO')`,
      [novos]
    )
    if (count !== novos.length) errors.responsaveis = 'Os responsáveis têm de ser pessoas que servem.'
  }
  return Object.keys(errors).length ? errors : null
}

const saveResponsaveis = async (t: DbTask, eventoId: number, ids?: number[]) => {
  if (!ids) return
  await t.none('DELETE FROM evento_responsaveis WHERE evento_id = $1', [eventoId])
  await t.none('INSERT INTO evento_responsaveis (evento_id, pessoa_id) SELECT $1, unnest($2::int[])', [eventoId, ids])
}

/** Sem sessão não se mostra quem são os responsáveis. */
const hideResponsaveis = <T extends { responsaveis: unknown[] }>(evento: T, user: unknown): T =>
  user ? evento : { ...evento, responsaveis: [] }

/** Avisa o público-alvo, menos quem publica. */
const announce = async (evento: any, autorId: number) => {
  const ids = (await publicoAlvoIds(evento)).filter((id) => id !== autorId)
  await notifyPessoas(
    ids,
    'EVENTO_PUBLICADO',
    `Novo evento: ${evento.titulo}`,
    `${formatDate(evento.inicio)} às ${formatTime(evento.inicio)}, ${evento.local}. Inscreva-se na app.`,
    { evento_id: String(evento.id) }
  )
}

/** POST /api/eventos (admin, app e site). estado: RASCUNHO ou PUBLICADO (publicar avisa o público-alvo). */
export const create = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const errors = validate(req.body) ?? (await validateRelations(req.body))
  if (errors) return response.badRequest(errors)
  const user = sessionUser(res)
  const estado = req.body.estado === 'PUBLICADO' ? 'PUBLICADO' : 'RASCUNHO'
  if (estado === 'PUBLICADO' && new Date(req.body.inicio) <= new Date()) {
    return response.badRequest({ inicio: 'O início tem de ser no futuro.' })
  }
  const row = await db.tx(async (t) => {
    const created = await t.one(
      `INSERT INTO eventos (titulo, descricao, inicio, fim, filial_id, local, link_online, publico_alvo, departamento_id,
         vagas, prazo_inscricao, permite_tutelados, responsavel_contacto, apenas_servos, estado, criado_por)
       VALUES ($<titulo>, $<descricao>, $<inicio>, $<fim>, $<filial_id>, $<local>, $<link_online>, $<publico_alvo>,
         $<departamento_id>, $<vagas>, $<prazo_inscricao>, $<permite_tutelados>, $<responsavel_contacto>, $<apenas_servos>, $<estado>, $<criado_por>)
       RETURNING id`,
      { ...fields(req.body), estado, criado_por: user.pessoa_id }
    )
    await saveResponsaveis(t, created.id, responsaveisIds(req.body))
    return created
  })
  await audit(user.pessoa_id, 'CRIAR_EVENTO', 'evento', row.id, { estado })
  const evento = await findEvento(row.id)
  if (estado === 'PUBLICADO') void announce(evento, sessionUser(res).pessoa_id)
  return response.created(withAvailability(evento))
}

/** PUT /api/eventos/:id (admin) — os inscritos e interessados são avisados do que mudou. */
export const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const errors = validate(req.body)
  if (errors) return response.badRequest(errors)
  const id = Number(req.params.id)
  const before = await findEvento(id)
  if (!before) return response.notFound('Evento não encontrado.')
  if (['CANCELADO', 'CONCLUIDO'].includes(before.estado)) return response.badRequest('Este evento já não pode ser editado.')
  const relationErrors = await validateRelations(req.body, before)
  if (relationErrors) return response.badRequest(relationErrors)
  const data = fields(req.body)
  if (data.vagas !== null && data.vagas < before.ocupadas) {
    return response.badRequest({ vagas: `Já há ${before.ocupadas} lugares ocupados. As vagas não podem ser menos.` })
  }
  await db.tx(async (t) => {
    await t.none(
      `UPDATE eventos SET titulo = $<titulo>, descricao = $<descricao>, inicio = $<inicio>, fim = $<fim>,
         filial_id = $<filial_id>, local = $<local>, link_online = $<link_online>, publico_alvo = $<publico_alvo>,
         departamento_id = $<departamento_id>, vagas = $<vagas>, prazo_inscricao = $<prazo_inscricao>,
         permite_tutelados = $<permite_tutelados>, responsavel_contacto = $<responsavel_contacto>, apenas_servos = $<apenas_servos>
       WHERE id = $<id>`,
      { ...data, id }
    )
    await saveResponsaveis(t, id, responsaveisIds(req.body))
  })
  // Se a data mudou, os lembretes voltam a poder sair
  if (new Date(before.inicio).getTime() !== new Date(data.inicio as string).getTime()) {
    await db.none('DELETE FROM lembretes_enviados WHERE evento_id = $1', [id])
  }
  await audit(sessionUser(res).pessoa_id, 'EDITAR_EVENTO', 'evento', id)
  const after = await findEvento(id)

  if (before.estado === 'PUBLICADO') {
    const changes: string[] = []
    if (formatDate(before.inicio) !== formatDate(after.inicio)) changes.push(`data: ${formatDate(after.inicio)}`)
    if (formatTime(before.inicio) !== formatTime(after.inicio)) changes.push(`hora: ${formatTime(after.inicio)}`)
    if (before.local !== after.local) changes.push(`local: ${after.local}`)
    if (changes.length > 0) {
      void notifyPessoas(
        await inscritosIds(id, true),
        'EVENTO_ALTERADO',
        `Evento alterado: ${after.titulo}`,
        `Mudou ${changes.join(', ')}.`,
        { evento_id: String(id) }
      )
    }
  }
  return response.sucess(withAvailability(after))
}

/** PATCH /api/eventos/:id/estado { estado: PUBLICADO | CANCELADO | RASCUNHO } (admin) */
export const setEstado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const evento = await findEvento(id)
  if (!evento) return response.notFound('Evento não encontrado.')
  const estado = req.body.estado
  const allowed: Record<string, string[]> = {
    RASCUNHO: ['PUBLICADO', 'CANCELADO'],
    PUBLICADO: ['CANCELADO'],
  }
  if (!(allowed[evento.estado] ?? []).includes(estado)) {
    return response.badRequest('Esta mudança de estado não é permitida.')
  }
  if (estado === 'PUBLICADO' && new Date(evento.inicio) <= new Date()) {
    return response.badRequest('O início do evento já passou. Mude a data antes de publicar.')
  }
  if (estado === 'PUBLICADO' && !evento.departamento_id) {
    return response.badRequest('Escolha o departamento do evento antes de publicar.')
  }
  await db.none('UPDATE eventos SET estado = $2 WHERE id = $1', [id, estado])
  await audit(sessionUser(res).pessoa_id, estado === 'PUBLICADO' ? 'PUBLICAR_EVENTO' : 'CANCELAR_EVENTO', 'evento', id)
  if (estado === 'PUBLICADO') void announce(evento, sessionUser(res).pessoa_id)
  if (estado === 'CANCELADO' && evento.estado === 'PUBLICADO') {
    void notifyPessoas(
      await inscritosIds(id, true),
      'EVENTO_CANCELADO',
      `Evento cancelado: ${evento.titulo}`,
      `O evento de ${formatDate(evento.inicio)} foi cancelado.`,
      { evento_id: String(id) }
    )
  }
  return response.sucess(withAvailability({ ...evento, estado }))
}

/** POST /api/eventos/:id/imagem (admin) — cartaz do evento. */
export const uploadImage = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!req.file) return response.badRequest('Envie uma imagem JPG ou PNG.')
  const old = await db.oneOrNone("SELECT imagem FROM eventos WHERE id = $1 AND tipo = 'EVENTO'", [req.params.id])
  if (!old) return response.notFound('Evento não encontrado.')
  const name = await saveImage(req.file.buffer, `evento-${req.params.id}`, 1280, CARTAZ)
  await db.none('UPDATE eventos SET imagem = $2 WHERE id = $1', [req.params.id, name])
  await deleteFile(old.imagem)
  return response.sucess({ imagem: name })
}

class InscricaoError extends Error {
  constructor(
    message: string,
    public status: string = HTTP_STATUS.BAD_REQUEST,
    public code = 400
  ) {
    super(message)
  }
}

/**
 * Inscreve (ou actualiza a inscrição de) uma pessoa, numa transacção que bloqueia a linha do evento:
 * dois pedidos ao mesmo tempo não ultrapassam as vagas.
 */
const inscrever = async (
  t: DbTask,
  {
    eventoId,
    pessoaId,
    estado,
    tutelados,
    inscritoPor,
    titularParticipa = true,
  }: { eventoId: number; pessoaId: number; estado: 'PARTICIPA' | 'INTERESSADO'; tutelados: number[]; inscritoPor: number; titularParticipa?: boolean }
) => {
  await t.oneOrNone('SELECT id FROM eventos WHERE id = $1 FOR UPDATE', [eventoId])
  const evento = await t.oneOrNone(
    `SELECT e.*, (${OCUPADAS_SQL})::int AS ocupadas FROM eventos e WHERE e.id = $1 AND e.tipo = 'EVENTO'`,
    [eventoId]
  )
  if (!evento) throw new InscricaoError('Evento não encontrado.', HTTP_STATUS.NOT_FOUND, 404)
  const aberto = withAvailability(evento)
  if (!aberto.inscricoes_abertas) {
    throw new InscricaoError(
      evento.estado === 'CANCELADO'
        ? 'Este evento foi cancelado.'
        : evento.prazo_inscricao && new Date(evento.prazo_inscricao) <= new Date()
          ? 'As manifestações de interesse para este evento já encerraram.'
          : 'Este evento já não aceita inscrições.'
    )
  }

  // Só para quem serve: nem interesse nem participação de quem não serve
  if (evento.apenas_servos && !(await eServo(pessoaId, t))) {
    throw new InscricaoError('Este evento é só para quem serve na igreja.', HTTP_STATUS.FORBIDDEN, 403)
  }

  const unique = [...new Set(tutelados.map(Number).filter(Boolean))]
  // Só os tutelados vão (por exemplo, um evento de crianças): o responsável não ocupa vaga
  const titular = estado !== 'PARTICIPA' || titularParticipa
  if (!titular && !unique.length) throw new InscricaoError('Escolha pelo menos um tutelado.')
  if (estado === 'PARTICIPA' && unique.length > 0) {
    if (!evento.permite_tutelados) throw new InscricaoError('Este evento não permite inscrever tutelados.')
    for (const id of unique) {
      if (!(await pessoaDB.isResponsavel(pessoaId, id, t))) {
        throw new InscricaoError('Só pode inscrever os seus tutelados.')
      }
    }
    // O mesmo tutelado não entra duas vezes (por exemplo, inscrito pelo pai e pela mãe)
    const taken = await t.oneOrNone(
      `SELECT d.nome FROM inscricao_dependentes idp JOIN inscricoes i ON i.id = idp.inscricao_id
       JOIN pessoas d ON d.id = idp.dependente_id
       WHERE idp.evento_id = $1 AND idp.dependente_id = ANY($2::int[]) AND i.pessoa_id IS DISTINCT FROM $3 AND i.estado = 'PARTICIPA'`,
      [eventoId, unique, pessoaId]
    )
    if (taken) throw new InscricaoError(`${taken.nome} já foi inscrito(a) por outro responsável.`)
  }

  const current = await t.oneOrNone(
    `SELECT i.id, i.estado, i.titular_participa, (SELECT count(*)::int FROM inscricao_dependentes WHERE inscricao_id = i.id) AS tutelados
     FROM inscricoes i WHERE i.evento_id = $1 AND i.pessoa_id = $2`,
    [eventoId, pessoaId]
  )

  if (estado === 'PARTICIPA' && evento.vagas != null) {
    const jaOcupa = current?.estado === 'PARTICIPA' ? (current.titular_participa ? 1 : 0) + current.tutelados : 0
    const precisa = (titular ? 1 : 0) + unique.length
    const restantes = evento.vagas - evento.ocupadas + jaOcupa
    if (precisa > restantes) {
      throw new InscricaoError(
        restantes <= 0
          ? 'Evento lotado: já não há vagas.'
          : `Só ${restantes === 1 ? 'resta 1 vaga' : `restam ${restantes} vagas`}. Inscreva menos pessoas.`,
        HTTP_STATUS.EVENTO_LOTADO,
        409
      )
    }
  }

  const inscricao = await t.one(
    `INSERT INTO inscricoes (evento_id, pessoa_id, estado, inscrito_por, titular_participa)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (evento_id, pessoa_id) DO UPDATE SET estado = $3, inscrito_por = $4, titular_participa = $5, atualizado_em = now()
     RETURNING id`,
    [eventoId, pessoaId, estado, inscritoPor, titular]
  )
  await t.none('DELETE FROM inscricao_dependentes WHERE inscricao_id = $1', [inscricao.id])
  if (estado === 'PARTICIPA' && unique.length > 0) {
    await t.none(
      'INSERT INTO inscricao_dependentes (inscricao_id, evento_id, dependente_id) SELECT $1, $2, unnest($3::int[])',
      [inscricao.id, eventoId, unique]
    )
  }
  return { evento, inscricaoId: inscricao.id as number, eraNova: !current || current.estado === 'CANCELADO' }
}

const handleInscricaoError = (response: HandleResponse, error: unknown) => {
  if (error instanceof InscricaoError) return response.personalized(error.code, error.status, error.message)
  throw error
}

/** Aviso aos administradores que o pediram (inscrições e cancelamentos). */
const notifyAdminsInscricao = async (titulo: string, mensagem: string, eventoId: number) => {
  const admins = await db.any(
    `SELECT c.pessoa_id FROM contas c WHERE c.papel = 'ADMIN' AND c.status = 'CONFIRMADA' AND c.notificar_inscricoes
       AND ${contaPodeSql('c', '$1')}`,
    ['eventos.ver']
  )
  await notifyPessoas(admins.map((a) => a.pessoa_id), 'INSCRICAO', titulo, mensagem, { evento_id: String(eventoId) })
}

/** POST /api/eventos/:id/participar { tutelados?: number[], eu?: boolean } — eu: false, só vão os tutelados. */
export const participate = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  try {
    const result = await db.tx((t) =>
      inscrever(t, {
        eventoId: Number(req.params.id),
        pessoaId: user.pessoa_id,
        estado: 'PARTICIPA',
        tutelados: Array.isArray(req.body?.tutelados) ? req.body.tutelados : [],
        inscritoPor: user.pessoa_id,
        titularParticipa: req.body?.eu !== false,
      })
    )
    const n = Array.isArray(req.body?.tutelados) ? req.body.tutelados.length : 0
    void notifyAdminsInscricao(
      'Nova inscrição',
      req.body?.eu === false
        ? `${user.nome} inscreveu ${n === 1 ? '1 tutelado' : `${n} tutelados`} em ${result.evento.titulo}.`
        : `${user.nome}${n ? ` (+${n})` : ''} vai participar em ${result.evento.titulo}.`,
      result.evento.id
    )
    return response.sucess(await myInscription(result.evento.id, user.pessoa_id))
  } catch (error) {
    return handleInscricaoError(response, error)
  }
}

/** POST /api/eventos/:id/interesse — "Tenho interesse" (não ocupa vaga; recebe o lembrete da véspera). */
export const interest = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  try {
    const result = await db.tx((t) =>
      inscrever(t, {
        eventoId: Number(req.params.id),
        pessoaId: user.pessoa_id,
        estado: 'INTERESSADO',
        tutelados: [],
        inscritoPor: user.pessoa_id,
      })
    )
    return response.sucess(await myInscription(result.evento.id, user.pessoa_id))
  } catch (error) {
    return handleInscricaoError(response, error)
  }
}

/** DELETE /api/eventos/:id/inscricao — cancelar a minha participação (até ao início do evento). */
export const cancel = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const evento = await findEvento(Number(req.params.id))
  if (!evento) return response.notFound('Evento não encontrado.')
  if (new Date(evento.inicio) <= new Date()) return response.badRequest('O evento já começou.')
  const row = await db.oneOrNone(
    `UPDATE inscricoes SET estado = 'CANCELADO', atualizado_em = now()
     WHERE evento_id = $1 AND pessoa_id = $2 AND estado <> 'CANCELADO' RETURNING id`,
    [evento.id, user.pessoa_id]
  )
  if (!row) return response.notFound('Não está inscrito neste evento.')
  await db.none('DELETE FROM inscricao_dependentes WHERE inscricao_id = $1', [row.id])
  void notifyAdminsInscricao('Inscrição cancelada', `${user.nome} cancelou a participação em ${evento.titulo}.`, evento.id)
  return response.sucess(null)
}

/**
 * POST /api/eventos/:id/inscrever { pessoa_id, tutelados? } (administrador ou servo) — inscreve um
 * membro sem conta, em nome dele. Os administradores podem inscrever qualquer membro.
 */
export const enrollOther = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const pessoa = await db.oneOrNone(
    `SELECT p.id, p.nome, (c.id IS NOT NULL) AS tem_conta FROM pessoas p LEFT JOIN contas c ON c.pessoa_id = p.id
     WHERE p.id = $1 AND p.tipo = 'MEMBRO' AND p.estado = 'ATIVO'`,
    [req.body.pessoa_id]
  )
  if (!pessoa) return response.badRequest('Membro não encontrado.')
  if (pessoa.tem_conta && !pode(user, 'eventos.gerir')) {
    return response.forbidden('Este membro tem conta: ele próprio pode inscrever-se na app.')
  }
  try {
    const result = await db.tx(async (t) => {
      const r = await inscrever(t, {
        eventoId: Number(req.params.id),
        pessoaId: pessoa.id,
        estado: 'PARTICIPA',
        tutelados: Array.isArray(req.body.tutelados) ? req.body.tutelados : [],
        inscritoPor: user.pessoa_id,
      })
      await audit(user.pessoa_id, 'INSCREVER_MEMBRO', 'inscricao', r.inscricaoId, { evento_id: r.evento.id, pessoa_id: pessoa.id }, t)
      return r
    })
    return response.sucess(await myInscription(result.evento.id, pessoa.id))
  } catch (error) {
    return handleInscricaoError(response, error)
  }
}

/** GET /api/eventos/:id/inscritos?filial_id=&estado=&page= (administradores e responsáveis do evento) — lista nominal com tutelados e quem inscreveu. */
export const inscritos = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const evento = await findEvento(Number(req.params.id))
  if (!evento) return response.notFound('Evento não encontrado.')
  const user = sessionUser(res)
  const responde = evento.estado !== 'RASCUNHO' && evento.responsaveis.some((r: { id: number }) => r.id === user.pessoa_id)
  if (!pode(user, 'eventos.ver') && !responde) {
    return response.forbidden('Só os administradores e os responsáveis do evento podem ver os inscritos.')
  }
  const { page, limit, offset } = pageParams(req)
  const filtros = {
    id: evento.id,
    estados: ['PARTICIPA', 'INTERESSADO', 'LISTA_ESPERA'].includes(String(req.query.estado))
      ? [String(req.query.estado)]
      : ['PARTICIPA', 'INTERESSADO'],
    filial_id: Number(req.query.filial_id) || 0,
  }
  // Total de pessoas (com os tutelados) de todas as páginas
  const { pessoas } = await db.one(
    `SELECT count(DISTINCT i.id) FILTER (WHERE i.titular_participa)::int + count(idp.inscricao_id)::int AS pessoas
     FROM inscricoes i LEFT JOIN pessoas p ON p.id = i.pessoa_id LEFT JOIN inscricao_dependentes idp ON idp.inscricao_id = i.id
     WHERE i.evento_id = $<id> AND i.estado = ANY($<estados>::text[]) AND ($<filial_id> = 0 OR p.filial_id = $<filial_id>)`,
    filtros
  )
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, i.id, i.pessoa_id, p.nome, p.telemovel, p.foto, f.nome AS filial, i.estado, i.presente, i.titular_participa, i.criado_em,
       i.inscrito_por, ip.nome AS inscrito_por_nome, (i.inscrito_por IS DISTINCT FROM i.pessoa_id) AS inscrito_por_outro,
       (c.id IS NOT NULL) AS tem_conta,
       (c.id IS NOT NULL AND EXISTS (SELECT 1 FROM fcm_tokens t WHERE t.conta_id = c.id)) AS recebe_push,
       COALESCE((SELECT json_agg(json_build_object('id', d.id, 'nome', d.nome, 'idade',
                 date_part('year', age(d.data_nascimento))::int, 'observacoes', d.observacoes))
                 FROM inscricao_dependentes idp LEFT JOIN pessoas d ON d.id = idp.dependente_id WHERE idp.inscricao_id = i.id), '[]') AS tutelados
     FROM inscricoes i
     LEFT JOIN pessoas p ON p.id = i.pessoa_id
     LEFT JOIN filiais f ON f.id = p.filial_id
     LEFT JOIN pessoas ip ON ip.id = i.inscrito_por
     LEFT JOIN contas c ON c.pessoa_id = p.id
     WHERE i.evento_id = $<id> AND i.estado = ANY($<estados>::text[])
       AND ($<filial_id> = 0 OR p.filial_id = $<filial_id>)
     ORDER BY i.estado, p.nome, i.id LIMIT $<limit> OFFSET $<offset>`,
    { ...filtros, limit, offset }
  )
  const { data, pagination } = paginated(rows, page, limit)
  return response.sucess({ evento: withAvailability(evento), inscritos: data, pessoas, pagination })
}

/** DELETE /api/eventos/:id/inscricoes/:inscricaoId (admin) — retirar uma inscrição. */
export const removeInscription = async (req: Request, res: Response) => {
  const row = await db.oneOrNone(
    "UPDATE inscricoes SET estado = 'CANCELADO', atualizado_em = now() WHERE id = $1 AND evento_id = $2 RETURNING id",
    [req.params.inscricaoId, req.params.id]
  )
  if (!row) return new HandleResponse(req, res).notFound('Inscrição não encontrada.')
  await db.none('DELETE FROM inscricao_dependentes WHERE inscricao_id = $1', [row.id])
  await audit(sessionUser(res).pessoa_id, 'RETIRAR_INSCRICAO', 'inscricao', row.id)
  return new HandleResponse(req, res).sucess(null)
}
