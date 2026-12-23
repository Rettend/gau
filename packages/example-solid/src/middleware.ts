import { createAPIHandler } from 'filesystem-routing/api'
import routes from 'virtual:file-routes'
import { gau } from './server/auth'

export default [
  gau.middleware,
  createAPIHandler(routes),
]
