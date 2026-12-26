import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { audit } from '../utils/audit'
import { pode } from '../utils/permissoes'
import { paginaVisor } from '../utils/storage/visor'
import { apagarDocumento, caminhoDocumento, formatoDe, guardarDocumento, ligacao, ligacaoValida, mimeDe } from '../utils/storage/documentos'

const COLUNAS = `d.id, d.nome, d.descricao, d.notas, d.data_expediente, d.tipo_id, t.nome AS tipo, d.situacao, d.estado, d.formato, d.ficheiro_nome,
  d.tamanho, d.submetido_em, d.submetido_por, p.nome AS submetido_por_nome, p.foto AS submetido_por_foto`
const FROM = `FROM documentos d JOIN tipos_documento t ON t.id = d.tipo_id LEFT JOIN pessoas p ON p.id = d.submetido_por`

/** GET /api/documentos?q=&tipo_id=&formato=&ver=&page= (administradores e servos)
 * ver: vazio = activos; PENDENTE ou ACEITE = só esses, entre os activos; DESCARTADO */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, ${COLUNAS} ${FROM}
     WHERE ($<tipo_id> = 0 OR d.tipo_id = $<tipo_id>) AND ($<formato> = '' OR d.formato = $<formato>)
       AND d.estado = CASE WHEN $<ver> = 'DESCARTADO' THEN 'DESCARTADO' ELSE 'ATIVO' END
       AND ($<ver> NOT IN ('PENDENTE', 'ACEITE') OR d.situacao = $<ver>)
       AND ($<q> = '' OR concat_ws(' ', d.nome, d.descricao, d.notas, p.nome) ILIKE '%' || $<q> || '%')
     ORDER BY d.submetido_em DESC, d.id DESC LIMIT $<limit> OFFSET $<offset>`,
    {
      tipo_id: Number(req.query.tipo_id) || 0,
      formato: String(req.query.formato ?? ''),
      ver: String(req.query.ver ?? ''),
      q: String(req.query.q ?? '').trim().replace(/[\\%_]/g, '\\$&'),
      limit,
      offset,
    }
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}

const find = (id: unknown) => db.oneOrNone(`SELECT ${COLUNAS}, d.ficheiro ${FROM} WHERE d.id = $1`, [Number(id) || 0])
const semFicheiro = ({ ficheiro: _ficheiro, ...doc }: any) => doc

export const detail = async (req: Request, res: Response) => {
  const doc = await find(req.params.id)
  if (!doc) return new HandleResponse(req, res).notFound('Documento não encontrado.')
  return new HandleResponse(req, res).sucess(semFicheiro(doc))
}

const validar = async (body: any) => {
  const erros: Record<string, string> = {}
  const texto = (v: unknown) => String(v ?? '').trim()
  const data = {
    nome: texto(body.nome),
    descricao: texto(body.descricao),
    notas: texto(body.notas) || null,
    tipo_id: Number(body.tipo_id) || 0,
    data_expediente: texto(body.data_expediente),
  }
  if (!data.nome) erros.nome = 'Indique o nome do documento.'
  else if (data.nome.length > 200) erros.nome = 'O nome pode ter no máximo 200 caracteres.'
  if (!data.descricao) erros.descricao = 'Indique a descrição.'
  else if (data.descricao.length > 2000) erros.descricao = 'A descrição pode ter no máximo 2000 caracteres.'
  if (data.notas && data.notas.length > 2000) erros.notas = 'As notas podem ter no máximo 2000 caracteres.'
  if (!data.data_expediente) erros.data_expediente = 'Indique a data do expediente.'
  else {
    const d = new Date(`${data.data_expediente}T00:00:00Z`)
    // 31 de Fevereiro: o JavaScript passaria para Março
    const real = /^\d{4}-\d{2}-\d{2}$/.test(data.data_expediente) && !isNaN(d.getTime()) && d.toISOString().startsWith(data.data_expediente)
    if (!real || d.getUTCFullYear() < 1900) erros.data_expediente = 'Indique uma data válida.'
    else if (d.getTime() > Date.now() + 2 * 3600_000) erros.data_expediente = 'A data do expediente não pode ser no futuro.'
  }
  if (!data.tipo_id || !(await db.oneOrNone('SELECT id FROM tipos_documento WHERE id = $1', [data.tipo_id]))) {
    erros.tipo_id = 'Escolha o tipo de documento.'
  }
  return { data, erros }
}

/** Lê o ficheiro enviado. O nome chega em latin1 pelo multipart: os acentos têm de ser repostos. A app envia-o à parte (ficheiro_nome). */
const lerFicheiro = (req: Request) => {
  if (!req.file) return null
  const original = String(req.body.ficheiro_nome || '') || Buffer.from(req.file.originalname, 'latin1').toString('utf8')
  const nome = original.replace(/[\\/\r\n]/g, '_').slice(-255)
  return { nome, buffer: req.file.buffer, tamanho: req.file.size, formato: formatoDe(nome, req.file.buffer) }
}
const FORMATO_INVALIDO = 'O ficheiro tem de ser uma imagem (JPG, PNG, WebP), PDF, Word ou Excel.'

/** POST /api/documentos (multipart, campo ficheiro) — quem submete e a data de submissão são automáticos. */
export const create = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const { data, erros } = await validar(req.body)
  const f = lerFicheiro(req)
  if (!f) erros.ficheiro = 'Escolha o ficheiro.'
  else if (!f.formato) erros.ficheiro = FORMATO_INVALIDO
  if (!f || Object.keys(erros).length) return response.badRequest(erros)

  const ficheiro = await guardarDocumento(f.nome, f.buffer)
  try {
    const { id } = await db.one(
      `INSERT INTO documentos (tipo_id, nome, descricao, notas, data_expediente, ficheiro, ficheiro_nome, formato, tamanho, submetido_por)
       VALUES ($<tipo_id>, $<nome>, $<descricao>, $<notas>, $<data_expediente>, $<ficheiro>, $<ficheiro_nome>, $<formato>, $<tamanho>, $<autor>)
       RETURNING id`,
      { ...data, ficheiro, ficheiro_nome: f.nome, formato: f.formato, tamanho: f.tamanho, autor: user.pessoa_id }
    )
    await audit(user.pessoa_id, 'SUBMETER_DOCUMENTO', 'documento', id, { nome: data.nome })
    return response.created(semFicheiro(await find(id)))
  } catch (error) {
    await apagarDocumento(ficheiro)
    throw error
  }
}

const JA_ACEITE = 'O documento já foi aceite. Para o alterar, fale com a administração, que o pode deixar pendente.'

/** PUT /api/documentos/:id (multipart; ficheiro opcional) — quem o submeteu ou um administrador, só enquanto está pendente. */
export const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const antes = await find(req.params.id)
  if (!antes) return response.notFound('Documento não encontrado.')
  if (!pode(user, 'documentos.gerir') && antes.submetido_por !== user.pessoa_id) {
    return response.forbidden('Só quem submeteu o documento ou um administrador o pode editar.')
  }
  if (antes.estado === 'DESCARTADO') return response.conflict('O documento está descartado e não pode ser editado.')
  if (antes.situacao === 'ACEITE') return response.conflict(JA_ACEITE)
  const { data, erros } = await validar(req.body)
  const f = lerFicheiro(req)
  if (f && !f.formato) erros.ficheiro = FORMATO_INVALIDO
  if (Object.keys(erros).length) return response.badRequest(erros)

  const novo = f ? await guardarDocumento(f.nome, f.buffer) : null
  let gravado: { id: number } | null
  try {
    gravado = await db.oneOrNone(
      `UPDATE documentos SET tipo_id = $<tipo_id>, nome = $<nome>, descricao = $<descricao>, notas = $<notas>,
         data_expediente = $<data_expediente>, ficheiro = $<ficheiro>, ficheiro_nome = $<ficheiro_nome>, formato = $<formato>,
         tamanho = $<tamanho>, atualizado_em = now()
       WHERE id = $<id> AND situacao = 'PENDENTE' AND estado = 'ATIVO' RETURNING id`,
      {
        ...data,
        id: antes.id,
        ficheiro: novo ?? antes.ficheiro,
        ficheiro_nome: f?.nome ?? antes.ficheiro_nome,
        formato: f?.formato ?? antes.formato,
        tamanho: f?.tamanho ?? antes.tamanho,
      }
    )
  } catch (error) {
    if (novo) await apagarDocumento(novo)
    throw error
  }
  if (!gravado) {
    // Foi aceite ou descartado enquanto se editava
    if (novo) await apagarDocumento(novo)
    return response.conflict('O documento foi aceite ou descartado entretanto e já não pode ser editado.')
  }
  await audit(user.pessoa_id, 'EDITAR_DOCUMENTO', 'documento', antes.id, {
    nome: data.nome,
    // Nada se apaga: o ficheiro anterior continua em storage/documentos
    ...(novo && { ficheiro_anterior: antes.ficheiro, ficheiro_anterior_nome: antes.ficheiro_nome }),
  })
  return response.sucess(semFicheiro(await find(antes.id)))
}

const ACCOES: Record<string, { set: string; se: string; auditoria: string; recusa: string }> = {
  ACEITAR: { set: "situacao = 'ACEITE'", se: "situacao = 'PENDENTE' AND estado = 'ATIVO'", auditoria: 'ACEITAR_DOCUMENTO', recusa: 'Só se aceita um documento activo e pendente.' },
  DEIXAR_PENDENTE: { set: "situacao = 'PENDENTE'", se: "situacao = 'ACEITE' AND estado = 'ATIVO'", auditoria: 'DEIXAR_PENDENTE_DOCUMENTO', recusa: 'Só se deixa pendente um documento activo que já foi aceite.' },
  DESCARTAR: { set: "estado = 'DESCARTADO'", se: "estado = 'ATIVO'", auditoria: 'DESCARTAR_DOCUMENTO', recusa: 'O documento já está descartado.' },
  REATIVAR: { set: "estado = 'ATIVO'", se: "estado = 'DESCARTADO'", auditoria: 'REATIVAR_DOCUMENTO', recusa: 'O documento já está activo.' },
}

/** PATCH /api/documentos/:id/estado { accao } (admin) */
export const mudarEstado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const accao = Object.prototype.hasOwnProperty.call(ACCOES, req.body.accao) ? ACCOES[req.body.accao] : null
  if (!accao) return response.badRequest('Acção inválida.')
  const doc = await find(req.params.id)
  if (!doc) return response.notFound('Documento não encontrado.')
  const row = await db.oneOrNone(`UPDATE documentos SET ${accao.set} WHERE id = $1 AND ${accao.se} RETURNING id`, [doc.id])
  if (!row) return response.conflict(accao.recusa)
  await audit(sessionUser(res).pessoa_id, accao.auditoria, 'documento', doc.id, { nome: doc.nome })
  return response.sucess(semFicheiro(await find(doc.id)))
}

/** GET /api/documentos/:id/ligacao (administradores e servos) — endereço que abre o ficheiro durante 5 minutos. */
export const link = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const doc = await find(req.params.id)
  if (!doc) return response.notFound('Documento não encontrado.')
  return response.sucess(ligacao(doc.id))
}

/** GET /api/documentos/:id/ficheiro?exp=&sig= — sem sessão, mas só com uma ligação válida. */
export const file = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id) || 0
  if (!ligacaoValida(id, Number(req.query.exp) || 0, String(req.query.sig ?? ''))) {
    return response.forbidden('Esta ligação expirou. Abra o documento outra vez.')
  }
  const doc = await find(id)
  const full = doc && caminhoDocumento(doc.ficheiro)
  if (!full) return response.notFound('Ficheiro não encontrado.')
  // Imagens e PDF abrem no navegador; Word e Excel descarregam-se
  const modo = ['IMAGEM', 'PDF'].includes(doc.formato) && req.query.baixar !== '1' ? 'inline' : 'attachment'
  const ascii = doc.ficheiro_nome.normalize('NFD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_')
  const utf8 = encodeURIComponent(doc.ficheiro_nome).replace(/['()*]/g, (c: string) => `%${c.charCodeAt(0).toString(16)}`)
  return res.sendFile(full, {
    headers: {
      'Content-Type': mimeDe(doc.ficheiro),
      'Content-Disposition': `${modo}; filename="${ascii}"; filename*=UTF-8''${utf8}`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** GET /api/documentos/:id/ver?exp=&sig= — página que mostra o documento dentro da app. */
export const view = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id) || 0
  const exp = Number(req.query.exp) || 0
  const sig = String(req.query.sig ?? '')
  if (!ligacaoValida(id, exp, sig)) return response.forbidden('Esta ligação expirou. Abra o documento outra vez.')
  const doc = await find(id)
  const full = doc && caminhoDocumento(doc.ficheiro)
  if (!full) return response.notFound('Ficheiro não encontrado.')
  const { html, csp } = await paginaVisor(doc, full, `/api/documentos/${id}/ficheiro?exp=${exp}&sig=${sig}`)
  return res.set({ 'Content-Security-Policy': csp, 'Cache-Control': 'private, no-store' }).type('html').send(html)
}

/** GET /api/documentos/tipos */
export const listTipos = async (req: Request, res: Response) => {
  const rows = await db.any(
    'SELECT t.id, t.nome, (SELECT count(*)::int FROM documentos d WHERE d.tipo_id = t.id) AS total FROM tipos_documento t ORDER BY t.nome'
  )
  return new HandleResponse(req, res).sucess(rows)
}

/** POST /api/documentos/tipos e PUT /api/documentos/tipos/:id (admin) */
export const saveTipo = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id) || 0
  const nome = String(req.body.nome ?? '').trim()
  if (!nome) return response.badRequest({ nome: 'Indique o nome do tipo de documento.' })
  if (nome.length > 100) return response.badRequest({ nome: 'O nome pode ter no máximo 100 caracteres.' })
  if (await db.oneOrNone('SELECT id FROM tipos_documento WHERE lower(nome) = lower($1) AND id <> $2', [nome, id])) {
    return response.conflict('Já existe um tipo de documento com este nome.')
  }
  const row = id
    ? await db.oneOrNone('UPDATE tipos_documento SET nome = $2 WHERE id = $1 RETURNING id, nome', [id, nome])
    : await db.one('INSERT INTO tipos_documento (nome) VALUES ($1) RETURNING id, nome', [nome])
  if (!row) return response.notFound('Tipo de documento não encontrado.')
  await audit(sessionUser(res).pessoa_id, id ? 'EDITAR_TIPO_DOCUMENTO' : 'CRIAR_TIPO_DOCUMENTO', 'tipo_documento', row.id, { nome })
  return id ? response.sucess(row) : response.created(row)
}
