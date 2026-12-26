import bcrypt from 'bcrypt'
import { NextFunction, Request, Response } from 'express'
import type { ContaRow, SessionUser } from '../types'
import perfisDB from '../database/queries/perfis'
import { type Permissao, pode } from '../utils/permissoes'
import authDB from './db'
import { HandleResponse, HTTP_STATUS } from './http/http-responses'
import { registerIpFailure } from './ip-limits'
import { clearFailures, lockedMinutes, lockedResponse, registerFailure } from './lockout'

/** Lê o header Authorization: Basic base64(login:senha). A senha pode ter ':'. */
const readBasic = (req: Request): { login: string; senha: string } | null => {
  const authorization = req.get('Authorization')
  if (!authorization) return null
  const [scheme, token] = authorization.split(' ')
  if (scheme !== 'Basic' || !token) return null
  const decoded = Buffer.from(token, 'base64').toString()
  const separator = decoded.indexOf(':')
  if (separator < 0) return null
  return { login: decoded.slice(0, separator), senha: decoded.slice(separator + 1).trim() }
}

export const toSessionUser = async (conta: ContaRow): Promise<SessionUser> => {
  // Lido em cada pedido: mudar o perfil de alguém vale logo
  const perfil = conta.papel === 'ADMIN' ? await perfisDB.findByPessoa(conta.pessoa_id) : null
  return {
  conta_id: conta.id,
  pessoa_id: conta.pessoa_id,
  login: conta.login,
  papel: conta.papel,
  perfil: perfil && { id: perfil.id, nome: perfil.nome, geral: perfil.geral },
  permissoes: perfil?.permissoes ?? [],
  nome: conta.nome,
  filial_id: conta.filial_id,
  e_servo: await authDB.isServo(conta.pessoa_id),
  deve_trocar_senha: conta.deve_trocar_senha,
  }
}

type Check =
  | { ok: true; user: SessionUser }
  | { ok: false; send: (response: HandleResponse) => Response }

/** Verifica as credenciais Basic do pedido (mesmas regras de bloqueio do login). */
const checkCredentials = async (req: Request): Promise<Check | null> => {
  const basic = readBasic(req)
  if (!basic) return null

  const conta = await authDB.findByLogin(basic.login)
  if (!conta) {
    registerIpFailure(req)
    return { ok: false, send: (r) => r.notAuthenticated('Sessão inválida. Entre novamente.') }
  }
  if (conta.status === 'BLOQUEADA') {
    return {
      ok: false,
      send: (r) => r.personalized(403, HTTP_STATUS.USER_BLOCKED, 'Esta conta está bloqueada. Contacte a igreja.'),
    }
  }
  if (conta.status === 'PENDENTE' || conta.pessoa_estado === 'INATIVO') {
    return { ok: false, send: (r) => r.notAuthenticated('Sessão inválida. Entre novamente.') }
  }
  const locked = lockedMinutes(conta, 'login')
  if (locked) return { ok: false, send: (r) => lockedResponse(r, locked, 'login') }

  if (!bcrypt.compareSync(basic.senha, conta.password)) {
    registerIpFailure(req)
    const failure = await registerFailure(conta.id, 'login')
    if (failure.lockedMinutes) {
      const minutes = failure.lockedMinutes
      return { ok: false, send: (r) => lockedResponse(r, minutes, 'login') }
    }
    return { ok: false, send: (r) => r.notAuthenticated('Sessão inválida. Entre novamente.') }
  }
  void clearFailures(conta, 'login')
  void authDB.touchAccess(conta.id)
  return { ok: true, user: await toSessionUser(conta) }
}

/**
 * Exige sessão. Com uma palavra-passe temporária (deve_trocar_senha) só deixa passar as rotas
 * marcadas com allowTemporaryPassword (ver o perfil e trocar a palavra-passe).
 */
const buildAuthentication =
  (allowTemporaryPassword: boolean) => async (req: Request, res: Response, next: NextFunction) => {
    const response = new HandleResponse(req, res)
    try {
      const check = await checkCredentials(req)
      if (!check) return response.notAuthenticated('Entre na sua conta para continuar.')
      if (!check.ok) return check.send(response)
      if (check.user.deve_trocar_senha && !allowTemporaryPassword) {
        return response.personalized(
          403,
          HTTP_STATUS.PASSWORD_CHANGE_REQUIRED,
          'Defina uma nova palavra-passe para continuar.'
        )
      }
      res.locals.user = check.user
      next()
    } catch (error) {
      return response.serverError(String(error))
    }
  }

export const authentication = buildAuthentication(false)
export const authenticationAllowTemporary = buildAuthentication(true)

/** Rotas públicas que mostram mais coisas a quem tem sessão (ex.: o estado da minha inscrição). */
export const optionalAuthentication = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const check = await checkCredentials(req)
    if (check?.ok) res.locals.user = check.user
  } catch {
    // Sem sessão válida, a rota responde como a um visitante
  }
  next()
}

export const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  const user = res.locals.user as SessionUser | undefined
  if (user?.papel !== 'ADMIN') {
    return new HandleResponse(req, res).forbidden('Só os administradores podem fazer isto.')
  }
  next()
}

const SEM_PERMISSAO = 'O seu perfil de acesso não permite fazer isto.'

/** Só continua quem tem alguma destas permissões no seu perfil. Vem depois de authentication. */
export const requirePermission =
  (...permissoes: Permissao[]) =>
  (req: Request, res: Response, next: NextFunction) =>
    pode(res.locals.user, ...permissoes) ? next() : new HandleResponse(req, res).forbidden(SEM_PERMISSAO)

/** Quem serve num departamento (com o serviço validado) ou tem alguma destas permissões. */
export const requireServoOr =
  (...permissoes: Permissao[]) =>
  (req: Request, res: Response, next: NextFunction) =>
    (res.locals.user as SessionUser | undefined)?.e_servo || pode(res.locals.user, ...permissoes)
      ? next()
      : new HandleResponse(req, res).forbidden(SEM_PERMISSAO)

/** Só o administrador geral (gerir os perfis de acesso). */
export const requireGeral = (req: Request, res: Response, next: NextFunction) =>
  (res.locals.user as SessionUser | undefined)?.perfil?.geral
    ? next()
    : new HandleResponse(req, res).forbidden('Só o administrador geral pode gerir os perfis de acesso.')

export const sessionUser = (res: Response): SessionUser => res.locals.user as SessionUser
