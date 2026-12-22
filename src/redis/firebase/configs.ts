import admin from 'firebase-admin'
import fs from 'fs'
import path from 'path'

const credentialsPath = path.resolve(process.cwd(), process.env.FIREBASE_CREDENTIALS || './firebase-adminsdk.json')

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'))
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount as admin.ServiceAccount) })
}

export default admin
