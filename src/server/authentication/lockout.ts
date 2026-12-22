import db from '../database/connection'
import { HandleResponse, HTTP_STATUS } from './http/http-responses'

/**
 * Bloqueio temporário de uma conta depois de tentativas falhadas, à parte para:
 *  - login: a senha (no login e em cada pedido autenticado, que também leva a senha);
 *  - code: o código de confirmação (criação de conta e recuperação da senha).
 * MAX_FAILURES falhas seguidas bloqueiam durante LOCK_MINUTES; durante o bloqueio tudo é recusado,
 * mesmo com a senha/código certo (senão o bloqueio não travava quem tenta adivinhar). Um acerto
 * antes disso volta a pôr a contagem a zero.
 */
export const MAX_FAILURES = 5
export const LOCK_MINUTES = 15
/** O código de confirmação vale este tempo depois de gerado (ou reenviado). */
export const CODE_TTL_MINUTES = 15

export type LockKind = 'login' | 'code'

/** Os campos de segurança da conta (vêm com o SELECT de contas). */
export interface SecurityFields {
  id?: number
  login_failures?: number
  login_locked_until?: Date | string | null
  code_failures?: number
  code_locked_until?: Date | string | null
  hash_created_at?: Date | string | null
}

const COLUMNS: Record<LockKind, { failures: string; until: string }> = {
  login: { failures: 'login_failures', until: 'login_locked_until' },
  code: { failures: 'code_failures', until: 'code_locked_until' },
}

const minutesUntil = (value: Date | string | null | undefined): number | null => {
  if (!value) return null
  const until = new Date(value).getTime()
  const left = until - Date.now()
  return left > 0 ? Math.ceil(left / 60000) : null
}

/** Minutos que faltam do bloqueio, ou null se a conta não está bloqueada. */
export const lockedMinutes = (user: SecurityFields, kind: LockKind): number | null =>
  minutesUntil(kind === 'login' ? user.login_locked_until : user.code_locked_until)

/**
 * Conta uma falha. À MAX_FAILURES-ésima, bloqueia a conta e volta a contagem a zero. Devolve os
 * minutos de bloqueio se a conta ficou bloqueada, ou as tentativas que ainda restam.
 */
export const registerFailure = async (
  userId: number,
  kind: LockKind
): Promise<{ lockedMinutes: number | null; remaining: number }> => {
  const { failures, until } = COLUMNS[kind]
  try {
    const row = await db.one(
      `UPDATE contas SET
        ${failures} = CASE WHEN ${failures} + 1 >= $2 THEN 0 ELSE ${failures} + 1 END,
        ${until} = CASE WHEN ${failures} + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE ${until} END
      WHERE id = $1
      RETURNING ${failures} AS failures, ${until} AS until`,
      [userId, MAX_FAILURES, LOCK_MINUTES]
    )
    const locked = minutesUntil(row.until)
    return { lockedMinutes: locked, remaining: locked ? 0 : MAX_FAILURES - Number(row.failures) }
  } catch (error) {
    console.error('[lockout] Não foi possível registar a falha:', error)
    return { lockedMinutes: null, remaining: MAX_FAILURES }
  }
}

/** Depois de um acerto: a contagem volta a zero (só escreve se houver falhas). */
export const clearFailures = async (user: SecurityFields, kind: LockKind) => {
  const { failures } = COLUMNS[kind]
  const current = kind === 'login' ? user.login_failures : user.code_failures
  if (!user.id || !current) return
  try {
    await db.none(`UPDATE contas SET ${failures} = 0 WHERE id = $1`, [user.id])
  } catch (error) {
    console.error('[lockout] Não foi possível limpar as falhas:', error)
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * Resposta para uma conta bloqueada: 403 USER_BLOCKED (as versões antigas da app já mostram "conta
 * bloqueada"), com a mensagem e os minutos que faltam.
 */
export const lockedResponse = (response: HandleResponse, minutes: number, kind: LockKind) =>
  response.personalized(
    403,
    HTTP_STATUS.USER_BLOCKED,
    `${
      kind === 'login'
        ? 'Conta bloqueada temporariamente por excesso de tentativas com a senha errada.'
        : 'Conta bloqueada temporariamente por excesso de tentativas com o código errado.'
    } Tente novamente dentro de ${plural(minutes, 'minuto', 'minutos')}.`
  )

/** Texto das tentativas que restam antes do bloqueio. */
export const remainingText = (remaining: number) =>
  remaining > 0 && remaining < MAX_FAILURES
    ? ` ${remaining === 1 ? 'Resta 1 tentativa' : `Restam ${remaining} tentativas`} antes de a conta ser bloqueada durante ${LOCK_MINUTES} minutos.`
    : ''

/** O código de confirmação já expirou (sem data, é de antes desta regra: conta como expirado). */
export const codeExpired = (user: SecurityFields): boolean => {
  if (!user.hash_created_at) return true
  return Date.now() - new Date(user.hash_created_at).getTime() > CODE_TTL_MINUTES * 60000
}

/** Volta a contar a validade do código (reenviar o mesmo código). */
export const touchConfirmationCode = async (userId: number) => {
  try {
    await db.none('UPDATE contas SET hash_created_at = now() WHERE id = $1', [userId])
  } catch (error) {
    console.error('[lockout] Não foi possível renovar o código:', error)
  }
}

/** Tira os campos internos de segurança de uma conta antes de a enviar a um cliente. */
export const stripSecurityFields = <T extends object>(user: T): T => {
  const copy = { ...user } as Record<string, unknown>
  delete copy.login_failures
  delete copy.login_locked_until
  delete copy.code_failures
  delete copy.code_locked_until
  delete copy.hash_created_at
  return copy as T
}
