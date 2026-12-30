/**
 * Protocolo tipado entre el hilo principal y el worker de cripto. Las claves (KEK_pw, MK, NK, CVK)
 * viven solo en el worker y se referencian por un identificador opaco (`KeyHandle`); ninguna
 * respuesta contiene material de clave en claro (salvo authKey, que está destinado al servidor).
 */
export type KeyHandle = string & { readonly __keyHandle: unique symbol };

/**
 * Origen de una NK en el worker (D-032). Cada handle de NK lleva de dónde salió su clave, y los
 * hijos que se abren con ella heredan el origen:
 * - `own`: abierta con la MK (raíz), generada aquí o desenvuelta de otra `own`;
 * - `sealed`: abierta de un sobre sellado (solicitud de archivos; importación USB): la eligió otro,
 *   quizá el servidor, y nunca se usa para cifrar nada;
 * - `grant:<id>`: de un grant recibido (la conoce su dueño);
 * - `link`: abierta por el visitante de un enlace público.
 * Las operaciones que cifran algo nuevo rechazan `sealed` y `link`; las del dueño (compartir,
 * enlaces, rotar, aceptar) exigen `own`. Con `scope`, además, el origen debe ser exactamente ese
 * (el que el hilo principal cree que tiene el nodo).
 */
export type NkOrigin = 'own' | 'sealed' | 'link' | `grant:${string}`;

/** Derivado de una versión: miniatura (256 px) o vista previa (1024 px), change 13. */
export type DerivativeKind = 'thumb' | 'preview';

/** Usos de K_local (igual que `LOCAL_PURPOSES` de @fers-drive/crypto). */
export type LocalPurpose = 'search-index' | 'recent';

export interface KdfInput {
  memKiB: number;
  iterations: number;
  salt: Uint8Array;
}

export interface CryptoOps {
  init: { args: Record<string, never>; result: { ready: true } };
  /** Argon2id + HKDF. Devuelve authKey (para el servidor) y deja KEK_pw en el worker. */
  derivePasswordKeys: {
    args: { password: string; kdf: KdfInput };
    result: { authKey: Uint8Array; kek: KeyHandle };
  };
  /** Genera una MK nueva y la devuelve solo envuelta por KEK_pw. La KEK se libera después. */
  createMasterKey: {
    args: { kek: KeyHandle; userId: string };
    result: { mk: KeyHandle; wrappedMk: Uint8Array };
  };
  /** Desenvuelve la MK; la KEK se pone a cero y se libera después (con éxito o error). */
  unwrapMasterKey: {
    args: { kek: KeyHandle; userId: string; wrappedMk: Uint8Array };
    result: { mk: KeyHandle };
  };
  unwrapRootNodeKey: {
    args: { mk: KeyHandle; userId: string; nodeId: string; wrapped: Uint8Array };
    result: { nk: KeyHandle };
  };
  unwrapNodeKey: {
    args: {
      parent: KeyHandle;
      childId: string;
      parentId: string;
      epoch: number;
      wrapped: Uint8Array;
    };
    result: { nk: KeyHandle };
  };
  unwrapContentKey: {
    args: { nk: KeyHandle; versionId: string; nodeId: string; epoch: number; wrapped: Uint8Array };
    result: { cvk: KeyHandle };
  };
  /** CVK nueva para una versión, devuelta envuelta por la NK del nodo. */
  createContentKey: {
    args: { nk: KeyHandle; versionId: string; nodeId: string; epoch: number; scope: NkOrigin };
    result: { cvk: KeyHandle; wrappedCvk: Uint8Array };
  };
  /** NK nueva aleatoria (p. ej. para pruebas o nodos nuevos), sin envolver. */
  createNodeKey: { args: Record<string, never>; result: { nk: KeyHandle } };
  encryptBlob: {
    args: { cvk: KeyHandle; blobId: string; blob: Blob; chunkLog2?: number };
    result: { blob: Blob; plainSize: number; cipherSize: number };
  };
  decryptBlob: {
    args: {
      cvk: KeyHandle;
      blobId: string;
      blob: Blob;
      /** P del blob (con relleno si lo hay), de enc_vmeta/cipher_size: obligatorio. */
      plainSize: number;
      /** Tamaño real (enc_vmeta); obligatorio si el blob lleva relleno. */
      realSize?: number;
      chunkLog2?: number;
    };
    result: { blob: Blob };
  };
  // --- Cuenta (change 03) ---------------------------------------------------------------------
  /** Contraseña nueva: parámetros KDF v1 con salt nuevo, authKey y KEK_pw (en el worker). */
  newPasswordKeys: {
    args: { password: string };
    result: { authKey: Uint8Array; kek: KeyHandle; kdf: KdfInput };
  };
  /** Clave de recuperación nueva: queda en el worker; `display` es lo que se enseña al usuario. */
  newRecoveryKey: { args: Record<string, never>; result: { rk: KeyHandle; display: string } };
  /** recAuth y KEK_rec de una RK del worker (la RK se libera). */
  recoveryKeysFromHandle: {
    args: { rk: KeyHandle };
    result: { recAuth: Uint8Array; kek: KeyHandle };
  };
  /** recAuth y KEK_rec de una RK tecleada (normaliza y valida el checksum antes de nada). */
  deriveRecoveryKeys: {
    args: { recoveryKey: string };
    result: { recAuth: Uint8Array; kek: KeyHandle };
  };
  /**
   * Genera MK, identidad y NK raíz; devuelve solo material envuelto o público y deja la cuenta
   * desbloqueada en el worker. Libera ambas KEK.
   */
  createAccount: {
    args: {
      kekPw: KeyHandle;
      kekRec: KeyHandle;
      userId: string;
      keyVersion: number;
      rootNodeId: string;
      rootName: string;
    };
    result: AccountMaterial;
  };
  /** Desenvuelve la MK con KEK_pw o KEK_rec (la KEK se libera) y la deja como cuenta activa. */
  openAccount: {
    args: { kek: KeyHandle; kind: 'pw' | 'rec'; userId: string; wrappedMk: Uint8Array };
    result: { userId: string };
  };
  /** Desenvuelve sk_enc/sk_sign con la MK activa y comprueba que cuadran con las públicas. */
  loadIdentity: {
    args: {
      keyVersion: number;
      wrappedSkEnc: Uint8Array;
      wrappedSkSign: Uint8Array;
      pkEnc: Uint8Array;
      pkSign: Uint8Array;
      pkSig: Uint8Array;
    };
    result: { fingerprint: string };
  };
  /**
   * Entrega de la app Android (tras un inicio de sesión nativo): genera el par X25519 efímero, que
   * vale 60 s y una sola apertura. La clave privada no sale del worker.
   */
  beginHandoff: { args: Record<string, never>; result: { pk: Uint8Array } };
  /** Abre la caja de la app, deja la cuenta activa y carga su identidad (todo o nada). */
  acceptHandoff: {
    args: {
      sealed: Uint8Array;
      nonce: Uint8Array;
      userId: string;
      identity: CryptoOps['loadIdentity']['args'];
    };
    result: { userId: string };
  };
  /** Re-envuelve la MK activa con una KEK nueva (cambio de contraseña o RK nueva). */
  rewrapMasterKey: {
    args: { kek: KeyHandle; kind: 'pw' | 'rec' };
    result: { wrappedMk: Uint8Array };
  };
  /** Abre la raíz («Mi unidad») con la MK activa y devuelve su nombre descifrado. */
  openRoot: {
    args: { nodeId: string; wrappedKey: Uint8Array; encMeta: Uint8Array };
    result: { name: string };
  };
  // --- Árbol (change 04) -----------------------------------------------------------------------
  /** NK de la raíz con la MK activa (queda en el worker). */
  openRootKey: { args: { nodeId: string; wrappedKey: Uint8Array }; result: { nk: KeyHandle } };
  /** Nombre de un nodo (enc_meta con K_meta de su NK). */
  decryptNodeName: {
    args: { nk: KeyHandle; nodeId: string; encMeta: Uint8Array };
    /** `sender`: nombre que dejó el remitente de una solicitud (change 11), si lo dejó. */
    result: { name: string; sender?: string };
  };
  /**
   * Nombres de varios hijos de una carpeta en una sola llamada (índice de búsqueda, change 12):
   * abre cada NK con la K_wrap del padre, descifra el nombre y pone la NK a cero sin crear handle.
   * Un hijo que no se abre devuelve null (los demás siguen).
   */
  decryptChildNames: {
    args: {
      parent: KeyHandle;
      parentId: string;
      children: { childId: string; epoch: number; wrapped: Uint8Array; encMeta: Uint8Array }[];
    };
    result: { names: ({ name: string; sender?: string } | null)[] };
  };
  /** Nodo hijo nuevo: NK aleatoria envuelta por la K_wrap del padre + enc_meta con su nombre. */
  createChildNode: {
    args: {
      parent: KeyHandle;
      parentId: string;
      childId: string;
      epoch: number;
      name: string;
      scope: NkOrigin;
    };
    result: { nk: KeyHandle; wrappedKey: Uint8Array; encMeta: Uint8Array };
  };
  /** enc_meta nuevo (renombrar), con nonce nuevo. */
  encryptNodeName: {
    args: { nk: KeyHandle; nodeId: string; name: string; scope: NkOrigin };
    result: { encMeta: Uint8Array };
  };
  /** Re-envuelve la NK de un nodo para un padre nuevo (mover o restaurar en otro sitio). */
  rewrapNodeKey: {
    args: {
      nk: KeyHandle;
      newParent: KeyHandle;
      childId: string;
      newParentId: string;
      epoch: number;
      /** Origen que debe tener la NK del nodo. */
      scope: NkOrigin;
      /** Origen que debe tener la NK del padre nuevo. */
      parentScope: NkOrigin;
    };
    result: { wrappedKey: Uint8Array };
  };
  // --- Subidas y descargas (change 05) -----------------------------------------------------
  /**
   * Versión nueva de un archivo: CVK aleatoria envuelta por la NK del nodo, `enc_vmeta` (tamaño
   * real, mtime, mime) y la cabecera de 64 B del blob (con el compromiso de la CVK).
   */
  prepareVersion: {
    args: {
      nk: KeyHandle;
      nodeId: string;
      versionId: string;
      blobId: string;
      epoch: number;
      meta: VersionInfo;
      scope: NkOrigin;
    };
    result: { cvk: KeyHandle; wrappedCvk: Uint8Array; encVmeta: Uint8Array; header: Uint8Array };
  };
  /** Abre una versión existente: CVK (queda en el worker) y `enc_vmeta` descifrada. */
  openVersion: {
    args: {
      nk: KeyHandle;
      nodeId: string;
      versionId: string;
      blobId: string;
      epoch: number;
      wrappedCvk: Uint8Array;
      encVmeta: Uint8Array;
    };
    result: { cvk: KeyHandle; meta: VersionInfo };
  };
  /**
   * Cifra los trozos `[from, from + count)` de `file` (lee `slice` de 1 MiB, 4 en paralelo) y
   * devuelve su concatenación y su SHA-256 (hex) para `PUT /api/uploads/:id/chunks`.
   */
  encryptFileChunks: {
    args: {
      cvk: KeyHandle;
      blobId: string;
      file: Blob;
      /**
       * `file` trae solo los bytes del grupo (change 21, archivo remoto): empiezan en `offset`
       * (= `from` × trozo) y el archivo entero mide `size`.
       */
      base?: { offset: number; size: number };
      from: number;
      count: number;
      totalChunks: number;
    };
    result: { data: Uint8Array; sha256: string };
  };
  /** Re-envuelve una CVK para otra versión/nodo (copiar, D-018). */
  rewrapContentKey: {
    args: {
      cvk: KeyHandle;
      nk: KeyHandle;
      versionId: string;
      nodeId: string;
      epoch: number;
      scope: NkOrigin;
    };
    result: { wrappedCvk: Uint8Array };
  };
  /**
   * Prepara la descarga de una versión: el worker pide la cabecera (`/api/blobs/:id`, Range),
   * la verifica (blobId y compromiso) y devuelve un handle de lectura por rangos en claro.
   */
  openDownload: {
    args: {
      cvk: KeyHandle;
      versionId: string;
      blobId: string;
      cipherSize: number;
      realSize: number;
      /** Blob de un enlace público (change 11): ruta pública y token del visitante. */
      source?: BlobSource;
    };
    result: { download: string; size: number };
  };
  /** Bytes en claro `[start, end]` (inclusivo) de una descarga abierta. */
  readDownload: {
    args: { download: string; start: number; end: number };
    result: { data: Uint8Array };
  };
  closeDownload: { args: { download: string }; result: { closed: boolean } };
  /**
   * K_content y K_commit de una CVK como `CryptoKey` no extraíbles, para el Service Worker de
   * streaming (vídeo/audio): ni el hilo principal ni el SW ven nunca la CVK en claro.
   */
  exportStreamKeys: {
    args: { cvk: KeyHandle; blobId: string };
    result: { content: CryptoKey; commit: CryptoKey };
  };
  // --- Miniaturas y vistas previas (change 13) ---------------------------------------------
  /**
   * Cifra la imagen de un derivado (WebP/JPEG ya re-codificada) con `HKDF(CVK, fd/v1/deriv/…)` y
   * el `blobId` de la versión. La CVK no sale del worker.
   */
  encryptDerivative: {
    args: { cvk: KeyHandle; blobId: string; kind: DerivativeKind; image: Uint8Array };
    result: { cipher: Uint8Array };
  };
  /**
   * Pide el derivado cifrado (`/api/versions/:id/derivatives/:kind`, o la ruta pública de un
   * enlace), lo descifra aquí y devuelve la imagen solo si es WebP o JPEG.
   */
  fetchDerivative: {
    args: {
      cvk: KeyHandle;
      versionId: string;
      blobId: string;
      kind: DerivativeKind;
      source?: BlobSource;
    };
    result: { data: Uint8Array; mime: 'image/webp' | 'image/jpeg' };
  };
  /** Guarda la cuenta activa en IndexedDB con doble envoltura (deviceKey + sessionSecret). */
  persistSession: { args: { sessionSecret: Uint8Array }; result: { stored: true } };
  /** Recupera la cuenta de IndexedDB con el sessionSecret de la sesión viva. */
  restoreSession: {
    args: { sessionSecret: Uint8Array; userId: string };
    result: { userId: string };
  };
  /** Borra el registro del dispositivo (cerrar sesión o 401). */
  forgetDevice: { args: Record<string, never>; result: { forgotten: true } };
  accountStatus: {
    args: Record<string, never>;
    result: { userId: string | null; identity: boolean };
  };
  // --- Compartir (change 10) ------------------------------------------------------------------
  /**
   * Comprueba que `pk_enc` de un contacto va firmada por su `pk_sign` (para ese usuario) y
   * devuelve la huella para compararla fuera de banda. Lanza `invalid_signature`.
   */
  verifyContact: {
    args: { userId: string; pkEnc: Uint8Array; pkSign: Uint8Array; pkSig: Uint8Array };
    result: { fingerprint: string };
  };
  /** Sella la NK de un nodo para un destinatario y firma el grant con la identidad propia. */
  sealGrant: {
    args: {
      nk: KeyHandle;
      grantId: string;
      nodeId: string;
      granteeId: string;
      role: 'reader' | 'editor';
      epoch: number;
      granteeKeyVersion: number;
      recipientPkEnc: Uint8Array;
    };
    result: { sealed: Uint8Array; signature: Uint8Array };
  };
  /**
   * Cambio de rol: comprueba que la firma vigente es la propia, sobre este mismo sobre y el rol
   * anterior, y solo entonces firma el nuevo. Sin eso, el servidor podría hacer firmar una NK suya.
   */
  resignGrant: {
    args: {
      grantId: string;
      nodeId: string;
      granteeId: string;
      role: 'reader' | 'editor';
      newRole: 'reader' | 'editor';
      epoch: number;
      granteeKeyVersion: number;
      /** `pk_enc` del destinatario para la que se selló (va en la firma). */
      recipientPkEnc: Uint8Array;
      sealed: Uint8Array;
      signature: Uint8Array;
    };
    result: { signature: Uint8Array };
  };
  /**
   * Abre un grant recibido: verifica la firma del propietario (`ownerPkSign`, ya comprobada
   * contra el llavero) y abre la NK con la clave privada propia.
   */
  openGrant: {
    args: {
      grantId: string;
      nodeId: string;
      role: 'reader' | 'editor';
      epoch: number;
      sealed: Uint8Array;
      signature: Uint8Array;
      ownerPkSign: Uint8Array;
    };
    result: { nk: KeyHandle };
  };
  /**
   * Rota las claves de un subárbol (docs/criptografia.md §2.7): NK nuevas, epoch + 1, enc_meta
   * re-cifrado, CVK de todas las versiones re-envueltas y grants re-sellados y firmados.
   */
  rotateSubtree: {
    args: {
      rootId: string;
      parentId: string;
      parent: KeyHandle;
      nodes: {
        id: string;
        parentId: string;
        keyEpoch: number;
        wrappedKey: Uint8Array;
        encMeta: Uint8Array;
        /** `sealed_request`: archivo de una solicitud sin aceptar (change 11). */
        wrapKind?: 'master' | 'parent' | 'sealed_request' | 'sealed_import';
        wrapRef?: string | null;
      }[];
      versions: { id: string; nodeId: string; wrappedCvk: Uint8Array }[];
      /** Grants actuales: solo se re-sellan los que llevan la firma del propio dueño. */
      shares: {
        id: string;
        nodeId: string;
        granteeId: string;
        role: 'reader' | 'editor';
        keyEpoch: number;
        granteeKeyVersion: number;
        recipientPkEnc: Uint8Array;
        sealed: Uint8Array;
        signature: Uint8Array;
      }[];
      /** Grants revocados en este dispositivo: nunca se re-sellan. */
      excludeShareIds?: string[];
      /** Enlaces y solicitudes del subárbol (change 11): solo se mantienen los creados con mi MK. */
      links?: { id: string; nodeId: string; keyEpoch: number; ownerCopy: Uint8Array }[];
      requests?: {
        id: string;
        folderId: string;
        keyEpoch: number;
        pkReq: Uint8Array;
        ownerKey: Uint8Array;
      }[];
      /** Enlaces y solicitudes revocados en este dispositivo. */
      excludeLinkIds?: string[];
      excludeRequestIds?: string[];
    };
    result: {
      nodes: {
        id: string;
        parentId: string;
        keyEpoch: number;
        wrappedKey: Uint8Array;
        encMeta: Uint8Array;
      }[];
      versions: { id: string; wrappedCvk: Uint8Array }[];
      shares: { id: string; sealedKey: Uint8Array; signature: Uint8Array }[];
      dropped: { id: string; reason: 'signature' | 'epoch' | 'revoked' | 'undecryptable' }[];
      undecryptable: {
        nodes: string[];
        versions: string[];
        /** Con el nombre provisional que se les ha puesto. */
        names: { id: string; name: string }[];
      };
      links: { id: string; wrappedNk: Uint8Array; ownerCopy: Uint8Array }[];
      requests: { id: string; ownerKey: Uint8Array }[];
      droppedLinks: { id: string; reason: string }[];
      droppedRequests: { id: string; reason: string }[];
    };
  };
  // --- Enlaces y solicitudes (change 11) ------------------------------------------------------
  /**
   * Enlace nuevo (dueño): linkSecret aleatorio, contraseña opcional (Argon2id con salt nuevo),
   * NK envuelta por K_link y copia del dueño con su MK. `fragment` es el secreto para la URL
   * (`#…`); solo se enseña al dueño y nunca se envía al servidor.
   */
  createLink: {
    args: { nk: KeyHandle; linkId: string; nodeId: string; epoch: number; password?: string };
    result: LinkCredentials & { fragment: string };
  };
  /**
   * Credenciales nuevas (otra contraseña o ninguna) con el mismo linkSecret. La copia del dueño
   * debe ser de la epoch vigente del nodo (`epoch`): una de antes de una rotación (de un enlace
   * revocado que el servidor resucita) no abre y su secreto nunca recibe la NK nueva.
   */
  relinkCredentials: {
    args: {
      nk: KeyHandle;
      linkId: string;
      nodeId: string;
      epoch: number;
      ownerCopy: Uint8Array;
      password?: string;
    };
    result: LinkCredentials;
  };
  /** Vuelve a dar el fragmento de un enlace propio (copiar la URL otra vez). */
  openLinkOwnerCopy: {
    args: { linkId: string; nodeId: string; epoch: number; ownerCopy: Uint8Array };
    result: { fragment: string };
  };
  /** Visitante: linkAuth (para el servidor) y K_link (queda en el worker) desde el fragmento. */
  deriveLinkAccess: {
    args: { fragment: string; password?: string; kdf?: KdfInput };
    result: { linkAuth: Uint8Array; kLink: KeyHandle };
  };
  unwrapLinkNodeKey: {
    args: { kLink: KeyHandle; linkId: string; nodeId: string; wrapped: Uint8Array };
    result: { nk: KeyHandle };
  };
  /** Solicitud nueva (dueño): par pk/sk, sk para su MK, título cifrado y fragmento de la URL. */
  createRequest: {
    args: { requestId: string; folderId: string; epoch: number; title: string };
    result: {
      pkReq: Uint8Array;
      ownerKey: Uint8Array;
      encTitle: Uint8Array;
      /** Prueba del fragmento (el servidor guarda su SHA-256). */
      reqAuth: Uint8Array;
      fragment: string;
    };
  };
  /** Abre una solicitud propia: sk_req (handle), fragmento y título. */
  openRequestOwner: {
    args: {
      requestId: string;
      folderId: string;
      epoch: number;
      pkReq: Uint8Array;
      ownerKey: Uint8Array;
      encTitle: Uint8Array;
    };
    result: { req: KeyHandle; fragment: string; title: string | null };
  };
  /**
   * Aceptar un archivo recibido (§2.9): abre la NK sellada con sk_req y la sustituye por una NUEVA
   * (envuelta por la carpeta a `keyEpoch + 1`), re-cifra `enc_meta` y re-envuelve cada CVK.
   */
  rekeySealedFile: {
    args: {
      req: KeyHandle;
      requestId: string;
      nodeId: string;
      parentId: string;
      keyEpoch: number;
      wrappedKey: Uint8Array;
      encMeta: Uint8Array;
      parent: KeyHandle;
      versions: { id: string; wrappedCvk: Uint8Array }[];
    };
    result: {
      keyEpoch: number;
      wrappedKey: Uint8Array;
      encMeta: Uint8Array;
      versions: { id: string; wrappedCvk: Uint8Array }[];
    };
  };
  /** NK de un nodo importado sin aceptar (sellada hacia mi pk_enc; change 17). */
  openSealedImportNode: {
    args: { nodeId: string; importId: string; sealed: Uint8Array };
    result: { nk: KeyHandle };
  };
  /**
   * Aceptar un nodo importado (change 17): abre la NK sellada con mi sk_enc y la sustituye por una
   * NUEVA envuelta por el padre (ya aceptado) a `keyEpoch + 1`; re-cifra `enc_meta` y re-envuelve
   * las CVK.
   */
  rekeySealedImport: {
    args: {
      importId: string;
      nodeId: string;
      parentId: string;
      keyEpoch: number;
      wrappedKey: Uint8Array;
      encMeta: Uint8Array;
      parent: KeyHandle;
      versions: { id: string; wrappedCvk: Uint8Array }[];
    };
    result: {
      keyEpoch: number;
      wrappedKey: Uint8Array;
      encMeta: Uint8Array;
      versions: { id: string; wrappedCvk: Uint8Array }[];
    };
  };
  /** Informe de una importación sellado hacia mi pk_enc (rutas de origen y códigos). */
  openImportReport: {
    args: { importId: string; sealed: Uint8Array };
    result: { errors: { path: string; code: string }[]; truncated: number };
  };
  /** NK de un archivo recibido por una solicitud (sellada hacia pk_req). */
  openSealedRequestNode: {
    args: { req: KeyHandle; nodeId: string; requestId: string; sealed: Uint8Array };
    result: { nk: KeyHandle };
  };
  /** Remitente: pk_req (del fragmento) y título descifrado. */
  openRequestFragment: {
    args: { fragment: string; requestId: string; encTitle: Uint8Array };
    result: { pkReq: Uint8Array; title: string };
  };
  /** Remitente: reqAuth, la prueba del fragmento para abrir una sesión. */
  requestAuth: {
    args: { fragment: string };
    result: { reqAuth: Uint8Array };
  };
  /** Remitente: NK nueva sellada hacia pk_req y enc_meta con nombre (y remitente opcional). */
  prepareRequestFile: {
    args: { pkReq: Uint8Array; requestId: string; nodeId: string; name: string; sender?: string };
    result: { nk: KeyHandle; wrappedKey: Uint8Array; encMeta: Uint8Array };
  };
  /** Llavero de contactos: `enc_prefs` cifrado con K_prefs de la MK. */
  /** Contador monótono dentro y en el AAD (anti-reversión del llavero, A2). */
  decryptPrefs: { args: { encPrefs: Uint8Array }; result: { counter: number; prefs: unknown } };
  encryptPrefs: {
    args: { prefs: unknown; counter: number };
    result: { encPrefs: Uint8Array };
  };
  /** Datos locales del dispositivo (índice, actividad) con K_local de la MK (change 12). */
  encryptLocal: {
    args: { purpose: LocalPurpose; value: unknown };
    result: { envelope: Uint8Array };
  };
  decryptLocal: {
    args: { purpose: LocalPurpose; envelope: Uint8Array };
    result: { value: unknown };
  };
  releaseKey: { args: { handle: KeyHandle }; result: { released: boolean } };
  /** Borra todas las claves y la cuenta activa (cerrar sesión). */
  wipe: { args: Record<string, never>; result: { wiped: number } };
  stats: { args: Record<string, never>; result: { keys: number } };
}

/** Origen de los blobs de una descarga: por defecto `/api/blobs/:id` con la cookie de sesión. */
export interface BlobSource {
  kind: 'link';
  linkId: string;
  token: string;
}

/** Material de un enlace para el servidor (sin el secreto ni la contraseña). */
export interface LinkCredentials {
  wrappedNk: Uint8Array;
  ownerCopy: Uint8Array;
  linkAuth: Uint8Array;
  password: KdfInput | null;
}

/** Metadatos de versión (`enc_vmeta`). */
export interface VersionInfo {
  size: number;
  mtime?: number;
  mime?: string;
  /**
   * Nombre del archivo de origen al subir (puede diferir del nombre del nodo, p. ej. «x (1).ext»):
   * reanudar compara con él. Va cifrado en `enc_vmeta`, como el resto.
   */
  srcName?: string;
}

export interface AccountMaterial {
  wrappedMkPw: Uint8Array;
  wrappedMkRec: Uint8Array;
  pkEnc: Uint8Array;
  pkSign: Uint8Array;
  pkSig: Uint8Array;
  wrappedSkEnc: Uint8Array;
  wrappedSkSign: Uint8Array;
  rootEncMeta: Uint8Array;
  rootWrappedKey: Uint8Array;
}

export type OpName = keyof CryptoOps;

export interface RpcRequest<K extends OpName = OpName> {
  id: number;
  op: K;
  args: CryptoOps[K]['args'];
}

export type RpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string } };

/** Lo mínimo común a `Worker`, `MessagePort` y el ámbito de un worker dedicado. */
export interface PortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
}
