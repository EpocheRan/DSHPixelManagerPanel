import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface GitSubprocessEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly homeDir?: string;
  readonly optionalLocks?: boolean;
  readonly extraNodeDirs?: readonly string[];
  readonly fileExists?: (filePath: string) => boolean;
  readonly readDirNames?: (dirPath: string) => readonly string[];
}

let cachedDefaultNodeDirs: { readonly key: string; readonly dirs: readonly string[] } | null = null;
let cachedDefaultGitEnv: { readonly key: string; readonly env: NodeJS.ProcessEnv } | null = null;

function pathLibFor(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeDirKey(dir: string, platform: NodeJS.Platform): string {
  const pLib = pathLibFor(platform);
  const trimmed = dir.trim().replace(/^"(.*)"$/, '$1');
  if (!trimmed) return '';
  const resolved = pLib.normalize(trimmed).replace(/[\\/]+$/, '');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function dirHasFile(
  dir: string,
  fileNames: readonly string[],
  platform: NodeJS.Platform,
  fileExists: (p: string) => boolean
): boolean {
  const pLib = pathLibFor(platform);
  for (const name of fileNames) {
    try {
      if (fileExists(pLib.join(dir, name))) return true;
    } catch {
      // ignore inaccessible path
    }
  }
  return false;
}

function collectRuntimeNodeDirs(
  runtimeRoot: string,
  platform: NodeJS.Platform,
  fileExists: (p: string) => boolean,
  readDirNames: (dir: string) => readonly string[],
  out: string[]
): void {
  const pLib = pathLibFor(platform);
  const nodeFiles = platform === 'win32' ? ['node.exe'] : ['node'];
  let entries: readonly string[] = [];
  try {
    entries = readDirNames(runtimeRoot);
  } catch {
    return;
  }
  // Prefer active primary runtime before other runtimes; skip `.previous` backups unless nothing else exists.
  const sorted = [...entries].sort((a, b) => {
    const aPrev = a.endsWith('.previous') ? 1 : 0;
    const bPrev = b.endsWith('.previous') ? 1 : 0;
    if (aPrev !== bPrev) return aPrev - bPrev;
    const aPrim = /primary/i.test(a) ? 0 : 1;
    const bPrim = /primary/i.test(b) ? 0 : 1;
    if (aPrim !== bPrim) return aPrim - bPrim;
    return a.localeCompare(b);
  });
  for (const name of sorted) {
    const binDir = pLib.join(runtimeRoot, name, 'dependencies', 'node', 'bin');
    if (dirHasFile(binDir, nodeFiles, platform, fileExists)) {
      out.push(binDir);
    }
  }
}

function discoverVerifiedNodeBinDirs(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  execPath: string,
  homeDir: string,
  extraNodeDirs: readonly string[],
  fileExists: (p: string) => boolean,
  readDirNames: (dir: string) => readonly string[]
): readonly string[] {
  const pLib = pathLibFor(platform);
  const realNodeFiles = platform === 'win32' ? ['node.exe'] : ['node'];
  const candidates: string[] = [];
  const shimFallbacks: string[] = [];

  const pushIfRealNode = (dir: string | undefined): void => {
    if (!dir || !dir.trim()) return;
    if (dirHasFile(dir, realNodeFiles, platform, fileExists)) {
      candidates.push(dir);
    }
  };

  for (const dir of extraNodeDirs) {
    pushIfRealNode(dir);
  }

  // 1. DSH_DESKTOP_NODE_EXECUTABLE (may be node.exe or Electron DSH.exe)
  const dshDesktopNode = baseEnv['DSH_DESKTOP_NODE_EXECUTABLE']?.trim();
  if (dshDesktopNode) {
    const dshNodeDir = pLib.dirname(dshDesktopNode);
    pushIfRealNode(dshNodeDir);
    // When DSH_DESKTOP_NODE_EXECUTABLE points to Electron executable (DSH.exe),
    // check bundled primary-runtime node/bin and the runtime/bin shim directory.
    pushIfRealNode(pLib.join(dshNodeDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin'));
    const shimDir = pLib.join(dshNodeDir, 'resources', 'runtime', 'bin');
    if (dirHasFile(shimDir, platform === 'win32' ? ['node.cmd', 'node'] : ['node'], platform, fileExists)) {
      shimFallbacks.push(shimDir);
    }
  }

  // 2. Current process.execPath (in DSH Node host this is directly .../dependencies/node/bin/node.exe)
  if (execPath && execPath.trim()) {
    const execDir = pLib.dirname(execPath);
    pushIfRealNode(execDir);
    pushIfRealNode(pLib.join(execDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin'));
    pushIfRealNode(pLib.join(execDir, '..', 'dependencies', 'node', 'bin'));
    if (dshDesktopNode) {
      const shimDir = pLib.join(execDir, 'resources', 'runtime', 'bin');
      if (dirHasFile(shimDir, platform === 'win32' ? ['node.cmd', 'node'] : ['node'], platform, fileExists)) {
        shimFallbacks.push(shimDir);
      }
    }
  }

  // 3. Standard Node env pointers
  for (const envKey of ['NODE', 'npm_node_execpath']) {
    const val = baseEnv[envKey]?.trim();
    if (val) {
      pushIfRealNode(pLib.dirname(val));
    }
  }

  // 4. DSH user-profile runtimes ($DSH_HOME/dsh-runtimes and ~/.dsh/dsh-runtimes)
  const dshHomes = new Set<string>();
  const envDshHome = baseEnv['DSH_HOME']?.trim();
  if (envDshHome) dshHomes.add(envDshHome);
  if (homeDir && homeDir.trim()) {
    dshHomes.add(pLib.join(homeDir, '.dsh'));
  }
  for (const dshHome of dshHomes) {
    collectRuntimeNodeDirs(pLib.join(dshHome, 'dsh-runtimes'), platform, fileExists, readDirNames, candidates);
  }

  // 5. Well-known fallback system Node locations only if nothing above resolved
  if (candidates.length === 0) {
    if (platform === 'win32') {
      const progFiles = baseEnv['ProgramFiles']?.trim() || 'C:\\Program Files';
      const localAppData = baseEnv['LOCALAPPDATA']?.trim();
      pushIfRealNode(pLib.join(progFiles, 'nodejs'));
      if (localAppData) {
        pushIfRealNode(pLib.join(localAppData, 'Programs', 'nodejs'));
      }
    } else {
      pushIfRealNode('/usr/local/bin');
      pushIfRealNode('/opt/homebrew/bin');
    }
  }

  // Use shim fallback only when no standalone real node binary was discovered
  const ordered = candidates.length > 0 ? candidates : shimFallbacks;

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const dir of ordered) {
    const key = normalizeDirKey(dir, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(pLib.normalize(dir));
  }
  return deduped;
}

/**
 * Construct a cross-platform environment for Git child processes spawned by the plugin.
 *
 * - Normalizes Windows case-insensitive `Path` / `PATH` variants into a single key so
 *   Node `execFile('git', ...)` never passes conflicting duplicate PATH entries.
 * - Ensures a verified runnable `node` directory (from `process.execPath` / DSH runtime)
 *   is present on `PATH` so repository Git hooks (`#!/usr/bin/env node`, Lefthook, Husky)
 *   work without ever bypassing hooks (`--no-verify`) or modifying user repositories.
 * - Preserves user PATH priority when `PATH` already contains a runnable `node`.
 */
export function buildGitSubprocessEnv(options: GitSubprocessEnvOptions = {}): NodeJS.ProcessEnv {
  const isDefaultRuntimeCall =
    options.baseEnv === undefined &&
    options.platform === undefined &&
    options.execPath === undefined &&
    options.homeDir === undefined &&
    options.extraNodeDirs === undefined &&
    options.fileExists === undefined &&
    options.readDirNames === undefined;

  const baseEnv = options.baseEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const homeDir = options.homeDir ?? os.homedir();
  const extraNodeDirs = options.extraNodeDirs ?? [];
  const fileExists = options.fileExists ?? ((p: string) => fs.existsSync(p));
  const readDirNames =
    options.readDirNames ?? ((dir: string) => fs.readdirSync(dir));

  let defaultEnvCacheKey: string | null = null;
  if (isDefaultRuntimeCall) {
    const rawPathSignature = Object.keys(baseEnv)
      .filter((k) => k.toLowerCase() === 'path')
      .map((k) => `${k}=${baseEnv[k] ?? ''}`)
      .join('\0');
    defaultEnvCacheKey = `${platform}|${execPath}|${baseEnv['DSH_DESKTOP_NODE_EXECUTABLE'] ?? ''}|${baseEnv['DSH_HOME'] ?? ''}|${homeDir}|${options.optionalLocks ? '1' : '0'}|${rawPathSignature}`;
    if (cachedDefaultGitEnv && cachedDefaultGitEnv.key === defaultEnvCacheKey) {
      return { ...cachedDefaultGitEnv.env };
    }
  }

  let nodeBinDirs: readonly string[];
  if (isDefaultRuntimeCall) {
    const cacheKey = `${platform}|${execPath}|${baseEnv['DSH_DESKTOP_NODE_EXECUTABLE'] ?? ''}|${baseEnv['DSH_HOME'] ?? ''}|${homeDir}`;
    if (cachedDefaultNodeDirs && cachedDefaultNodeDirs.key === cacheKey) {
      nodeBinDirs = cachedDefaultNodeDirs.dirs;
    } else {
      nodeBinDirs = discoverVerifiedNodeBinDirs(
        baseEnv,
        platform,
        execPath,
        homeDir,
        extraNodeDirs,
        fileExists,
        readDirNames
      );
      cachedDefaultNodeDirs = { key: cacheKey, dirs: nodeBinDirs };
    }
  } else {
    nodeBinDirs = discoverVerifiedNodeBinDirs(
      baseEnv,
      platform,
      execPath,
      homeDir,
      extraNodeDirs,
      fileExists,
      readDirNames
    );
  }

  const delimiter = platform === 'win32' ? ';' : ':';
  const env: NodeJS.ProcessEnv = { ...baseEnv };

  // Collect and collapse all PATH case variants (e.g. Windows `Path` + `PATH`) into one key.
  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
  const canonicalPathKey = platform === 'win32' ? (pathKeys[0] ?? 'PATH') : 'PATH';
  const rawSegments: string[] = [];
  for (const key of pathKeys) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) {
      rawSegments.push(...val.split(delimiter));
    }
    if (key !== canonicalPathKey) {
      delete env[key];
    }
  }

  const seenExisting = new Set<string>();
  const existingEntries: string[] = [];
  for (const seg of rawSegments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const key = normalizeDirKey(trimmed, platform);
    if (!key || seenExisting.has(key)) continue;
    seenExisting.add(key);
    existingEntries.push(trimmed);
  }

  const runnableNodeFiles = platform === 'win32' ? ['node.exe'] : ['node'];
  const existingHasNode = existingEntries.some((dir) =>
    dirHasFile(dir.replace(/^"(.*)"$/, '$1'), runnableNodeFiles, platform, fileExists)
  );

  const missingNodeDirs = nodeBinDirs.filter((dir) => {
    const key = normalizeDirKey(dir, platform);
    return key.length > 0 && !seenExisting.has(key);
  });

  const finalPathEntries =
    missingNodeDirs.length === 0
      ? existingEntries
      : existingHasNode
        ? [...existingEntries, ...missingNodeDirs]
        : [...missingNodeDirs, ...existingEntries];

  if (finalPathEntries.length > 0) {
    env[canonicalPathKey] = finalPathEntries.join(delimiter);
  }

  if (options.optionalLocks) {
    env['GIT_OPTIONAL_LOCKS'] = '0';
  }

  if (defaultEnvCacheKey !== null) {
    cachedDefaultGitEnv = { key: defaultEnvCacheKey, env };
    return { ...env };
  }

  return env;
}
