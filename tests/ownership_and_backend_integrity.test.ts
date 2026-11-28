import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../src/server/db/migrate';
import { upsertBackend } from '../src/server/db/accessors/backends';
let db: Database.Database;
vi.mock('../src/server/db/connection',()=>({getDb:()=>db}));
const backends = await import('../app/api/backends/route');
beforeEach(()=>{db=new Database(':memory:'); migrate(db);});
afterEach(()=>db.close());

it('accepts connection registration and activates atomically', async () => {
  const response = await backends.POST(
    new Request('http://localhost/api/backends', {
      method: 'POST',
      body: JSON.stringify({ id: 'second', name: 'Second', url: 'http://127.0.0.1:9999', is_active: true }),
    })
  );
  expect(response.status).toBe(201);
  expect((db.prepare('SELECT id FROM backends WHERE is_active=1').get() as any)?.id).toBe('second');
  expect(db.prepare('SELECT count(*) AS n FROM backends WHERE is_active=1').get()).toEqual({ n: 1 });
  expect(() => db.prepare("UPDATE backends SET is_active=1 WHERE id='local-default'").run()).toThrow(/UNIQUE/);
  expect(() => upsertBackend({ id: 'bad', name: 'Bad', kind: 'invalid' as any, url: 'http://localhost', is_active: 1, last_status: null }, db)).toThrow();
  expect((db.prepare('SELECT id FROM backends WHERE is_active=1').get() as any)?.id).toBe('second');
});

it('never registers a modal.run address as a local ComfyUI, which would poll the GPU endpoint', () => {
  expect(() => upsertBackend({ id: 'sneaky', name: 'Local', kind: 'local', url: 'https://x--valryn-studio-web.modal.run', is_active: 0, last_status: null }, db))
    .toThrow(/only be a Modal connection/);
  expect(db.prepare("SELECT count(*) AS n FROM backends WHERE id = 'sneaky'").get()).toEqual({ n: 0 });
});

it('refuses a connection address of an unknown kind, or one that is not plain HTTP(S), instead of saving it as Local', async () => {
  const post = (body: unknown) => backends.POST(new Request('http://localhost/api/backends', { method: 'POST', body: JSON.stringify(body) }));
  const before = db.prepare("SELECT kind, url FROM backends WHERE id = 'runninghub-default'").get();
  expect((await post({ id: 'runninghub-default', name: 'RunningHub', kind: 'runninghub', url: 'http://127.0.0.1:1' })).status).toBe(400);
  expect(db.prepare("SELECT kind, url FROM backends WHERE id = 'runninghub-default'").get()).toEqual(before);
  expect((await post({ id: 'x', name: 'X', kind: 'local', url: 'file:///etc/passwd' })).status).toBe(400);
  expect((await post({ id: 'm', name: 'M', kind: 'modal', url: 'https://example.com' })).status).toBe(400);
  expect(db.prepare("SELECT count(*) AS n FROM backends WHERE id IN ('x', 'm')").get()).toEqual({ n: 0 });
});
