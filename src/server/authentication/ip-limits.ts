import { Request } from 'express'
import { HandleResponse } from './http/http-responses'

/**
 * Limites por endereço IP (em memória: recomeçam quando a API reinicia), para travar quem tenta
 * muitas contas diferentes a partir do mesmo sítio:
 *  - falhas de autenticação (senha ou código errados, conta inexistente): no máximo FAILURE_MAX
 *    em WINDOW_MS;
 *  - envios de códigos (registo, recuperação, reenvio), que custam emails e mensagens de WhatsApp:
 *    no máximo SEND_MAX em WINDOW_MS.
 * O IP vem de req.ip: atrás do Apache, a API tem de confiar no proxy ('trust proxy' em server.ts).
 */
const WINDOW_MS = 15 * 60 * 1000
const FAILURE_MAX = 30
const SEND_MAX = 10

export const TOO_MANY_REQUESTS = 'TOO_MANY_REQUESTS'

const failures = new Map<string, number[]>()
const sends = new Map<string, number[]>()

const recent = (map: Map<string, number[]>, key: string) => {
  const now = Date.now()
  const list = (map.get(key) ?? []).filter((at) => now - at < WINDOW_MS)
  if (list.length > 0) map.set(key, list)
  else map.delete(key)
  return list
}

const ipOf = (req: Request) => req.ip || req.socket.remoteAddress || 'desconhecido'

/** Este IP já falhou demasiadas vezes na janela. */
export const ipBlocked = (req: Request): boolean => recent(failures, ipOf(req)).length >= FAILURE_MAX

export const registerIpFailure = (req: Request) => {
  const ip = ipOf(req)
  failures.set(ip, [...recent(failures, ip), Date.now()])
}

/** Conta um envio de código; false se este IP já passou o limite (não envia). */
export const allowCodeSend = (req: Request): boolean => {
  const ip = ipOf(req)
  const list = recent(sends, ip)
  if (list.length >= SEND_MAX) return false
  sends.set(ip, [...list, Date.now()])
  return true
}

/** Formulários públicos que enviam email à equipa (ex.: "Quero ser parceiro"). */
const FORM_MAX = 5
const forms = new Map<string, number[]>()

/** Conta um envio de formulário público; false se este IP já passou o limite (não grava). */
export const allowPublicForm = (req: Request): boolean => {
  const ip = ipOf(req)
  const list = recent(forms, ip)
  if (list.length >= FORM_MAX) return false
  forms.set(ip, [...list, Date.now()])
  return true
}

export const tooManyRequests = (response: HandleResponse) =>
  response.personalized(
    429,
    TOO_MANY_REQUESTS,
    'Demasiadas tentativas a partir desta ligação. Aguarde alguns minutos e tente novamente.'
  )

// Limpeza periódica: as listas antigas não ficam na memória
setInterval(() => {
  for (const map of [failures, sends, forms]) {
    for (const key of [...map.keys()]) recent(map, key)
  }
}, WINDOW_MS).unref()
