/**
 * Torna administrador geral a conta com este login (telemóvel ou email). Serve para o primeiro
 * administrador; os seguintes são adicionados no site de administração.
 *   yarn admin:promover +258841234567
 */
import '../timezone'
import 'dotenv/config'
import db from '../server/database/connection'
import { normalizeEmailOrPhone } from '../server/utils/phone'

const main = async () => {
  const login = normalizeEmailOrPhone(process.argv[2] ?? '')
  if (!login) throw new Error('Indique o telemóvel ou o email da conta.')
  const row = await db.oneOrNone(
    "UPDATE contas SET papel = 'ADMIN', perfil_id = (SELECT id FROM perfis_acesso WHERE geral) WHERE login = $1 AND status = 'CONFIRMADA' RETURNING id",
    [login]
  )
  console.log(row ? `${login} é agora administrador geral.` : `Não há nenhuma conta confirmada com o login ${login}.`)
}

main()
  .catch((error) => {
    console.error(error.message ?? error)
    process.exitCode = 1
  })
  .finally(() => db.$pool.end())
