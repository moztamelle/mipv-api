import db, { DbTask } from '../database/connection'

/** Regista uma acção de um administrador (ou de um servo) na auditoria. Nunca falha o pedido. */
export const audit = async (
  autorId: number | null,
  acao: string,
  entidade: string,
  entidadeId: number | null,
  detalhes?: Record<string, unknown>,
  t: DbTask | typeof db = db
) => {
  try {
    await t.none(
      'INSERT INTO auditoria (autor_id, acao, entidade, entidade_id, detalhes) VALUES ($1, $2, $3, $4, $5)',
      [autorId, acao, entidade, entidadeId, detalhes ? JSON.stringify(detalhes) : null]
    )
  } catch (error) {
    console.error('[auditoria] Não foi possível registar:', error)
  }
}
