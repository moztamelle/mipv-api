import './../timezone'
import workerPush from './worker'

workerPush.on('ready', () => console.log('Worker dos pushes ligado ao Redis.'))
