import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const integrationTest = path.join(packageDirectory, 'test', 'stdio.integration.test.ts');
const tsxCli = path.join(packageDirectory, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';

interface PackedFile {
  path: string;
}

interface PackResult {
  filename: string;
  files: PackedFile[];
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

function packageFilePath(filePath: string): string {
  return filePath.replace(/^package\//, '');
}

function parsePackResult(stdout: string): PackResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('npm pack did not return JSON output');
  }

  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error('npm pack returned an unexpected result');
  }

  const [result] = parsed;
  if (
    typeof result !== 'object'
    || result === null
    || typeof result.filename !== 'string'
    || !Array.isArray(result.files)
    || !result.files.every((file) => typeof file === 'object' && file !== null && typeof file.path === 'string')
  ) {
    throw new Error('npm pack result is missing archive file metadata');
  }

  return result as PackResult;
}

function assertArchiveContents(packResult: PackResult): void {
  const files = new Set(packResult.files.map((file) => packageFilePath(file.path)));
  for (const requiredFile of ['dist/index.js', 'package.json']) {
    if (!files.has(requiredFile)) {
      throw new Error(`package archive is missing ${requiredFile}`);
    }
  }
}

function runCommand(command: string, args: string[], cwd: string, env = process.env): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      reject(new Error(`${command} ${args.join(' ')} failed with exit code ${String(code)}\n${stderr}`));
    });
  });
}

async function main(): Promise<void> {
  const dryRun = await runCommand(npmCommand, ['pack', '--json', '--dry-run'], packageDirectory);
  assertArchiveContents(parsePackResult(dryRun.stdout));

  const verificationDirectory = await mkdtemp(path.join(tmpdir(), 'agent-brains-mcp-client-'));
  try {
    const packed = await runCommand(
      npmCommand,
      ['pack', '--json', '--pack-destination', verificationDirectory],
      packageDirectory,
    );
    const packResult = parsePackResult(packed.stdout);
    assertArchiveContents(packResult);

    const archivePath = path.join(verificationDirectory, packResult.filename);
    await access(archivePath);
    await runCommand(
      npmCommand,
      ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', archivePath],
      verificationDirectory,
    );

    const installedEntry = path.join(
      verificationDirectory,
      'node_modules',
      '@agent-brains',
      'mcp-client',
      'dist',
      'index.js',
    );
    await access(installedEntry);
    await runCommand(
      process.execPath,
      [tsxCli, '--test', integrationTest],
      packageDirectory,
      { ...process.env, MCP_CLIENT_ENTRY: installedEntry },
    );
  } finally {
    await rm(verificationDirectory, { recursive: true, force: true });
  }

  process.stdout.write('Package archive and installed CLI verified.\n');
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Package verification failed';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
