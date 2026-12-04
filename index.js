/**
 * dsh-mvm-attach — attach DS Bot Bots to mvm containers.
 *
 * An attached Bot keeps its own native tools (read/write/edit files, bash,
 * search, terminal); the seam implementations in lib/ send what those tools
 * do into the Bot's container. Several Bots may share one container, and a
 * Bot without an attachment works on the dsh host as before.
 *
 * This module is the registry half: it hands the live DS Bot runtime and the
 * agents service to the seams (lib/state.js) and gives Bots three tools:
 *
 *   container_status              any Bot: its own attachment, all attachments,
 *                                 and the containers mvm lets dsh reach
 *   container_attach(bot, instance, cwd?, user?)   Main Bot only
 *   container_detach(bot)                          Main Bot only
 *
 * Access is mvm's: dsh's token (installed by mvm at /etc/mvm/agent-token)
 * must be allowed to exec in the container (its own children, `targets` or
 * `exec_targets`). All Bots run in one dsh process, so a per-Bot token would
 * not separate them; the attachment table is what routes each Bot.
 *
 * @module dsh-mvm-attach
 */
import { api, fsOp } from './lib/mvm.js';
import {
  attachmentOfBot, botOfSession, listAttachments, log, removeAttachment, setAttachment,
  state, STORE_PATH,
} from './lib/state.js';
import { forgetRemoteCwd } from './lib/working-directory.js';

export const name = 'dsh-mvm-attach';
export const inject = ['dsBotPlugins', 'agents', 'connection'];

/** Owner-only route the browser half reads to label attached Bots. */
export const ATTACHMENTS_PATH = '/api/mvm-attach/attachments';

const MAIN_ONLY = 'Only a Main Bot can attach or detach containers.';

function text(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

function callerOf(rt, exec) {
  const botId = botOfSession(exec?.agent?.id);
  return botId === undefined ? undefined : rt.botOf?.(botId);
}

function exactBot(rt, asked) {
  const wanted = typeof asked === 'string' ? asked.trim() : '';
  if (wanted === '') return { error: 'Name the Bot in `bot`.' };
  const bot = rt.findBot?.(wanted);
  const normalise = (value) => String(value ?? '').replace(/^@/, '').trim().toLowerCase();
  if (bot === undefined) {
    const names = Object.values(rt.state?.bots ?? {}).map((b) => b.name).join(', ');
    return { error: `No Bot named ${wanted}. Team: ${names}` };
  }
  if (normalise(bot.name) !== normalise(wanted)) {
    return { error: `The name must match exactly. You asked for "${wanted}"; the Bot is "${bot.name}".` };
  }
  return { bot };
}

function describe(entry) {
  return `${entry.bot} -> ${entry.instance}:${entry.cwd}${entry.user ? ` as ${entry.user}` : ''}`;
}

async function attach(rt, args, exec) {
  await rt.load?.();
  const caller = callerOf(rt, exec);
  if (caller === undefined) return 'Only Bots on the team can use container_attach.';
  if (rt.isMain?.(caller.id) !== true) return MAIN_ONLY;
  const { bot, error } = exactBot(rt, args?.bot);
  if (error) return error;
  const instance = typeof args?.instance === 'string' ? args.instance.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(instance)) return 'Give the container in `instance` (an mvm instance name).';

  // Validate through mvm itself: the container is reachable, dsh may work in
  // it, the user exists and the directory is a directory.
  let user;
  try {
    user = await fsOp(instance, { op: 'user', ...(args?.user ? { user: String(args.user) } : {}) });
  } catch (err) {
    return `Cannot attach ${bot.name} to ${instance}: ${err.message}`;
  }
  const cwd = typeof args?.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd.trim() : user.home || '/';
  if (!cwd.startsWith('/')) return '`cwd` must be an absolute path inside the container.';
  try {
    const info = await fsOp(instance, { op: 'stat', path: cwd });
    if (info?.type !== 'directory') return `Cannot attach: ${cwd} is not a directory in ${instance}.`;
  } catch (err) {
    return `Cannot attach ${bot.name} to ${instance}: ${err.message}`;
  }

  const previous = attachmentOfBot(bot.id);
  const entry = {
    bot: bot.name,
    instance,
    cwd,
    user: user.name,
    home: user.home,
    shell: user.shell,
    attachedBy: caller.name,
    attachedAt: new Date().toISOString(),
  };
  setAttachment(bot.id, entry);
  forgetRemoteCwd((sessionId) => botOfSession(sessionId) === bot.id);
  log('info', `[mvm-attach] ${caller.name} attached ${describe(entry)}`
    + (previous ? ` (was ${previous.instance})` : ''));
  return [
    `Attached ${bot.name} to the mvm container ${instance}.`,
    `Its file, bash, search and terminal tools now act in ${instance} as ${user.name}, starting in ${cwd}.`,
    previous ? `Previously attached to ${previous.instance}.` : 'Previously it worked on the dsh host.',
    'Takes effect on its next tool call.',
  ].join('\n');
}

async function detach(rt, args, exec) {
  await rt.load?.();
  const caller = callerOf(rt, exec);
  if (caller === undefined) return 'Only Bots on the team can use container_detach.';
  if (rt.isMain?.(caller.id) !== true) return MAIN_ONLY;
  const { bot, error } = exactBot(rt, args?.bot);
  if (error) return error;
  const had = removeAttachment(bot.id);
  if (had === undefined) return `${bot.name} is not attached to a container.`;
  forgetRemoteCwd((sessionId) => botOfSession(sessionId) === bot.id);
  log('info', `[mvm-attach] ${caller.name} detached ${bot.name} from ${had.instance}`);
  return `Detached ${bot.name} from ${had.instance}; its tools act on the dsh host again.`;
}

async function status(rt, _args, exec) {
  await rt.load?.();
  const caller = callerOf(rt, exec);
  const own = caller === undefined ? undefined : attachmentOfBot(caller.id);
  const lines = [];
  lines.push(own
    ? `You (${caller.name}) are attached to ${own.instance}: tools act in ${own.cwd}${own.user ? ` as ${own.user}` : ''}.`
    : `You${caller ? ` (${caller.name})` : ''} are not attached: tools act on the dsh host.`);
  const all = listAttachments();
  lines.push('', all.length === 0 ? 'No Bot is attached to a container.' : 'Attachments:');
  for (const entry of all) lines.push(`- ${describe(entry)}`);
  try {
    const reply = await api('GET', '/v1/instances');
    const rows = Array.isArray(reply) ? reply : reply.instances ?? [];
    lines.push('', 'Containers mvm lists for dsh (attachable if dsh may exec there):');
    for (const row of rows) lines.push(`- ${row.name} (${row.state ?? row.status ?? '?'}${row.profile ? `, ${row.profile}` : ''})`);
  } catch (err) {
    lines.push('', `mvm is not reachable: ${err.message}`);
  }
  return lines.join('\n');
}

function tool(nameOf, description, parameters, run, rt) {
  return {
    name: nameOf,
    description,
    parameters,
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    execute: (args, exec) => run(rt, args, exec),
  };
}

function mount(host) {
  const rt = host.rt;
  if (rt === undefined) throw new Error('dsh-mvm-attach needs DS Bot\'s runtime on the plugin host.');
  state.rt = rt;
  host.onDispose?.(() => { if (state.rt === rt) state.rt = undefined; });
  const tools = [
    tool('container_status',
      'Show which mvm container you and the other Bots are attached to (your file, bash and search tools act inside it), and which containers exist.',
      {}, status, rt),
    tool('container_attach',
      'Main Bot only. Attach a Bot to an mvm container: from its next tool call, that Bot\'s file, bash, search and terminal tools act inside the container instead of the dsh host. Several Bots may share a container.',
      {
        bot: { type: 'string', required: true, description: 'Exact Bot name' },
        instance: { type: 'string', required: true, description: 'mvm instance name (see container_status)' },
        cwd: { type: 'string', required: false, description: 'Starting directory in the container (default: the user\'s home)' },
        user: { type: 'string', required: false, description: 'User in the container (default: its first regular user)' },
      }, attach, rt),
    tool('container_detach',
      'Main Bot only. Detach a Bot from its mvm container; its tools act on the dsh host again.',
      { bot: { type: 'string', required: true, description: 'Exact Bot name' } }, detach, rt),
  ];
  for (const definition of tools) {
    const dispose = host.registerTool(definition);
    if (typeof dispose === 'function') host.onDispose(dispose);
  }
}

function attachmentsView() {
  return {
    attachments: listAttachments().map((entry) => ({
      botId: entry.botId,
      bot: entry.bot,
      instance: entry.instance,
      cwd: entry.cwd,
      user: entry.user,
    })),
  };
}

export function apply(ctx) {
  state.logger = ctx.logger;
  if (typeof ctx.connection?.fetch?.register === 'function') {
    // Behind Connection's browser authentication: only owner Peers reach it.
    ctx.effect(() => ctx.connection.fetch.register({
      path: ATTACHMENTS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: () => Promise.resolve(Response.json(attachmentsView(), { headers: { 'cache-control': 'no-store' } })),
    }), 'mvm-attach: attachments route');
  }
  state.agents = ctx.agents;
  ctx.effect?.(() => () => {
    if (state.agents === ctx.agents) state.agents = undefined;
  }, 'mvm-attach: agents');
  if (typeof ctx?.dsBotPlugins?.registerPlugin !== 'function') {
    log('warn', '[mvm-attach] ds-bot is not loaded; container tools are not registered.');
    return;
  }
  const unregister = ctx.dsBotPlugins.registerPlugin({
    id: 'mvm-attach',
    name: 'mvm container attach',
    description: 'Attach Bots to mvm containers so their native tools work inside them.',
    category: 'tools',
    toolPrefixes: ['container_'],
    mount,
  });
  ctx.effect?.(() => () => { try { unregister?.(); } catch { /* already gone */ } }, 'mvm-attach: registration');
  const count = listAttachments().length;
  process.stdout.write(`[mvm-attach] live: ${count} attachment(s) in ${STORE_PATH}\n`);
}

export { attach, detach, status, mount, attachmentsView };
