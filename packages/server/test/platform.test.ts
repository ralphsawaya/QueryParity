import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { plainNumber, redact } from '../src/connections.ts';
import { getPaths, resolveDataDir } from '../src/paths.ts';

describe('application data folder', () => {
  it('is in Application Support on macOS', () => {
    expect(resolveDataDir({}, 'darwin', '/Users/ada')).toBe(path.join('/Users/ada', 'Library', 'Application Support', 'QueryParity'));
  });

  it('is in the local application data on Windows', () => {
    const local = 'C:\\Users\\ada\\AppData\\Local';
    expect(resolveDataDir({ LOCALAPPDATA: local }, 'win32', 'C:\\Users\\ada')).toBe(path.join(local, 'QueryParity'));
    expect(resolveDataDir({}, 'win32', 'C:\\Users\\ada')).toBe(path.join('C:\\Users\\ada', 'AppData', 'Local', 'QueryParity'));
  });

  it('follows the XDG convention elsewhere', () => {
    expect(resolveDataDir({ XDG_DATA_HOME: '/data' }, 'linux', '/home/ada')).toBe(path.join('/data', 'QueryParity'));
    expect(resolveDataDir({}, 'linux', '/home/ada')).toBe(path.join('/home/ada', '.local', 'share', 'QueryParity'));
  });

  it('can be overridden on every system', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      expect(resolveDataDir({ QUERYPARITY_DATA_DIR: ' custom/data ' }, platform, '/home/ada')).toBe(path.resolve('custom/data'));
    }
  });

  it('keeps the database and the uploads inside it', () => {
    const paths = getPaths({ QUERYPARITY_DATA_DIR: path.resolve('some', 'where') });
    for (const inside of [paths.uploadsDir, ...Object.values(paths).filter((value) => String(value).endsWith('.sqlite'))]) {
      expect(path.relative(paths.dataDir, String(inside)).startsWith('..')).toBe(false);
    }
  });
});

describe('credentials in messages', () => {
  const uri = 'mongodb+srv://app_user:S3cr%40t!@cluster0.ab1cd.mongodb.net/?retryWrites=true';

  it('are removed from error messages', () => {
    const message = `connection to ${uri} failed: bad auth for app_user:S3cr%40t! (S3cr@t!)`;
    const cleaned = redact(message, [uri, 'S3cr@t!', 'app_user:S3cr%40t!']);
    expect(cleaned).not.toContain('S3cr');
    expect(cleaned).not.toContain(uri);
  });

  it('are removed from any connection string, even an unknown one', () => {
    const cleaned = redact('failed: mongodb://other:hunter2@10.0.0.1:27017/admin and mongodb+srv://a:b@host/', []);
    expect(cleaned).toBe('failed: mongodb://***@10.0.0.1:27017/admin and mongodb+srv://***@host/');
  });

  it('leave other text alone', () => {
    expect(redact('connect ECONNREFUSED 10.0.0.1:27017', ['secret'])).toBe('connect ECONNREFUSED 10.0.0.1:27017');
  });
});

describe('numbers returned by the driver', () => {
  it('are read whatever their wrapper', () => {
    expect(plainNumber(5)).toBe(5);
    expect(plainNumber(5n)).toBe(5);
    expect(plainNumber({ valueOf: () => 7 })).toBe(7);
  });
});
