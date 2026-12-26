import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { EVENTO_COLUMNS, EVENTO_FROM, withAvailability } from '../database/queries/eventos'
import perfisDB, { alcanca, type Perfil } from '../database/queries/perfis'
import type { SessionUser } from '../types'
import { audit } from '../utils/audit'
import { notifyPessoas } from '../utils/notify'
import { type Permissao, pode } from '../utils/permissoes'
import { isLastAdmin } from './membros'

/** GET /api/admin/painel — resumo para o painel do site: só os números dos módulos que o perfil deixa ver. */
export const dashboard = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const totais = await db.one(
    `SELECT
       (SELECT count(*) FROM pessoas p WHERE p.tipo = 'MEMBRO' AND p.estado = 'ATIVO'
         AND NOT EXISTS (SELECT 1 FROM contas cp WHERE cp.pessoa_id = p.id AND cp.status = 'PENDENTE'))::int AS membros,
       (SELECT count(*) FROM contas c JOIN pessoas p ON p.id = c.pessoa_id WHERE c.status = 'PENDENTE' AND p.estado = 'ATIVO')::int AS contas_pendentes,
       (SELECT count(*) FROM contas c JOIN pessoas p ON p.id = c.pessoa_id WHERE c.status = 'CONFIRMADA' AND p.estado = 'ATIVO')::int AS com_conta,
       (SELECT count(*) FROM servicos WHERE estado = 'PENDENTE')::int AS pedidos_servico,
       (SELECT count(*) FROM pedidos_eliminacao WHERE estado = 'PENDENTE')::int AS pedidos_eliminacao,
       (SELECT count(*) FROM mensagens WHERE estado = 'NOVA')::int AS mensagens_novas,
       (SELECT count(*) FROM multimedia WHERE estado = 'PUBLICADO')::int AS multimedia`
  )
  const visiveis = Object.entries(totais).filter(([total]) => pode(user, PERMISSAO_DO_TOTAL[total]))
  const proximosEventos = pode(user, 'eventos.ver')
    ? await db.any(
        `SELECT ${EVENTO_COLUMNS} ${EVENTO_FROM}
         WHERE e.tipo = 'EVENTO' AND e.estado = 'PUBLICADO' AND e.inicio >= now() ORDER BY e.inicio LIMIT 5`
      )
    : []
  return new HandleResponse(req, res).sucess({
    totais: Object.fromEntries(visiveis),
    proximos_eventos: proximosEventos.map(withAvailability),
  })
}

const PERMISSAO_DO_TOTAL: Record<string, Permissao> = {
  membros: 'membros.ver',
  contas_pendentes: 'membros.ver',
  com_conta: 'membros.ver',
  pedidos_servico: 'servicos.ver',
  pedidos_eliminacao: 'eliminacoes.gerir',
  mensagens_novas: 'mensagens.ver',
  multimedia: 'multimedia.ver',
}

/** GET /api/admin/administradores — editavel: se quem pede lhe pode mudar o perfil ou retirar. */
export const listAdmins = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const rows = await db.any(
    `SELECT p.id, p.nome, p.foto, c.login, c.ultimo_acesso, c.perfil_id,
       (c.status = 'CONFIRMADA' AND p.estado = 'ATIVO') AS activo
     FROM contas c JOIN pessoas p ON p.id = c.pessoa_id WHERE c.papel = 'ADMIN' ORDER BY p.nome, p.id`
  )
  const perfis = new Map((await perfisDB.list()).map((p) => [p.id, p]))
  const gerais = rows.filter((a) => a.activo && perfis.get(a.perfil_id)?.geral)
  return new HandleResponse(req, res).sucess(
    rows.map((a) => {
      const perfil = perfis.get(a.perfil_id) ?? null
      return {
        ...a,
        perfil: perfil?.nome ?? null,
        geral: !!perfil?.geral,
        unico: gerais.length === 1 && gerais[0].id === a.id,
        editavel: alcanca(user, perfil),
      }
    })
  )
}

const PERFIL_INVALIDO = 'Escolha um perfil de acesso activo.'
const PERFIL_ACIMA = 'Só pode dar perfis com permissões iguais ou menores do que as suas.'
const ADMIN_ACIMA = 'Este administrador tem mais permissões do que as suas.'

/** Lê o perfil pedido e confirma que quem pede o pode dar. */
const lerPerfil = async (req: Request, res: Response): Promise<{ perfil: Perfil } | { erro: Response }> => {
  const response = new HandleResponse(req, res)
  const perfil = await perfisDB.findById(Number(req.body.perfil_id) || 0)
  if (!perfil?.ativo) return { erro: response.badRequest({ perfil_id: PERFIL_INVALIDO }) }
  if (!alcanca(sessionUser(res), perfil)) return { erro: response.forbidden(PERFIL_ACIMA) }
  return { perfil }
}

/** POST /api/admin/administradores { pessoa_id, perfil_id } — torna administrador um membro com conta. */
export const addAdmin = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const lido = await lerPerfil(req, res)
  if ('erro' in lido) return lido.erro
  const { perfil } = lido
  // Só fiéis: mudar o perfil de quem já é administrador tem as suas próprias verificações (setPerfil)
  const row = await db.oneOrNone(
    `UPDATE contas c SET papel = 'ADMIN', perfil_id = $2 FROM pessoas p
     WHERE c.pessoa_id = p.id AND p.id = $1 AND c.papel = 'FIEL' AND c.status = 'CONFIRMADA' AND p.estado = 'ATIVO' RETURNING p.id, p.nome`,
    [req.body.pessoa_id, perfil.id]
  )
  if (!row) return response.badRequest('Só um membro com conta activa, e que ainda não seja administrador, pode ser adicionado.')
  await audit(sessionUser(res).pessoa_id, 'ADICIONAR_ADMIN', 'pessoa', row.id, { perfil: perfil.nome })
  void notifyPessoas([row.id], 'ADMIN', 'É administrador', `Passou a ser administrador da plataforma da igreja, com o perfil “${perfil.nome}”.`)
  return response.created(row)
}

/**
 * Muda a conta de um administrador (perfil novo, ou null para o retirar), um de cada vez: dois ao mesmo tempo
 * não podem deixar a igreja sem administrador geral.
 */
const mudarAdmin = (user: SessionUser, id: number, perfil: Perfil | null) =>
  db.tx(async (t) => {
    await t.any("SELECT id FROM contas WHERE papel = 'ADMIN' ORDER BY id FOR UPDATE")
    const actual = await perfisDB.findByPessoa(id, t)
    if (!actual) return 'NAO_ADMIN' as const
    if (!alcanca(user, actual)) return 'ACIMA' as const
    if (!perfil?.geral && (await isLastAdmin(id, t))) return 'ULTIMO' as const
    await t.none('UPDATE contas SET papel = $2, perfil_id = $3 WHERE pessoa_id = $1', [id, perfil ? 'ADMIN' : 'FIEL', perfil?.id ?? null])
    return actual
  })

/** PATCH /api/admin/administradores/:pessoaId { perfil_id } — muda o perfil de um administrador. */
export const setPerfil = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.pessoaId) || 0
  const lido = await lerPerfil(req, res)
  if ('erro' in lido) return lido.erro
  const antes = await mudarAdmin(sessionUser(res), id, lido.perfil)
  if (antes === 'NAO_ADMIN') return response.notFound('Este membro não é administrador.')
  if (antes === 'ACIMA') return response.forbidden(ADMIN_ACIMA)
  if (antes === 'ULTIMO') return response.badRequest('É o único administrador geral: dê esse perfil a outro antes de lho tirar.')
  await audit(sessionUser(res).pessoa_id, 'MUDAR_PERFIL_ADMIN', 'pessoa', id, { perfil: lido.perfil.nome, perfil_antes: antes.nome })
  return response.sucess({ id, perfil_id: lido.perfil.id })
}

/** DELETE /api/admin/administradores/:pessoaId — o sistema não deixa retirar o último administrador geral. */
export const removeAdmin = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.pessoaId) || 0
  const antes = await mudarAdmin(sessionUser(res), id, null)
  if (antes === 'NAO_ADMIN') return response.notFound('Este membro não é administrador.')
  if (antes === 'ACIMA') return response.forbidden(ADMIN_ACIMA)
  if (antes === 'ULTIMO') return response.badRequest('É o único administrador geral: adicione outro antes de o retirar.')
  await audit(sessionUser(res).pessoa_id, 'RETIRAR_ADMIN', 'pessoa', id)
  return response.sucess(null)
}

/** PATCH /api/admin/preferencias { notificar_inscricoes } — o administrador liga/desliga os avisos de inscrições. */
export const preferences = async (req: Request, res: Response) => {
  await db.none('UPDATE contas SET notificar_inscricoes = $2 WHERE id = $1', [
    sessionUser(res).conta_id,
    req.body.notificar_inscricoes !== false,
  ])
  return new HandleResponse(req, res).sucess({ notificar_inscricoes: req.body.notificar_inscricoes !== false })
}

/** GET /api/admin/pedidos-eliminacao?estado=PENDENTE */
export const deletionRequests = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, pe.*, t.nome AS tratado_por_nome, (pe.pessoa_id IS NOT NULL) AS existe
     FROM pedidos_eliminacao pe LEFT JOIN pessoas t ON t.id = pe.tratado_por
     WHERE ($1 = '' OR pe.estado = $1) ORDER BY pe.pedido_em DESC, pe.id DESC LIMIT $2 OFFSET $3`,
    [['PENDENTE', 'CONCLUIDO', 'RECUSADO'].includes(String(req.query.estado)) ? String(req.query.estado) : '', limit, offset]
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}

/** PATCH /api/admin/pedidos-eliminacao/:id/recusar — a eliminação em si faz-se em DELETE /api/membros/:id. */
export const refuseDeletion = async (req: Request, res: Response) => {
  const row = await db.oneOrNone(
    `UPDATE pedidos_eliminacao SET estado = 'RECUSADO', tratado_por = $2, tratado_em = now()
     WHERE id = $1 AND estado = 'PENDENTE' RETURNING *`,
    [req.params.id, sessionUser(res).pessoa_id]
  )
  if (!row) return new HandleResponse(req, res).notFound('Pedido não encontrado.')
  if (row.pessoa_id) {
    void notifyPessoas([row.pessoa_id], 'PEDIDO_ELIMINACAO', 'Pedido de eliminação', 'O seu pedido de eliminação da conta não foi aceite. Contacte a igreja.')
  }
  await audit(sessionUser(res).pessoa_id, 'RECUSAR_ELIMINACAO', 'pedido_eliminacao', row.id)
  return new HandleResponse(req, res).sucess(row)
}

/**
 * Nome do registo afectado, para a auditoria se ler sem ids. Fica vazio quando já foi eliminado e o nome não
 * foi guardado (é de propósito no caso das pessoas: eliminar apaga também o nome).
 */
const ALVO_SQL = `COALESCE(a.detalhes->>'nome', a.detalhes->>'titulo', CASE a.entidade
    WHEN 'pessoa' THEN (SELECT x.nome FROM pessoas x WHERE x.id = a.entidade_id)
    WHEN 'filial' THEN (SELECT x.nome FROM filiais x WHERE x.id = a.entidade_id)
    WHEN 'departamento' THEN (SELECT x.nome FROM departamentos x WHERE x.id = a.entidade_id)
    WHEN 'postagem' THEN (SELECT x.titulo FROM postagens x WHERE x.id = a.entidade_id)
    WHEN 'evento' THEN (SELECT x.titulo FROM eventos x WHERE x.id = a.entidade_id)
    WHEN 'multimedia' THEN (SELECT x.titulo FROM multimedia x WHERE x.id = a.entidade_id)
    WHEN 'serie' THEN (SELECT x.nome FROM series x WHERE x.id = a.entidade_id)
    WHEN 'tipo_culto' THEN (SELECT x.nome FROM tipos_culto x WHERE x.id = a.entidade_id)
    WHEN 'pedido_eliminacao' THEN (SELECT x.nome FROM pedidos_eliminacao x WHERE x.id = a.entidade_id)
    WHEN 'servico' THEN (SELECT x.nome || ' (' || d.nome || ')' FROM servicos s JOIN pessoas x ON x.id = s.pessoa_id
      JOIN departamentos d ON d.id = s.departamento_id WHERE s.id = a.entidade_id)
    WHEN 'inscricao' THEN (SELECT x.nome || ' (' || e.titulo || ')' FROM inscricoes i JOIN pessoas x ON x.id = i.pessoa_id
      JOIN eventos e ON e.id = i.evento_id WHERE i.id = a.entidade_id)
  END)`

/** GET /api/admin/auditoria — quem fez o quê e quando (também alimenta as últimas actividades do painel). */
export const auditLog = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, a.id, a.autor_id, p.nome AS autor, p.foto AS autor_foto, ${ALVO_SQL} AS alvo, a.acao, a.entidade, a.entidade_id, a.detalhes, a.data
     FROM auditoria a LEFT JOIN pessoas p ON p.id = a.autor_id ORDER BY a.data DESC, a.id DESC LIMIT $1 OFFSET $2`,
    [limit, offset]
  )
  return new HandleResponse(req, res).sucess(paginated(rows, page, limit))
}
