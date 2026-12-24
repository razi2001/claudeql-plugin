// A ticket links one blocked stop to the ClaudeQL tool: the hook writes it, the tool reads and answers it.
// It lives on this machine only, in ~/.claudeql/tickets.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME, readJsonFile, writeJsonFile } from './client.mjs';

const DIR = path.join(HOME, 'tickets');
const fileOf = (ticket) => path.join(DIR, `${String(ticket).replace(/[^a-z0-9]/gi, '')}.json`);

/** data: { taskId, project, intro, questions: [{ id, text, kind }], themes: [{ slug }] } */
export function openTicket(data) {
  const ticket = crypto.randomBytes(5).toString('hex');
  writeJsonFile(fileOf(ticket), { ...data, at: new Date().toISOString() });
  return ticket;
}
export const readTicket = (ticket) => (ticket ? readJsonFile(fileOf(ticket), null) : null);
export const markAnswered = (ticket, t) => writeJsonFile(fileOf(ticket), { ...t, answered: true });
/** Some questions have no answer yet. saved: the ids of the ones that do. */
export const markPartial = (ticket, t, saved) => writeJsonFile(fileOf(ticket), { ...t, saved });
export const closeTicket = (ticket) => fs.rmSync(fileOf(ticket), { force: true });

/** Removes tickets older than a day, from stops that never came back. */
export function cleanTickets() {
  try {
    const cutoff = Date.now() - 86400000;
    for (const f of fs.readdirSync(DIR)) {
      const p = path.join(DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
    }
  } catch {}
}
