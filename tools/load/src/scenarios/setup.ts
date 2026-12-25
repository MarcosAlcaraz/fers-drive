/**
 * Prepara una instancia vacía: admin (por la CLI), N testers por invitación, una cuenta con cuota
 * pequeña y otra para llenar nodos. Guarda las credenciales (desechables) en el archivo de estado.
 */
import { randomBytes } from 'node:crypto';
import { bootstrapAdmin, invite, register } from '../account.js';
import { type Ctx, type State, newClient } from '../context.js';

const password = () => `carga-${randomBytes(9).toString('base64url')} ribera`;

export async function setup(
  ctx: Ctx,
  opts: { users: number; quotaBytes: number; prefix: string },
): Promise<State> {
  if (!ctx.adminCli) throw new Error('--admin-cli es obligatorio para setup');
  const adminClient = newClient(ctx);
  const admin = await bootstrapAdmin(adminClient, ctx.adminCli, `${opts.prefix}admin`, password());
  ctx.log(`admin ${admin.username} listo`);
  const make = async (username: string, quota?: number) => {
    const token = await invite(adminClient, quota);
    return register(newClient(ctx), token, username, password());
  };
  const users = [];
  for (let i = 0; i < opts.users; i++) users.push(await make(`${opts.prefix}t${i}`));
  ctx.log(`${users.length} testers registrados`);
  const quotaUser = {
    ...(await make(`${opts.prefix}cuota`, opts.quotaBytes)),
    quotaBytes: opts.quotaBytes,
  };
  const nodesUser = await make(`${opts.prefix}nodos`);
  return { base: ctx.target.base, admin, users, quotaUser, nodesUser };
}
