/**
 * (a) Testers con una mezcla realista y (e) prueba de duración: cada tester entra, sincroniza,
 * sube archivos pequeños y grandes (reanudables, con un corte simulado), descarga con Range
 * (descifrando), comparte, crea un enlace que abre un visitante anónimo, resincroniza entero (lo
 * que hace la búsqueda) y manda a la papelera y restaura.
 */
import { UPLOAD_CHUNK_BYTES } from '@fers-drive/shared';
import { type Session, login } from '../account.js';
import { type Ctx, newClient, pause, randInt, running, weighted } from '../context.js';
import {
  type FileRef,
  type LinkRef,
  type NodeRef,
  browseReceived,
  createFolder,
  createLink,
  downloadChunk,
  downloadFull,
  linkDownloadChunk,
  openLink,
  share,
  syncAll,
  trashAndRestore,
  uploadFile,
} from '../drive.js';
import { fakeIp } from '../http.js';
import { HttpFailure } from '../stats.js';

export interface MixOptions {
  testers: number;
  /** Pausa media entre acciones (ms). */
  thinkMs: number;
  smallMaxKiB: number;
  largeMiB: number;
}

const ACTIONS = {
  syncDelta: 20,
  syncFull: 5,
  uploadSmall: 14,
  uploadLarge: 3,
  rangeDownload: 18,
  fullDownload: 6,
  share: 3,
  link: 4,
  received: 4,
  trash: 5,
  usage: 6,
  folder: 3,
  relogin: 1,
};

export async function mix(ctx: Ctx, o: MixOptions): Promise<void> {
  const testers = ctx.state.users.slice(0, o.testers);
  if (testers.length < o.testers) ctx.log(`solo hay ${testers.length} testers en el estado`);
  let visitorSeq = 1;
  await Promise.all(
    testers.map(async (creds, idx) => {
      const c = newClient(ctx, fakeIp(1000 + idx));
      // Escalonar la entrada (los testers no llegan a la vez).
      await pause(ctx, idx * 300);
      let me: Session;
      let work: NodeRef;
      try {
        me = await login(c, creds);
        work = await createFolder(c, { id: me.rootId, nk: me.rootNk });
      } catch (error) {
        ctx.rec.note(`${creds.username} no pudo empezar: ${String(error)}`);
        return;
      }
      const files: FileRef[] = [];
      const small: FileRef[] = [];
      let link: LinkRef | null = null;
      const shared = new Set<string>();
      let cursor = (await syncAll(c, 0)).cursor;
      while (running(ctx)) {
        const action = weighted(ACTIONS);
        try {
          switch (action) {
            case 'syncDelta':
              cursor = (await syncAll(c, cursor, 'GET /api/sync (delta)')).cursor;
              break;
            case 'syncFull':
              await syncAll(c, 0, 'GET /api/sync (entera, búsqueda)');
              break;
            case 'uploadSmall': {
              const f = await uploadFile(c, work, randInt(1, o.smallMaxKiB * 1024), {
                retryBusy: true,
                deadline: ctx.stopAt,
              });
              files.push(f);
              small.push(f);
              break;
            }
            case 'uploadLarge': {
              const size = o.largeMiB * UPLOAD_CHUNK_BYTES - randInt(0, 1000);
              files.push(
                await uploadFile(c, work, size, {
                  chunksPerRequest: 8,
                  interrupt: Math.random() < 0.5,
                  retryBusy: true,
                  deadline: ctx.stopAt,
                }),
              );
              break;
            }
            case 'rangeDownload': {
              const f = files[randInt(0, files.length - 1)];
              if (f) await downloadChunk(c, f, randInt(0, Math.ceil(f.size / UPLOAD_CHUNK_BYTES)));
              break;
            }
            case 'fullDownload': {
              const f = small[randInt(0, small.length - 1)];
              if (f) await downloadFull(c, f);
              break;
            }
            case 'share': {
              const others = testers.filter(
                (t) => t.username !== creds.username && !shared.has(t.username),
              );
              const to = others[randInt(0, others.length - 1)];
              if (to) {
                await share(c, me, work, to.username);
                shared.add(to.username);
              }
              break;
            }
            case 'link': {
              if (!link) link = await createLink(c, me, work);
              const v = newClient(ctx, fakeIp(visitorSeq++, 1));
              const { token } = await openLink(v, link);
              const f = small[randInt(0, small.length - 1)];
              if (f) await linkDownloadChunk(v, link, token, f, 0);
              break;
            }
            case 'received':
              await browseReceived(c);
              break;
            case 'trash': {
              const f = small[randInt(0, small.length - 1)];
              if (f) await trashAndRestore(c, f);
              break;
            }
            case 'usage':
              await c.get('/api/me');
              await c.get('/api/me/usage');
              break;
            case 'folder':
              await createFolder(c, work);
              break;
            case 'relogin':
              await c.post('/api/auth/logout');
              me = await login(c, creds);
              break;
          }
        } catch (error) {
          if (error instanceof HttpFailure && error.code === 'stopped') break;
          // El fallo ya quedó registrado en su operación; un 429 respeta su Retry-After.
          if (error instanceof HttpFailure && error.retryAfter) {
            await pause(ctx, Math.min(10, error.retryAfter) * 1000);
          }
          if (!(error instanceof HttpFailure)) ctx.rec.note(`error en ${action}: ${String(error)}`);
        }
        await pause(ctx, o.thinkMs * (0.5 + Math.random()));
      }
    }),
  );
}
