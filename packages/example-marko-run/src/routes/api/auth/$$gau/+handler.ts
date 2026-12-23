import { gau } from '../../../../server/auth'

export const GET = Run.GET(gau.GET)
export const POST = Run.POST(gau.POST)
export const OPTIONS = Run.OPTIONS(gau.OPTIONS)
