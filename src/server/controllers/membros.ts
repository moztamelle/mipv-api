import bcrypt from 'bcrypt'
import crypto from 'crypto'
import { Request, Response } from 'express'
import { HandleResponse, HTTP_STATUS } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import { pageParams, paginated } from '../database/pagination'
import { anonymizeParticipations } from '../database/queries/eventos'
import pessoaDB, { formacaoFields, PESSOA_COLUMNS, simNao } from '../database/queries/pessoas'
import perfisDB, { alcanca } from '../database/queries/perfis'
import { audit } from '../utils/audit'
import { pode } from '../utils/permissoes'
import { normalizeEmailOrPhone, normalizePhone } from '../utils/phone'
import { deleteFile, saveImage } from '../utils/storage/storage'
import { tuteladoFields } from './familia'

const LIST_COLUMNS = `${PESSOA_COLUMNS}, c.login, c.papel, c.status AS conta_status, (c.id IS NOT NULL) AS tem_conta,
  EXISTS (SELECT 1 FROM servicos s WHERE s.pessoa_id = p.id AND s.estado = 'VALIDADO') AS serve,
  (SELECT string_agg(concat_ws(' · ', r2.nome, COALESCE(r2.telemovel, r2.email)), ', ' ORDER BY rf.id) FROM relacoes_familiares rf
     JOIN pessoas r2 ON r2.id = rf.responsavel_id WHERE rf.dependente_id = p.id AND rf.confirmada) AS responsaveis,
  (SELECT string_agg(r2.nome, ', ' ORDER BY rf.id) FROM relacoes_familiares rf
     JOIN pessoas r2 ON r2.id = rf.responsavel_id WHERE rf.dependente_id = p.id AND rf.confirmada) AS responsaveis_nomes`

/**
 * GET /api/membros (admin) — pesquisa e filtros: q, filial_id, departamento_id, serve (1|0), sexo,
 * idade_min, idade_max, bairro, conta (com|sem|pendente), estado (ATIVO|INATIVO), tipo (MEMBRO|DEPENDENTE),
 * membresia (1|0: confirmou ou não a Prova de Membresia).
 */
export const list = async (req: Request, res: Response) => {
  const { page, limit, offset } = pageParams(req)
  // Quem não vê os membros (ex.: gere eventos e procura um responsável) só recebe o essencial para os escolher
  const completo = pode(sessionUser(res), 'membros.ver')
  const { sexo: _s, bairro: _b, idade_min: _i, idade_max: _a, ...essencial } = req.query
  const q: Request['query'] = completo ? req.query : essencial
  const rows = await db.any(
    `SELECT count(*) OVER () AS total_count, ${LIST_COLUMNS}
     FROM pessoas p
     LEFT JOIN filiais f ON f.id = p.filial_id
     LEFT JOIN contas c ON c.pessoa_id = p.id
     WHERE p.tipo = $<tipo> AND p.estado = $<estado>
       AND ($<q> = '' OR p.nome ILIKE '%' || $<q> || '%' OR p.telemovel LIKE '%' || $<q> || '%' OR p.email ILIKE '%' || $<q> || '%')
       AND ($<filial_id> = 0 OR p.filial_id = $<filial_id>)
       AND ($<sexo> = '' OR p.sexo = $<sexo>)
       AND ($<bairro> = '' OR p.morada ILIKE '%' || $<bairro> || '%')
       AND ($<idade_min> < 0 OR date_part('year', age(p.data_nascimento)) >= $<idade_min>)
       AND ($<idade_max> < 0 OR date_part('year', age(p.data_nascimento)) <= $<idade_max>)
       -- Contas por confirmar (registo a meio) não contam como membros: só aparecem com conta=pendente
       AND (CASE WHEN $<conta> = 'pendente' THEN c.status = 'PENDENTE' ELSE c.status IS DISTINCT FROM 'PENDENTE' END)
       AND ($<conta> NOT IN ('com', 'sem') OR ($<conta> = 'com') = (c.id IS NOT NULL))
       AND ($<departamento_id> = 0 OR EXISTS (SELECT 1 FROM servicos s WHERE s.pessoa_id = p.id
             AND s.departamento_id = $<departamento_id> AND s.estado = 'VALIDADO'))
       AND ($<membresia> = '' OR ($<membresia> = '1') = p.membresia)
       AND ($<serve> = '' OR ($<serve> = '1') = EXISTS (SELECT 1 FROM servicos s WHERE s.pessoa_id = p.id AND s.estado = 'VALIDADO'))
     ORDER BY p.nome, p.id
     LIMIT $<limit> OFFSET $<offset>`,
    {
      tipo: q.tipo === 'DEPENDENTE' ? 'DEPENDENTE' : 'MEMBRO',
      estado: q.estado === 'INATIVO' ? 'INATIVO' : 'ATIVO',
      q: String(q.q ?? '').trim(),
      filial_id: Number(q.filial_id) || 0,
      sexo: ['M', 'F'].includes(String(q.sexo)) ? String(q.sexo) : '',
      bairro: String(q.bairro ?? '').trim(),
      idade_min: q.idade_min !== undefined && q.idade_min !== '' ? Number(q.idade_min) : -1,
      idade_max: q.idade_max !== undefined && q.idade_max !== '' ? Number(q.idade_max) : -1,
      conta: ['com', 'sem', 'pendente'].includes(String(q.conta)) ? String(q.conta) : '',
      departamento_id: Number(q.departamento_id) || 0,
      membresia: ['1', '0'].includes(String(q.membresia)) ? String(q.membresia) : '',
      serve: ['1', '0'].includes(String(q.serve)) ? String(q.serve) : '',
      limit,
      offset,
    }
  )
  const result = paginated(rows, page, limit)
  return new HandleResponse(req, res).sucess(completo ? result : { ...result, data: result.data.map(resumida) })
}

const resumida = ({ id, nome, foto, telemovel, email, filial, tipo, tem_conta, serve, membresia, responsaveis }: any) => ({
  id, nome, foto, telemovel, email, filial, tipo, tem_conta, serve, membresia, responsaveis,
})

/** Quem tem um perfil limitado não desactiva nem elimina um administrador com mais permissões do que as suas. */
const adminForaDoAlcance = async (res: Response, id: number) =>
  !alcanca(sessionUser(res), await perfisDB.findByPessoa(id))
const FORA_DO_ALCANCE = 'Esta pessoa é um administrador com mais permissões do que as suas.'

/** GET /api/membros/sem-conta?q= (servo ou admin) — para inscrever num evento: só nome e filial. */
export const searchWithoutAccount = async (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').trim()
  if (q.length < 2) return new HandleResponse(req, res).sucess([])
  const rows = await db.any(
    `SELECT p.id, p.nome, f.nome AS filial,
       (SELECT json_agg(json_build_object('id', d.id, 'nome', d.nome))
          FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id
          WHERE r.responsavel_id = p.id AND r.confirmada AND d.estado = 'ATIVO' AND d.tipo = 'DEPENDENTE') AS tutelados
     FROM pessoas p
     LEFT JOIN filiais f ON f.id = p.filial_id
     LEFT JOIN contas c ON c.pessoa_id = p.id
     WHERE c.id IS NULL AND p.tipo = 'MEMBRO' AND p.estado = 'ATIVO' AND p.nome ILIKE '%' || $1 || '%'
     ORDER BY p.nome LIMIT 20`,
    [q]
  )
  return new HandleResponse(req, res).sucess(rows)
}

/** GET /api/membros/:id (admin) — dados, conta, família (árvore) e serviços. */
export const detail = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const pessoa = await db.oneOrNone(
    `SELECT ${LIST_COLUMNS}, c.ultimo_acesso, c.deve_trocar_senha, cp.nome AS criado_por_nome
     FROM pessoas p LEFT JOIN filiais f ON f.id = p.filial_id LEFT JOIN contas c ON c.pessoa_id = p.id
     LEFT JOIN pessoas cp ON cp.id = p.criado_por WHERE p.id = $1`,
    [id]
  )
  if (!pessoa) return response.notFound('Membro não encontrado.')
  const tutelados = await db.any(
    `SELECT d.id, d.nome, d.data_nascimento, d.sexo, d.foto, d.observacoes, d.estado, r.confirmada,
       date_part('year', age(d.data_nascimento))::int AS idade,
       (SELECT string_agg(p2.nome, ', ') FROM relacoes_familiares r2 JOIN pessoas p2 ON p2.id = r2.responsavel_id
        WHERE r2.dependente_id = d.id AND r2.confirmada AND r2.responsavel_id <> $1) AS outros_responsaveis
     FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id WHERE r.responsavel_id = $1 ORDER BY d.nome`,
    [id]
  )
  const responsaveis = await db.any(
    `SELECT p.id, p.nome, p.telemovel, p.foto, r.confirmada
     FROM relacoes_familiares r JOIN pessoas p ON p.id = r.responsavel_id WHERE r.dependente_id = $1`,
    [id]
  )
  const servicos = await db.any(
    `SELECT s.id, s.departamento_id, d.nome AS departamento, s.estado, s.pedido_em, s.decidido_em, s.nota
     FROM servicos s JOIN departamentos d ON d.id = s.departamento_id WHERE s.pessoa_id = $1 ORDER BY s.pedido_em DESC`,
    [id]
  )
  return response.sucess({ ...pessoa, tutelados, responsaveis, servicos })
}

/** Normaliza e valida os contactos (opcionais aqui). Devolve um erro por campo, ou os valores. */
const contactsFrom = async (body: any, exceptId: number | null) => {
  const telemovel = body.telemovel ? normalizePhone(body.telemovel) : null
  if (body.telemovel && !telemovel) return { error: { telemovel: 'O número de telemóvel não é válido.' } }
  const email = body.email ? String(body.email).trim().toLowerCase() : null
  const clash = await pessoaDB.contactTaken({ telemovel, email }, exceptId)
  if (clash) return { error: { [clash]: 'Este contacto já pertence a outro membro.' } }
  return { telemovel, email }
}

const membroFields = async (body: any) => ({
  nome: String(body.name ?? body.nome).trim(),
  filial_id: body.filial_id ? Number(body.filial_id) : await pessoaDB.sedeId(),
  sexo: body.sexo || null,
  data_nascimento: body.data_nascimento || null,
  morada: body.morada || null,
  estado_civil: body.estado_civil || null,
  batizado: simNao(body.batizado),
  observacoes: body.observacoes || null,
})

/**
 * POST /api/membros (admin, app e site) — membro sem conta. Opcional: tutelados[] e
 * departamento_ids[] (serviço já validado, ou pendente se o perfil de quem regista não valida serviços).
 */
export const create = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const contacts = await contactsFrom(req.body, null)
  if ('error' in contacts) return response.badRequest(contacts.error)
  const fields = await membroFields(req.body)

  const id = await db.tx(async (t) => {
    const row = await t.one(
      `INSERT INTO pessoas (nome, filial_id, sexo, data_nascimento, morada, estado_civil, batizado, observacoes,
         nivel_academico, ocupacao, area_atuacao, telemovel, email, tipo, criado_por)
       VALUES ($<nome>, $<filial_id>, $<sexo>, $<data_nascimento>, $<morada>, $<estado_civil>, $<batizado>,
         $<observacoes>, $<nivel_academico>, $<ocupacao>, $<area_atuacao>, $<telemovel>, $<email>, 'MEMBRO', $<criado_por>) RETURNING id`,
      { ...fields, ...formacaoFields(req.body), ...contacts, criado_por: user.pessoa_id }
    )
    for (const tutelado of Array.isArray(req.body.tutelados) ? req.body.tutelados : []) {
      if (!tutelado?.name && !tutelado?.nome) continue
      const dep = await t.one(
        `INSERT INTO pessoas (nome, data_nascimento, sexo, observacoes, filial_id, tipo, criado_por)
         VALUES ($<nome>, $<data_nascimento>, $<sexo>, $<observacoes>, $<filial_id>, 'DEPENDENTE', $<criado_por>) RETURNING id`,
        { ...tuteladoFields(tutelado), filial_id: fields.filial_id, criado_por: user.pessoa_id }
      )
      await t.none(
        'INSERT INTO relacoes_familiares (responsavel_id, dependente_id, confirmada, convidado_por) VALUES ($1, $2, TRUE, $3)',
        [row.id, dep.id, user.pessoa_id]
      )
    }
    const deps: number[] = Array.isArray(req.body.departamento_ids) ? req.body.departamento_ids.map(Number) : []
    if (deps.length > 0) {
      await t.none(
        `INSERT INTO servicos (pessoa_id, departamento_id, estado, decidido_por, decidido_em)
         SELECT $1, d.id, CASE WHEN $4 THEN 'VALIDADO' ELSE 'PENDENTE' END, CASE WHEN $4 THEN $2::int END, CASE WHEN $4 THEN now() END
         FROM departamentos d WHERE d.id = ANY($3::int[]) AND d.estado = 'ATIVO'`,
        [row.id, user.pessoa_id, deps, pode(user, 'servicos.gerir')]
      )
    }
    await audit(user.pessoa_id, 'REGISTAR_MEMBRO', 'pessoa', row.id, undefined, t)
    return row.id as number
  })
  return response.created(await pessoaDB.findById(id))
}

/** PUT /api/membros/:id (admin) — membros e tutelados. */
export const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const pessoa = await db.oneOrNone(
    'SELECT p.*, c.login FROM pessoas p LEFT JOIN contas c ON c.pessoa_id = p.id WHERE p.id = $1',
    [id]
  )
  if (!pessoa) return response.notFound('Membro não encontrado.')
  const contacts = await contactsFrom(req.body, id)
  if ('error' in contacts) return response.badRequest(contacts.error)
  // O contacto usado no login mantém-se
  if (pessoa.login) {
    if (pessoa.login.includes('@')) contacts.email = pessoa.login
    else contacts.telemovel = pessoa.login
  }
  await db.none(
    `UPDATE pessoas SET nome = $<nome>, filial_id = $<filial_id>, sexo = $<sexo>, data_nascimento = $<data_nascimento>,
       morada = $<morada>, estado_civil = $<estado_civil>, batizado = $<batizado>, observacoes = $<observacoes>,
       nivel_academico = $<nivel_academico>, ocupacao = $<ocupacao>, area_atuacao = $<area_atuacao>,
       telemovel = $<telemovel>, email = $<email>
     WHERE id = $<id>`,
    {
      ...(await membroFields(req.body)),
      // Só os membros têm formação e trabalho
      ...formacaoFields(pessoa.tipo === 'DEPENDENTE' ? {} : req.body, pessoa),
      // A filial de um tutelado não se escolhe: é a do responsável
      ...(pessoa.tipo === 'DEPENDENTE' && { filial_id: pessoa.filial_id }),
      ...contacts,
      id,
    }
  )
  await pessoaDB.syncFilialTutelados()
  await audit(sessionUser(res).pessoa_id, 'EDITAR_MEMBRO', 'pessoa', id)
  return response.sucess(await pessoaDB.findById(id))
}

/** PATCH /api/membros/:id/estado { estado } (admin) — desactivar não apaga nada. */
export const setEstado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const estado = req.body.estado === 'INATIVO' ? 'INATIVO' : 'ATIVO'
  const id = Number(req.params.id)
  if (await adminForaDoAlcance(res, id)) return response.forbidden(FORA_DO_ALCANCE)
  if (estado === 'INATIVO' && (await isLastAdmin(id))) {
    return response.badRequest('Não pode desactivar o último administrador geral.')
  }
  const row = await db.oneOrNone('UPDATE pessoas SET estado = $2 WHERE id = $1 RETURNING id', [id, estado])
  if (!row) return response.notFound('Membro não encontrado.')
  await audit(sessionUser(res).pessoa_id, estado === 'ATIVO' ? 'ATIVAR_MEMBRO' : 'DESATIVAR_MEMBRO', 'pessoa', id)
  return response.sucess(await pessoaDB.findById(id))
}

/** POST /api/membros/:id/tutelados (admin) — regista um tutelado deste membro. */
export const addTutelado = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const responsavel = await db.oneOrNone("SELECT id, filial_id FROM pessoas WHERE id = $1 AND tipo = 'MEMBRO'", [req.params.id])
  if (!responsavel) return response.notFound('Membro não encontrado.')
  const dep = await db.tx(async (t) => {
    const row = await t.one(
      `INSERT INTO pessoas (nome, data_nascimento, sexo, observacoes, filial_id, tipo, criado_por)
       VALUES ($<nome>, $<data_nascimento>, $<sexo>, $<observacoes>, $<filial_id>, 'DEPENDENTE', $<criado_por>) RETURNING id`,
      { ...tuteladoFields(req.body), filial_id: responsavel.filial_id, criado_por: user.pessoa_id }
    )
    await t.none(
      'INSERT INTO relacoes_familiares (responsavel_id, dependente_id, confirmada, convidado_por) VALUES ($1, $2, TRUE, $3)',
      [responsavel.id, row.id, user.pessoa_id]
    )
    await audit(user.pessoa_id, 'REGISTAR_TUTELADO', 'pessoa', row.id, { responsavel_id: responsavel.id }, t)
    return row
  })
  return response.created(await pessoaDB.findById(dep.id))
}

/** POST /api/membros/:id/responsaveis { responsavel_id } (admin) — liga um tutelado a um responsável (confirmado). */
export const linkResponsavel = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const dependenteId = Number(req.params.id)
  const responsavel = await db.oneOrNone("SELECT id FROM pessoas WHERE id = $1 AND tipo = 'MEMBRO'", [req.body.responsavel_id])
  const dependente = await db.oneOrNone("SELECT id FROM pessoas WHERE id = $1 AND tipo = 'DEPENDENTE'", [dependenteId])
  if (!responsavel || !dependente) return response.badRequest('Responsável ou tutelado inválido.')
  await db.none(
    `INSERT INTO relacoes_familiares (responsavel_id, dependente_id, confirmada, convidado_por) VALUES ($1, $2, TRUE, $3)
     ON CONFLICT (responsavel_id, dependente_id) DO UPDATE SET confirmada = TRUE`,
    [responsavel.id, dependente.id, sessionUser(res).pessoa_id]
  )
  await pessoaDB.syncFilialTutelados()
  await db.none("UPDATE pessoas SET estado = 'ATIVO' WHERE id = $1", [dependente.id])
  await audit(sessionUser(res).pessoa_id, 'LIGAR_RESPONSAVEL', 'pessoa', dependente.id, { responsavel_id: responsavel.id })
  return response.sucess(null)
}

/** POST /api/membros/:id/converter (admin) — tutelado maior de idade passa a membro (mantém o histórico). */
export const convertToMember = async (req: Request, res: Response) => {
  const row = await db.oneOrNone(
    "UPDATE pessoas SET tipo = 'MEMBRO' WHERE id = $1 AND tipo = 'DEPENDENTE' RETURNING id",
    [req.params.id]
  )
  if (!row) return new HandleResponse(req, res).badRequest('Esta pessoa não é um tutelado.')
  await audit(sessionUser(res).pessoa_id, 'CONVERTER_TUTELADO', 'pessoa', row.id)
  return new HandleResponse(req, res).sucess(await pessoaDB.findById(row.id))
}

/** POST /api/membros/:id/foto (admin) */
export const uploadPhoto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!req.file) return response.badRequest('Envie uma imagem JPG ou PNG.')
  const old = await db.oneOrNone('SELECT foto FROM pessoas WHERE id = $1', [req.params.id])
  if (!old) return response.notFound('Membro não encontrado.')
  const name = await saveImage(req.file.buffer, `pessoa-${req.params.id}`)
  await db.none('UPDATE pessoas SET foto = $2 WHERE id = $1', [req.params.id, name])
  await deleteFile(old.foto)
  return response.sucess({ foto: name })
}

const temporaryPassword = () => String(crypto.randomInt(10000000, 100000000))

/**
 * POST /api/membros/:id/ativar-conta { email_whatsapp } (admin) — dá conta a um membro registado
 * sem ela. Gera uma palavra-passe temporária (entregue pessoalmente), que o fiel troca no 1.º acesso.
 */
export const activateAccount = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id)
  const pessoa = await db.oneOrNone(
    "SELECT p.id FROM pessoas p LEFT JOIN contas c ON c.pessoa_id = p.id WHERE p.id = $1 AND p.tipo = 'MEMBRO' AND c.id IS NULL",
    [id]
  )
  if (!pessoa) return response.badRequest('Este membro não existe ou já tem conta.')
  const login = normalizeEmailOrPhone(String(req.body.email_whatsapp ?? ''))
  if (!login) return response.badRequest({ email_whatsapp: 'Indique um número de telemóvel ou email válido.' })
  const taken = await db.oneOrNone('SELECT 1 FROM contas WHERE login = $1', [login])
  const clash = await pessoaDB.contactTaken(login.includes('@') ? { email: login } : { telemovel: login }, id)
  if (taken || clash) return response.personalized(400, HTTP_STATUS.USER_EXISTS, 'Este contacto já pertence a outra conta.')

  const password = temporaryPassword()
  await db.tx(async (t) => {
    await t.none(`UPDATE pessoas SET ${login.includes('@') ? 'email' : 'telemovel'} = $2 WHERE id = $1`, [id, login])
    await t.none(
      `INSERT INTO contas (pessoa_id, login, password, status, deve_trocar_senha) VALUES ($1, $2, $3, 'CONFIRMADA', TRUE)`,
      [id, login, bcrypt.hashSync(password, 10)]
    )
    await audit(sessionUser(res).pessoa_id, 'ATIVAR_CONTA', 'pessoa', id, undefined, t)
  })
  return response.created({ login, password_temporaria: password })
}

/** É o único administrador geral que ainda consegue entrar? (um administrador desactivado não conta) */
export const isLastAdmin = async (pessoaId: number, t: Pick<typeof db, 'any'> = db) => {
  const admins = await t.any<{ pessoa_id: number }>(
    `SELECT c.pessoa_id FROM contas c JOIN pessoas p ON p.id = c.pessoa_id JOIN perfis_acesso pa ON pa.id = c.perfil_id
     WHERE c.papel = 'ADMIN' AND pa.geral AND c.status = 'CONFIRMADA' AND p.estado = 'ATIVO'`
  )
  return admins.length === 1 && admins[0].pessoa_id === pessoaId
}

/**
 * DELETE /api/membros/:id { confirmacao, tutelados: 'ELIMINAR' | 'MANTER' } (admin, só no site) —
 * eliminação definitiva. Apaga a pessoa, a conta, aparelhos, notificações, inscrições, serviços e
 * ligações familiares. A participação em eventos já realizados fica contada, mas sem nome. Os tutelados de quem era o único responsável são eliminados ou ficam sem
 * responsável (para o administrador os ligar a outro). A auditoria não guarda dados pessoais.
 */
export const deletePermanently = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const id = Number(req.params.id)
  const pessoa = await db.oneOrNone('SELECT id, nome, tipo, foto FROM pessoas WHERE id = $1', [id])
  if (!pessoa) return response.notFound('Membro não encontrado.')
  if (String(req.body?.confirmacao ?? '').trim().toLowerCase() !== pessoa.nome.trim().toLowerCase()) {
    return response.badRequest({ confirmacao: 'Escreva o nome completo do membro para confirmar.' })
  }
  if (await adminForaDoAlcance(res, id)) return response.forbidden(FORA_DO_ALCANCE)
  if (await isLastAdmin(id)) return response.badRequest('Não pode eliminar o último administrador geral.')

  const destino = req.body?.tutelados === 'ELIMINAR' ? 'ELIMINAR' : 'MANTER'
  const fotos: (string | null)[] = [pessoa.foto]

  const eliminados = await db.tx(async (t) => {
    // Tutelados que ficam sem nenhum responsável confirmado
    const orfaos = await t.any(
      `SELECT d.id, d.foto FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id
       WHERE r.responsavel_id = $1 AND r.confirmada
         AND NOT EXISTS (SELECT 1 FROM relacoes_familiares r2 WHERE r2.dependente_id = d.id AND r2.confirmada
                         AND r2.responsavel_id <> $1)`,
      [id]
    )
    await t.none(
      "UPDATE pedidos_eliminacao SET estado = 'CONCLUIDO', tratado_por = $2, tratado_em = now() WHERE pessoa_id = $1 AND estado = 'PENDENTE'",
      [id, user.pessoa_id]
    )
    // O nome no pedido de eliminação é dado pessoal: sai também
    await t.none("UPDATE pedidos_eliminacao SET nome = '(eliminado)' WHERE pessoa_id = $1", [id])
    await anonymizeParticipations([id, ...(destino === 'ELIMINAR' ? orfaos.map((o) => o.id as number) : [])], t)
    if (destino === 'ELIMINAR' && orfaos.length > 0) {
      fotos.push(...orfaos.map((o) => o.foto))
      await t.none('DELETE FROM pessoas WHERE id = ANY($1::int[])', [orfaos.map((o) => o.id)])
    }
    await t.none('DELETE FROM pessoas WHERE id = $1', [id])
    await pessoaDB.syncFilialTutelados(t)
    await audit(
      user.pessoa_id,
      'ELIMINAR_CONTA',
      'pessoa',
      id,
      { tipo: pessoa.tipo, tutelados_eliminados: destino === 'ELIMINAR' ? orfaos.length : 0, tutelados_sem_responsavel: destino === 'MANTER' ? orfaos.length : 0 },
      t
    )
    return destino === 'ELIMINAR' ? orfaos.length : 0
  })
  await Promise.all(fotos.map((f) => deleteFile(f)))
  return response.sucess({ eliminado: true, tutelados_eliminados: eliminados })
}

/**
 * GET /api/membros/duplicados (admin) — possíveis duplicados: mesmo nome e data de nascimento.
 * O mesmo telemóvel ou email nunca se repete (a base de dados não o permite).
 */
export const duplicates = async (req: Request, res: Response) => {
  const rows = await db.any(
    `SELECT array_agg(p.id ORDER BY p.id) AS ids, min(p.nome) AS nome, p.data_nascimento
     FROM pessoas p WHERE p.data_nascimento IS NOT NULL AND p.estado = 'ATIVO'
     GROUP BY lower(trim(p.nome)), p.data_nascimento HAVING count(*) > 1`
  )
  return new HandleResponse(req, res).sucess(rows)
}

/** GET /api/membros/sem-notificacoes (admin) — membros que não recebem pushes (sem conta ou sem aparelho). */
export const withoutPush = async (req: Request, res: Response) => {
  const rows = await db.any(
    `SELECT p.id, p.nome, p.telemovel, f.nome AS filial, (c.id IS NOT NULL) AS tem_conta
     FROM pessoas p LEFT JOIN filiais f ON f.id = p.filial_id LEFT JOIN contas c ON c.pessoa_id = p.id
     WHERE p.tipo = 'MEMBRO' AND p.estado = 'ATIVO'
       AND (c.id IS NULL OR NOT EXISTS (SELECT 1 FROM fcm_tokens t WHERE t.conta_id = c.id))
     ORDER BY p.nome`
  )
  return new HandleResponse(req, res).sucess(rows)
}
