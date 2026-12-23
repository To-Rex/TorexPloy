<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

<h1 align="center">TorexPloy</h1>

<p align="center"><b>Un PaaS que funciona en tu propio servidor.</b><br>Conecta un repositorio de GitHub: TorexPloy lo compila, lo despliega sin interrupciones y le da un dominio con HTTPS.</p>

<p align="center">
  <b>🌐 Til · Language · Язык</b><br>
  <a href="README.md"><img src="https://img.shields.io/badge/O%CA%BBzbekcha-0969da?style=for-the-badge" alt="Oʻzbekcha"></a>
  <a href="README.en.md"><img src="https://img.shields.io/badge/English-0969da?style=for-the-badge" alt="English"></a>
  <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-0969da?style=for-the-badge" alt="Русский"></a>
  <a href="README.de.md"><img src="https://img.shields.io/badge/Deutsch-0969da?style=for-the-badge" alt="Deutsch"></a>
  <a href="README.fr.md"><img src="https://img.shields.io/badge/Fran%C3%A7ais-0969da?style=for-the-badge" alt="Français"></a>
  <a href="README.es.md"><img src="https://img.shields.io/badge/%E2%9C%93_Espa%C3%B1ol-1a7f37?style=for-the-badge" alt="✓ Español"></a>
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-0969da?style=for-the-badge" alt="简体中文"></a>
</p>

<p align="center">
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml/badge.svg" alt="image"></a>
  <a href="https://github.com/To-Rex/TorexPloy/releases"><img src="https://img.shields.io/github/package-json/v/To-Rex/TorexPloy?label=versi%C3%B3n&color=0a7d4f" alt="versión"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licencia-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/sponsors/To-Rex"><img src="https://img.shields.io/badge/patrocinar-%E2%9D%A4-ea4aaa.svg" alt="Patrocinar"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en-dark.webp">
    <img src="docs/screenshots/project-en.webp" width="920" alt="El panel de TorexPloy: un proyecto con sus aplicaciones y bases de datos">
  </picture>
</p>

<p align="center">
  <a href="#inicio-rápido"><img src="https://img.shields.io/badge/%F0%9F%9A%80-Inicio_r%C3%A1pido-30363d?style=for-the-badge&labelColor=0969da" alt="Inicio rápido"></a>
  <a href="#por-qué-torexploy"><img src="https://img.shields.io/badge/%F0%9F%92%A1-%C2%BFPor_qu%C3%A9_TorexPloy%3F-30363d?style=for-the-badge&labelColor=0969da" alt="¿Por qué TorexPloy?"></a>
  <a href="#funciones"><img src="https://img.shields.io/badge/%E2%9C%A8-Funciones-30363d?style=for-the-badge&labelColor=0969da" alt="Funciones"></a>
  <a href="#capturas-de-pantalla"><img src="https://img.shields.io/badge/%F0%9F%93%B8-Capturas_de_pantalla-30363d?style=for-the-badge&labelColor=0969da" alt="Capturas de pantalla"></a>
  <a href="#documentación"><img src="https://img.shields.io/badge/%F0%9F%93%9A-Documentaci%C3%B3n-30363d?style=for-the-badge&labelColor=0969da" alt="Documentación"></a>
  <a href="#seguridad"><img src="https://img.shields.io/badge/%F0%9F%94%92-Seguridad-30363d?style=for-the-badge&labelColor=0969da" alt="Seguridad"></a>
  <a href="#desarrollo"><img src="https://img.shields.io/badge/%F0%9F%94%A7-Desarrollo-30363d?style=for-the-badge&labelColor=0969da" alt="Desarrollo"></a>
  <a href="#licencia"><img src="https://img.shields.io/badge/%F0%9F%93%84-Licencia-30363d?style=for-the-badge&labelColor=0969da" alt="Licencia"></a>
</p>

## Inicio rápido

Necesitas un servidor Linux de 64 bits (se recomienda Ubuntu 22.04+ o Debian 12+) con al menos 2 GB de RAM, los puertos 80 y 443 abiertos y acceso root. El script instala Docker si no está presente.

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

1. Abre `http://<server-ip>:2003` y crea la cuenta de administrador.
2. En **Settings → Web server**, introduce el dominio del panel. ¿No tienes dominio? Haz clic en **Use `<IP>.sslip.io`** en la misma página y el certificado se emite automáticamente.
3. En **Settings → Git**, crea la GitHub App y despliega tu primera aplicación.

La interfaz todavía no está en español: los nombres de menú de arriba son los de la interfaz en inglés.

Las actualizaciones posteriores se instalan desde el panel con un botón. A mano: `git pull && sudo sh deploy/install.sh update`. La guía completa (cerrar el puerto, imagen precompilada, copias de seguridad, recuperación de la contraseña, servidores adicionales): [docs/INSTALLATION.md](docs/INSTALLATION.md), en uzbeko.

## ¿Por qué TorexPloy?

- **Diez idiomas.** La interfaz, la guía y las notificaciones están en 10 idiomas: inglés, ruso, uzbeko en tres alfabetos (latino nuevo, latino, cirílico), karakalpako, kirguís, tayiko, kazajo y turcomano.
- **TorexAi.** Un asistente de IA integrado maneja la plataforma, tus servidores y el código de tus aplicaciones en lenguaje natural. Cada acción se ejecuta con tu propio rol, los cambios piden aprobación antes y la mayoría se puede deshacer.
- **Servidores sin agente.** Los servidores adicionales se conectan por SSH. Solo necesitan Docker.
- **Un proyecto se traslada en un solo archivo.** Bases de datos, archivos, código y ajustes viajan a otro panel en un único archivo cifrado.
- **Abierto a terminales y agentes de IA.** La línea de comandos `torex` y un servidor MCP: Claude Code, Cursor, VS Code y otros clientes manejan el panel con los permisos de la persona que los conectó.
- **Ligero y autónomo.** El panel es un solo contenedor y guarda sus datos en SQLite: sin base de datos ni servicio de colas aparte. Se actualiza solo y vuelve a la versión anterior si la nueva no arranca.
- **Código abierto.** Licencia MIT: úsalo, modifícalo, distribúyelo.

## Funciones

| | |
|---|---|
| **Despliegue** | GitHub, GitLab, Bitbucket, cualquier URL de Git, una imagen de Docker, o una carpeta o un zip arrastrados. TorexBuilder, Dockerfile, Nixpacks, Railpack, buildpacks y sitios estáticos. Despliegues sin interrupciones, comprobaciones de salud, vuelta atrás con un clic, vistas previas de PR, Docker Compose, plantillas listas para usar (n8n, Grafana, WordPress, Ghost y más). |
| **Datos** | PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. Consola de base de datos en el navegador (tablas, editor SQL, EXPLAIN), almacenamiento de archivos compatible con S3, copias de seguridad programadas (también a S3) y copias de volúmenes. Cada semana se comprueba una copia de la base de datos restaurándola, y el propio panel se guarda cifrado cada noche. |
| **Red y monitorización** | HTTPS automático mediante Caddy, dominios y enrutamiento por ruta, registros de compilación y de ejecución en vivo, métricas de CPU, memoria, disco y red, terminal web, notificaciones a Telegram, Discord, Slack y webhooks. |
| **IA y automatización** | TorexAi (Claude, ChatGPT, Grok o cualquier proveedor compatible con OpenAI) con 18 habilidades integradas, la CLI `torex`, un servidor MCP, tokens de API, tareas cron. |
| **Equipo y seguridad** | Roles e invitaciones, passkeys, 2FA, inicio de sesión con GitHub, registro de auditoría, secretos cifrados, una red separada por proyecto, varios servidores y un servidor de compilación aparte para los más pequeños. |

Los detalles de cada una: [docs/FEATURES.md](docs/FEATURES.md), en uzbeko.

## Capturas de pantalla

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ai-en-dark.webp">
        <img src="docs/screenshots/ai-en.webp" alt="TorexAi">
      </picture>
      <br><sub>TorexAi encontró qué llenaba el disco y pregunta antes de limpiarlo</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/deployments-en.webp" alt="Todos los despliegues del equipo">
      <br><sub>Todos los despliegues del equipo</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/languages-en.webp" alt="Diez idiomas, el uzbeko en tres alfabetos">
      <br><sub>Diez idiomas, el uzbeko en tres alfabetos</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en.webp">
        <img src="docs/screenshots/project-en-dark.webp" alt="Temas claro y oscuro">
      </picture>
      <br><sub>Temas claro y oscuro</sub>
    </td>
  </tr>
</table>

## Documentación

Los documentos detallados están por ahora en uzbeko. El propio panel tiene una página **Guide** con búsqueda en los diez idiomas, incluido el inglés.

| Documento | Qué contiene |
|---|---|
| [Instalación, actualización y servidores](docs/INSTALLATION.md) | Opciones de instalación, modos de actualización, copias de seguridad, comandos para recuperar la contraseña, conexión de servidores adicionales |
| [Funciones](docs/FEATURES.md) | La lista completa; subida de carpetas o zip, almacenamiento de archivos, consola de base de datos, TorexAi, CLI y MCP, traslado de un proyecto, idiomas |
| [Configuración](docs/CONFIGURATION.md) | Variables de entorno del script de instalación y del panel |
| [Arquitectura](docs/ARCHITECTURE.md) | Estructura y decisiones de diseño |
| [Registro de cambios](CHANGELOG.md) | Qué cambió en cada versión; las versiones están en la página [Releases](https://github.com/To-Rex/TorexPloy/releases) |

## Seguridad

- Las contraseñas se guardan con hash scrypt; los tokens de sesión se almacenan solo como resúmenes SHA-256. Las cookies son `httpOnly`, `SameSite=Lax`, y `Secure` sobre HTTPS.
- Cada secreto se cifra con AES-256-GCM, con una clave distinta derivada para cada propósito (HKDF).
- Cada proyecto se ejecuta en su propia red de Docker. Los contenedores de las aplicaciones arrancan con `no-new-privileges`, capabilities reducidas y límites de PID, CPU y memoria.
- Los secretos de compilación se pasan como secretos de BuildKit y nunca llegan al historial de la imagen. Los valores secretos se enmascaran en los registros.
- Las credenciales de los registros de imágenes se guardan cifradas y la API nunca las devuelve. Para las compilaciones y compose se escriben en una configuración de CLI propia de cada despliegue (0600) y se eliminan al terminar: las credenciales de un equipo no son visibles para otro.
- La API de administración de Caddy escucha solo en el loopback dentro del contenedor del proxy; las aplicaciones no pueden alcanzarla.

El contenedor `ploy-control` tiene el socket de Docker, lo que equivale a un poder de nivel root sobre el servidor. Protege el acceso al panel con passkeys o 2FA y contraseñas fuertes. Las passkeys requieren que el panel se sirva desde un dominio con HTTPS.

¿Has encontrado una vulnerabilidad? No abras un issue público: comunícala en privado como se describe en [SECURITY.md](SECURITY.md).

## Desarrollo

Se requiere Node.js 26.

```sh
npm install
npm run dev        # API: http://localhost:3000
npm run dev:web    # panel: http://localhost:5173 (hace de proxy hacia la API)
npm run verify     # typecheck + tests + compilación del panel
```

Estructura del proyecto, reglas y notas sobre Docker en local: [CONTRIBUTING.md](CONTRIBUTING.md) (en uzbeko). Variables de entorno: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Contribuir

Los informes de errores, las ideas y los pull requests son bienvenidos, en uzbeko, inglés o ruso: [CONTRIBUTING.md](CONTRIBUTING.md). Las preguntas y las ideas tienen su sitio en [Discussions](https://github.com/To-Rex/TorexPloy/discussions). Si el proyecto te resulta útil, una estrella ayuda a que otras personas lo encuentren. Para apoyar su desarrollo, puedes patrocinarlo a través de [GitHub Sponsors](https://github.com/sponsors/To-Rex).

## Licencia

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex). Puedes usarlo, modificarlo y distribuirlo libremente; el aviso de copyright y el texto de la licencia deben conservarse.

Licencias de los programas y bibliotecas que se distribuyen con TorexPloy: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
