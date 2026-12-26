import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import db from '../database/connection'
import { OCUPADAS_SQL } from '../database/queries/eventos'

const FILIAL = '($<filial> = 0 OR p.filial_id = $<filial>)'
// Quem tem a conta por confirmar (registo a meio) não conta como membro
const NAO_PENDENTE = "NOT EXISTS (SELECT 1 FROM contas cp WHERE cp.pessoa_id = p.id AND cp.status = 'PENDENTE')"
const ACTIVOS = `p.estado = 'ATIVO' AND ${FILIAL} AND ${NAO_PENDENTE}`
const MEMBROS = "count(*) FILTER (WHERE p.tipo = 'MEMBRO')::int AS membros"
const TUTELADOS = "count(*) FILTER (WHERE p.tipo = 'DEPENDENTE')::int AS tutelados"
const SERVE = "EXISTS (SELECT 1 FROM servicos s WHERE s.pessoa_id = p.id AND s.estado = 'VALIDADO')"

/**
 * GET /api/admin/estatisticas?ano=&filial_id= — números da igreja.
 * "Entradas" são os registos na plataforma (criado_em), incluindo quem hoje está inactivo; o resto conta só activos.
 */
export const statistics = async (req: Request, res: Response) => {
  const actual = new Date().getFullYear()
  const pedido = Number(req.query.ano)
  const ano = Number.isInteger(pedido) && pedido >= 2000 && pedido <= actual ? pedido : actual
  const params = { filial: Number(req.query.filial_id) || 0, ano }

  const [totais, porAno, porMes, sexo, idades, civil, ocupacao, nivel, filiais, departamentos, eventos] = await Promise.all([
    db.one(
      `SELECT count(*) FILTER (WHERE p.estado = 'ATIVO')::int AS total,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND p.tipo = 'MEMBRO')::int AS membros,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND p.tipo = 'DEPENDENTE')::int AS tutelados,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND p.tipo = 'MEMBRO' AND c.id IS NOT NULL)::int AS com_conta,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND p.tipo = 'MEMBRO' AND c.id IS NULL)::int AS sem_conta,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND p.tipo = 'MEMBRO' AND ${SERVE})::int AS servem,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND p.tipo = 'MEMBRO' AND p.batizado)::int AS batizados,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND EXISTS (SELECT 1 FROM relacoes_familiares r JOIN pessoas d ON d.id = r.dependente_id
           WHERE r.responsavel_id = p.id AND r.confirmada AND d.estado = 'ATIVO' AND d.tipo = 'DEPENDENTE'))::int AS responsaveis,
         count(*) FILTER (WHERE p.estado = 'INATIVO' AND p.tipo = 'MEMBRO')::int AS inativos,
         count(*) FILTER (WHERE p.estado = 'ATIVO' AND p.filial_id IS NULL)::int AS sem_filial
       FROM pessoas p LEFT JOIN contas c ON c.pessoa_id = p.id WHERE ${FILIAL} AND c.status IS DISTINCT FROM 'PENDENTE'`,
      params
    ),
    // Todos os anos desde o primeiro registo da igreja, mesmo os que ficaram a zero
    db.any(
      `SELECT a.ano, ${MEMBROS}, ${TUTELADOS}
       FROM generate_series((SELECT COALESCE(min(date_part('year', criado_em)), $<actual>)::int FROM pessoas), $<actual>) AS a(ano)
       LEFT JOIN pessoas p ON date_part('year', p.criado_em) = a.ano AND ${FILIAL} AND ${NAO_PENDENTE}
       GROUP BY a.ano ORDER BY a.ano`,
      { ...params, actual }
    ),
    db.any(
      `SELECT m.mes, ${MEMBROS}, ${TUTELADOS} FROM generate_series(1, 12) AS m(mes)
       LEFT JOIN pessoas p ON date_part('year', p.criado_em) = $<ano> AND date_part('month', p.criado_em) = m.mes AND ${FILIAL} AND ${NAO_PENDENTE}
       GROUP BY m.mes ORDER BY m.mes`,
      params
    ),
    db.any(`SELECT p.sexo AS chave, count(*)::int AS total FROM pessoas p WHERE ${ACTIVOS} GROUP BY 1`, params),
    db.any(
      `SELECT CASE WHEN i.idade IS NULL THEN NULL WHEN i.idade <= 12 THEN 'CRIANCAS' WHEN i.idade <= 17 THEN 'ADOLESCENTES'
           WHEN i.idade <= 35 THEN 'JOVENS' WHEN i.idade <= 59 THEN 'ADULTOS' ELSE 'IDOSOS' END AS chave, count(*)::int AS total
       FROM pessoas p CROSS JOIN LATERAL (SELECT date_part('year', age(p.data_nascimento)) AS idade) i
       WHERE ${ACTIVOS} GROUP BY 1`,
      params
    ),
    db.any(
      `SELECT p.estado_civil AS chave, count(*)::int AS total FROM pessoas p WHERE ${ACTIVOS} AND p.tipo = 'MEMBRO' GROUP BY 1`,
      params
    ),
    db.any(
      `SELECT p.ocupacao AS chave, count(*)::int AS total FROM pessoas p WHERE ${ACTIVOS} AND p.tipo = 'MEMBRO' GROUP BY 1`,
      params
    ),
    db.any(
      `SELECT p.nivel_academico AS chave, count(*)::int AS total FROM pessoas p WHERE ${ACTIVOS} AND p.tipo = 'MEMBRO' GROUP BY 1`,
      params
    ),
    db.any(
      `SELECT f.id, f.nome, count(p.id)::int AS total FROM filiais f
       LEFT JOIN pessoas p ON p.filial_id = f.id AND p.estado = 'ATIVO' AND ${NAO_PENDENTE}
       WHERE f.estado = 'ATIVA' OR p.id IS NOT NULL GROUP BY f.id ORDER BY total DESC, f.nome`
    ),
    db.any(
      `SELECT d.id, d.nome, count(p.id)::int AS total FROM departamentos d
       LEFT JOIN servicos s ON s.departamento_id = d.id AND s.estado = 'VALIDADO'
       LEFT JOIN pessoas p ON p.id = s.pessoa_id AND ${ACTIVOS}
       WHERE d.estado = 'ATIVO' OR p.id IS NOT NULL GROUP BY d.id ORDER BY total DESC, d.nome`,
      params
    ),
    db.one(
      `SELECT count(*) FILTER (WHERE COALESCE(x.fim, x.inicio) < now())::int AS realizados,
         count(*) FILTER (WHERE COALESCE(x.fim, x.inicio) >= now())::int AS por_realizar,
         COALESCE(sum(x.ocupadas), 0)::int AS participacoes
       FROM (SELECT e.inicio, e.fim, ${OCUPADAS_SQL} AS ocupadas FROM eventos e
             WHERE e.tipo = 'EVENTO' AND e.estado IN ('PUBLICADO', 'CONCLUIDO') AND date_part('year', e.inicio) = $<ano>
               AND ($<filial> = 0 OR e.filial_id = $<filial>)) x`,
      params
    ),
  ])
  return new HandleResponse(req, res).sucess({
    ano, totais, por_ano: porAno, por_mes: porMes, sexo, idades, estado_civil: civil, ocupacao, nivel_academico: nivel, filiais, departamentos, eventos,
  })
}
