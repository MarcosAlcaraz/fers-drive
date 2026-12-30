package io.github.marcosalcaraz.fersdrive.crypto

/** `enc_meta` que abre, con los campos que se quieran, también sin un nombre válido. */
internal fun rawNodeMeta(nk: ByteArray, id: Id, fields: Map<String, Any?>): ByteArray =
    withSubkey(nk, Labels.META) { sealJson(it, fields, Aad.meta(id)) }
