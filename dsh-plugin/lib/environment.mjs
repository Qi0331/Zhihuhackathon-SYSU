// Data directory and local token handling adapted from dsh-moss-live 7b105402.
// See LICENSE.dsh-moss-live for copyright and permission terms.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  accessSync, constants, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkWindowsStorage } from './windows-storage.mjs';

export const basePath = '/api/qi/v1/dsh';
export const healthPath = `${basePath}/health`;
export const minimumNode = '22.19.0';
export const controllerMethods = Object.freeze([
  'list', 'search', 'create', 'resolveAgent', 'prompt', 'updateQueue', 'cancel',
  'control', 'page', 'follow', 'projections',
]);

export function supportedNode(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 19);
}

export function isLoopback(address) {
  if (typeof address !== 'string') return false;
  if (address === '::1') return true;
  const ip = address.toLowerCase().replace(/^::ffff:/, '');
  return isIP(ip) === 4 && ip.startsWith('127.');
}

export function loopbackOrigin(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash &&
      isLoopback(url.hostname.replace(/^\[|\]$/g, '')) ? url.origin : null;
  } catch {
    return null;
  }
}

export function environmentPaths(env = process.env) {
  const dataDir = resolve(env.QI_DSH_DATA_DIR || join(env.DSH_HOME || join(homedir(), '.dsh'), 'qi-dsh-plugin'));
  return { dataDir, tokenFile: join(dataDir, 'api-token') };
}

export function storageAccessible(dataDir) {
  if (!statSync(dataDir).isDirectory()) throw new Error('invalid storage directory');
  accessSync(dataDir, constants.R_OK | constants.W_OK | constants.X_OK);
}

export function probeStorage(dataDir) {
  storageAccessible(dataDir);
  const probe = mkdtempSync(join(dataDir, '.write-check-'));
  rmdirSync(probe);
}

function validatedToken(value) {
  const token = value.trim();
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error('invalid token');
  return token;
}

export function readTokenFile(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('insecure token file');
  }
  checkWindowsStorage(dirname(path), { file: path });
  return validatedToken(readFileSync(path, 'utf8'));
}

export function loadToken(tokenFile, { create = false, env = process.env } = {}) {
  try {
    return { token: readTokenFile(tokenFile), source: 'file' };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (env.QI_DSH_API_TOKEN !== undefined) {
    return { token: validatedToken(env.QI_DSH_API_TOKEN), source: 'environment' };
  }
  if (!create) throw new Error('no token configured');

  // Publish a complete, exclusive file so simultaneous starts agree on one token.
  checkWindowsStorage(dirname(tokenFile));
  const temporary = `${tokenFile}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temporary, tokenFile);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) {
      // Some Windows filesystems or sandbox policies disallow hard links.
      try { writeFileSync(tokenFile, readFileSync(temporary), { mode: 0o600, flag: 'wx' }); }
      catch (fallbackError) { if (fallbackError.code !== 'EEXIST') throw fallbackError; }
    } else if (error.code !== 'EEXIST') {
      throw error;
    }
  } finally {
    unlinkSync(temporary);
  }
  return { token: readTokenFile(tokenFile), source: 'file' };
}

export function prepareStorage(paths) {
  if (process.platform === 'win32') checkWindowsStorage(paths.dataDir, { create: true });
  else mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  probeStorage(paths.dataDir);
}
