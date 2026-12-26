import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db, { DbTask } from '../database/connection'
import { anonymizeParticipations } from '../database/queries/eventos'
import { audit } from '../utils/audit'
import { notifyPessoas } from '../utils/notify'
import { deleteFile } from '../utils/storage/storage'
import { pode } from '../utils/permissoes'

/**
 * Prova de Membresia: o administrador pede-a (pessoas.membresia passa a FALSE em todos) e cada um confirma
 * que continua na igreja (volta a TRUE). Não muda nada na conta de quem não confirma. A app pergunta durante 1 mês
 * a contar do último pedido; depois, só administradores e servos confirmam.
 */
const ultimoPedido = (t: DbTask | typeof db = db): Promise<{ pedido_em: string | null; prazo: string | null; aberto: boolean }> =>
  t.one(
    `SELECT max(data) AS pedido_em, max(data) + interval '1 month' AS prazo,
       COALESCE(max(data) + interval '1 month' > now(), FALSE) AS aberto
     FROM auditoria WHERE acao = 'SOLICITAR_MEMBRESIA'`
  )

const ids = (value: unknown): number[] =>
  Array.isArray(value) ? [...new Set(value.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : []

/** Tutelados activos desta pessoa ainda por confirmar. outros: há outro responsável confirmado. */
const tuteladosPorConfirmar = (pessoaId: number, t: DbTask | typeof db = db) =>
  t.any<{ id: number; nome: string; foto: string | null; outros: boolean }>(
    `SELECT d.id, d.nome, d.foto, EXISTS (SELECT 1 FROM relacoes_familiares r2
         WHERE r2.dependente_id = d.id AND r2.confirmada AND r2.responsavel_id <> $1) AS outros
     FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id
     WHERE r.responsavel_id = $1 AND r.confirmada AND d.tipo = 'DEPENDENTE' AND d.estado = 'ATIVO' AND NOT d.membresia
     ORDER BY d.nome`,
    [pessoaId]
  )

/** GET /api/membresia — o que a app tem de perguntar a quem entrou (pedir: false quando não há nada). */
export const mine = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const pedido = await ultimoPedido()
  const { membresia } = await db.one('SELECT membresia FROM pessoas WHERE id = $1', [user.pessoa_id])
  const tutelados = await tuteladosPorConfirmar(user.pessoa_id)
  return new HandleResponse(req, res).sucess({
    pedir: pedido.aberto && (!membresia || tutelados.length > 0),
    prazo: pedido.prazo,
    confirmada: membresia,
    tutelados,
  })
}

/**
 * POST /api/membresia/confirmar { tutelados: [{ id, continua }] } — confirma a minha membresia e a dos tutelados.
 * "Não" num tutelado apaga-o; se tiver outro responsável, só deixa de ser meu (o outro responde por ele).
 */
export const confirmMine = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const respostas = new Map<number, boolean>()
  for (const r of Array.isArray(req.body?.tutelados) ? req.body.tutelados : []) {
    if (Number.isInteger(r?.id) && typeof r?.continua === 'boolean') respostas.set(r.id, r.continua)
  }

  const resultado = await db.tx(async (t) => {
    const meus = await tuteladosPorConfirmar(user.pessoa_id, t)
    const { membresia } = await t.one('SELECT membresia FROM pessoas WHERE id = $1', [user.pessoa_id])
    // Quem ainda não confirmou responde por si: "Não" deixa a membresia por confirmar, sem mexer na conta
    if (!membresia && typeof req.body?.continua !== 'boolean') return null
    // Apagar não se desfaz: só conta a resposta a quem está mesmo por confirmar e a cargo desta pessoa
    if (meus.some((m) => !respostas.has(m.id))) return null
    if (!membresia && req.body.continua) await t.none('UPDATE pessoas SET membresia = TRUE WHERE id = $1', [user.pessoa_id])
    const sim = meus.filter((m) => respostas.get(m.id)).map((m) => m.id)
    if (sim.length) await t.none('UPDATE pessoas SET membresia = TRUE WHERE id = ANY($1::int[])', [sim])

    const nao = meus.filter((m) => respostas.get(m.id) === false)
    const desligar = nao.filter((m) => m.outros).map((m) => m.id)
    if (desligar.length) {
      await t.none('DELETE FROM relacoes_familiares WHERE responsavel_id = $1 AND dependente_id = ANY($2::int[])', [user.pessoa_id, desligar])
    }
    const apagar = nao.filter((m) => !m.outros)
    if (apagar.length) {
      const apagarIds = apagar.map((m) => m.id)
      await anonymizeParticipations(apagarIds, t)
      await t.none('DELETE FROM pessoas WHERE id = ANY($1::int[])', [apagarIds])
      // Sem nomes: a auditoria não guarda dados de quem foi eliminado
      for (const id of apagarIds) await audit(user.pessoa_id, 'ELIMINAR_TUTELADO_MEMBRESIA', 'pessoa', id, undefined, t)
    }
    return { apagados: apagar.length, desligados: desligar.length, fotos: apagar.map((m) => m.foto) }
  })
  if (!resultado) return response.badRequest('Responda por si e por todos os seus tutelados.')
  await Promise.all(resultado.fotos.map((f) => deleteFile(f)))
  return response.sucess({ apagados: resultado.apagados, desligados: resultado.desligados })
}

/** GET /api/membresia/pesquisa?q= (servo ou admin) — membros por confirmar. Os servos só vêem quem não tem conta. */
export const search = async (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').trim()
  if (q.length < 3) return new HandleResponse(req, res).sucess([])
  const rows = await db.any(
    `SELECT p.id, p.nome, p.foto, f.nome AS filial, (c.id IS NOT NULL) AS tem_conta, p.membresia,
       COALESCE((SELECT json_agg(json_build_object('id', d.id, 'nome', d.nome) ORDER BY d.nome)
          FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id
          WHERE r.responsavel_id = p.id AND r.confirmada AND d.estado = 'ATIVO' AND d.tipo = 'DEPENDENTE' AND NOT d.membresia), '[]') AS tutelados
     FROM pessoas p LEFT JOIN filiais f ON f.id = p.filial_id LEFT JOIN contas c ON c.pessoa_id = p.id
     WHERE p.tipo = 'MEMBRO' AND p.estado = 'ATIVO' AND p.nome ILIKE '%' || $<q> || '%' AND ($<admin> OR c.id IS NULL)
       AND (NOT p.membresia OR EXISTS (SELECT 1 FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id
            WHERE r.responsavel_id = p.id AND r.confirmada AND d.estado = 'ATIVO' AND d.tipo = 'DEPENDENTE' AND NOT d.membresia))
     ORDER BY p.nome LIMIT 20`,
    { q, admin: pode(sessionUser(res), 'membresia.gerir') }
  )
  return new HandleResponse(req, res).sucess(rows)
}

/**
 * POST /api/membresia/:id/confirmar { tutelados: [ids] } (servo ou admin) — confirma por outra pessoa.
 * Os tutelados que não vão na lista continuam por confirmar: por aqui nunca se apaga ninguém.
 */
export const confirmOther = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const id = Number(req.params.id)
  const pessoa = await db.oneOrNone(
    `SELECT p.id, p.tipo, (c.id IS NOT NULL) AS tem_conta FROM pessoas p LEFT JOIN contas c ON c.pessoa_id = p.id
     WHERE p.id = $1 AND p.estado = 'ATIVO'`,
    [id]
  )
  if (!pessoa) return response.notFound('Membro não encontrado.')
  if (!pode(user, 'membresia.gerir') && (pessoa.tem_conta || pessoa.tipo !== 'MEMBRO')) {
    return response.forbidden('Quem tem conta confirma na app. Para outros casos, fale com um administrador.')
  }
  const confirmados = await db.tx(async (t) => {
    const meus = (await tuteladosPorConfirmar(id, t)).map((m) => m.id)
    const todos = [id, ...ids(req.body?.tutelados).filter((x) => meus.includes(x))]
    const rows = await t.any('UPDATE pessoas SET membresia = TRUE WHERE id = ANY($1::int[]) AND NOT membresia RETURNING id', [todos])
    for (const r of rows) await audit(user.pessoa_id, 'CONFIRMAR_MEMBRESIA', 'pessoa', r.id, undefined, t)
    return rows.length
  })
  return response.sucess({ confirmados })
}

/** GET /api/membresia/resumo (admin) — último pedido e quantos activos já confirmaram. */
export const summary = async (req: Request, res: Response) => {
  const totais = await db.one(
    `SELECT count(*) FILTER (WHERE tipo = 'MEMBRO')::int AS membros,
       count(*) FILTER (WHERE tipo = 'MEMBRO' AND membresia)::int AS membros_confirmados,
       count(*) FILTER (WHERE tipo = 'DEPENDENTE')::int AS tutelados,
       count(*) FILTER (WHERE tipo = 'DEPENDENTE' AND membresia)::int AS tutelados_confirmados
     FROM pessoas WHERE estado = 'ATIVO'`
  )
  const autor = await db.oneOrNone(
    `SELECT p.nome FROM auditoria a LEFT JOIN pessoas p ON p.id = a.autor_id
     WHERE a.acao = 'SOLICITAR_MEMBRESIA' ORDER BY a.data DESC, a.id DESC LIMIT 1`
  )
  return new HandleResponse(req, res).sucess({ ...(await ultimoPedido()), pedido_por: autor?.nome ?? null, ...totais })
}

/** POST /api/membresia/solicitar (admin) — todos têm de confirmar outra vez. */
export const request = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  await db.tx(async (t) => {
    await t.none('UPDATE pessoas SET membresia = FALSE')
    // Não usa audit(): a data deste registo é a do pedido, por isso tem de ficar gravada
    await t.none("INSERT INTO auditoria (autor_id, acao, entidade) VALUES ($1, 'SOLICITAR_MEMBRESIA', 'membresia')", [user.pessoa_id])
  })
  const contas = await db.any<{ id: number }>(
    "SELECT p.id FROM contas c JOIN pessoas p ON p.id = c.pessoa_id WHERE c.status = 'CONFIRMADA' AND p.estado = 'ATIVO'"
  )
  void notifyPessoas(
    contas.map((c) => c.id),
    'MEMBRESIA',
    'Prova de Membresia',
    'Confirme na app que continua no ministério, por si e pelos seus tutelados. Tem 1 mês para responder.'
  )
  return new HandleResponse(req, res).sucess({ ...(await ultimoPedido()), avisados: contas.length })
}
