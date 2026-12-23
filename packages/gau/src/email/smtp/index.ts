import type { EmailSender } from '../index'
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js'
import { createTransport } from 'nodemailer'

/** Node/Bun only. Install the optional nodemailer peer dependency. */
export function SMTP(config: SMTPTransport.Options | string): EmailSender {
  const transport = createTransport(config as SMTPTransport.Options)
  return async (message) => {
    const result = await transport.sendMail(message)
    if (result.rejected.length) throw new Error('SMTP rejected the recipient.')
  }
}
