import type { Permissao } from './utils/permissoes'

/** Utilizador com sessão (res.locals.user), montado pelo middleware de autenticação. */
export interface SessionUser {
  conta_id: number
  pessoa_id: number
  login: string
  papel: 'FIEL' | 'ADMIN'
  /** Perfil de acesso (só administradores) e o que ele permite. */
  perfil: { id: number; nome: string; geral: boolean } | null
  permissoes: Permissao[]
  nome: string
  filial_id: number | null
  /** Tem pelo menos um serviço validado num departamento (pode inscrever membros sem conta). */
  e_servo: boolean
  deve_trocar_senha: boolean
}

export type ContaStatus = 'PENDENTE' | 'CONFIRMADA' | 'BLOQUEADA'

/** Conta + dados da pessoa, como vem de authDB.findByLogin. */
export interface ContaRow {
  id: number
  pessoa_id: number
  login: string
  password: string
  papel: 'FIEL' | 'ADMIN'
  status: ContaStatus
  hash_confirmation: string | null
  hash_created_at: Date | null
  deve_trocar_senha: boolean
  notificar_inscricoes: boolean
  login_failures: number
  login_locked_until: Date | null
  code_failures: number
  code_locked_until: Date | null
  nome: string
  filial_id: number | null
  pessoa_estado: 'ATIVO' | 'INATIVO'
  telemovel: string | null
  email: string | null
}
