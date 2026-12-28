'use strict';

// Shell für die Skripte von keepalived. Sie laufen über die Shell statt direkt, weil Docker /run (tmpfs der
// Compose-Dateien) mit noexec einhängt: direkt aufgerufen starteten sie nie, und keepalived wertet ein Prüfskript,
// das sich nicht starten lässt, als bestanden.
//
// Mit enable_script_security lehnt keepalived (gesehen mit 2.3.4) einen Pfad ab, in dem ein Ordner ein symbolischer
// Link ist. Auf Debian und Ubuntu ist /bin so einer (→ /usr/bin), im Image (Alpine) nicht. Deshalb nur den Ordner
// auflösen: „sh“ selbst muss sh heißen, unter Alpine ist es ein Link auf busybox.

const fs = require('node:fs');
const path = require('node:path');

function shellPath(realpath = fs.realpathSync) {
  try { return path.join(realpath('/bin'), 'sh'); } catch { return '/bin/sh'; }
}

module.exports = { shellPath, SH: shellPath() };
