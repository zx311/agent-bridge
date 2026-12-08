export const modes = ['ask', 'analyze', 'plan', 'review', 'implement', 'verify'] as const;
export type Mode = typeof modes[number];
export type Scope = 'ro' | 'rw-scratch' | 'rw-workspace';
export type Provider = 'codex' | 'agy';
export type AdapterStrategy = 'auto' | 'exec' | 'app-server';

export interface BridgeRequest {
  input: string;
  reviewBase?: string;
  reviewContext?: string;
  mode?: Mode;
  projectDir?: string;
  paths?: string[];
  conversationId?: string;
  newSession?: boolean;
  ephemeral?: boolean;
  fork?: boolean;
  maxCommands?: number;
  allowWrite?: boolean;
  writeTarget?: 'scratch' | 'workspace';
  model?: string;
  effort?: string;
  timeoutMs?: number;
}

export interface ExecRequest extends BridgeRequest {
  mode: Mode;
  sessionId?: string;
}

export interface AdapterResult {
  status: string;
  answer?: string;
  sessionId?: string;
  commands?: {exitCode: number | null; status: string}[];
  testsRun?: string[];
  untested?: string[];
}

export interface BridgeAdapter {
  name: 'exec' | 'app-server' | 'agy' | 'agy-acp';
  prepare?(cwd: string, deadline: number, signal?: AbortSignal): Promise<void>;
  execute(request: ExecRequest, workspace: string, prompt: string, deadline: number,
          signal?: AbortSignal, onDispatch?: () => void, onSession?: (sessionId: string) => void): Promise<AdapterResult>;
}
export interface CodexAdapter extends BridgeAdapter { name: 'exec' | 'app-server' }
