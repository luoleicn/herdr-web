import { HerdrError, HerdrUnavailableError } from '../herdr/client.js';
import { PolicyError } from '../policy.js';
import { TranscriptChangedError } from '../transcripts/paging.js';
import { GitReadError } from '../uncommitted.js';
import { UploadExpired } from '../uploads/files.js';
import { OperationError } from './operations.js';

/** 预料之中的错误对应的错误码和状态码；意外错误返回 null，由调用方记录。 */
export function knownError(err: unknown): OperationError | null {
  if (err instanceof OperationError) return err;
  if (err instanceof PolicyError) {
    return new OperationError(err.code, err.code === 'not_agent_pane' || err.code === 'agent_changed' ? 409 : 400);
  }
  if (err instanceof UploadExpired) return new OperationError('attachment_expired', 410);
  if (err instanceof TranscriptChangedError) return new OperationError('transcript_changed', 409);
  if (err instanceof GitReadError) return new OperationError('git_unavailable', 503);
  if (err instanceof HerdrUnavailableError) return new OperationError('herdr_unavailable', 503);
  if (err instanceof HerdrError) {
    if (err.code === 'agent_blocked' || err.code === 'agent_not_ready') return new OperationError(err.code, 409);
    if (err.code === 'pane_not_found' || err.code === 'agent_not_found') return new OperationError('not_agent_pane', 409);
    return new OperationError('herdr_error', 502);
  }
  return null;
}

/** 同时处理的请求上限。超出时立即答复 <name>_busy，不排队。 */
export function limitConcurrency(max: number, name: string) {
  let active = 0;
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active >= max) throw new OperationError(`${name}_busy`, 503);
    active++;
    try {
      return await run();
    } finally {
      active--;
    }
  };
}
