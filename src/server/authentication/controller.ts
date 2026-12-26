import bcrypt from 'bcrypt'
import crypto from 'crypto'
import { Request, Response } from 'express'
import db from '../database/connection'
import pessoaDB, { formacaoFields, simNao } from '../database/queries/pessoas'
import { deleteFile, saveImage } from '../utils/storage/storage'
import { isEmail, normalizeEmailOrPhone, normalizePhone } from '../utils/phone'
import perfisDB from '../database/queries/perfis'
import authDB from './db'
import { HandleResponse, HTTP_STATUS } from './http/http-responses'
import { allowCodeSend, ipBlocked, registerIpFailure, tooManyRequests } from './ip-limits'
import {
  CODE_TTL_MINUTES,
  clearFailures,
  codeExpired,
  lockedMinutes,
  lockedResponse,
  registerFailure,
  remainingText,
  touchConfirmationCode,
} from './lockout'
import EmailTemplates from './mailer/templates'
import { sessionUser, toSessionUser } from './middlewares'
import { notifyAdmins } from '../utils/notify'
import Whatsapp from './whatsapp/whatsapp'

/** A senha como se guarda e compara: sem os espaços das pontas. */
const cleanPassword = (value: unknown): string => String(value ?? '').trim()

const hashPassword = (password: string) => bcrypt.hashSync(password, 10)

export const basicToken = (login: string, password: string) =>
  Buffer.from(`${login}:${password}`).toString('base64')

/**
 * Código de confirmação (como no meuevento-api): número aleatório de 9 dígitos + login. Os 6
 * primeiros dígitos vão por WhatsApp ou email; o resto vai na resposta e o cliente junta-os.
 */
const newConfirmationHash = (login: string) => `${crypto.randomInt(100000000, 1000000000)}${login}`

/** Envia o código pelo canal do login: WhatsApp para telemóveis, email para emails. */
const sendCode = async (login: string, nome: string, hash: string, title: string) => {
  const code = hash.slice(0, 6)
  // Só para testes locais: o código aparece no log em vez de ser enviado (nunca em produção)
  if (process.env.CODES_TO_CONSOLE === 'true' && process.env.NODE_ENV !== 'production') {
    console.log(`[código] ${login}: ${code}`)
    return 'SUCCESS'
  }
  return isEmail(login)
    ? EmailTemplates.sendConfirmationCode({ title, username: nome, code, mailTo: login })
    : Whatsapp.sendVerificationCode(login, code)
}

const codeSendFailed = (response: HandleResponse, login: string) =>
  response.serverError(
    isEmail(login)
      ? 'Não foi possível enviar o código por email. Tente novamente.'
      : 'Não foi possível enviar o código por WhatsApp. Confirme que o número tem WhatsApp e tente novamente.'
  )

/** Perfil devolvido aos clientes (sem campos de segurança). */
const profile = async (pessoaId: number) => {
  const pessoa = await pessoaDB.findById(pessoaId)
  const conta = await authDB.findByPessoa(pessoaId)
  const perfil = await perfisDB.findByPessoa(pessoaId)
  const servicos = await db.any(
    `SELECT s.id, s.departamento_id, d.nome AS departamento, s.estado, s.nota, s.pedido_em, s.decidido_em
     FROM servicos s JOIN departamentos d ON d.id = s.departamento_id
     WHERE s.pessoa_id = $1 ORDER BY s.pedido_em DESC`,
    [pessoaId]
  )
  return {
    ...pessoa,
    login: conta?.login,
    papel: conta?.papel,
    perfil: perfil && { id: perfil.id, nome: perfil.nome, geral: perfil.geral },
    permissoes: perfil?.permissoes ?? [],
    notificar_inscricoes: conta?.notificar_inscricoes ?? false,
    deve_trocar_senha: conta?.deve_trocar_senha ?? false,
    e_servo: servicos.some((s) => s.estado === 'VALIDADO'),
    servicos,
  }
}

/** POST /api/user/signup — cria a conta PENDENTE e envia o código de confirmação. */
const signup = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!allowCodeSend(req)) return tooManyRequests(response)

  const body = req.body
  const login = normalizeEmailOrPhone(body.email_whatsapp, body.country)
  if (!login) return response.badRequest({ email_whatsapp: 'Indique um email ou número válido.' })
  const password = cleanPassword(body.password)

  const filialId = body.filial_id ? Number(body.filial_id) : await pessoaDB.sedeId()
  const filial = await db.oneOrNone("SELECT id FROM filiais WHERE id = $1 AND estado = 'ATIVA'", [filialId])
  if (!filial) return response.badRequest({ filial_id: 'A filial escolhida não existe.' })

  const existing = await authDB.findByLogin(login)
  if (existing?.status === 'CONFIRMADA') {
    return response.personalized(400, HTTP_STATUS.USER_EXISTS, 'Já existe uma conta com este número ou email.')
  }
  if (existing?.status === 'BLOQUEADA') {
    return response.personalized(403, HTTP_STATUS.USER_BLOCKED, 'Esta conta está bloqueada. Contacte a igreja.')
  }

  const hash = newConfirmationHash(login)
  const dados = {
    nome: String(body.name).trim(),
    filial_id: filial.id,
    sexo: body.sexo || null,
    data_nascimento: body.data_nascimento || null,
    morada: body.morada || null,
    estado_civil: body.estado_civil || null,
    batizado: simNao(body.batizado),
    ...formacaoFields(body),
  }

  try {
    await db.tx(async (t) => {
      let pessoaId: number
      if (existing) {
        // Conta por confirmar com este login: os dados novos substituem os antigos
        pessoaId = existing.pessoa_id
        await t.none('DELETE FROM contas WHERE id = $1', [existing.id])
        await t.none(
          `UPDATE pessoas SET nome = $<nome>, filial_id = $<filial_id>, sexo = $<sexo>,
             data_nascimento = $<data_nascimento>, morada = $<morada>, estado_civil = $<estado_civil>,
             batizado = $<batizado>, nivel_academico = $<nivel_academico>, ocupacao = $<ocupacao>, area_atuacao = $<area_atuacao> WHERE id = $<id>`,
          { ...dados, id: pessoaId }
        )
        await pessoaDB.syncFilialTutelados(t)
      } else {
        // Membro registado pelo administrador com este contacto e ainda sem conta: a conta liga-se a
        // essa pessoa (não se cria um registo duplicado). Só se preenchem os campos vazios.
        const semConta = await t.oneOrNone(
          `SELECT p.id FROM pessoas p LEFT JOIN contas c ON c.pessoa_id = p.id
           WHERE (p.telemovel = $1 OR p.email = $1) AND c.id IS NULL AND p.tipo = 'MEMBRO'`,
          [login]
        )
        if (semConta) {
          pessoaId = semConta.id
          await t.none(
            `UPDATE pessoas SET sexo = COALESCE(sexo, $<sexo>), data_nascimento = COALESCE(data_nascimento, $<data_nascimento>),
               morada = COALESCE(morada, $<morada>), estado_civil = COALESCE(estado_civil, $<estado_civil>),
               batizado = COALESCE(batizado, $<batizado>), nivel_academico = COALESCE(nivel_academico, $<nivel_academico>),
               ocupacao = COALESCE(ocupacao, $<ocupacao>), area_atuacao = COALESCE(area_atuacao, $<area_atuacao>) WHERE id = $<id>`,
            { ...dados, id: pessoaId }
          )
        } else {
          const taken = await t.oneOrNone(
            'SELECT 1 FROM pessoas WHERE telemovel = $1 OR email = $1',
            [login]
          )
          if (taken) throw new Error('CONTACT_TAKEN')
          const row = await t.one(
            `INSERT INTO pessoas (nome, filial_id, sexo, data_nascimento, morada, estado_civil, batizado,
               nivel_academico, ocupacao, area_atuacao, telemovel, email)
             VALUES ($<nome>, $<filial_id>, $<sexo>, $<data_nascimento>, $<morada>, $<estado_civil>, $<batizado>,
               $<nivel_academico>, $<ocupacao>, $<area_atuacao>, $<telemovel>, $<email>)
             RETURNING id`,
            { ...dados, telemovel: isEmail(login) ? null : login, email: isEmail(login) ? login : null }
          )
          pessoaId = row.id
        }
      }
      await t.none(
        `INSERT INTO contas (pessoa_id, login, password, status, hash_confirmation, hash_created_at)
         VALUES ($1, $2, $3, 'PENDENTE', $4, now())`,
        [pessoaId, login, hashPassword(password), hash]
      )
    })
  } catch (error) {
    if ((error as Error).message === 'CONTACT_TAKEN') {
      return response.personalized(400, HTTP_STATUS.USER_EXISTS, 'Já existe uma conta com este número ou email.')
    }
    return response.serverError(String(error))
  }

  if ((await sendCode(login, dados.nome, hash, 'Criação da conta')) !== 'SUCCESS') {
    return codeSendFailed(response, login)
  }
  return response.created({
    email_whatsapp: login,
    status: 'PENDENTE',
    canal: isEmail(login) ? 'EMAIL' : 'WHATSAPP',
    hash_confirmation: hash.slice(6),
  })
}

/** POST /api/user/confirmation?type=CREATION|RECOVER — verifica o código (código + resto do hash). */
const confirmation = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (ipBlocked(req)) return tooManyRequests(response)

  const conta = await authDB.findByLogin(req.body.email_whatsapp)
  if (!conta) return response.badRequest('Não foi encontrada nenhuma conta com este número ou email.')
  if (conta.status === 'BLOQUEADA') {
    return response.personalized(403, HTTP_STATUS.USER_BLOCKED, 'Esta conta está bloqueada. Contacte a igreja.')
  }
  const locked = lockedMinutes(conta, 'code')
  if (locked) return lockedResponse(response, locked, 'code')

  const sent = String(req.body.hash_confirmation ?? '').trim()
  if (!conta.hash_confirmation || conta.hash_confirmation !== sent) {
    registerIpFailure(req)
    const failure = await registerFailure(conta.id, 'code')
    if (failure.lockedMinutes) return lockedResponse(response, failure.lockedMinutes, 'code')
    return response.notAuthenticated(`O código de confirmação está errado.${remainingText(failure.remaining)}`)
  }
  if (codeExpired(conta)) {
    return response.badRequest(
      `O código de confirmação expirou (vale ${CODE_TTL_MINUTES} minutos). Peça um novo código.`
    )
  }
  void clearFailures(conta, 'code')

  if (req.query.type === 'CREATION') {
    if (conta.status !== 'PENDENTE') return response.badRequest('Esta conta já está confirmada.')
    await authDB.confirm(conta.id)
    return response.sucess(await profile(conta.pessoa_id))
  }
  // RECOVER: o código está certo; a nova palavra-passe vai em /reset-password com o mesmo código
  return response.sucess(null)
}

/** POST /api/user/resend — volta a enviar o código em curso (registo ou recuperação). */
const resendCode = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!allowCodeSend(req)) return tooManyRequests(response)
  const conta = await authDB.findByLogin(String(req.body.email_whatsapp ?? req.query.email_whatsapp ?? ''))
  if (!conta) return response.notFound('Não existe nenhuma conta com este número ou email.')
  if (!conta.hash_confirmation) {
    return response.badRequest('Não há nenhum código de confirmação pedido para esta conta.')
  }
  await touchConfirmationCode(conta.id)
  const title = conta.status === 'CONFIRMADA' ? 'Recuperação da conta' : 'Criação da conta'
  if ((await sendCode(conta.login, conta.nome, conta.hash_confirmation, title)) !== 'SUCCESS') {
    return codeSendFailed(response, conta.login)
  }
  return response.sucess({
    email_whatsapp: conta.login,
    canal: isEmail(conta.login) ? 'EMAIL' : 'WHATSAPP',
    hash_confirmation: conta.hash_confirmation.slice(6),
  })
}

/** POST /api/user/authentication — entrar. Devolve o perfil e o token Basic. */
const authentication = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (ipBlocked(req)) return tooManyRequests(response)

  const conta = await authDB.findByLogin(req.body.email_whatsapp)
  if (!conta || conta.status === 'PENDENTE') {
    registerIpFailure(req)
    return response.notFound('Não foi encontrada nenhuma conta com este número ou email.')
  }
  if (conta.status === 'BLOQUEADA') {
    return response.personalized(403, HTTP_STATUS.USER_BLOCKED, 'Esta conta está bloqueada. Contacte a igreja.')
  }
  if (conta.pessoa_estado === 'INATIVO') {
    return response.personalized(403, HTTP_STATUS.USER_BLOCKED, 'Esta conta foi desactivada. Contacte a igreja.')
  }
  const locked = lockedMinutes(conta, 'login')
  if (locked) return lockedResponse(response, locked, 'login')

  const password = cleanPassword(req.body.password)
  if (!bcrypt.compareSync(password, conta.password)) {
    registerIpFailure(req)
    const failure = await registerFailure(conta.id, 'login')
    if (failure.lockedMinutes) return lockedResponse(response, failure.lockedMinutes, 'login')
    return response.notAuthenticated(`O número/email ou a palavra-passe estão errados.${remainingText(failure.remaining)}`)
  }
  void clearFailures(conta, 'login')
  void authDB.touchAccess(conta.id)

  // Token FCM do aparelho (a app envia-o nos headers; a web não tem)
  const { fcm, device, plataforma } = req.headers
  if (typeof fcm === 'string' && fcm.trim() && fcm !== 'undefined' && fcm !== 'null') {
    await saveFcmToken(conta.id, fcm, String(device ?? ''), String(plataforma ?? ''))
  }

  return response.sucess({ ...(await profile(conta.pessoa_id)), token: basicToken(conta.login, password) })
}

export const saveFcmToken = (contaId: number, token: string, device: string, plataforma: string) =>
  db
    .none(
      `INSERT INTO fcm_tokens (conta_id, token, device_info, plataforma, last_active)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (token) DO UPDATE SET conta_id = $1, device_info = $3, plataforma = $4, last_active = now()`,
      [contaId, token, device || null, ['android', 'ios', 'web'].includes(plataforma) ? plataforma : null]
    )
    .catch((error) => console.error('[fcm] Não foi possível gravar o token:', error))

/** POST /api/user/recover — envia um código para recuperar a palavra-passe. */
const recover = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!allowCodeSend(req)) return tooManyRequests(response)
  const conta = await authDB.findByLogin(String(req.body.email_whatsapp ?? ''))
  if (!conta || conta.status === 'PENDENTE') {
    return response.notFound('Não foi encontrada nenhuma conta com este número ou email.')
  }
  if (conta.status === 'BLOQUEADA') {
    return response.personalized(403, HTTP_STATUS.USER_BLOCKED, 'Esta conta está bloqueada. Contacte a igreja.')
  }
  const hash = newConfirmationHash(conta.login)
  await authDB.setConfirmationHash(conta.id, hash)
  if ((await sendCode(conta.login, conta.nome, hash, 'Recuperação da conta')) !== 'SUCCESS') {
    return codeSendFailed(response, conta.login)
  }
  return response.created({
    email_whatsapp: conta.login,
    canal: isEmail(conta.login) ? 'EMAIL' : 'WHATSAPP',
    hash_confirmation: hash.slice(6),
  })
}

/** POST /api/user/reset-password — nova palavra-passe com o código de recuperação. */
const resetPassword = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (ipBlocked(req)) return tooManyRequests(response)
  const conta = await authDB.findByLogin(req.body.email_whatsapp)
  if (!conta || conta.status !== 'CONFIRMADA') {
    return response.badRequest('Não foi encontrada nenhuma conta com este número ou email.')
  }
  const locked = lockedMinutes(conta, 'code')
  if (locked) return lockedResponse(response, locked, 'code')
  if (!conta.hash_confirmation || conta.hash_confirmation !== String(req.body.hash_confirmation ?? '').trim()) {
    registerIpFailure(req)
    const failure = await registerFailure(conta.id, 'code')
    if (failure.lockedMinutes) return lockedResponse(response, failure.lockedMinutes, 'code')
    return response.notAuthenticated(`O código de confirmação está errado.${remainingText(failure.remaining)}`)
  }
  if (codeExpired(conta)) return response.badRequest('O código de confirmação expirou. Peça um novo código.')

  const password = cleanPassword(req.body.password)
  await authDB.setPassword(conta.id, hashPassword(password))
  return response.sucess({ ...(await profile(conta.pessoa_id)), token: basicToken(conta.login, password) })
}

/** POST /api/user/change-password — trocar a palavra-passe (obrigatório depois de uma temporária). */
const changePassword = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const conta = await authDB.findByPessoa(user.pessoa_id)
  if (!conta) return response.notFound('Conta não encontrada.')
  if (!bcrypt.compareSync(cleanPassword(req.body.password_atual), conta.password)) {
    return response.badRequest({ password_atual: 'A palavra-passe actual está errada.' })
  }
  const password = cleanPassword(req.body.password)
  await authDB.setPassword(conta.id, hashPassword(password), false)
  return response.sucess({ ...(await profile(conta.pessoa_id)), token: basicToken(conta.login, password) })
}

/** GET /api/user/me */
const me = async (req: Request, res: Response) =>
  new HandleResponse(req, res).sucess(await profile(sessionUser(res).pessoa_id))

/** POST /api/user/update — dados do perfil. O login não muda; o outro contacto pode ser acrescentado. */
const update = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const body = req.body
  const pessoa = await pessoaDB.findById(user.pessoa_id)
  if (!pessoa) return response.notFound('Pessoa não encontrada.')

  // O contacto usado no login não pode ser apagado nem trocado aqui
  let telemovel = body.telemovel ? normalizePhone(body.telemovel) : null
  let email = body.email ? String(body.email).trim().toLowerCase() : null
  if (isEmail(user.login)) email = user.login
  else telemovel = user.login

  const clash = await pessoaDB.contactTaken({ telemovel, email }, user.pessoa_id)
  if (clash) return response.badRequest({ [clash]: 'Este contacto já pertence a outro membro.' })

  if (body.filial_id) {
    const filial = await db.oneOrNone("SELECT id FROM filiais WHERE id = $1 AND estado = 'ATIVA'", [body.filial_id])
    if (!filial) return response.badRequest({ filial_id: 'A filial escolhida não existe.' })
  }

  await db.none(
    `UPDATE pessoas SET nome = $<nome>, filial_id = COALESCE($<filial_id>, filial_id), sexo = $<sexo>,
       data_nascimento = $<data_nascimento>, morada = $<morada>, estado_civil = $<estado_civil>,
       batizado = $<batizado>, nivel_academico = $<nivel_academico>, ocupacao = $<ocupacao>, area_atuacao = $<area_atuacao>,
       telemovel = $<telemovel>, email = $<email>
     WHERE id = $<id>`,
    {
      id: user.pessoa_id,
      nome: String(body.name).trim(),
      filial_id: body.filial_id || null,
      sexo: body.sexo || null,
      data_nascimento: body.data_nascimento || null,
      morada: body.morada || null,
      estado_civil: body.estado_civil || null,
      batizado: simNao(body.batizado),
      ...formacaoFields(body, pessoa),
      telemovel,
      email,
    }
  )
  await pessoaDB.syncFilialTutelados()
  return response.sucess(await profile(user.pessoa_id))
}

/** POST /api/user/foto (multipart, campo "foto") e DELETE /api/user/foto */
const uploadPhoto = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  if (!req.file) return response.badRequest('Envie uma imagem JPG ou PNG.')
  const user = sessionUser(res)
  const old = await db.oneOrNone('SELECT foto FROM pessoas WHERE id = $1', [user.pessoa_id])
  const name = await saveImage(req.file.buffer, `pessoa-${user.pessoa_id}`)
  await db.none('UPDATE pessoas SET foto = $2 WHERE id = $1', [user.pessoa_id, name])
  await deleteFile(old?.foto)
  return response.sucess({ foto: name })
}

const removePhoto = async (req: Request, res: Response) => {
  const user = sessionUser(res)
  const old = await db.oneOrNone('SELECT foto FROM pessoas WHERE id = $1', [user.pessoa_id])
  await db.none('UPDATE pessoas SET foto = NULL WHERE id = $1', [user.pessoa_id])
  await deleteFile(old?.foto)
  return new HandleResponse(req, res).sucess({ foto: null })
}

/** POST /api/user/eliminacao — o fiel pede a eliminação da conta (tratada por um administrador). */
const requestDeletion = async (req: Request, res: Response) => {
  const response = new HandleResponse(req, res)
  const user = sessionUser(res)
  const open = await db.oneOrNone(
    "SELECT id FROM pedidos_eliminacao WHERE pessoa_id = $1 AND estado = 'PENDENTE'",
    [user.pessoa_id]
  )
  if (open) return response.badRequest('Já tem um pedido de eliminação em análise.')
  await db.none('INSERT INTO pedidos_eliminacao (pessoa_id, nome, motivo) VALUES ($1, $2, $3)', [
    user.pessoa_id,
    user.nome,
    req.body?.motivo ? String(req.body.motivo).slice(0, 1000) : null,
  ])
  void notifyAdmins('eliminacoes.gerir', 'PEDIDO_ELIMINACAO', 'Pedido de eliminação de conta', `${user.nome} pediu a eliminação da conta.`)
  return response.created({ estado: 'PENDENTE' })
}

/** POST /api/user/signout — apaga o token FCM deste aparelho. */
const signout = async (req: Request, res: Response) => {
  const { fcm } = req.headers
  if (typeof fcm === 'string' && fcm.trim()) {
    await db.none('DELETE FROM fcm_tokens WHERE token = $1 AND conta_id = $2', [fcm, sessionUser(res).conta_id])
  }
  return new HandleResponse(req, res).sucess(null)
}

export { toSessionUser }

export default {
  signup,
  confirmation,
  resendCode,
  authentication,
  recover,
  resetPassword,
  changePassword,
  me,
  update,
  uploadPhoto,
  removePhoto,
  requestDeletion,
  signout,
}
