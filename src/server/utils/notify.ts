import { Queue } from 'bullmq'
import connection, { PUSH_QUEUE, PushJob, REDIS_PREFIX } from '../../redis/connection'
import db from '../database/connection'
import { contaPodeSql } from '../database/queries/perfis'
import type { Permissao } from './permissoes'

const queue = new Queue<PushJob>(PUSH_QUEUE, {
  connection,
  prefix: REDIS_PREFIX,
  defaultJobOptions: { attempts: 2, backoff: { type: 'fixed', delay: 5000 } },
})
queue.on('error', (error) => console.error('[push] Erro na fila (Redis):', error?.message ?? error))

const withTimeout = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Redis sem resposta')), ms).unref()),
  ])

/**
 * Cria a notificação no sino de cada pessoa e põe um push na fila para cada aparelho dela.
 * Nunca falha o pedido que a chamou: se o Redis estiver em baixo, só o push se perde.
 */
export const notifyPessoas = async (
  pessoaIds: number[],
  tipo: string,
  titulo: string,
  mensagem: string,
  dados?: Record<string, string>
) => {
  const ids = [...new Set(pessoaIds.filter(Boolean))]
  if (ids.length === 0) return
  try {
    await db.none(
      `INSERT INTO notificacoes (pessoa_id, tipo, titulo, mensagem, dados)
       SELECT unnest($1::int[]), $2, $3, $4, $5`,
      [ids, tipo, titulo.slice(0, 200), mensagem, dados ? JSON.stringify(dados) : null]
    )
    const tokens = await db.any<{ token: string }>(
      `SELECT f.token FROM fcm_tokens f JOIN contas c ON c.id = f.conta_id
       WHERE c.pessoa_id = ANY($1::int[]) AND c.status = 'CONFIRMADA'`,
      [ids]
    )
    if (tokens.length > 0) {
      // Com o Redis em baixo, o push perde-se ao fim de 5 s (a notificação no sino fica)
      await withTimeout(queue.addBulk(
        tokens.map(({ token }) => ({
          name: tipo,
          data: { token, title: titulo, body: mensagem, data: { tipo, ...(dados ?? {}) } },
        }))
      ), 5000)
    }
  } catch (error) {
    console.error(`[notificações] Falha ao notificar ${ids.length} pessoa(s):`, (error as Error)?.message ?? error)
  }
}

/** Avisa os administradores com esta permissão; excetoPessoaId: quem fez a acção não precisa de ser avisado dela. */
export const notifyAdmins = async (
  permissao: Permissao,
  tipo: string,
  titulo: string,
  mensagem: string,
  dados?: Record<string, string>,
  excetoPessoaId = 0
) => {
  const admins = await db.any<{ pessoa_id: number }>(
    `SELECT c.pessoa_id FROM contas c WHERE c.papel = 'ADMIN' AND c.status = 'CONFIRMADA' AND c.pessoa_id <> $1
       AND ${contaPodeSql('c', '$2')}`,
    [excetoPessoaId, permissao]
  )
  await notifyPessoas(admins.map((a) => a.pessoa_id), tipo, titulo, mensagem, dados)
}
