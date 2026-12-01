import nodemailer from 'nodemailer';
import { log } from './log.js';

const transport = process.env.SMTP_URL ? nodemailer.createTransport(process.env.SMTP_URL) : null;

/** Emails an invitation when SMTP_URL is set; returns false otherwise so the owner can share the link by hand. */
export async function sendInvite(i: { to: string; from: string; board: string; role: string; link: string }) {
  if (!transport) return false;
  try {
    await transport.sendMail({
      from: process.env.SMTP_FROM ?? 'SyncBoard <no-reply@syncboard.local>',
      to: i.to,
      subject: `${i.from} invited you to ${i.board} on SyncBoard`,
      text: `${i.from} added you to the board "${i.board}" as ${i.role}.\n\nOpen this link to join. It works once and expires in 7 days:\n${i.link}\n`,
    });
    return true;
  } catch (e) {
    log('error', 'invite email failed', { err: String(e) });
    return false;
  }
}
