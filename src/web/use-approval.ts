import { useState } from 'preact/hooks';
import type { ClientKey, Dialog } from '../shared/types';
import { agentTargetError, api, isStaleAgentError } from './api';
import { t } from './locale';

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
      setFollowupError(agentTargetError(err) ?? t('followupFailed'));
      setFollowupStale(isStaleAgentError(err));
      throw err;
    }
  }

  return {
    followupError, followupStale, reset,
    actions: {
      onChoose: async (key: string) => void (await api.keys(paneId, [key as ClientKey], target(), pin)),
      onAnswer: async (key: string, text: string) => void (await api.answer(paneId, key, text, target(), pin)),
      onSubmit: async (text?: string) => void (await api.submit(paneId, target(), pin, text)),
      onRejectWithMessage,
    },
  };
}
