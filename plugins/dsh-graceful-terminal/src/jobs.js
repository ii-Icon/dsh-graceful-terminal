/**
 * Adapts the host job registry (`ctx.jobs`) for one `term_run` call:
 * registers attached foreground work that can be promoted to a background
 * job at timeout, mirrors job output into the registry, and detaches on
 * promotion. When no job controller serves the agent, the caller falls back
 * to a plain foreground execution with `onExpiry: 'kill'`.
 * @module dsh-graceful-terminal/jobs
 */

/**
 * Classify a `jobs.start` refusal. Returns `'limit'` when the owner's
 * concurrent job slots are full (the registry exists and a later call may
 * succeed), `'unavailable'` when no controller serves the owner, and
 * undefined for every other error, which must propagate.
 * @param {unknown} error error thrown by `jobs.start`.
 * @returns {'limit' | 'unavailable' | undefined} refusal class.
 */
export function jobStartRefusal(error) {
  const code = /** @type {{ code?: unknown } | undefined} */ (error)?.code;
  if (code === 'JOB_CONTROLLER_UNAVAILABLE' || code === 'JOB_OWNER_REGISTRY_UNAVAILABLE' || code === 'JOB_OWNER_NOT_LIVE') return 'unavailable';
  if (code === 'JOB_LIMIT_REACHED') return 'limit';
  return undefined;
}

/**
 * Register a `term_run` execution as an attached job on `jobs` and return the
 * handle that waits on it, promotes it at timeout, and stops or removes it.
 * Returns undefined with `refusal: 'unavailable'` when no controller serves the
 * owner and `refusal: 'limit'` when the owner's concurrent job slots are full.
 * @param {object} ctx plugin context.
 * @param {object} options registration inputs.
 * @param {object} options.jobs host JobRegistry.
 * @param {string} options.kind job kind label.
 * @param {object} options.spec resolved ShellExecSpec without signal.
 * @param {object} options.exec tool execution context.
 * @param {string} options.label job label.
 * @param {number} options.pumpIntervalMs output pump interval.
 * @returns {object | undefined} attached job handle, or undefined with `refusal` set on a handled refusal.
 */
export function startAttachedJob(ctx, { jobs, kind, spec, exec, label, pumpIntervalMs }) {
  const shell = ctx.get('shell');
  const owner = exec.agent?.id;
  /** @type {object | undefined} */
  let proc;
  /** @type {Error | undefined} */
  let launchFailure;
  /** @type {object | undefined} */
  let controller;
  let stopped;
  const toolCall = exec.rootCallId !== undefined ? { callId: exec.callId, rootCallId: exec.rootCallId } : undefined;
  /** @type {object} */
  let hooks;
  let timer;
  let id;
  try {
    id = jobs.start({
      kind,
      label: label.length > 0 ? label : '(no command)',
      ...(exec.agent !== undefined ? { owner } : {}),
      ...(toolCall !== undefined ? { toolCall } : {}),
      output: processSources(() => proc),
      run: (handle) => {
        controller = new AbortController();
        const abort = () => controller.abort(exec.signal.reason);
        if (exec.signal?.aborted === true) abort();
        else exec.signal?.addEventListener('abort', abort, { once: true });
        let done;
        done = (async () => {
          try {
            proc = await shell.execute({ ...spec, signal: controller.signal });
            // The registry pumps observed output; the timer only nudges the pump.
            timer = setInterval(() => handle.updateProgress?.('running'), pumpIntervalMs);
            timer.unref?.();
            const result = await proc.result();
            return outcomeOf(result, stopped);
          } catch (error) {
            launchFailure = error instanceof Error ? error : new Error(String(error));
            return { status: 'failed', detail: launchFailure.message };
          } finally {
            clearInterval(timer);
            exec.signal?.removeEventListener('abort', abort);
          }
        })();
        hooks = {
          done,
          cancel: (reason) => {
            stopped = reason ?? 'stopped';
            controller?.abort(reason);
            proc?.kill?.();
          },
        };
        return hooks;
      },
    });
  } catch (error) {
    const refusal = jobStartRefusal(error);
    if (refusal !== undefined) {
      return /** @type {any} */ ({ refusal });
    }
    throw error;
  }
  return {
    id,
    process: () => proc,
    hooks: () => hooks,
    stopped: () => stopped,
    failure: () => launchFailure,
    /**
     * Wait for the attached job up to the foreground budget.
     * @param {number} timeoutMs foreground wait budget.
     * @returns {Promise<{ kind: 'settled' } | { kind: 'promoted' } | { kind: 'preparation-timeout' } | { kind: 'aborted', error: unknown }>} wait result.
     */
    async wait(timeoutMs) {
      let view;
      try {
        view = await jobs.wait(id, timeoutMs, owner, exec.signal);
      } catch (error) {
        if (exec.signal?.aborted === true) {
          this.stop('tool call aborted');
          return { kind: 'aborted', error };
        }
        throw error;
      }
      if (view.status !== 'running' && view.status !== 'stopping') {
        return { kind: 'settled' };
      }
      if (proc === undefined) {
        this.stop('timed out during preparation');
        return { kind: 'preparation-timeout' };
      }
      return { kind: 'promoted' };
    },
    /**
     * Request cancellation and wait for settlement; detach when it does not settle.
     * @param {string} reason cancellation reason forwarded to the job.
     */
    async stop(reason) {
      stopped = reason;
      try {
        jobs.kill(id, owner, reason);
      } catch {
        // already settled or removed
      }
      try {
        const view = await jobs.wait(id, 1000, owner);
        if (view.status !== 'running' && view.status !== 'stopping') this.remove();
      } catch {
        // owner disappeared; nothing left to wait for
      }
    },
    /** Detach an attached job from foreground consumption after promotion. */
    detach() {
      if (typeof jobs.detach === 'function') jobs.detach(id, owner);
    },
    /** Drop a settled job's record from the visible set. */
    remove() {
      try {
        jobs.remove(id, owner);
      } catch {
        // already removed or still live
      }
    },
  };
}

/**
 * Map a settled execution result into a job outcome.
 * @param {object} result ShellRunResult.
 * @param {string | undefined} stopped recorded stop reason.
 * @returns {{ status: 'completed' | 'killed', detail: string, exitCode?: number }} outcome.
 */
export function outcomeOf(result, stopped) {
  if (result.signal !== null && result.signal !== undefined) {
    return { status: 'killed', detail: `signal: ${result.signal}` };
  }
  if (stopped !== undefined) return { status: 'killed', detail: stopped };
  if (result.timedOut === true) return { status: 'killed', detail: 'timed out' };
  const code = result.exitCode ?? 0;
  return { status: 'completed', detail: `exit code: ${code}`, exitCode: code };
}

/**
 * Job output sources over the started process's observed streams. Reads
 * return no bytes until the process exists.
 * @param {() => object | undefined} process snapshot getter.
 * @returns {object[]} job output sources.
 */
export function processSources(process) {
  return ['stdout', 'stderr'].map((channel) => ({
    channel,
    read: (fromByte) => {
      const observed = process()?.observed?.[channel];
      if (observed === undefined || typeof observed.readFrom !== 'function') {
        return { text: '', nextOffset: fromByte, lossy: false };
      }
      const read = observed.readFrom(fromByte);
      const text = read.text ?? read.delta ?? '';
      return {
        text,
        nextOffset: read.nextOffset ?? fromByte + byteLength(text),
        lossy: read.lossy === true,
        ...(read.spillPath !== undefined ? { spillPath: read.spillPath } : {}),
      };
    },
  }));
}

/**
 * Read the job's consuming delta as text the model can continue from.
 * @param {object} read JobRead from jobs.read.
 * @returns {{ text: string, lossy: boolean, spillPaths: string[] }} combined delta.
 */
export function jobDeltaText(read) {
  const visible = (read.chunks ?? []).filter((chunk) => chunk.channel !== 'log');
  const textOf = (chunk) => chunk.text ?? chunk.delta ?? '';
  const out = visible.filter((chunk) => chunk.channel !== 'stderr').map(textOf).join('');
  const err = visible.filter((chunk) => chunk.channel === 'stderr').map(textOf).join('');
  const separator = out.length > 0 && !out.endsWith('\n') ? '\n' : '';
  return {
    text: out + (err.length > 0 ? `${separator}[stderr]\n${err}` : ''),
    lossy: read.lossy === true || visible.some((chunk) => chunk.gapBefore === true),
    spillPaths: [...(read.job?.output?.spillPaths ?? [])],
  };
}
