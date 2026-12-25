import { type Notice, type NoticeText, noticeResponseSchema } from '@fers-drive/shared';
import type { SettingsStore } from './settings.js';

export const NOTICE_SETTING_KEY = 'privacy_notice';

/**
 * Aviso de privacidad y uso por defecto (pregunta 38; ampliado en el change 15 y con los límites frente a un servidor activo en D-032). Genérico: los
 * datos del responsable van como marcadores `[[…]]` que el admin completa desde el panel (el
 * estado de la instancia avisa mientras queden). Se guarda en `instance_settings` con una versión
 * que sube en cada cambio; el registro exige aceptar la versión vigente.
 */
export const DEFAULT_NOTICE: Notice = {
  version: 3,
  es: [
    'Responsable: [[nombre de quien administra este servidor]]. Contacto: [[correo u otro medio de contacto]].',
    'Cifrado de extremo a extremo: tus archivos y sus nombres se cifran en tu navegador antes de subirse. Ni el administrador de este servidor ni nadie con acceso al disco puede leerlos.',
    'Límites del cifrado frente a un servidor activo: si el servidor se compinchara con un lector de una carpeta compartida, podría colar archivos en esa carpeta como si los hubiera puesto el dueño o un editor; y lo recibido por una solicitud de archivos, una vez aceptado, se ve como un archivo tuyo. Aun así, el servidor no puede leer tu contenido ni tus nombres. Trata lo inesperado con la misma prudencia que cualquier descarga.',
    'Clave de recuperación: al crear tu cuenta recibirás una. Guárdala fuera de este servicio. Si olvidas tu contraseña y no la tienes, tus archivos no se pueden recuperar: el administrador solo puede reiniciar tu cuenta vacía.',
    'Qué ve el servidor: tu nombre de usuario, los tamaños y fechas de tus archivos (cifrados), con quién compartes, tu uso de cuota, contadores de uso (bytes y peticiones) y, para protegerse de abusos, la dirección IP de las peticiones en los registros técnicos y los intentos fallidos de inicio de sesión. No se usan cookies de terceros ni analítica; solo una cookie de sesión.',
    'Conservación: los registros técnicos se conservan [[número]] días. Si pides que se cierre tu cuenta, el administrador la reinicia y sus archivos cifrados se borran (los respaldos caducan en [[número]] días).',
    'Servicio de pruebas: se ofrece de buena fe, sin garantías de disponibilidad ni de conservación de datos, y puede cerrarse o reiniciarse. Mantén copias de lo importante. Cuota: la que te asigne el administrador.',
    'Uso aceptable: no subas contenido ilegal ni que vulnere derechos de otros, no compartas tu cuenta y no intentes dañar el servicio, a otros usuarios ni al servidor más allá de las pruebas de carga acordadas. El administrador puede deshabilitar cuentas que incumplan estas normas.',
  ].join('\n\n'),
  en: [
    'Controller: [[name of whoever runs this server]]. Contact: [[email or other contact method]].',
    'End-to-end encryption: your files and their names are encrypted in your browser before upload. Neither the administrator of this server nor anyone with access to the disk can read them.',
    'Limits of encryption with an active server: if the server colluded with a reader of a shared folder, it could insert files into that folder as if the owner or an editor had put them there; and files received through a file request, once accepted, look like your own files. The server still cannot read your content or names. Treat unexpected files with the same care as any download.',
    'Recovery key: you will get one when you create your account. Keep it outside this service. If you forget your password and do not have it, your files cannot be recovered: the administrator can only reset your account to empty.',
    'What the server sees: your username, the sizes and dates of your (encrypted) files, who you share with, your quota usage, usage counters (bytes and requests) and, to protect against abuse, the IP address of requests in technical logs and failed sign-in attempts. No third-party cookies or analytics; only a session cookie.',
    'Retention: technical logs are kept for [[number]] days. If you ask for your account to be closed, the administrator resets it and its encrypted files are deleted (backups expire after [[number]] days).',
    'Test service: offered in good faith, with no guarantee of availability or data retention, and it may be closed or reset. Keep copies of anything important. Quota: whatever the administrator assigns you.',
    'Acceptable use: do not upload illegal content or content that infringes the rights of others, do not share your account and do not try to harm the service, other users or the server beyond the agreed load tests. The administrator may disable accounts that break these rules.',
  ].join('\n\n'),
};

export async function getNotice(settings: SettingsStore): Promise<Notice> {
  const parsed = noticeResponseSchema.safeParse(await settings.get(NOTICE_SETTING_KEY));
  return parsed.success ? parsed.data : DEFAULT_NOTICE;
}

export async function setNotice(settings: SettingsStore, text: NoticeText): Promise<Notice> {
  const current = await getNotice(settings);
  const next: Notice = { es: text.es, en: text.en, version: current.version + 1 };
  await settings.set(NOTICE_SETTING_KEY, next);
  return next;
}
