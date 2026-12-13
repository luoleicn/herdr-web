import { useState } from 'preact/hooks';
import type { ClientKey, Dialog } from '../shared/types';
import { agentTargetError, api, ApiError, isStaleAgentError } from './api';
import { t } from './locale';

const PRE_REJECT_ERRORS = new Set(['dialog_changed', 'operation_busy', 'agent_not_ready']);

export function useApproval(paneId: string, dialog: Dialog | null, target: () => string) {
  const [followupError, setFollowupError] = useState('');
  const [followupStale, setFollowupStale] = useState(false);
  const pin = { id: dialog?.id ?? '' };

  function reset() {
    setFollowupError('');
    setFollowupStale(false);
  }

  async function onRejectWithMessage(text: string) {
    reset();
    try {
      await api.reject(paneId, text, target(), pin);
    } catch (err) {
      if (!(err instanceof ApiError && PRE_REJECT_ERRORS.has(err.code))) {
        setFollowupError(agentTargetError(err) ?? t('followupFailed'));
        setFollowupStale(isStaleAgentError(err));
      }
      throw err;
    }
  }

  return {
    followupError, followupStale, reset,
    actions: {
      onChoose: async (key: string) => { await api.keys(paneId, [key as ClientKey], target(), pin); reset(); },
      onAnswer: async (key: string, text: string) => { await api.answer(paneId, key, text, target(), pin); reset(); },
      onSubmit: async (text?: string) => { await api.submit(paneId, target(), pin, text); reset(); },
      onRejectWithMessage,
    },
  };
}
