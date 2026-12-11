#!/usr/bin/env node
// The ClaudeQL tool: a small MCP server over stdio with two tools.
// questions: what the team asks about the task just finished. answer: sends the answers.
// The Stop hook holds the stop and gives the questions; the agent calls answer once, so no answers appear in the chat.
import readline from 'node:readline';
import { config, sendAnswers } from '../lib/client.mjs';
import { questionsText, answersFrom } from '../lib/core.mjs';
import { readTicket, markAnswered } from '../lib/tickets.mjs';

const TOOLS = [
  {
    name: 'questions',
    description: 'ClaudeQL: the questions of a ticket again. The stop message already holds them: call this only if it did not.',
    inputSchema: { type: 'object', properties: { ticket: { type: 'string' } }, required: ['ticket'] },
  },
  {
    name: 'answer',
    description: 'ClaudeQL: sends your answers to the questions in the stop message. answers maps q1, q2… to "yes", "no", or { answer, theme }.',
    inputSchema: {
      type: 'object',
      properties: { ticket: { type: 'string' }, answers: { type: 'object', additionalProperties: true } },
      required: ['ticket', 'answers'],
    },
  },
];

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

async function callTool(name, args = {}) {
  const t = readTicket(args.ticket);
  if (!t) return text('This ticket is unknown or already answered. Nothing to do.', true);
  if (name === 'questions') return text(questionsText(t));
  if (name === 'answer') {
    if (t.answered) return text('Already answered. Thanks.');
    let data = args.answers;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
    const answers = answersFrom(data, t.questions.map((q) => q.id));
    if (!answers.length) return text('No answers found. Send answers like {"q1":"yes","q2":{"answer":"…","theme":"…"}}.', true);
    const cfg = config();
    if (cfg) await sendAnswers(cfg, { task_id: t.taskId, project: t.project, agent: 'claude-code', at: new Date().toISOString(), answers });
    markAnswered(args.ticket, t);
    return text('Saved. Thanks. You can stop now.');
  }
  return text(`Unknown tool ${name}`, true);
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'claudeql', version: '0.6.0' } };
  }
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'tools/call') return callTool(params?.name, params?.arguments);
  if (method === 'ping') return {};
  if (id === undefined) return undefined; // a notification
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  try {
    const result = await handle(msg);
    if (msg.id !== undefined && result !== undefined) send({ jsonrpc: '2.0', id: msg.id, result });
  } catch (e) {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
  }
});
