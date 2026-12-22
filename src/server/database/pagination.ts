import { Request } from 'express'

/** Página e tamanho a partir de ?page=&limit= (limit entre 1 e 100; por omissão 20). */
export const pageParams = (req: Request, defaultLimit = 20) => {
  const page = Math.max(1, Number(req.query.page) || 1)
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || defaultLimit))
  return { page, limit, offset: (page - 1) * limit }
}

/** Lista paginada no formato do meuevento-api: { data, pagination: { currentPage, totalPages, total } }. */
export const paginated = (rows: any[], page: number, limit: number): { data: any[]; pagination: { currentPage: number; totalPages: number; total: number } } => {
  const total = rows.length > 0 ? Number(rows[0].total_count) : 0
  return {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    data: rows.map(({ total_count, ...rest }) => rest),
    pagination: { currentPage: page, totalPages: Math.max(1, Math.ceil(total / limit)), total },
  }
}
