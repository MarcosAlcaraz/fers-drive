# Instrucciones para agentes

- Leer `README.md`, `CONTRIBUTING.md`, `docs/criptografia.md` y las specs de `openspec/specs/` antes de planificar o implementar.
- Un change de OpenSpec por funcionalidad no trivial (`openspec/changes/<nombre>/`), validado con `openspec validate <nombre> --strict` y archivado al terminar.
- Español en la documentación, la interfaz (con su traducción al inglés) y los artefactos OpenSpec (encabezados estructurales y SHALL/MUST en inglés).
- Cifrado de extremo a extremo: ningún cambio puede hacer que el servidor o el admin vean contenido o nombres de archivos. Solo criptografía auditada (WebCrypto / libsodium).
- Código abierto AGPLv3 con atribución visible: nada específico de una instalación en el código; los créditos «Fer's Drive, por Fernando Alcaraz» (github.com/MarcosAlcaraz) no se quitan.
- No copiar código de otros productos de archivos ni de proyectos con licencias incompatibles; no usar marca, logo, iconos ni recursos de Google.
- Seguridad primero: ningún usuario accede a datos de otro sin permiso explícito; las rutas de disco nunca se construyen con entrada del usuario sin normalizar y confinar a la raíz de almacenamiento.
- Nunca guardar secretos ni datos personales en el repositorio.
