import { array, boolean, number, object, string } from 'yup'
import { pessoaFields, optionalEmail, optionalPhone } from '../authentication/schema'

export const filial = object({
  nome: string().trim().required('Indique o nome da filial.'),
  data_fundacao: string()
    .nullable()
    .matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Indique uma data válida.', excludeEmptyString: true })
    .test('passado', 'A data de fundação não pode ser no futuro.', (v) => !v || new Date(v) <= new Date()),
})

export const departamento = object({
  nome: string().trim().required('Indique o nome.'),
  tipo: string().oneOf(['DEPARTAMENTO', 'MINISTERIO', 'ORGAO'], 'Escolha se é departamento, ministério ou órgão.').default('DEPARTAMENTO'),
})

export const tutelado = object({
  name: string().trim().required('Indique o nome completo do tutelado.'),
  filial_id: pessoaFields.filial_id,
  data_nascimento: pessoaFields.data_nascimento,
  sexo: pessoaFields.sexo,
  observacoes: string().nullable().max(1000),
})

/** Membro registado pelo administrador: telemóvel e email não são obrigatórios. */
export const membro = object({
  ...pessoaFields,
  telemovel: optionalPhone(),
  email: optionalEmail(),
  tutelados: array().of(tutelado).nullable(),
  observacoes: string().nullable().max(1000),
})

export const pessoaId = object({ pessoa_id: number().typeError('Escolha o membro.').required('Escolha o membro.') })

export const mensagem = object({
  tipo: string()
    .required('Escolha o tipo de mensagem.')
    .oneOf(['ASSISTENCIA', 'SUGESTAO', 'OCORRENCIA'], 'Escolha pedido de assistência, sugestão ou ocorrência.'),
  texto: string().trim().required('Escreva a mensagem.').max(2000, 'A mensagem pode ter no máximo 2000 caracteres.'),
  anonima: boolean().nullable(),
})
