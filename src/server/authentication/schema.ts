import { boolean, date, mixed, number, object, string } from 'yup'
import { isValidEmailOrPhone, isValidPhone } from '../utils/phone'

/** Senha: pelo menos 6 caracteres de qualquer tipo, até 24 (regra do meuevento-api). */
export const PASSWORD_MIN = 6
export const PASSWORD_MAX = 24

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const SEXOS = ['M', 'F'] as const
export const ESTADOS_CIVIS = ['SOLTEIRO', 'CASADO', 'UNIAO_DE_FACTO', 'DIVORCIADO', 'VIUVO'] as const
export const NIVEIS_ACADEMICOS = [
  'SEM_ESCOLARIDADE', 'PRIMARIO', 'BASICO', 'MEDIO', 'TECNICO', 'BACHARELATO', 'LICENCIATURA', 'POS_GRADUACAO', 'MESTRADO', 'DOUTORAMENTO',
] as const
export const OCUPACOES = ['ESTUDANTE', 'PROCURA_EMPREGO', 'EMPREENDEDOR', 'COLABORADOR', 'COLABORADOR_EMPREENDEDOR'] as const

// Email ou número de WhatsApp. Sem indicativo vale Moçambique (ou o country enviado).
const emailOrWhatsapp = (required: string) =>
  string()
    .required(required)
    .test('email_whatsapp', 'Indique um email válido ou um número de WhatsApp válido.', function (value) {
      return isValidEmailOrPhone(value, this.parent?.country)
    })

export const password = () =>
  string()
    .required('Indique a palavra-passe.')
    .min(PASSWORD_MIN, `A palavra-passe deve ter pelo menos ${PASSWORD_MIN} caracteres.`)
    .max(PASSWORD_MAX, `A palavra-passe pode ter no máximo ${PASSWORD_MAX} caracteres.`)

export const optionalPhone = () =>
  string()
    .nullable()
    .test('telemovel', 'O número de telemóvel não é válido.', function (value) {
      return !value || isValidPhone(value, this.parent?.country)
    })

export const optionalEmail = () =>
  string()
    .nullable()
    .test('email', 'O email não é válido.', (value) => !value || EMAIL.test(value.trim()))

/** O limite calcula-se em cada pedido: fixo no arranque, recusaria datas recentes com a API ligada há dias. */
const optionalDate = (label: string) =>
  date()
    .typeError(`A ${label} não é válida.`)
    .nullable()
    .transform((value, original) => (original === '' ? null : value))
    .test('passado', `A ${label} não pode ser no futuro.`, (value) => !value || value.getTime() <= Date.now() + 7_200_000)

/** Campos da pessoa comuns ao registo, ao perfil e ao registo feito pelo administrador. Sexo e data de nascimento são sempre obrigatórios. */
export const pessoaFields = {
  name: string()
    .trim()
    .matches(/^\S+\s+\S+/, 'Indique pelo menos dois nomes.')
    .required('Indique o nome completo.'),
  filial_id: number().typeError('Escolha a filial.').nullable(),
  sexo: string()
    .required('Escolha o sexo.')
    .test('sexo', 'Sexo inválido.', (value) => !value || (SEXOS as readonly string[]).includes(value)),
  data_nascimento: optionalDate('data de nascimento').required('Indique a data de nascimento.'),
  morada: string().nullable().max(255),
  estado_civil: string()
    .nullable()
    .test('estado_civil', 'Estado civil inválido.', (value) => !value || (ESTADOS_CIVIS as readonly string[]).includes(value)),
  batizado: mixed()
    .nullable()
    .test('batizado', 'Indique se é batizado: sim ou não.', (v) => v === undefined || v === null || v === '' || [true, false, 'true', 'false', 'SIM', 'NAO'].includes(v as never)),
  nivel_academico: string()
    .nullable()
    .test('nivel_academico', 'Nível académico inválido.', (value) => !value || (NIVEIS_ACADEMICOS as readonly string[]).includes(value)),
  ocupacao: string()
    .nullable()
    .test('ocupacao', 'Ocupação inválida.', (value) => !value || (OCUPACOES as readonly string[]).includes(value)),
  area_atuacao: string().nullable().max(150, 'Use no máximo 150 caracteres.'),
}

export const signup = object({
  ...pessoaFields,
  email_whatsapp: emailOrWhatsapp('Indique o número de telemóvel (WhatsApp) ou o email.'),
  password: password(),
  consentimento: boolean()
    .required('É preciso aceitar a política de privacidade.')
    .oneOf([true], 'É preciso aceitar a política de privacidade.'),
})

export const authentication = object({
  email_whatsapp: emailOrWhatsapp('Indique o número de telemóvel ou o email.'),
  password: password(),
})

export const confirmation = object({
  email_whatsapp: emailOrWhatsapp('Indique o número de telemóvel ou o email.'),
  hash_confirmation: string().required('Indique o código de confirmação.'),
})

export const confirmationQueries = object({
  type: string()
    .oneOf(['CREATION', 'RECOVER'], 'O parâmetro type deve ser CREATION ou RECOVER.')
    .required('O parâmetro type deve ser CREATION ou RECOVER.'),
})

export const resetPassword = object({
  email_whatsapp: emailOrWhatsapp('Indique o número de telemóvel ou o email.'),
  hash_confirmation: string().required('Indique o código de confirmação.'),
  password: password(),
})

export const changePassword = object({
  password_atual: string().required('Indique a palavra-passe actual.'),
  password: password(),
})

export const updateProfile = object({
  ...pessoaFields,
  telemovel: optionalPhone(),
  email: optionalEmail(),
})
