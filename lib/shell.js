/**
 * `ctx.shell` (the bash executor) for attached Bots.
 *
 * The stock executor wraps every command in a host sandbox launcher (bwrap /
 * landlock). For an attached Bot the container is the boundary, so the
 * command runs as plain `bash -c` through `ctx.subprocess`, which sends it to
 * the container. Deadlines, output caps and spill are the executor's own.
 *
 * @module dsh-mvm-attach/lib/shell
 */
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox';
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local';
import { currentAttachment } from './state.js';

export default class MvmBashExecutor extends SandboxBashExecutor {
  constructor(...args) {
    super(...args);
    process.stdout.write('[mvm-attach] seam shell: mvm-aware\n');
  }

  async execute(spec) {
    const attachment = currentAttachment();
    if (attachment === undefined) return super.execute(spec);
    const mode = spec.sandboxPolicy?.mode;
    const result = await LocalBashExecutor.prototype.execute.call(this, spec);
    return SandboxBashExecutor.decorateResult(result, (value) => ({
      ...value,
      sandbox: { mode, denied: false, enforcement: `mvm container ${attachment.instance}` },
    }));
  }
}
