export const windowsSandboxSetupFailed = 'windows_sandbox_setup_failed';

export function isWindowsSandboxSetupError(output: unknown) {
  return typeof output === 'string' && /\borchestrator_helper_(?:launch_cancel(?:l)?ed|launch_failed|incomplete)\b|ShellExecuteExW failed to launch setup helper|setup refresh had errors/i.test(output);
}
