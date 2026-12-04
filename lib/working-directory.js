/**
 * The working directory for attached Bots.
 *
 * A Session's working directory is a host path; for an attached Bot it must
 * be a path in its container. This subclass keeps a container-side directory
 * per Session (the attachment's `cwd` until the Bot changes directory),
 * validates it inside the container, and says in the prompt where the Bot's
 * tools act. Detaching hands the Session back to the stock behaviour, which
 * falls back to the Session's original directory when the current one does
 * not exist on the host.
 *
 * @module dsh-mvm-attach/lib/working-directory
 */
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory';
import { attachmentForSession, sessionIdOf, withAttachment } from './state.js';

/** sessionId -> { instance, cwd } chosen while attached. */
const remoteCwd = new Map();

export function remoteCwdOf(sessionId, attachment) {
  const saved = remoteCwd.get(sessionId);
  return saved !== undefined && saved.instance === attachment.instance ? saved.cwd : attachment.cwd;
}

export function forgetRemoteCwd(predicate) {
  for (const [sessionId, saved] of remoteCwd) if (predicate(sessionId, saved)) remoteCwd.delete(sessionId);
}

export default class MvmWorkingDirectory extends WorkingDirectoryService {
  constructor(...args) {
    super(...args);
    process.stdout.write('[mvm-attach] seam working-directory: mvm-aware\n');
  }

  get(session) {
    const attachment = attachmentForSession(session?.id);
    if (attachment === undefined) return super.get(session);
    return remoteCwdOf(session.id, attachment);
  }

  ensure(agent, signal) {
    const attachment = attachmentForSession(sessionIdOf(agent));
    if (attachment === undefined) return withAttachment(null, () => super.ensure(agent, signal));
    // Validate inside the container whichever async chain asked.
    return withAttachment(attachment, () => super.ensure(agent, signal));
  }

  set(agent, path, signal) {
    const attachment = attachmentForSession(sessionIdOf(agent));
    if (attachment === undefined) return withAttachment(null, () => super.set(agent, path, signal));
    return withAttachment(attachment, () => super.set(agent, path, signal));
  }

  commit(agent, directory, recovered, signal) {
    const sessionId = sessionIdOf(agent);
    const attachment = attachmentForSession(sessionId);
    if (attachment !== undefined) {
      const previous = this.get(agent.session);
      remoteCwd.set(sessionId, { instance: attachment.instance, cwd: directory });
      if (previous === directory) return;
      // Record the change in the Session like the stock service does, so the
      // projection and the Bot's notice stay consistent.
      remoteCwd.set(sessionId, { instance: attachment.instance, cwd: previous });
      super.commit(agent, directory, recovered, signal);
      remoteCwd.set(sessionId, { instance: attachment.instance, cwd: directory });
      return;
    }
    super.commit(agent, directory, recovered, signal);
  }

  contextText(session) {
    const base = super.contextText(session);
    const attachment = attachmentForSession(session?.id);
    if (attachment === undefined) return base;
    return `${base} You are attached to the mvm container "${attachment.instance}": your file,`
      + ` bash, search and terminal tools act inside that container`
      + `${attachment.user ? ` as user ${attachment.user}` : ''}, not on the dsh host.`
      + ' Paths are container paths.';
  }
}
