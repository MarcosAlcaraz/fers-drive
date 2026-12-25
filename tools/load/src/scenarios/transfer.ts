/**
 * (b) Saturación de subidas y (c) de bajadas, hasta los topes por usuario y globales (D-029):
 * cada usuario abre más flujos de los que admite (subidas simultáneas 4, transferencias 8) y los
 * visitantes anónimos de enlaces públicos superan sus topes propios. Se mide el rendimiento total
 * frente a los topes y el reparto de códigos (`upload_concurrency`, `transfer_concurrency`,
 * `server_busy`).
 */
import { UPLOAD_CHUNK_BYTES } from '@fers-drive/shared';
import { login } from '../account.js';
import { type Ctx, newClient, pause, running, startPhase } from '../context.js';
import {
  type FileRef,
  cancelPendingUploads,
  createFolder,
  createLink,
  downloadFull,
  linkDownloadFull,
  openLink,
  uploadFile,
} from '../drive.js';
import { fakeIp } from '../http.js';
import { HttpFailure } from '../stats.js';

async function backoff(ctx: Ctx, error: unknown) {
  if (error instanceof HttpFailure && error.code === 'stopped') return false;
  const wait = error instanceof HttpFailure && error.retryAfter ? error.retryAfter : 1;
  await pause(ctx, Math.min(5, wait) * 1000 * (0.5 + Math.random()));
  return true;
}

export async function uploadSaturation(
  ctx: Ctx,
  o: { users: number; streams: number; fileMiB: number; chunksPerRequest: number },
) {
  const users = ctx.state.users.slice(0, o.users);
  await Promise.all(
    users.map(async (creds, idx) => {
      const c = newClient(ctx, fakeIp(2000 + idx));
      const me = await login(c, creds);
      const folder = await createFolder(c, { id: me.rootId, nk: me.rootNk });
      await Promise.all(
        Array.from({ length: o.streams }, async () => {
          while (running(ctx)) {
            try {
              // Cada 429 queda registrado y la misma subida reintenta tras su Retry-After (como la
              // bandeja de la web), sin abandonarla.
              await uploadFile(c, folder, o.fileMiB * UPLOAD_CHUNK_BYTES, {
                chunksPerRequest: o.chunksPerRequest,
                retryBusy: true,
                deadline: ctx.stopAt,
              });
            } catch (error) {
              if (!(await backoff(ctx, error))) return;
            }
          }
        }),
      );
      // Lo que quedó a medias al acabar el tiempo se cancela (no ocupa cuota ni el tope).
      const fresh = newClient(ctx, fakeIp(2000 + idx));
      fresh.stopSignal = undefined;
      await login(fresh, creds);
      ctx.rec.facts[`cancelled_${idx}`] = await cancelPendingUploads(fresh);
    }),
  );
}

export async function downloadSaturation(
  ctx: Ctx,
  o: { users: number; streams: number; fileMiB: number; visitors: number; reset?: boolean },
) {
  const users = ctx.state.users.slice(0, o.users);
  const prepared: {
    c: ReturnType<typeof newClient>;
    file: FileRef;
    link: Awaited<ReturnType<typeof createLink>>;
  }[] = [];
  // Preparación fuera del tiempo medido: un archivo y un enlace por usuario.
  const measured = ctx.stopAt - Date.now();
  ctx.stopAt = Number.MAX_SAFE_INTEGER;
  ctx.stop = new AbortController();
  for (const [idx, creds] of users.entries()) {
    const c = newClient(ctx, fakeIp(3000 + idx));
    const me = await login(c, creds);
    await cancelPendingUploads(c);
    const folder = await createFolder(c, { id: me.rootId, nk: me.rootNk });
    const file = await uploadFile(c, folder, o.fileMiB * UPLOAD_CHUNK_BYTES, { retryBusy: true });
    const link = await createLink(c, me, folder);
    prepared.push({ c, file, link });
  }
  ctx.log(`preparados ${prepared.length} archivos; ${Math.round(measured / 1000)} s de bajadas`);
  // El tiempo pedido se mide desde aquí (la preparación no cuenta).
  const done = startPhase(ctx, measured);
  for (const p of prepared) p.c.stopSignal = ctx.stop.signal;
  if (o.reset !== false) ctx.rec.reset();
  const owners = prepared.flatMap((p) =>
    Array.from({ length: o.streams }, async () => {
      while (running(ctx)) {
        try {
          await downloadFull(p.c, p.file);
        } catch (error) {
          if (!(await backoff(ctx, error))) return;
        }
      }
    }),
  );
  const visitors = Array.from({ length: o.visitors }, async (_, i) => {
    const p = prepared[i % prepared.length]!;
    const v = newClient(ctx, fakeIp(i, 1));
    let token: string | null = null;
    while (running(ctx)) {
      try {
        token ??= (await openLink(v, p.link)).token;
        await linkDownloadFull(v, p.link, token, p.file);
      } catch (error) {
        if (!(await backoff(ctx, error))) return;
      }
    }
  });
  await Promise.all([...owners, ...visitors]);
  done();
}
