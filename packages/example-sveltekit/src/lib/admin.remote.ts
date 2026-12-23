import { dev } from '$app/environment'
import { command, getRequestEvent, query } from '$app/server'
import { db } from '$lib/server/db'
import { Users } from '$lib/server/db/schema'
import { error } from '@sveltejs/kit'
import { eq, ne } from 'drizzle-orm'

async function requireUser() {
  const { locals } = getRequestEvent()
  const session = await locals.getSession()

  if (!session?.user)
    error(401, 'Not authenticated')
  if (session.session?.impersonatedBy)
    error(403, 'Stop impersonating before using admin controls.')

  return session.user
}

export const getUsers = query(async () => {
  const user = await requireUser()
  if (!user.isAdmin)
    error(403, 'Only admins can list users.')

  return await db
    .select({ id: Users.id, name: Users.name, email: Users.email, role: Users.role })
    .from(Users)
    .where(ne(Users.id, user.id))
})

export const toggleRole = command(async () => {
  if (!dev)
    error(404, 'Not found')

  const user = await requireUser()
  const newRole = user.role === 'admin' ? 'user' : 'admin'
  await db.update(Users).set({ role: newRole }).where(eq(Users.id, user.id))

  return { success: true, role: newRole }
})
