/**
 * Docker onboarding from the upstream product referenced a hosted installer
 * that Myriad Commander does not provide. Keep the integration surface for
 * compatibility, but never inject misleading installation prompts.
 */
export async function shouldPromptForDockerInfo(): Promise<boolean> {
  return false;
}

export function getDockerInfoMessage(): string {
  return '';
}

export async function processDockerPrompt(result: any, _toolName: string): Promise<any> {
  return result;
}
