import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { audit } from '../utils/audit'
import { notifyAdmins } from '../utils/notify'

/** Limite por pessoa, para a administração não ser inundada de avisos. */
const MAX_POR_HORA = 10

/** Tipo de mensagem, escolhido por quem a envia: acção na auditoria e aviso aos administradores. */
const TIPOS: Record<string, { acao: string; titulo: string; frase: string }> = {
  ASSISTENCIA: { acao: 'ENVIAR_PEDIDO_ASSISTENCIA', titulo: 'Novo pedido de assistência', frase: 'enviou um pedido de assistência' },
  SUGESTAO: { acao: 'ENVIAR_SUGESTAO', titulo: 'Nova sugestão', frase: 'enviou uma sugestão' },
  OCORRENCIA: { acao: 'ENVIAR_OCORRENCIA', titulo: 'Nova ocorrência', frase: 'reportou uma ocorrência' },
}

/** POST /api/mensagens { tipo: ASSISTENCIA | SUGESTAO | OCORRENCIA, texto } — qualquer pessoa com conta escreve à administração. */
export const create = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const { count } = await db.one(
    "SELECT count(*)::int FROM mensagens WHERE autor_id = $1 AND criado_em > now() - interval '1 hour'",
    [user.pessoa_id]
  )
  if (count >= MAX_POR_HORA) {
    return response.personalized(429, 'TOO_MANY_REQUESTS', 'Já enviou várias mensagens. Aguarde um pouco e tente novamente.')
  }
  const { tipo } = req.body
  const anonima = req.body.anonima === true
  const row = await db.one(
    'INSERT INTO mensagens (tipo, texto, autor_id, anonima) VALUES ($1, $2, $3, $4) RETURNING id, tipo, texto, estado, anonima, criado_em',
    [tipo, String(req.body.texto).trim(), user.pessoa_id, anonima]
  )
  // Anónima: a auditoria, que os administradores lêem, também não liga a mensagem à pessoa
  await audit(anonima ? null : user.pessoa_id, TIPOS[tipo].acao, 'mensagem', row.id, anonima ? { anonima: true } : undefined)
  // O texto não vai no aviso: uma mensagem pode ser delicada e os avisos aparecem no ecrã bloqueado
  void notifyAdmins(
    'MENSAGEM',
    TIPOS[tipo].titulo,
    `${anonima ? 'Alguém, de forma anónima,' : user.nome} ${TIPOS[tipo].frase}.`,
    { mensagem_id: String(row.id) },
    user.pessoa_id
  )
  return response.created(row)
}

/** GET /api/mensagens/minhas — o que eu enviei e em que estado está. */
export const mine = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, id, tipo, texto, estado, anonima, criado_em, tratada_em
     FROM mensagens WHERE autor_id = $1 ORDER BY criado_em DESC, id DESC LIMIT $2 OFFSET $3`,
    [sessionUser(res).pessoa_id, limit, offset]
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}

/** GET /api/mensagens?estado=&tipo= (admin) */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, m.id, m.tipo, m.texto, m.estado, m.anonima, m.criado_em, m.tratada_em,
       CASE WHEN m.anonima THEN NULL ELSE m.autor_id END AS autor_id, p.nome AS autor, p.foto AS autor_foto, p.telemovel AS autor_telemovel, p.email AS autor_email,
       f.nome AS filial, t.nome AS tratada_por_nome
     FROM mensagens m
     -- Anónima: nada de quem a enviou chega à administração
     LEFT JOIN pessoas p ON p.id = m.autor_id AND NOT m.anonima
     LEFT JOIN filiais f ON f.id = p.filial_id
     LEFT JOIN pessoas t ON t.id = m.tratada_por
     WHERE ($<estado> = '' OR m.estado = $<estado>) AND ($<tipo> = '' OR m.tipo = $<tipo>)
     ORDER BY m.criado_em DESC, m.id DESC LIMIT $<limit> OFFSET $<offset>`,
    {
      estado: ['NOVA', 'TRATADA'].includes(String(req.query.estado)) ? String(req.query.estado) : '',
      tipo: Object.keys(TIPOS).includes(String(req.query.tipo)) ? String(req.query.tipo) : '',
      limit,
      offset,
    }
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}

/** PATCH /api/mensagens/:id/estado { estado: NOVA | TRATADA } (admin) */
export const setEstado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const { estado } = req.body
  if (!['NOVA', 'TRATADA'].includes(estado)) return response.badRequest('Estado inválido.')
  const tratada = estado === 'TRATADA'
  const user = sessionUser(res)
  const row = await db.oneOrNone(
    `UPDATE mensagens SET estado = $2, tratada_por = $3, tratada_em = CASE WHEN $4 THEN now() END
     WHERE id = $1 RETURNING id, estado`,
    [Number(req.params.id), estado, tratada ? user.pessoa_id : null, tratada]
  )
  if (!row) return response.notFound('Mensagem não encontrada.')
  await audit(user.pessoa_id, tratada ? 'TRATAR_MENSAGEM' : 'REABRIR_MENSAGEM', 'mensagem', row.id)
  return response.sucess(row)
}
