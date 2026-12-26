import type { SessionUser } from '../../types'
import { pode } from '../../utils/permissoes'
import { getAppConfig } from '../../utils/app-config'
import db, { DbTask } from '../connection'

type Conn = DbTask | typeof db

/** Lugares ocupados: cada inscrição "Participa" conta o fiel + cada tutelado incluído. */
export const OCUPADAS_SQL = `(SELECT count(*) FROM inscricoes i WHERE i.evento_id = e.id AND i.estado = 'PARTICIPA' AND i.titular_participa)
  + (SELECT count(*) FROM inscricao_dependentes idp JOIN inscricoes i ON i.id = idp.inscricao_id
     WHERE i.evento_id = e.id AND i.estado = 'PARTICIPA')`

export const EVENTO_COLUMNS = `e.id, e.titulo, e.descricao, e.inicio, e.fim, e.filial_id, f.nome AS filial, e.local,
  e.link_online, e.imagem, e.publico_alvo, e.departamento_id, d.nome AS departamento, e.vagas, e.prazo_inscricao,
  e.permite_tutelados, e.responsavel_contacto, e.apenas_servos, e.estado, e.criado_por, e.criado_em,
  (${OCUPADAS_SQL})::int AS ocupadas,
  (SELECT count(*) FROM inscricoes i WHERE i.evento_id = e.id AND i.estado = 'INTERESSADO')::int AS interessados,
  COALESCE((SELECT json_agg(json_build_object('id', r.id, 'nome', r.nome, 'foto', r.foto) ORDER BY r.nome)
            FROM evento_responsaveis er JOIN pessoas r ON r.id = er.pessoa_id WHERE er.evento_id = e.id), '[]') AS responsaveis`

export const EVENTO_FROM = `FROM eventos e LEFT JOIN filiais f ON f.id = e.filial_id
  LEFT JOIN departamentos d ON d.id = e.departamento_id`

/** Acrescenta vagas_restantes, lotado e se ainda aceita inscrições. */
export const withAvailability = <T extends { vagas: number | null; ocupadas: number; estado: string; inicio: Date; prazo_inscricao: Date | null }>(
  e: T
) => {
  const now = Date.now()
  const restantes = e.vagas == null ? null : Math.max(0, e.vagas - e.ocupadas)
  const aberto =
    e.estado === 'PUBLICADO' &&
    new Date(e.inicio).getTime() > now &&
    (!e.prazo_inscricao || new Date(e.prazo_inscricao).getTime() > now)
  return { ...e, vagas_restantes: restantes, lotado: restantes === 0, inscricoes_abertas: aberto }
}

/** Pode ver os eventos só para quem serve: administradores dos eventos e quem tem um serviço validado. */
export const vePorServir = (user?: SessionUser | null) => !!user && (user.e_servo || pode(user, 'eventos.ver'))

/** Condição SQL: o evento é para todos, ou quem pede pode ver os que são só para quem serve. */
export const visivelSql = (user?: SessionUser | null) => (vePorServir(user) ? 'TRUE' : 'NOT e.apenas_servos')

/** A pessoa serve na igreja (serviço validado num departamento). */
export const eServo = async (pessoaId: number, t: Conn = db) =>
  !!(await t.oneOrNone("SELECT 1 FROM servicos WHERE pessoa_id = $1 AND estado = 'VALIDADO' LIMIT 1", [pessoaId]))

export const findEvento = (id: number, t: Conn = db) =>
  t.oneOrNone(`SELECT ${EVENTO_COLUMNS} ${EVENTO_FROM} WHERE e.id = $1 AND e.tipo = 'EVENTO'`, [id])

/**
 * Pessoas (com conta) do público-alvo e da filial do evento, para o aviso "Novo evento".
 * Crianças: avisam-se os responsáveis dos tutelados na idade.
 */
export const publicoAlvoIds = async (evento: {
  publico_alvo: string
  filial_id: number | null
  departamento_id: number | null
  apenas_servos?: boolean
}): Promise<number[]> => {
  const { jovens, criancas } = getAppConfig().publicoAlvo
  const filial = `($<filial_id>::int IS NULL OR p.filial_id = $<filial_id>)`
  const base = `SELECT p.id FROM pessoas p JOIN contas c ON c.pessoa_id = p.id
    WHERE c.status = 'CONFIRMADA' AND p.estado = 'ATIVO' AND p.tipo = 'MEMBRO' AND ${filial}`
  const idade = `date_part('year', age(p.data_nascimento))`
  let sql: string
  switch (evento.publico_alvo) {
    case 'JOVENS':
      sql = `${base} AND ${idade} BETWEEN $<jovensMin> AND $<jovensMax>`
      break
    case 'MULHERES':
      sql = `${base} AND p.sexo = 'F'`
      break
    case 'HOMENS':
      sql = `${base} AND p.sexo = 'M'`
      break
    case 'CASAIS':
      sql = `${base} AND p.estado_civil IN ('CASADO', 'UNIAO_DE_FACTO')`
      break
    case 'CRIANCAS':
      sql = `${base} AND EXISTS (SELECT 1 FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id
               WHERE r.responsavel_id = p.id AND r.confirmada AND d.estado = 'ATIVO'
                 AND date_part('year', age(d.data_nascimento)) <= $<criancasMax>)`
      break
    case 'DEPARTAMENTO':
      sql = `${base} AND EXISTS (SELECT 1 FROM servicos s WHERE s.pessoa_id = p.id AND s.estado = 'VALIDADO'
               AND s.departamento_id = $<departamento_id>)`
      break
    default:
      sql = base
  }
  // Evento só para quem serve: só se avisa quem tem um serviço validado
  if (evento.apenas_servos) sql += ` AND EXISTS (SELECT 1 FROM servicos sv WHERE sv.pessoa_id = p.id AND sv.estado = 'VALIDADO')`
  const rows = await db.any<{ id: number }>(sql, {
    filial_id: evento.filial_id,
    departamento_id: evento.departamento_id,
    jovensMin: jovens.idadeMin,
    jovensMax: jovens.idadeMax,
    criancasMax: criancas.idadeMax,
  })
  return rows.map((r) => r.id)
}

/** Pessoas inscritas (Participa) e, se pedido, interessadas: quem recebe os avisos do evento. */
export const inscritosIds = async (eventoId: number, incluirInteressados: boolean, t: Conn = db): Promise<number[]> =>
  (
    await t.any(
      // Quando quem inscreveu os tutelados foi eliminado, avisam-se os outros responsáveis deles
      `SELECT pessoa_id FROM inscricoes WHERE evento_id = $1 AND estado IN ($2:csv) AND pessoa_id IS NOT NULL
       UNION
       SELECT r.responsavel_id FROM inscricoes i JOIN inscricao_dependentes idp ON idp.inscricao_id = i.id
         JOIN relacoes_familiares r ON r.dependente_id = idp.dependente_id AND r.confirmada
       WHERE i.evento_id = $1 AND i.estado IN ($2:csv) AND i.pessoa_id IS NULL`,
      [eventoId, incluirInteressados ? ['PARTICIPA', 'INTERESSADO'] : ['PARTICIPA']]
    )
  ).map((r) => r.pessoa_id)

/**
 * Antes de eliminar pessoas: guarda, sem nome, a participação nos eventos já realizados (os totais não mudam).
 * Nos eventos futuros a vaga fica livre, mas os tutelados que não são eliminados continuam inscritos.
 * O resto das inscrições apaga-se com a pessoa.
 */
export const anonymizeParticipations = async (ids: number[], t: DbTask) => {
  const realizado = "e.estado <> 'CANCELADO' AND e.inicio <= now()"
  await t.none(
    `UPDATE inscricao_dependentes idp SET dependente_id = NULL FROM eventos e
     WHERE e.id = idp.evento_id AND idp.dependente_id = ANY($1::int[]) AND ${realizado}`,
    [ids]
  )
  await t.none(
    `UPDATE inscricoes i SET pessoa_id = NULL FROM eventos e
     WHERE e.id = i.evento_id AND i.pessoa_id = ANY($1::int[]) AND i.estado = 'PARTICIPA' AND ${realizado}`,
    [ids]
  )
  await t.none(
    `UPDATE inscricoes i SET pessoa_id = NULL, titular_participa = FALSE FROM eventos e
     WHERE e.id = i.evento_id AND i.pessoa_id = ANY($1::int[]) AND i.estado = 'PARTICIPA'
       AND e.estado <> 'CANCELADO' AND e.inicio > now()
       AND EXISTS (SELECT 1 FROM inscricao_dependentes idp WHERE idp.inscricao_id = i.id AND idp.dependente_id <> ALL($1::int[]))`,
    [ids]
  )
  // Inscrições sem titular de que se eliminou agora o último tutelado
  await t.none(
    `DELETE FROM inscricoes i WHERE NOT i.titular_participa AND NOT EXISTS (
       SELECT 1 FROM inscricao_dependentes idp WHERE idp.inscricao_id = i.id AND (idp.dependente_id IS NULL OR idp.dependente_id <> ALL($1::int[])))`,
    [ids]
  )
}
