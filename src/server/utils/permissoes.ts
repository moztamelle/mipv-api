import type { SessionUser } from '../types'

/**
 * Catálogo do que se pode permitir a um administrador. É fixo no código (cada permissão corresponde a um
 * módulo); quem tem cada uma define-se nos perfis de acesso (perfis_acesso), geridos no site.
 * "gerir" inclui sempre o "ver" do mesmo módulo, e eliminar pessoas inclui ver membros (faz-se na ficha).
 */
export const GRUPOS = [
  { chave: 'pessoas', nome: 'Pessoas' },
  { chave: 'conteudo', nome: 'Conteúdo' },
  { chave: 'igreja', nome: 'Igreja' },
  { chave: 'sistema', nome: 'Sistema' },
] as const

type Grupo = (typeof GRUPOS)[number]['chave']

export const PERMISSOES = [
  { chave: 'membros.ver', grupo: 'pessoas', nome: 'Ver membros e tutelados, com os dados pessoais' },
  { chave: 'membros.gerir', grupo: 'pessoas', nome: 'Registar, editar e desactivar membros, e activar contas' },
  { chave: 'membresia.ver', grupo: 'pessoas', nome: 'Ver a Prova de Membresia' },
  { chave: 'membresia.gerir', grupo: 'pessoas', nome: 'Solicitar a Prova de Membresia e confirmar por outros' },
  { chave: 'servicos.ver', grupo: 'pessoas', nome: 'Ver os pedidos de serviço' },
  { chave: 'servicos.gerir', grupo: 'pessoas', nome: 'Validar, atribuir e terminar serviços' },
  { chave: 'mensagens.ver', grupo: 'pessoas', nome: 'Ler as mensagens dos fiéis e do site' },
  { chave: 'mensagens.gerir', grupo: 'pessoas', nome: 'Marcar mensagens como tratadas' },
  { chave: 'eliminacoes.gerir', grupo: 'pessoas', nome: 'Decidir pedidos de eliminação e eliminar pessoas definitivamente' },
  { chave: 'eventos.ver', grupo: 'conteudo', nome: 'Ver todos os eventos, rascunhos e inscritos' },
  { chave: 'eventos.gerir', grupo: 'conteudo', nome: 'Criar, editar, publicar e cancelar eventos, e gerir inscrições' },
  { chave: 'postagens.ver', grupo: 'conteudo', nome: 'Ver todas as postagens, com os rascunhos' },
  { chave: 'postagens.gerir', grupo: 'conteudo', nome: 'Criar, editar, publicar e eliminar postagens' },
  { chave: 'multimedia.ver', grupo: 'conteudo', nome: 'Ver toda a multimédia, com os rascunhos' },
  { chave: 'multimedia.gerir', grupo: 'conteudo', nome: 'Criar, editar, publicar e apagar multimédia' },
  { chave: 'estrutura.ver', grupo: 'igreja', nome: 'Ver a gestão de departamentos, ministérios e órgãos' },
  { chave: 'estrutura.gerir', grupo: 'igreja', nome: 'Criar, editar e eliminar departamentos, ministérios e órgãos' },
  { chave: 'filiais.ver', grupo: 'igreja', nome: 'Ver a gestão das filiais' },
  { chave: 'filiais.gerir', grupo: 'igreja', nome: 'Criar, editar e eliminar filiais, e transferir membros' },
  { chave: 'documentos.ver', grupo: 'igreja', nome: 'Ver os documentos do ministério' },
  { chave: 'documentos.gerir', grupo: 'igreja', nome: 'Submeter, aceitar e descartar documentos, e gerir os tipos' },
  { chave: 'estatisticas.ver', grupo: 'sistema', nome: 'Ver as estatísticas' },
  { chave: 'configuracoes.gerir', grupo: 'sistema', nome: 'Gerir os tipos de culto e as séries' },
  { chave: 'auditoria.ver', grupo: 'sistema', nome: 'Ver a auditoria (quem fez o quê)' },
  { chave: 'administradores.gerir', grupo: 'sistema', nome: 'Adicionar e retirar administradores com permissões iguais ou menores' },
] as const satisfies readonly { chave: string; grupo: Grupo; nome: string }[]

export type Permissao = (typeof PERMISSOES)[number]['chave']

export const TODAS: Permissao[] = PERMISSOES.map((p) => p.chave)

/** A permissão que vem sempre com esta (null se nenhuma). */
export const inclui = (p: Permissao): Permissao | null =>
  p === 'eliminacoes.gerir' ? 'membros.ver' : TODAS.find((x) => x !== p && x === p.replace('.gerir', '.ver')) ?? null

/** Só as permissões conhecidas, sem repetições, pela ordem do catálogo, com as que elas incluem. */
export const normalizar = (valores: unknown): Permissao[] => {
  const set = new Set<unknown>(Array.isArray(valores) ? valores : [])
  for (const p of TODAS) if (set.has(p)) set.add(inclui(p))
  return TODAS.filter((p) => set.has(p))
}

/** `a` está contido em `b`: não dá mais poder do que ele. */
export const contidas = (a: readonly string[], b: readonly string[]) => a.every((p) => b.includes(p))

/** O utilizador tem alguma destas permissões? (sem sessão ou sem ser administrador: nunca) */
export const pode = (user: SessionUser | null | undefined, ...permissoes: Permissao[]): boolean =>
  !!user && permissoes.some((p) => user.permissoes.includes(p))
