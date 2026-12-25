/**
 * Proceso de sondas (lo arranca `Monitor`): cada `everyMs` pide cada URL con un GET y manda al
 * padre la latencia y el estado. No hace nada más, para que su bucle de eventos esté libre y la
 * medida sea la del servicio vecino, no la del generador.
 */
interface Start {
  probes: Record<string, string>;
  everyMs: number;
}

async function probeOnce(name: string, url: string, report: boolean) {
  const t = Date.now();
  const t0 = performance.now();
  let status: number;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
    status = res.status;
  } catch {
    status = 0;
  }
  if (report) process.send?.({ t, name, ms: performance.now() - t0, status });
}

process.once('message', (start: Start) => {
  // La primera ronda abre las conexiones y carga el cliente HTTP: no se cuenta.
  let rounds = 0;
  const tick = () => {
    const report = rounds++ > 0;
    for (const [name, url] of Object.entries(start.probes)) void probeOnce(name, url, report);
  };
  tick();
  setInterval(tick, start.everyMs);
});
process.on('disconnect', () => process.exit(0));
