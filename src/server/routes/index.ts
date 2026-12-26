import express, { RequestHandler, Router } from 'express'
import {
  authentication,
  optionalAuthentication,
  requireAdmin,
  requireGeral,
  requirePermission,
  requireServoOr,
} from '../authentication/middlewares'
import validation from '../authentication/validation'
import * as admin from '../controllers/admin'
import * as membresia from '../controllers/membresia'
import { statistics } from '../controllers/estatisticas'
import * as departamentos from '../controllers/departamentos'
import * as documentos from '../controllers/documentos'
import * as eventos from '../controllers/eventos'
import * as familia from '../controllers/familia'
import * as filiais from '../controllers/filiais'
import * as membros from '../controllers/membros'
import * as mensagens from '../controllers/mensagens'
import * as multimedia from '../controllers/multimedia'
import * as perfis from '../controllers/perfis'
import * as postagens from '../controllers/postagens'
import * as notificacoes from '../controllers/notificacoes'
import * as servicos from '../controllers/servicos'
import * as utils from '../controllers/utils'
import db from '../database/connection'
import { wrap } from '../shared/async-handler'
import * as schemas from '../shared/schemas'
import { visorDir } from '../utils/storage/visor'
import type { Permissao } from '../utils/permissoes'
import { uploadDocumento, uploadImage } from '../shared/middlewares/upload'

const body = (schema: Parameters<typeof validation.validateRequest>[1]) => validation.validateRequest('body', schema)
/** Com sessão e com alguma destas permissões no perfil de acesso (catálogo em utils/permissoes.ts). */
const com = (...permissoes: Permissao[]) => [authentication, requirePermission(...permissoes)]

/** PUT /api/membros/:id serve para os dois: um tutelado tem outros campos obrigatórios. */
const validateMembroOuTutelado: RequestHandler = (req, res, next) =>
  db
    .oneOrNone('SELECT tipo FROM pessoas WHERE id = $1', [Number(req.params.id) || 0])
    .then((pessoa) => body(pessoa?.tipo === 'DEPENDENTE' ? schemas.tutelado : schemas.membro)(req, res, next))
    .catch(next)

// Filiais: a lista activa é pública (registo); a gestão é dos administradores
export const routerFiliais = Router()
routerFiliais.get('/', optionalAuthentication, wrap(filiais.list))
routerFiliais.post('/', ...com('filiais.gerir'), body(schemas.filial), wrap(filiais.create))
routerFiliais.put('/:id', ...com('filiais.gerir'), body(schemas.filial), wrap(filiais.update))
routerFiliais.delete('/:id', ...com('filiais.gerir'), wrap(filiais.remove))
routerFiliais.patch('/:id/estado', ...com('filiais.gerir'), wrap(filiais.setEstado))
routerFiliais.post('/:id/transferir', ...com('filiais.gerir'), wrap(filiais.transferMembers))

export const routerDepartamentos = Router()
routerDepartamentos.get('/', optionalAuthentication, wrap(departamentos.list))
routerDepartamentos.get('/:id/servos', ...com('estrutura.ver'), wrap(departamentos.servos))
routerDepartamentos.post('/', ...com('estrutura.gerir'), body(schemas.departamento), wrap(departamentos.create))
routerDepartamentos.put('/:id', ...com('estrutura.gerir'), body(schemas.departamento), wrap(departamentos.update))
routerDepartamentos.delete('/:id', ...com('estrutura.gerir'), wrap(departamentos.remove))
routerDepartamentos.patch('/:id/estado', ...com('estrutura.gerir'), wrap(departamentos.setEstado))

export const routerServicos = Router()
routerServicos.get('/meus', authentication, wrap(servicos.mine))
routerServicos.post('/', authentication, wrap(servicos.request))
routerServicos.delete('/:id', authentication, wrap(servicos.withdraw))
routerServicos.get('/', ...com('servicos.ver'), wrap(servicos.list))
routerServicos.patch('/:id/decidir', ...com('servicos.gerir'), wrap(servicos.decide))
routerServicos.post('/atribuir', ...com('servicos.gerir'), wrap(servicos.assign))
routerServicos.patch('/:id/terminar', ...com('servicos.gerir'), wrap(servicos.finish))

export const routerFamilia = Router()
routerFamilia.use(authentication)
routerFamilia.get('/', wrap(familia.list))
routerFamilia.post('/', body(schemas.tutelado), wrap(familia.create))
routerFamilia.patch('/convites/:id', wrap(familia.answerInvite))
routerFamilia.delete('/convites/:id', wrap(familia.cancelInvite))
routerFamilia.put('/:id', body(schemas.tutelado), wrap(familia.update))
routerFamilia.delete('/:id', wrap(familia.unlink))
routerFamilia.post('/:id/foto', uploadImage('foto'), wrap(familia.uploadPhoto))
routerFamilia.delete('/:id/foto', wrap(familia.removePhoto))
routerFamilia.post('/:id/convite', wrap(familia.invite))

// Prova de Membresia: cada um confirma na app; administradores e servos confirmam quem não a usa
export const routerMembresia = Router()
routerMembresia.use(authentication)
routerMembresia.get('/', wrap(membresia.mine))
routerMembresia.post('/confirmar', wrap(membresia.confirmMine))
routerMembresia.get('/pesquisa', requireServoOr('membresia.gerir'), wrap(membresia.search))
routerMembresia.get('/resumo', requirePermission('membresia.ver'), wrap(membresia.summary))
routerMembresia.post('/solicitar', requirePermission('membresia.gerir'), wrap(membresia.request))
routerMembresia.post('/:id/confirmar', requireServoOr('membresia.gerir'), wrap(membresia.confirmOther))

// Membros: gestão dos administradores (na app só registar e editar); pesquisa sem conta também para servos
export const routerMembros = Router()
routerMembros.get('/sem-conta', authentication, requireServoOr('eventos.gerir'), wrap(membros.searchWithoutAccount))
// Quem não tem membros.ver recebe só o nome e o contacto, para escolher uma pessoa (ver membros.list)
routerMembros.get('/', ...com('membros.ver', 'membresia.ver', 'eventos.gerir', 'estrutura.gerir', 'administradores.gerir'), wrap(membros.list))
routerMembros.get('/duplicados', ...com('membros.ver'), wrap(membros.duplicates))
routerMembros.get('/sem-notificacoes', ...com('membros.ver'), wrap(membros.withoutPush))
routerMembros.post('/', ...com('membros.gerir'), body(schemas.membro), wrap(membros.create))
routerMembros.get('/:id', ...com('membros.ver'), wrap(membros.detail))
routerMembros.put('/:id', ...com('membros.gerir'), validateMembroOuTutelado, wrap(membros.update))
routerMembros.patch('/:id/estado', ...com('membros.gerir'), wrap(membros.setEstado))
routerMembros.post('/:id/tutelados', ...com('membros.gerir'), body(schemas.tutelado), wrap(membros.addTutelado))
routerMembros.post('/:id/responsaveis', ...com('membros.gerir'), wrap(membros.linkResponsavel))
routerMembros.post('/:id/converter', ...com('membros.gerir'), wrap(membros.convertToMember))
routerMembros.post('/:id/foto', ...com('membros.gerir'), uploadImage('foto'), wrap(membros.uploadPhoto))
routerMembros.post('/:id/ativar-conta', ...com('membros.gerir'), wrap(membros.activateAccount))
routerMembros.delete('/:id', ...com('eliminacoes.gerir'), wrap(membros.deletePermanently))

// Multimédia: pública; a gestão é só no site de administração
export const routerMultimedia = Router()
routerMultimedia.get('/', optionalAuthentication, wrap(multimedia.list))
routerMultimedia.get('/tipos-culto', optionalAuthentication, wrap(multimedia.listTiposCulto))
routerMultimedia.post('/tipos-culto', ...com('configuracoes.gerir'), wrap(multimedia.saveTipoCulto))
routerMultimedia.put('/tipos-culto/:id', ...com('configuracoes.gerir'), wrap(multimedia.saveTipoCulto))
routerMultimedia.get('/series', wrap(multimedia.listSeries))
routerMultimedia.post('/series', ...com('configuracoes.gerir'), wrap(multimedia.saveSerie))
routerMultimedia.put('/series/:id', ...com('configuracoes.gerir'), wrap(multimedia.saveSerie))
routerMultimedia.get('/etiquetas', wrap(multimedia.listEtiquetas))
routerMultimedia.get('/:id/audio', wrap(multimedia.audio))
routerMultimedia.get('/:id', optionalAuthentication, wrap(multimedia.detail))
routerMultimedia.post('/', ...com('multimedia.gerir'), wrap(multimedia.create))
routerMultimedia.put('/:id', ...com('multimedia.gerir'), wrap(multimedia.update))
routerMultimedia.post('/:id/capa', ...com('multimedia.gerir'), uploadImage('capa'), wrap(multimedia.uploadCapa))
routerMultimedia.delete('/:id/capa', ...com('multimedia.gerir'), wrap(multimedia.removeCapa))
routerMultimedia.delete('/:id', ...com('multimedia.gerir'), wrap(multimedia.remove))
routerMultimedia.patch('/:id/estado', ...com('multimedia.gerir'), wrap(multimedia.setEstado))

// Eventos: públicos; participar exige conta; criar e editar é dos administradores (app e site)
export const routerEventos = Router()
// Os eventos só se vêem com sessão (o público não vê a agenda)
routerEventos.get('/', authentication, wrap(eventos.list))
routerEventos.get('/meus', authentication, wrap(eventos.mine))
routerEventos.get('/responsavel', authentication, wrap(eventos.responsible))
routerEventos.get('/:id', authentication, wrap(eventos.detail))
routerEventos.post('/', ...com('eventos.gerir'), wrap(eventos.create))
routerEventos.put('/:id', ...com('eventos.gerir'), wrap(eventos.update))
routerEventos.patch('/:id/estado', ...com('eventos.gerir'), wrap(eventos.setEstado))
routerEventos.post('/:id/imagem', ...com('eventos.gerir'), uploadImage('imagem'), wrap(eventos.uploadImage))
routerEventos.post('/:id/participar', authentication, wrap(eventos.participate))
routerEventos.post('/:id/interesse', authentication, wrap(eventos.interest))
routerEventos.delete('/:id/inscricao', authentication, wrap(eventos.cancel))
routerEventos.post('/:id/inscrever', authentication, requireServoOr('eventos.gerir'), body(schemas.pessoaId), wrap(eventos.enrollOther))
routerEventos.get('/:id/inscritos', authentication, wrap(eventos.inscritos))
routerEventos.delete('/:id/inscricoes/:inscricaoId', ...com('eventos.gerir'), wrap(eventos.removeInscription))

export const routerNotificacoes = Router()
routerNotificacoes.use(authentication)
routerNotificacoes.get('/', wrap(notificacoes.list))
routerNotificacoes.get('/nao-lidas', wrap(notificacoes.unreadCount))
routerNotificacoes.patch('/lidas', wrap(notificacoes.markAllRead))
routerNotificacoes.patch('/:id/lida', wrap(notificacoes.markRead))

// Postagens: título, texto, capa e galeria de fotos (substituíram os anúncios)
export const routerPostagens = Router()
routerPostagens.get('/', optionalAuthentication, wrap(postagens.list))
routerPostagens.get('/:id', optionalAuthentication, wrap(postagens.detail))
routerPostagens.post('/', ...com('postagens.gerir'), wrap(postagens.create))
routerPostagens.put('/:id', ...com('postagens.gerir'), wrap(postagens.update))
routerPostagens.patch('/:id/estado', ...com('postagens.gerir'), wrap(postagens.setEstado))
routerPostagens.post('/:id/capa', ...com('postagens.gerir'), uploadImage('capa'), wrap(postagens.uploadCapa))
routerPostagens.post('/:id/fotos', ...com('postagens.gerir'), uploadImage('foto'), wrap(postagens.addFoto))
routerPostagens.put('/:id/fotos/ordem', ...com('postagens.gerir'), wrap(postagens.orderFotos))
routerPostagens.patch('/:id/fotos/:fotoId', ...com('postagens.gerir'), wrap(postagens.updateFoto))
routerPostagens.delete('/:id/fotos/:fotoId', ...com('postagens.gerir'), wrap(postagens.removeFoto))
routerPostagens.delete('/:id', ...com('postagens.gerir'), wrap(postagens.remove))

// Mensagens à administração: qualquer pessoa com conta envia; só os administradores as vêem todas
export const routerMensagens = Router()
routerMensagens.post('/site', wrap(mensagens.createSite))
routerMensagens.post('/', authentication, body(schemas.mensagem), wrap(mensagens.create))
routerMensagens.get('/minhas', authentication, wrap(mensagens.mine))
routerMensagens.get('/', ...com('mensagens.ver'), wrap(mensagens.list))
routerMensagens.patch('/:id/estado', ...com('mensagens.gerir'), wrap(mensagens.setEstado))

// Documentos do ministério: administradores e servos vêem e submetem; os tipos e os estados são dos administradores. Nada se apaga
export const routerDocumentos = Router()
routerDocumentos.use(
  '/visor',
  express.static(visorDir, {
    index: false,
    setHeaders: (res, path) => {
      if (path.endsWith('.mjs')) res.setHeader('Content-Type', 'text/javascript')
    },
  })
)
routerDocumentos.get('/:id/ficheiro', wrap(documentos.file))
routerDocumentos.get('/:id/ver', wrap(documentos.view))
routerDocumentos.use(authentication, requireServoOr('documentos.ver'))
routerDocumentos.get('/tipos', wrap(documentos.listTipos))
routerDocumentos.post('/tipos', requirePermission('documentos.gerir'), wrap(documentos.saveTipo))
routerDocumentos.put('/tipos/:id', requirePermission('documentos.gerir'), wrap(documentos.saveTipo))
routerDocumentos.get('/', wrap(documentos.list))
routerDocumentos.post('/', requireServoOr('documentos.gerir'), uploadDocumento, wrap(documentos.create))
routerDocumentos.get('/:id', wrap(documentos.detail))
routerDocumentos.get('/:id/ligacao', wrap(documentos.link))
routerDocumentos.put('/:id', uploadDocumento, wrap(documentos.update))
routerDocumentos.patch('/:id/estado', requirePermission('documentos.gerir'), wrap(documentos.mudarEstado))

export const routerFcm = Router()
routerFcm.put('/', authentication, wrap(notificacoes.saveToken))

export const routerAdmin = Router()
// Todos os administradores: o painel mostra só o que o perfil deixa ver
routerAdmin.use(authentication, requireAdmin)
routerAdmin.get('/painel', wrap(admin.dashboard))
routerAdmin.get('/estatisticas', requirePermission('estatisticas.ver'), wrap(statistics))
const gereAdmins = requirePermission('administradores.gerir')
routerAdmin.get('/administradores', gereAdmins, wrap(admin.listAdmins))
routerAdmin.post('/administradores', gereAdmins, body(schemas.pessoaId), wrap(admin.addAdmin))
routerAdmin.patch('/administradores/:pessoaId', gereAdmins, wrap(admin.setPerfil))
routerAdmin.delete('/administradores/:pessoaId', gereAdmins, wrap(admin.removeAdmin))
routerAdmin.get('/permissoes', gereAdmins, perfis.catalogo)
routerAdmin.get('/perfis', gereAdmins, wrap(perfis.list))
routerAdmin.post('/perfis', requireGeral, wrap(perfis.save))
routerAdmin.put('/perfis/:id', requireGeral, wrap(perfis.save))
routerAdmin.delete('/perfis/:id', requireGeral, wrap(perfis.remove))
routerAdmin.patch('/preferencias', wrap(admin.preferences))
routerAdmin.get('/pedidos-eliminacao', requirePermission('eliminacoes.gerir'), wrap(admin.deletionRequests))
routerAdmin.patch('/pedidos-eliminacao/:id/recusar', requirePermission('eliminacoes.gerir'), wrap(admin.refuseDeletion))
routerAdmin.get('/auditoria', requirePermission('auditoria.ver'), wrap(admin.auditLog))

export const routerUtils = Router()
routerUtils.get('/config', utils.config)
routerUtils.get('/file/:name', utils.file)
