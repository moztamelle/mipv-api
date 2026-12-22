import db, { DbTask } from '../database/connection'
import type { ContaRow } from '../types'
import { normalizeEmailOrPhone } from '../utils/phone'

const SELECT_CONTA = `SELECT c.*, p.nome, p.filial_id, p.estado AS pessoa_estado, p.telemovel, p.email
  FROM contas c JOIN pessoas p ON p.id = c.pessoa_id`

/** Procura pelo login (email ou telemóvel). 841234567 e +258841234567 encontram a mesma conta. */
const findByLogin = async (login: string): Promise<ContaRow | null> => {
  const key = normalizeEmailOrPhone(String(login ?? ''))
  if (!key) return null
  return db.oneOrNone<ContaRow>(`${SELECT_CONTA} WHERE c.login = $1`, [key])
}

const findByPessoa = (pessoaId: number, t: DbTask | typeof db = db) =>
  t.oneOrNone<ContaRow>(`${SELECT_CONTA} WHERE c.pessoa_id = $1`, [pessoaId])

const isServo = async (pessoaId: number): Promise<boolean> => {
  const row = await db.oneOrNone(
    `SELECT 1 FROM servicos s JOIN departamentos d ON d.id = s.departamento_id
     WHERE s.pessoa_id = $1 AND s.estado = 'VALIDADO' AND d.estado = 'ATIVO' LIMIT 1`,
    [pessoaId]
  )
  return !!row
}

const setConfirmationHash = (contaId: number, hash: string | null) =>
  db.none(
    `UPDATE contas SET hash_confirmation = $2,
       hash_created_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
       code_failures = 0
     WHERE id = $1`,
    [contaId, hash]
  )

const confirm = (contaId: number) =>
  db.none(
    `UPDATE contas SET status = 'CONFIRMADA', hash_confirmation = NULL, hash_created_at = NULL WHERE id = $1`,
    [contaId]
  )

const setPassword = (contaId: number, hash: string, mustChange = false) =>
  db.none(
    `UPDATE contas SET password = $2, deve_trocar_senha = $3, hash_confirmation = NULL, hash_created_at = NULL,
       code_failures = 0, login_failures = 0, login_locked_until = NULL
     WHERE id = $1`,
    [contaId, hash, mustChange]
  )

const touchAccess = (contaId: number) =>
  db.none('UPDATE contas SET ultimo_acesso = now() WHERE id = $1', [contaId]).catch(() => undefined)

const authDB = { findByLogin, findByPessoa, isServo, setConfirmationHash, confirm, setPassword, touchAccess }

export default authDB
