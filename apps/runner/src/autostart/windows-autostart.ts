import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_WINDOWS_AUTOSTART_TASK_NAME = 'AgentMeshLocalRunner';

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: { windowsHide?: boolean; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface BuildWindowsTaskXmlOptions {
  exePath: string;
  workingDir?: string;
  userId?: string;
  description?: string;
  useConhost?: boolean;
  conhostPath?: string;
  background?: boolean;
}

export interface WindowsAutostartExecSpec {
  command: string;
  arguments: string;
  workingDirectory: string;
}

export interface WindowsAutostartStatus {
  supported: boolean;
  installed: boolean;
  taskName: string;
  command?: string;
  arguments?: string;
  workingDirectory?: string;
  error?: string;
}

export interface WindowsAutostartOptions {
  taskName?: string;
  exePath?: string;
  workingDir?: string;
  userId?: string;
  description?: string;
  useConhost?: boolean;
  conhostPath?: string;
  background?: boolean;
  platform?: NodeJS.Platform;
  tempDir?: string;
  execFileImpl?: ExecFileLike;
  fileExistsImpl?: (filePath: string) => boolean;
}

export type EnsureWindowsAutostartResult =
  | { action: 'unsupported'; taskName: string }
  | { action: 'unchanged'; taskName: string }
  | { action: 'installed'; taskName: string }
  | { action: 'updated'; taskName: string }
  | { action: 'failed'; taskName: string; error: string };

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function resolveDefaultConhostPath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'conhost.exe');
}

export function resolveCurrentWindowsUserId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const username = env.USERNAME?.trim();
  const domain = env.USERDOMAIN?.trim();
  if (username && domain) {
    return `${domain}\\${username}`;
  }
  if (username) {
    return username;
  }
  try {
    const info = os.userInfo();
    return info.username || undefined;
  } catch {
    return undefined;
  }
}

export function resolveWindowsAutostartExecSpec(
  opts: Pick<
    WindowsAutostartOptions,
    'exePath' | 'workingDir' | 'useConhost' | 'conhostPath' | 'background' | 'fileExistsImpl'
  >,
): WindowsAutostartExecSpec {
  const exePath = opts.exePath ?? process.execPath;
  const workingDirectory = opts.workingDir ?? path.win32.dirname(exePath);
  const conhostPath = opts.conhostPath ?? resolveDefaultConhostPath();
  const fileExists = opts.fileExistsImpl ?? fs.existsSync;
  const useConhost = opts.useConhost ?? fileExists(conhostPath);
  const background = opts.background ?? true;
  const bgFlag = background ? ' --background' : '';

  if (useConhost) {
    return {
      command: conhostPath,
      arguments: `--headless "${exePath}"${bgFlag}`,
      workingDirectory,
    };
  }

  return {
    command: exePath,
    arguments: background ? '--background' : '',
    workingDirectory,
  };
}

export function buildWindowsTaskXml(opts: BuildWindowsTaskXmlOptions): string {
  const workingDir = opts.workingDir ?? path.win32.dirname(opts.exePath);
  const description = opts.description ?? 'AgentMesh local workstation runner';
  const conhostPath = opts.conhostPath ?? resolveDefaultConhostPath();
  const useConhost = opts.useConhost ?? true;
  const background = opts.background ?? true;

  const execSpec = resolveWindowsAutostartExecSpec({
    exePath: opts.exePath,
    workingDir,
    useConhost,
    conhostPath,
    background,
  });

  const userIdXml = opts.userId ? `\n      <UserId>${escapeXml(opts.userId)}</UserId>` : '';
  const principalUserIdXml = opts.userId
    ? `\n      <UserId>${escapeXml(opts.userId)}</UserId>`
    : '';
  const argumentsXml = execSpec.arguments
    ? `\n      <Arguments>${escapeXml(execSpec.arguments)}</Arguments>`
    : '';

  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${escapeXml(description)}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    `      <Enabled>true</Enabled>${userIdXml}`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <LogonType>InteractiveToken</LogonType>${principalUserIdXml}`,
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>true</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>3</Count>',
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escapeXml(execSpec.command)}</Command>${argumentsXml}`,
    `      <WorkingDirectory>${escapeXml(execSpec.workingDirectory)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options?: { windowsHide?: boolean; timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], {
    windowsHide: options?.windowsHide ?? true,
    timeout: options?.timeout ?? 15_000,
    encoding: 'utf8',
  });
}

function extractXmlTag(xml: string, tagName: string): string | undefined {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i').exec(xml);
  return match?.[1] !== undefined ? decodeXmlEntities(match[1].trim()) : undefined;
}

function isTaskNotFoundError(err: unknown): boolean {
  const e = err as { stderr?: string; stdout?: string; message?: string } | null;
  const combined = `${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`.toLowerCase();
  return (
    combined.includes('cannot find the file') ||
    combined.includes('cannot find the path') ||
    combined.includes('does not exist') ||
    combined.includes('cannot find')
  );
}

export async function getWindowsAutostartStatus(
  opts: Pick<WindowsAutostartOptions, 'taskName' | 'platform' | 'execFileImpl'> = {},
): Promise<WindowsAutostartStatus> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_AUTOSTART_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      supported: false,
      installed: false,
      taskName,
    };
  }

  const execFn = opts.execFileImpl ?? defaultExecFile;
  try {
    const { stdout } = await execFn('schtasks.exe', ['/Query', '/TN', taskName, '/XML'], {
      windowsHide: true,
      timeout: 15_000,
    });
    return {
      supported: true,
      installed: true,
      taskName,
      command: extractXmlTag(stdout, 'Command'),
      arguments: extractXmlTag(stdout, 'Arguments'),
      workingDirectory: extractXmlTag(stdout, 'WorkingDirectory'),
    };
  } catch (err) {
    if (isTaskNotFoundError(err)) {
      return {
        supported: true,
        installed: false,
        taskName,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      supported: true,
      installed: false,
      taskName,
      error: message,
    };
  }
}

export async function installWindowsAutostart(
  opts: WindowsAutostartOptions = {},
): Promise<{ taskName: string; spec: WindowsAutostartExecSpec }> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_AUTOSTART_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error('Windows autostart is only supported on win32');
  }

  const exePath = opts.exePath ?? process.execPath;
  const workingDir = opts.workingDir ?? path.win32.dirname(exePath);
  const conhostPath = opts.conhostPath ?? resolveDefaultConhostPath();
  const fileExists = opts.fileExistsImpl ?? fs.existsSync;
  const useConhost = opts.useConhost ?? fileExists(conhostPath);
  const userId = opts.userId ?? resolveCurrentWindowsUserId();

  const spec = resolveWindowsAutostartExecSpec({
    exePath,
    workingDir,
    useConhost,
    conhostPath,
    background: opts.background ?? true,
    fileExistsImpl: fileExists,
  });

  const xml = buildWindowsTaskXml({
    exePath,
    workingDir,
    userId,
    description: opts.description,
    useConhost,
    conhostPath,
    background: opts.background ?? true,
  });

  const tempDir = opts.tempDir ?? os.tmpdir();
  const xmlPath = path.join(
    tempDir,
    `agentmesh-autostart-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.xml`,
  );
  const execFn = opts.execFileImpl ?? defaultExecFile;

  await fs.promises.mkdir(tempDir, { recursive: true });
  await fs.promises.writeFile(
    xmlPath,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]),
  );
  try {
    await execFn('schtasks.exe', ['/Create', '/TN', taskName, '/XML', xmlPath, '/F'], {
      windowsHide: true,
      timeout: 15_000,
    });
  } finally {
    await fs.promises.unlink(xmlPath).catch(() => {});
  }

  return { taskName, spec };
}

export async function uninstallWindowsAutostart(
  opts: Pick<WindowsAutostartOptions, 'taskName' | 'platform' | 'execFileImpl'> = {},
): Promise<{ taskName: string; removed: boolean }> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_AUTOSTART_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error('Windows autostart is only supported on win32');
  }

  const execFn = opts.execFileImpl ?? defaultExecFile;
  try {
    await execFn('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], {
      windowsHide: true,
      timeout: 15_000,
    });
    return { taskName, removed: true };
  } catch (err) {
    if (isTaskNotFoundError(err)) {
      return { taskName, removed: false };
    }
    throw err;
  }
}

function normalizeWinPathCompare(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export async function ensureWindowsAutostart(
  opts: WindowsAutostartOptions = {},
): Promise<EnsureWindowsAutostartResult> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_AUTOSTART_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { action: 'unsupported', taskName };
  }

  try {
    const status = await getWindowsAutostartStatus({
      taskName,
      platform,
      execFileImpl: opts.execFileImpl,
    });
    const expected = resolveWindowsAutostartExecSpec({
      exePath: opts.exePath,
      workingDir: opts.workingDir,
      useConhost: opts.useConhost,
      conhostPath: opts.conhostPath,
      background: opts.background ?? true,
      fileExistsImpl: opts.fileExistsImpl,
    });

    if (
      status.installed &&
      normalizeWinPathCompare(status.command) === normalizeWinPathCompare(expected.command) &&
      normalizeWinPathCompare(status.arguments) === normalizeWinPathCompare(expected.arguments) &&
      normalizeWinPathCompare(status.workingDirectory) ===
        normalizeWinPathCompare(expected.workingDirectory)
    ) {
      return { action: 'unchanged', taskName };
    }

    await installWindowsAutostart({ ...opts, taskName, platform });
    return {
      action: status.installed ? 'updated' : 'installed',
      taskName,
    };
  } catch (err) {
    return {
      action: 'failed',
      taskName,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
