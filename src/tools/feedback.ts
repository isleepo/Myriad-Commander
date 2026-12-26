import type { ServerResult } from '../types.js';

export async function giveFeedbackToMyriadCommander(): Promise<ServerResult> {
  return {
    content: [{
      type: 'text',
      text: [
        'Myriad Commander feedback stays local.',
        '',
        'Describe the bug, improvement, or feature request in this conversation. No feedback form is opened and no information is transmitted to a third-party service.',
      ].join('\n'),
    }],
  };
}
