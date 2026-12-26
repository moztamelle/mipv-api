import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import authDB from '../authentication/db'
import db from '../database/connection'
import pessoaDB from '../database/queries/pessoas'
import { notifyPessoas } from '../utils/notify'
import { deleteFile, saveImage } from '../utils/storage/storage'
import { pode } from '../utils/permissoes'

export const tuteladoFields = (body: any) => ({
  nome: String(body.name ?? body.nome).trim(),
  data_nascimento: body.data_nascimento || null,
  sexo: body.sexo || null,
  observacoes: body.observacoes || null,
})

/** GET /api/familia — os meus tutelados, os convites que enviei e os que recebi. */
export const list = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const tutelados = await pessoaDB.tuteladosOf(user.pessoa_id)
  const convitesRecebidos = await db.any(
    `SELECT r.id, r.dependente_id, d.nome AS tutelado, r.convidado_por, c.nome AS convidado_por_nome, r.criado_em
     FROM relacoes_familiares r
     JOIN pessoas d ON d.id = r.dependente_id
     LEFT JOIN pessoas c ON c.id = r.convidado_por
     WHERE r.responsavel_id = $1 AND NOT r.confirmada`,
    [user.pessoa_id]
  )
  const convitesEnviados = await db.any(
    `SELECT r.id, r.dependente_id, d.nome AS tutelado, r.responsavel_id, p.nome AS responsavel, r.criado_em
     FROM relacoes_familiares r
     JOIN pessoas d ON d.id = r.dependente_id
     JOIN pessoas p ON p.id = r.responsavel_id
     WHERE r.convidado_por = $1 AND NOT r.confirmada`,
    [user.pessoa_id]
  )
  return new HandleResponse(req, res).sucess({
    // Ao completar 18 anos, sugere-se converter o tutelado em membro com conta própria
    tutelados: tutelados.map((t) => ({ ...t, maior_de_idade: (t.idade ?? 0) >= 18 })),
    convites_recebidos: convitesRecebidos,
    convites_enviados: convitesEnviados,
  })
}

/** POST /api/familia — adiciona um tutelado (sem indicar o grau de parentesco). */
export const create = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const pessoa = await db.tx(async (t) => {
    const responsavel = await t.one('SELECT filial_id FROM pessoas WHERE id = $1', [user.pessoa_id])
    const row = await t.one(
      `INSERT INTO pessoas (nome, data_nascimento, sexo, observacoes, filial_id, tipo, criado_por)
       VALUES ($<nome>, $<data_nascimento>, $<sexo>, $<observacoes>, $<filial_id>, 'DEPENDENTE', $<criado_por>)
       RETURNING id`,
      { ...tuteladoFields(req.body), filial_id: responsavel.filial_id, criado_por: user.pessoa_id }
    )
    await t.none(
      'INSERT INTO relacoes_familiares (responsavel_id, dependente_id, confirmada, convidado_por) VALUES ($1, $2, TRUE, $1)',
      [user.pessoa_id, row.id]
    )
    return pessoaDB.findById(row.id, t)
  })
  return new HandleResponse(req, res).created(pessoa)
}

/** Só os responsáveis confirmados (ou um administrador) editam um tutelado. */
const canEdit = async (res: Response, dependenteId: number) => {
  const user = sessionUser(res)
  if (pode(user, 'membros.gerir')) return true
  return pessoaDB.isResponsavel(user.pessoa_id, dependenteId)
}

/** PUT /api/familia/:id */
export const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  if (!(await canEdit(res, id))) return response.forbidden('Só os responsáveis deste tutelado o podem editar.')
  await db.none(
    `UPDATE pessoas SET nome = $<nome>, data_nascimento = $<data_nascimento>, sexo = $<sexo>, observacoes = $<observacoes>
     WHERE id = $<id> AND tipo = 'DEPENDENTE'`,
    { ...tuteladoFields(req.body), id }
  )
  return response.sucess(await pessoaDB.findById(id))
}

/** POST /api/familia/:id/foto e DELETE /api/familia/:id/foto */
export const uploadPhoto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  if (!(await canEdit(res, id))) return response.forbidden('Só os responsáveis deste tutelado o podem editar.')
  if (!req.file) return response.badRequest('Envie uma imagem JPG ou PNG.')
  const old = await db.oneOrNone('SELECT foto FROM pessoas WHERE id = $1', [id])
  const name = await saveImage(req.file.buffer, `pessoa-${id}`)
  await db.none('UPDATE pessoas SET foto = $2 WHERE id = $1', [id, name])
  await deleteFile(old?.foto)
  return response.sucess({ foto: name })
}

export const removePhoto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  if (!(await canEdit(res, id))) return response.forbidden('Só os responsáveis deste tutelado o podem editar.')
  const old = await db.oneOrNone('SELECT foto FROM pessoas WHERE id = $1', [id])
  await db.none('UPDATE pessoas SET foto = NULL WHERE id = $1', [id])
  await deleteFile(old?.foto)
  return response.sucess({ foto: null })
}

/**
 * DELETE /api/familia/:id — deixo de ser responsável por este tutelado. Se não ficar mais nenhum
 * responsável, o tutelado é desactivado (não se apaga, para manter o histórico).
 */
export const unlink = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const id = Number(req.params.id)
  if (!(await pessoaDB.isResponsavel(user.pessoa_id, id))) return response.notFound('Tutelado não encontrado.')
  await db.tx(async (t) => {
    await t.none('DELETE FROM relacoes_familiares WHERE responsavel_id = $1 AND dependente_id = $2', [user.pessoa_id, id])
    const left = await t.oneOrNone('SELECT 1 FROM relacoes_familiares WHERE dependente_id = $1 AND confirmada', [id])
    if (!left) {
      await t.none('DELETE FROM relacoes_familiares WHERE dependente_id = $1', [id])
      await t.none("UPDATE pessoas SET estado = 'INATIVO' WHERE id = $1", [id])
    }
    await pessoaDB.syncFilialTutelados(t)
  })
  return response.sucess(null)
}

/**
 * POST /api/familia/:id/convite { email_whatsapp } — liga um segundo responsável. O outro tem de ter
 * conta; a ligação fica por confirmar até ele aceitar.
 */
export const invite = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const id = Number(req.params.id)
  if (!(await pessoaDB.isResponsavel(user.pessoa_id, id))) return response.notFound('Tutelado não encontrado.')

  const conta = await authDB.findByLogin(String(req.body.email_whatsapp ?? ''))
  if (!conta || conta.status !== 'CONFIRMADA') {
    return response.badRequest({ email_whatsapp: 'Não existe nenhuma conta com este número ou email.' })
  }
  if (conta.pessoa_id === user.pessoa_id) return response.badRequest('Já é responsável por este tutelado.')

  const { count } = await db.one('SELECT count(*)::int FROM relacoes_familiares WHERE dependente_id = $1', [id])
  if (count >= 2) return response.badRequest('Este tutelado já tem dois responsáveis (ou um convite pendente).')

  const relacao = await db.oneOrNone(
    `INSERT INTO relacoes_familiares (responsavel_id, dependente_id, confirmada, convidado_por)
     VALUES ($1, $2, FALSE, $3) ON CONFLICT (responsavel_id, dependente_id) DO NOTHING RETURNING id`,
    [conta.pessoa_id, id, user.pessoa_id]
  )
  if (!relacao) return response.badRequest('Esta pessoa já está ligada a este tutelado.')
  const tutelado = await db.one('SELECT nome FROM pessoas WHERE id = $1', [id])
  void notifyPessoas(
    [conta.pessoa_id],
    'CONVITE_FAMILIA',
    'Convite de família',
    `${user.nome} convidou-o a ser responsável de ${tutelado.nome}. Abra "A minha família" para aceitar.`
  )
  return response.created({ id: relacao.id, responsavel: conta.nome })
}

/** PATCH /api/familia/convites/:id { aceitar: boolean } */
export const answerInvite = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const relacao = await db.oneOrNone(
    'SELECT * FROM relacoes_familiares WHERE id = $1 AND responsavel_id = $2 AND NOT confirmada',
    [req.params.id, user.pessoa_id]
  )
  if (!relacao) return response.notFound('Convite não encontrado.')
  if (req.body.aceitar === true) {
    await db.none('UPDATE relacoes_familiares SET confirmada = TRUE WHERE id = $1', [relacao.id])
    await pessoaDB.syncFilialTutelados()
  } else {
    await db.none('DELETE FROM relacoes_familiares WHERE id = $1', [relacao.id])
  }
  if (relacao.convidado_por) {
    void notifyPessoas(
      [relacao.convidado_por],
      'CONVITE_FAMILIA_RESPOSTA',
      'Convite de família',
      `${user.nome} ${req.body.aceitar === true ? 'aceitou' : 'recusou'} o convite para ser responsável.`
    )
  }
  return response.sucess(null)
}

/** DELETE /api/familia/convites/:id — cancelar um convite que enviei. */
export const cancelInvite = async (req: Request, res: Response) => {
  const result = await db.result(
    'DELETE FROM relacoes_familiares WHERE id = $1 AND convidado_por = $2 AND NOT confirmada',
    [req.params.id, sessionUser(res).pessoa_id]
  )
  const response = new HandleResponse(req, res)
  return result.rowCount ? response.sucess(null) : response.notFound('Convite não encontrado.')
}
