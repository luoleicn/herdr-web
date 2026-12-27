import { describe, expect, it } from 'vitest';
import { knownError } from '../../src/server/http/errors.js';
import { OperationError } from '../../src/server/http/operations.js';
import { HerdrError, HerdrUnavailableError } from '../../src/server/herdr/client.js';
import { PolicyError } from '../../src/server/policy.js';
import { TranscriptChangedError } from '../../src/server/transcripts/paging.js';
import { UploadExpired } from '../../src/server/uploads/files.js';

describe('knownError', () => {
  it.each([
    [new OperationError('dialog_changed', 409), 'dialog_changed', 409],
    [new PolicyError('bad_request'), 'bad_request', 400],
    [new PolicyError('agent_changed'), 'agent_changed', 409],
    [new PolicyError('not_agent_pane'), 'not_agent_pane', 409],
    [new UploadExpired(), 'attachment_expired', 410],
    [new TranscriptChangedError(), 'transcript_changed', 409],
    [new HerdrUnavailableError('gone'), 'herdr_unavailable', 503],
    [new HerdrError('agent_blocked', ''), 'agent_blocked', 409],
    [new HerdrError('agent_not_ready', ''), 'agent_not_ready', 409],
    [new HerdrError('pane_not_found', ''), 'not_agent_pane', 409],
    [new HerdrError('agent_not_found', ''), 'not_agent_pane', 409],
    [new HerdrError('something_else', ''), 'herdr_error', 502],
  ])('%s maps to %s (%i)', (err, code, status) => {
    expect(knownError(err)).toMatchObject({ code, status });
  });

  it('leaves unexpected errors to the caller', () => {
    expect(knownError(new TypeError('/home/someone/private'))).toBeNull();
  });
});
