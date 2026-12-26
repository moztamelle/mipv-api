import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { sessionUser } from '../authentication/middlewares'
import db from '../database/connection'
import perfisDB, { alcanca } from '../database/queries/perfis'
import { audit } from '../utils/audit'
import { GRUPOS, inclui, normalizar, PERMISSOES } from '../utils/permissoes'

/** GET /api/admin/permissoes — o catálogo, para os ecrãs dos perfis. */
export const catalogo = (req: Request, res: Response) =>
  new HandleResponse(req, res).sucess({ grupos: GRUPOS, permissoes: PERMISSOES.map((p) => ({ ...p, inclui: inclui(p.chave) })) })

/** GET /api/admin/perfis — atribuivel: se quem pede o pode dar a alguém. */
export const list = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const perfis = await perfisDB.list()
  return new HandleResponse(req, res).sucess(perfis.map((p) => ({ ...p, atribuivel: p.ativo && alcanca(user, p) })))
}

const lerDados = (body: any) => {
  const dados = {
    nome: String(body.nome ?? '').trim(),
    descricao: String(body.descricao ?? '').trim() || null,
    ativo: body.ativo !== false,
    permissoes: normalizar(body.permissoes),
  }
  const erros: Record<string, string> = {}
  if (dados.nome.length < 2) erros.nome = 'Indique o nome do perfil.'
  else if (dados.nome.length > 80) erros.nome = 'O nome pode ter no máximo 80 caracteres.'
  if (dados.descricao && dados.descricao.length > 500) erros.descricao = 'A descrição pode ter no máximo 500 caracteres.'
  return { dados, erros }
}

const nomeRepetido = (nome: string, exceto: number) =>
  db.oneOrNone('SELECT 1 FROM perfis_acesso WHERE lower(nome) = lower($1) AND id <> $2', [nome, exceto])

/** POST /api/admin/perfis e PUT /api/admin/perfis/:id { nome, descricao, ativo, permissoes } (administrador geral) */
export const save = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const id = Number(req.params.id) || 0
  const antes = req.params.id ? await perfisDB.findById(id) : null
  if (req.params.id && !antes) return response.notFound('Perfil não encontrado.')
  const { dados, erros } = lerDados(req.body)
  // O geral tem sempre tudo: só se muda o nome e a descrição
  if (!antes?.geral && dados.permissoes.length === 0) erros.permissoes = 'Escolha pelo menos uma permissão.'
  if (Object.keys(erros).length) return response.badRequest(erros)
  if (await nomeRepetido(dados.nome, id)) return response.badRequest({ nome: 'Já existe um perfil com este nome.' })

  const perfilId = await db.tx(async (t) => {
    const row = antes
      ? await t.one(
          'UPDATE perfis_acesso SET nome = $2, descricao = $3, ativo = (geral OR $4), atualizado_em = now() WHERE id = $1 RETURNING id',
          [id, dados.nome, dados.descricao, dados.ativo]
        )
      : await t.one('INSERT INTO perfis_acesso (nome, descricao, ativo) VALUES ($1, $2, $3) RETURNING id', [
          dados.nome,
          dados.descricao,
          dados.ativo,
        ])
    if (!antes?.geral) await perfisDB.setPermissoes(row.id, dados.permissoes, t)
    return row.id as number
  })
  await audit(sessionUser(res).pessoa_id, antes ? 'EDITAR_PERFIL' : 'CRIAR_PERFIL', 'perfil', perfilId, {
    nome: dados.nome,
    ...(!antes?.geral && { permissoes: dados.permissoes, ...(antes && { permissoes_antes: antes.permissoes }) }),
  })
  const perfil = await perfisDB.findById(perfilId)
  return antes ? response.sucess(perfil) : response.created(perfil)
}

/** DELETE /api/admin/perfis/:id (administrador geral) — só um perfil que ninguém tem. */
export const remove = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const perfil = await perfisDB.findById(Number(req.params.id) || 0)
  if (!perfil) return response.notFound('Perfil não encontrado.')
  if (perfil.geral) return response.badRequest('O perfil de administrador geral não pode ser eliminado.')
  const row = await db.oneOrNone(
    'DELETE FROM perfis_acesso p WHERE p.id = $1 AND NOT EXISTS (SELECT 1 FROM contas c WHERE c.perfil_id = p.id) RETURNING id',
    [perfil.id]
  )
  if (!row) return response.conflict('Há administradores com este perfil. Mude-lhes o perfil primeiro, ou desactive este.')
  await audit(sessionUser(res).pessoa_id, 'ELIMINAR_PERFIL', 'perfil', perfil.id, { nome: perfil.nome })
  return response.sucess(null)
}
