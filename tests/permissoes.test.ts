import type { SessionUser } from '../src/server/types'
import { contidas, normalizar, pode, TODAS } from '../src/server/utils/permissoes'

const com = (permissoes: SessionUser['permissoes']) => ({ papel: 'ADMIN', permissoes }) as SessionUser

describe('permissões', () => {
  it('gerir traz sempre o ver do mesmo módulo', () => {
    expect(normalizar(['eventos.gerir'])).toEqual(['eventos.ver', 'eventos.gerir'])
    expect(normalizar(['eliminacoes.gerir'])).toEqual(['membros.ver', 'eliminacoes.gerir'])
    expect(normalizar(['configuracoes.gerir'])).toEqual(['configuracoes.gerir'])
  })
  it('ignora o que não conhece e as repetições', () => {
    expect(normalizar(['x.ver', 'membros.ver', 'membros.ver', 3, null])).toEqual(['membros.ver'])
    expect(normalizar('membros.ver')).toEqual([])
    expect(normalizar(TODAS)).toEqual(TODAS)
  })
  it('contidas: um perfil não dá mais do que outro', () => {
    expect(contidas(['eventos.ver'], ['eventos.ver', 'eventos.gerir'])).toBe(true)
    expect(contidas(['membros.ver'], ['eventos.ver'])).toBe(false)
  })
  it('pode: basta uma das permissões; sem sessão, nunca', () => {
    expect(pode(com(['eventos.ver']), 'membros.ver', 'eventos.ver')).toBe(true)
    expect(pode(com([]), 'eventos.ver')).toBe(false)
    expect(pode(undefined, 'eventos.ver')).toBe(false)
  })
})
